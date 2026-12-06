use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::cache::OutlineCache;
use crate::index::bloom::BloomFilterCache;
use crate::output::{
    IncompleteReason, Location, SearchMatch as OutputSearchMatch, SourceRow, ToolOutput,
};
use crate::session::Session;
use crate::types::{FacetTotals, SearchResult};

use crate::search::capture::{Collection, RankedCapture};
use crate::search::continuation::{GroupKey, Progress, RankedCursor, RetainedRanked};
use crate::search::fuzzy::{focus_targeted, LEXICAL_RICH_SLOT_NOTICE, RICH_TARGET_LIMIT};

use super::{apply_budget, resolve_scope};

#[cfg(test)]
fn tool_search(
    args: &Value,
    cache: &OutlineCache,
    session: &Session,
    bloom: &Arc<BloomFilterCache>,
) -> Result<String, String> {
    let root = args.get("root").and_then(Value::as_str).map_or_else(
        || std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        PathBuf::from,
    );
    let context = crate::dispatch::OperationContext {
        root: root.canonicalize().unwrap_or(root),
        deadline: None,
        cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        confine_to_root: false,
        read_format: crate::dispatch::ReadFormat::Plain,
    };
    tool_search_output(args, cache, session, bloom, &context).map(|output| output.text)
}

pub(crate) fn tool_search_output(
    args: &Value,
    cache: &OutlineCache,
    session: &Session,
    bloom: &Arc<BloomFilterCache>,
    context: &crate::dispatch::OperationContext,
) -> Result<ToolOutput, String> {
    if args.get("fileQuestionInternal").is_some() { return Err("internal FILE question marker is not a public search option".into()); }
    if args.get("fileSubject").is_some() && args["kind"] != "file" {
        return Err("fileSubject requires private kind file; file intent cannot be ignored".into());
    }
    if args["kind"] == "file" && (args["output"] == "matches" || args.get("cursor").is_some()
        || args.get("renderMatches").is_some()) {
        return Err("FILE subject is ranked-only; cursor continuation accepts cursor without kind or fileSubject".into());
    }
    let matches_private = ["retainMatchesRender", "renderMatches", "matchesRenderBytes", "matchesAdmission"]
        .iter().any(|key| args.get(*key).is_some());
    if matches_private {
        if !matches!(args.get("retainMatchesRender"), None | Some(Value::Bool(_))) {
            return Err("retainMatchesRender must be a boolean".into());
        }
        let render = args.get("renderMatches");
        if let Some(handle) = render {
            handle.as_str().filter(|value| !value.is_empty() && value.len() <= 128)
                .ok_or("renderMatches requires an original-progress handle")?;
        }
        if let Some(bytes) = args.get("matchesRenderBytes") {
            if render.is_none() {
                return Err("matchesRenderBytes requires renderMatches; initial and public continuation pages use the default allowance".into());
            }
            bytes.as_u64().filter(|value| (1..=16_000).contains(value))
                .ok_or("matchesRenderBytes must be an integer from 1 through 16000")?;
        }
        if args.as_object().is_some_and(|object| object.keys().any(|key| {
            key.starts_with("analysis") || matches!(key.as_str(),
                "retainRankedRender" | "rankedRenderAllowance" | "renderRanked" |
                "captureRanked" | "resumeRanked" | "corpusAdmission" | "focus" | "capturedSource")
        })) {
            return Err("private Matches rendering cannot carry ranked, prepared, or supplied-source arguments".into());
        }
        if render.is_some() {
            if args.as_object().is_some_and(|object| object.keys()
                .any(|key| !matches!(key.as_str(), "renderMatches" | "matchesRenderBytes" | "root"))) {
                return Err("renderMatches accepts only its original-progress handle and matchesRenderBytes".into());
            }
            context.check().map_err(|error| error.to_string())?;
            return crate::search::matches::execute(args, cache, session, context);
        }
        if let Some(cursor) = args.get("cursor") {
            let id = cursor.as_str().filter(|value| !value.is_empty()).ok_or("cursor must be a nonempty string")?;
            if id.starts_with("grep-ranked-") || session.get_ranked_cursor(id).is_some() {
                return Err("private Matches rendering cannot resume a ranked cursor".into());
            }
        } else if args["output"] != "matches" {
            return Err("private Matches rendering requires output matches or an audit cursor".into());
        }
    }
    if args.get("analysisProjection").is_some() {
        return crate::search::prepared::projection::execute(args, context);
    }
    let retain_render = match args.get("retainRankedRender") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => return Err("retainRankedRender must be a boolean".into()),
    };
    let fitting = retain_render || args.get("renderRanked").is_some();
    if args.get("rankedRenderAllowance").is_some() && !fitting { return Err("rankedRenderAllowance requires private ranked rendering".into()); }
    if fitting {
        ranked_render_allowance(args)?;
        if args["output"] == "matches" || matches!(args["kind"].as_str(), Some("content" | "regex" | "callers")) {
            return Err("private ranked rendering does not accept audit requests".into());
        }
    }
    if let Some(handle) = args.get("renderRanked") {
        let handle = handle.as_str().filter(|value| !value.is_empty() && value.len() <= 128).ok_or("renderRanked requires an original-progress handle")?;
        if args.get("cursor").is_some() { return Err("renderRanked cannot override a public cursor".into()); }
        let cursor = session.get_ranked_cursor(handle).ok_or("ranked render handle is unavailable or evicted; no collection was rerun")?;
        return ranked_cursor_output(args, cursor, cache, session, context);
    }
    // Corpus admission is legal for every ranked discovery kind and for widened
    // `all` visibility: the admitted file set is what the ranked collection may
    // read. Explicit audits and legacy callers keep their own admission owners.
    if args.get("corpusAdmission").is_some()
        && (args["output"] == "matches" || matches!(args["kind"].as_str(), Some("callers")))
    {
        return Err("corpus admission is ranked-discovery-only; explicit audits and legacy callers requests must not carry it".into());
    }
    if args.get("focus").is_some() && (args.get("cursor").is_some() || args.get("output").and_then(Value::as_str) == Some("matches")) {
        return Err("focus is ranked-only and cannot override a cursor request".into());
    }
    if let Some(id) = args.get("cursor").and_then(Value::as_str) {
        if let Some(cursor) = session.get_ranked_cursor(id) { return ranked_cursor_output(args, cursor, cache, session, context); }
        if id.starts_with("grep-ranked-") { return Err("ranked cursor is unavailable or evicted; restart the original query".into()); }
        if fitting { return Err("private ranked rendering cannot resume an ordinary audit cursor".into()); }
        if args.get("corpusAdmission").is_some() { return Err("ranked corpus admission cannot resume an ordinary audit cursor".into()); }
    }
    let capturing = match args.get("captureRanked") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => return Err("captureRanked must be a boolean".into()),
    };
    if capturing && (args.get("resumeRanked").is_some() || args.as_object().is_some_and(|object| {
        object.keys().any(|key| key.starts_with("analysis"))
    })) {
        return Err("captureRanked requires live collection without analysis or resume fields".into());
    }
    let mut baseline_cursor = None;
    let resumed = if let Some(id) = args.get("resumeRanked") {
        let id = id.as_str().filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or("resumeRanked requires a private capture handle")?;
        let capture = session.take_ranked_capture(id)?;
        capture.validate(args, context)?;
        baseline_cursor = capture.baseline_cursor.clone();
        Some(capture.collection)
    } else { None };
    context.check().map_err(|error| error.to_string())?;
    let resuming_sources = resumed.as_ref().map(|capture| capture.result().sources.clone());
    let mut retained = None;
    let mut receipt = Progress::default();
    let mut output = search_output_inner(args, cache, session, bloom, context, resumed, &mut retained, &mut receipt)?;
    if let Some(sources) = resuming_sources {
        // Optional work/rendering must not hide drift after the initial resume check.
        sources.validate_retained(context)?;
        context.check().map_err(|error| error.to_string())?;
    }
    if retain_render {
        let render = (|| -> Result<Arc<RankedCursor>, String> {
            let collection = retained.as_ref().ok_or("request has no eligible retained ranked collection")?;
            // Capture may intentionally retain zero live candidates for prepared
            // enrichment; it has no source group for optional render-only paging.
            if collection.result().matches.is_empty() && collection.file().is_none() {
                return Err("no retained ranked source group to render; capture remains eligible for enrichment".into());
            }
            let frame = output.ranked_render_frame.clone().ok_or("ranked first-answer framing is unavailable")?;
            let mut evidence = RetainedRanked::new(context.root.clone(), args, collection.clone(), &output.structured["data"])?;
            let owned = Arc::get_mut(&mut evidence).expect("new ranked evidence");
            owned.bytes = owned.bytes.saturating_add(frame.prefix.len()).saturating_add(frame.suffix.len());
            if owned.bytes > crate::search::capture::MAX_CAPTURE_BYTES { return Err("ranked framing exceeds retained-evidence bounds".into()); }
            owned.frame = Some(frame);
            let origin = RankedCursor { evidence, progress: Progress::default() };
            let id = session.put_ranked_cursor(origin, baseline_cursor.as_deref())?;
            session.get_ranked_cursor(&id).ok_or_else(|| "ranked render origin was evicted".into())
        })();
        match render {
            Ok(origin) => {
                let mut retry = json!({"renderRanked":origin.id(), "rankedRenderAllowance":ranked_render_allowance(args)?});
                for key in ["root", "corpusAdmission", "analysisDatabase", "analysisRevision", "analysisCorpusFiles", "analysisPolicyDigest"] {
                    if let Some(value) = args.get(key) { retry[key] = value.clone(); }
                }
                // Retention failure is optional; failed freshness/admission is not.
                output = ranked_cursor_output_protected(&retry, origin, cache, session, context, baseline_cursor.as_deref())?;
            },
            Err(reason) => output.ranked_render_unavailable = Some(bounded_ranked_reason(reason)),
        }
    } else if let Some(collection) = retained.as_ref().filter(|collection| RetainedRanked::remaining_in(collection, &receipt) > 0) {
        match context.check().map_err(|error| error.to_string()).and_then(|_| RetainedRanked::new(context.root.clone(), args, collection.clone(), &output.structured["data"])) {
            Ok(evidence) => offer_ranked_cursor(&mut output, evidence, receipt, session, cache, ranked_render_allowance(args)?, baseline_cursor.as_deref()),
            Err(reason) => ranked_cursor_unavailable(&mut output, &reason),
        }
    }
    if capturing {
        match context.check().map_err(|error| error.to_string())
            .and_then(|_| retained.ok_or_else(|| "request has no eligible ranked collection".to_string()))
            .and_then(|collection| {
                let mut capture = RankedCapture::new(context.root.clone(), args, collection)?;
                capture.baseline_cursor = output.ranked_render_cursor.clone().or_else(|| output.structured["data"]["cursor"].as_str().map(str::to_owned));
                Ok(capture)
            })
            .and_then(|capture| session.put_ranked_capture(capture)) {
            Ok(id) => match context.check() {
                Ok(()) => output.search_capture = Some(id),
                Err(error) => {
                    let _ = session.take_ranked_capture(&id);
                    output.search_capture_unavailable = Some(error.to_string());
                }
            },
            Err(mut reason) => {
                // Match the private bridge bound without invalidating a usable
                // baseline merely because an input path was unusually long.
                reason = bounded_ranked_reason(reason);
                output.search_capture_unavailable = Some(reason);
            }
        }
    }
    crate::search::prepared::summarize_ranked_metadata(&mut output.structured);
    cap_search_structured_payload(&mut output);
    Ok(output)
}
/// Hard ceiling for serialized `ToolOutput::structured` returned by `pi_nav_search`
/// (96 KiB — comfortably under both Node's 256 KiB `MAX_NATIVE_STRUCTURED_BYTES`
/// transfer cap and `harness-result.ts` 256 KiB `MAX_MODEL_DETAILS_BYTES`
/// model-facing envelope ceiling).
const MAX_SEARCH_STRUCTURED_BYTES: usize = 96 * 1024;
fn structured_json_len(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(0, |bytes| bytes.len())
}

fn cap_search_structured_payload(output: &mut ToolOutput) {
    if structured_json_len(&output.structured) <= MAX_SEARCH_STRUCTURED_BYTES {
        return;
    }
    let mut trimmed = false;
    // Stage 0: cap noisy per-file diagnostics arrays first (hundreds of files
    // can each emit a span warning, easily adding 20-40 KiB of noise).
    if let Some(diagnostics) = output
        .structured
        .get_mut("diagnostics")
        .and_then(Value::as_array_mut)
    {
        if diagnostics.len() > 16 {
            let omitted = diagnostics.len() - 16;
            diagnostics.truncate(16);
            diagnostics.push(json!(format!("… +{omitted} additional diagnostics omitted")));
            trimmed = true;
        }
    }
    // Stage 1: trim lower-ranked candidate lists (`matches` / `locations`)
    // while preserving `sourceRows` and `_matchingSourceSpans` (load-bearing
    // for chargeable-token accounting in grep.ts).
    for limit in [40usize, 20, 10] {
        if structured_json_len(&output.structured) <= MAX_SEARCH_STRUCTURED_BYTES {
            break;
        }
        if let Some(data) = output.structured.get_mut("data").and_then(Value::as_object_mut) {
            for key in ["matches", "locations"] {
                if let Some(arr) = data.get_mut(key).and_then(Value::as_array_mut) {
                    if arr.len() > limit {
                        arr.truncate(limit);
                        trimmed = true;
                    }
                }
            }
        }
    }
    // Stage 2: if still oversized, bound `sourceRows` (keeping `_matchingSourceSpans`
    // intact so grep.ts chargeable-token exemption still works!).
    if structured_json_len(&output.structured) > MAX_SEARCH_STRUCTURED_BYTES {
        loop {
            let len = output
                .structured
                .get("data")
                .and_then(|d| d.get("sourceRows"))
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if len <= 8 || structured_json_len(&output.structured) <= MAX_SEARCH_STRUCTURED_BYTES {
                break;
            }
            let next = ((len * 3) / 4).max(8);
            if let Some(rows) = output
                .structured
                .get_mut("data")
                .and_then(Value::as_object_mut)
                .and_then(|data| data.get_mut("sourceRows"))
                .and_then(Value::as_array_mut)
            {
                rows.truncate(next);
                trimmed = true;
            }
        }
    }
    if trimmed {
        if let Some(diagnostics) = output
            .structured
            .get_mut("diagnostics")
            .and_then(Value::as_array_mut)
        {
            let notice = json!("Structured search payload bounded to stay within native transfer limits.");
            if !diagnostics.contains(&notice) {
                diagnostics.push(notice);
            }
        }
    }
}
fn bounded_ranked_reason(mut reason: String) -> String {
    if reason.len() > 1024 {
        let mut end = 1021;
        while !reason.is_char_boundary(end) { end -= 1; }
        reason.truncate(end);
        reason.push_str("...");
    }
    reason
}

fn ranked_cursor_unavailable(output: &mut ToolOutput, reason: &str) {
    let reason = bounded_ranked_reason(reason.to_owned());
    output.structured["data"]["cursorUnavailable"] = json!(reason);
    let _ = write!(output.text, "\nRanked continuation unavailable: {reason}. Restart the original query for a fresh result.");
}

fn offer_ranked_cursor(output: &mut ToolOutput, evidence: Arc<RetainedRanked>, progress: Progress, session: &Session, cache: &OutlineCache, allowance: u64, protected: Option<&str>) {
    offer_ranked_cursor_protected(output, evidence, progress, session, cache, allowance, &protected.into_iter().collect::<Vec<_>>());
}

fn ranked_cursor_notice(remaining: usize, id: &str) -> String {
    format!("\nPending groups: {remaining}\nMore: cursor {id}")
}

fn offer_ranked_cursor_protected(output: &mut ToolOutput, evidence: Arc<RetainedRanked>, progress: Progress, session: &Session, cache: &OutlineCache, allowance: u64, protected: &[&str]) {
    let remaining = evidence.remaining(&progress);
    output.structured["data"]["remainingGroups"] = json!(remaining);
    output.structured["data"]["completedGroups"] = json!(progress.complete.len());
    if remaining == 0 { return; }
    // This is an actual default projection, not a body-only token prediction.
    // Its receipt is discarded: only the current page enters the cursor.
    let (_, next_progress, _) = compose_ranked_projection(&evidence, &progress, cache, 4_000, true);
    if !next_progress.advances(&progress) {
        let withheld = crate::search::requested_context_handoffs(evidence.collection.result(), evidence.collection.lanes(), &progress, true);
        let support_allowance = allowance + crate::types::estimate_tokens(ranked_matching_bytes(output) as u64);
        let omitted = crate::search::append_requested_context_handoffs(&mut output.text, &withheld, support_allowance);
        output.structured["data"]["cursor"] = Value::Null;
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
        // Pending context does not refuse this nonempty projection. Keep the
        // retained origin usable; ranked_render_unavailable is reserved for
        // whole-render refusal (an empty projection when an origin is retained).
        let diagnostics = output.structured["diagnostics"].as_array_mut().expect("diagnostics array");
        let reason = "Remaining requested context is incomplete; the default ranked composition produced no additional evidence.";
        diagnostics.push(json!(reason));
        if let Some(notice) = omitted { diagnostics.push(json!(notice)); }
        return;
    }
    match session.put_ranked_cursor_protected(RankedCursor { evidence, progress }, protected) {
        Ok(id) => {
            output.structured["data"]["cursor"] = json!(id);
            output.structured["completeness"]["complete"] = json!(false);
            output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
            output.text.push_str(&ranked_cursor_notice(remaining, &id));
        }
        Err(reason) => ranked_cursor_unavailable(output, &reason),
    }
}

fn ranked_matching_bytes(output: &ToolOutput) -> usize {
    output.structured["data"]["_matchingSourceSpans"].as_array().into_iter().flatten()
        .filter_map(|span| {
            let start = span["startByte"].as_u64()? as usize;
            let end = span["endByte"].as_u64()? as usize;
            (start <= end && end <= output.text.len()).then_some(end - start)
        }).sum()
}

fn ranked_estimated_chargeable(output: &ToolOutput) -> u64 {
    crate::types::estimate_tokens(output.text.len().saturating_sub(ranked_matching_bytes(output)) as u64)
}
fn ranked_render_allowance(args: &Value) -> Result<u64, String> {
    match args.get("rankedRenderAllowance") {
        None => Ok(4_000),
        Some(value) => value.as_u64().filter(|value| (1..=4_000).contains(value)).ok_or_else(|| "rankedRenderAllowance must be an integer from 1 through 4000; it is not a reference-token guarantee".into()),
    }
}

fn ranked_text_frame(evidence: &RetainedRanked, data: &Value, initial: bool, omitted: usize) -> (String, String) {
    if initial {
        let frame = evidence.frame.as_ref().unwrap();
        let prefix = if data["analysis"]["relation"].is_string() {
            format!("{}\n\n{}", prepared_relation_heading(&data["analysis"], omitted), frame.prefix.split_once("\n\n").map_or("", |(_, rest)| rest))
        } else { frame.prefix.clone() };
        (prefix, frame.suffix.clone())
    } else {
        (format!("Ranked continuation for {:?} in {}\n", data["query"].as_str().unwrap_or(""), evidence.collection.result().scope.display()),
            "\nConnection coverage remains limited to the retained selection; unsupported or partial relationships are not completed by advancing source groups.".into())
    }
}

fn ranked_context_body_allowance(evidence: &RetainedRanked, progress: &Progress, allowance: u64) -> u64 {
    let requested = |bundle: &crate::search::lanes::LaneBundle| bundle.emphasizes("callers") || bundle.emphasizes("callees");
    // Explicit relation pages do not use the ordinary ranked handoff footer.
    if evidence.arguments.get("analysisRelation").is_some()
        || (!evidence.collection.lanes().is_some_and(|bundle| requested(bundle) || bundle.prepared_cards.iter().any(requested))
            && !crate::search::has_target_comment_context(evidence.collection.result())) {
        return allowance;
    }
    let initial = *progress == Progress::default() && evidence.frame.is_some();
    let (prefix, suffix) = ranked_text_frame(evidence, &evidence.data, initial, 0);
    // The body allocator owns neither its badge nor the outer frame. The
    // continuation and terminal omission notices are mutually exclusive;
    // reserve the larger actual form, once, without charging matching source.
    let badge = crate::search::ranked_token_badge(allowance);
    let id = RankedCursor::id_for_progress(evidence, progress);
    let continuation = ranked_cursor_notice(evidence.remaining(progress), &id);
    let terminal = crate::search::handoff_omission_notice(usize::MAX);
    let reserved = crate::types::estimate_tokens((prefix.len() + suffix.len() + badge.len()
        + continuation.len().max(terminal.len())) as u64);
    allowance.saturating_sub(reserved).max(1)
}

fn ranked_cursor_output(args: &Value, cursor: Arc<RankedCursor>, cache: &OutlineCache, session: &Session,
    context: &crate::dispatch::OperationContext) -> Result<ToolOutput, String> {
    ranked_cursor_output_protected(args, cursor, cache, session, context, None)
}

// Actual pages and continuation checks use the same immutable projection.
// No cursor insertion, source expansion history, or provider collection occurs here.
fn compose_ranked_projection(evidence: &RetainedRanked, prior: &Progress, cache: &OutlineCache, allowance: u64, private: bool) -> (ToolOutput, Progress, bool) {
    let original_diagnostics = match evidence.collection.base() {
        Collection::Fuzzy { search, .. } => search.diagnostics.as_slice(),
        Collection::Symbol { lanes, .. } => lanes.as_ref().map_or(&[][..], |lanes| lanes.diagnostics.as_slice()),
        Collection::File { .. } => unreachable!(),
    };
    let mut retained_diagnostics = Vec::new();
    for diagnostic in original_diagnostics {
        if !retained_diagnostics.contains(diagnostic) { retained_diagnostics.push(diagnostic.clone()); }
    }
    let initial = *prior == Progress::default() && evidence.frame.is_some();
    let result = evidence.page_result(prior);
    let body_allowance = ranked_context_body_allowance(evidence, prior, allowance);
    let mut rendered = if initial && evidence.frame.as_ref().is_some_and(|frame| frame.exact) {
        crate::search::format_exact_ranked_card_with_allowance(&result, cache, None, evidence.collection.lanes(), body_allowance)
    } else if result.matches.is_empty() && evidence.collection.file().is_some() {
        None
    } else {
        crate::search::format_ranked_with_allowance(&result, cache, evidence.collection.lanes(), if initial { None } else { Some(prior) },
            if evidence.collection.file().is_some_and(|file| file.remaining(prior) > 0) { body_allowance / 2 } else { body_allowance })
    }.unwrap_or(crate::search::FormattedSearchResult { text: String::new(), source_rows: Vec::new(),
        source_snapshots: Vec::new(), matching_source: Vec::new(), omitted_relationship_evidence: 0, receipt: Progress::default() });
    let mut progress = prior.clone();
    progress.merge(&rendered.receipt);
    let mut file_facts = Vec::new();
    let mut indexed_file_facts = Vec::new();
    if let Some(file) = evidence.collection.file() {
        let extra = crate::search::file_context::render(file, &result.sources, &progress,
            body_allowance.saturating_sub(crate::types::estimate_tokens(crate::search::matching_chargeable_bytes(&rendered.text, &rendered.matching_source) as u64)), &rendered.source_rows);
        file_facts = extra.facts;
        indexed_file_facts = extra.indexed_facts;
        rendered.text.push_str(&extra.text);
        rendered.source_rows.extend(extra.rows);
        for snapshot in extra.snapshots {
            if !rendered.source_snapshots.contains(&snapshot) { rendered.source_snapshots.push(snapshot); }
        }
        progress.merge(&extra.receipt);
    }
    // Current-page delivery only: record adapters cannot import historical
    // identification/limit atoms into this receipt.
    let useful_source = rendered.source_rows.iter().any(|row| !prior.complete.iter().any(|key|
        matches!(key, GroupKey::Target(_)) && prior.contains(key, &row.path, row.line)));
    let useful = useful_source || !file_facts.is_empty() || !indexed_file_facts.is_empty()
        || rendered.receipt.rows.values().any(|facts| facts.iter().any(|fact| matches!(fact,
            crate::search::continuation::Delivery::CandidateIdentified(_)
            | crate::search::continuation::Delivery::ContextLimit { .. })));
    let kind = evidence.data["kind"].as_str().unwrap_or("fuzzy");
    let (matches, locations, source_rows) = search_metadata(&result, Some(&evidence.root), kind, &rendered.source_rows);
    let returned = matches.len();
    let mut data = evidence.data.clone();
    data["matches"] = json!(matches);
    data["locations"] = json!(locations);
    data["sourceRows"] = json!(source_rows);
    if let Some(file) = evidence.collection.file() {
        data["fileFacts"] = json!(file_facts);
        data["indexedFileFacts"] = json!(indexed_file_facts);
        data["indexedFileFactsReturned"] = json!(indexed_file_facts.len());
        data["indexedFileFactsRemaining"] = json!(file.indexed.iter().filter(|edge| !progress.complete.contains(&GroupKey::IndexedFileEdge(edge.id))).count());
        data["indexedFileFactsOmittedAtLeast"] = json!(file.indexed_omitted);
        data["indexedFileNote"] = json!(file.indexed_note);
        data["fileCoverage"] = json!(file.coverage);
        data["fileFactsReturned"] = json!(file_facts.len());
        data["fileFactsRemaining"] = json!(file.facts.iter().filter(|fact| !progress.complete.contains(&GroupKey::File(fact.path.clone(), fact.byte_start, fact.incoming))).count());
    }
    if data["analysis"].is_object() {
        data["analysis"]["omittedRelationshipEvidence"] = json!(rendered.omitted_relationship_evidence);
        if data["analysis"]["relation"].is_string() {
            let analysis = &mut data["analysis"];
            analysis["pageComplete"] = json!(rendered.omitted_relationship_evidence == 0);
            let page = analysis["page"].as_u64().unwrap_or(1);
            let limit = analysis["limit"].as_u64().unwrap_or(0);
            analysis["nextPage"] = if !analysis["indexedRunId"].is_string() && rendered.omitted_relationship_evidence == 0 && limit > 0
                && page.saturating_mul(limit) < analysis["totalConnections"].as_u64().unwrap_or(0) { json!(page + 1) } else { Value::Null };
        }
    }
    if !initial {
        data["continuation"] = json!("retained source and selected connection evidence; no rediscovery or provider switch");
    }
    let (prefix, suffix) = ranked_text_frame(evidence, &data, initial, rendered.omitted_relationship_evidence);
    let text = format!("{prefix}{}{suffix}", rendered.text);
    let matching_metadata = private.then(|| crate::search::matching_source_metadata(&text, &rendered.text, &rendered.matching_source));
    let budget = crate::budget::clamp(evidence.arguments.get("budget").and_then(Value::as_u64).unwrap_or(crate::budget::DEFAULT_BUDGET));
    let mut output = ToolOutput::bounded("pi_nav_search", text, data, returned, returned, budget).with_source_snapshots(rendered.source_snapshots);
    // Generic sidecar fitting must not trim occurrence identity before the
    // final source validator sees it. The existing transport guards still apply.
    if let Some(metadata) = matching_metadata { output.structured["data"]["_matchingSourceSpans"] = metadata; }
    if evidence.collection.file().is_some_and(|file| file.coverage.contains("partial") || file.coverage.contains("unsupported for this language") || file.indexed_omitted > 0 || file.indexed_note.as_ref().is_some_and(|note| note.contains("unavailable"))) {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Error);
    }
    let diagnostics = output.structured["diagnostics"].as_array_mut().expect("diagnostics array");
    for diagnostic in retained_diagnostics {
        let diagnostic = json!(diagnostic);
        if !diagnostics.contains(&diagnostic) { diagnostics.push(diagnostic); }
    }
    if rendered.receipt.rows.iter().any(|(key, facts)| facts.iter().any(|fact| matches!(fact,
        crate::search::continuation::Delivery::ContextLimit { ordinal, .. }
            if !progress.delivered(key, &crate::search::continuation::Delivery::Fulfilled(
                crate::search::continuation::Obligation::CandidateContextAssociation(*ordinal)))))) {
        diagnostics.push(json!("Some requested candidate context requires an exact source read; retained-source or rendering safeguards limited the selected form."));
    }
    let complete = match evidence.collection.base() { Collection::Fuzzy { search, .. } => search.complete,
        Collection::Symbol { candidate_capped, lanes, .. } => !candidate_capped && lanes.as_ref().is_none_or(|lanes| lanes.complete),
        Collection::File { .. } => unreachable!() };
    if !complete || rendered.omitted_relationship_evidence > 0 || !evidence.data["analysis"]["extractionDiagnostics"].as_array().is_none_or(Vec::is_empty)
        || ["omittedTargets", "unassociatedTargetCount"].iter().any(|key| evidence.data["analysis"][key].as_u64().is_some_and(|count| count > 0)) {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(if rendered.omitted_relationship_evidence > 0 { IncompleteReason::Budget } else { IncompleteReason::Error });
    }
    (output, progress, useful)
}

fn ranked_cursor_output_protected(args: &Value, cursor: Arc<RankedCursor>, cache: &OutlineCache, session: &Session,
    context: &crate::dispatch::OperationContext, fallback: Option<&str>) -> Result<ToolOutput, String> {
    let evidence = &cursor.evidence;
    evidence.validate(args, context)?;
    let private = args.get("renderRanked").is_some() || args["retainRankedRender"] == true;
    let allowance = ranked_render_allowance(args)?;
    let (mut output, progress, useful) = compose_ranked_projection(evidence, &cursor.progress, cache, allowance, private);
    if !progress.advances(&cursor.progress) {
        let handoffs = crate::search::requested_context_handoffs(evidence.collection.result(), evidence.collection.lanes(), &cursor.progress, false);
        let reason = if useful {
            "No additional retained evidence was advanced; useful current-page evidence is preserved and requested context remains incomplete."
        } else if handoffs.is_empty() {
            "No additional coherent ranked source group fits this render allowance; no evidence was advanced. Restart the original question with a precise focus."
        } else {
            "No additional coherent ranked source group fits this render allowance; no evidence was advanced."
        };
        if useful {
            // Preserve the composed facts, but repetition earns no new cursor.
            output.structured["data"]["cursor"] = Value::Null;
            output.structured["data"]["remainingGroups"] = json!(evidence.remaining(&progress));
            output.structured["data"]["completedGroups"] = json!(progress.complete.len());
            output.structured["completeness"]["complete"] = json!(false);
            output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
            output.structured["diagnostics"].as_array_mut().expect("diagnostics array").push(json!(reason));
        } else {
            let diagnostics = output.structured["diagnostics"].as_array().cloned().unwrap_or_default();
            output = ToolOutput::incomplete("pi_nav_search", reason.into(),
                json!({"mode":"ranked", "query":evidence.data["query"], "scope":evidence.collection.result().scope,
                    "matches":[], "sourceRows":[], "cursor":Value::Null, "remainingGroups":evidence.remaining(&cursor.progress)}),
                0, IncompleteReason::Budget, diagnostics.into_iter().filter_map(|value| value.as_str().map(str::to_owned)).collect());
        }
        // Preserve genuine source-owner handoffs when available. Without one,
        // the reason offers a restart, not a guessed target locator.
        if let Some(notice) = crate::search::append_requested_context_handoffs(&mut output.text, &handoffs, if useful { allowance } else { 4_000 }) {
            output.structured["diagnostics"].as_array_mut().expect("diagnostics array").push(json!(notice));
        }
        evidence.validate(args, context)?;
        if private {
            output.ranked_render_cursor = Some(cursor.id());
            if !useful { output.ranked_render_unavailable = Some(reason.into()); }
        }
        crate::search::prepared::summarize_ranked_metadata(&mut output.structured);
        return Ok(output);
    }
    evidence.validate(args, context)?;
    let origin = cursor.id();
    let mut protected = vec![origin.as_str()];
    if let Some(fallback) = fallback { protected.push(fallback); }
    if evidence.arguments.get("analysisRelation").is_none() {
        offer_ranked_cursor_protected(&mut output, evidence.clone(), progress, session, cache, allowance, &protected);
    }
    if private { output.ranked_render_cursor = Some(origin); }
    crate::search::prepared::summarize_ranked_metadata(&mut output.structured);
    Ok(output)
}

fn prepared_relation_heading(metadata: &Value, omitted: usize) -> String {
    if metadata["indexedRunId"].is_string() {
        return format!("Indexed {} — {} selected connection rows; {} omitted by rendering. Retained selection only; graph paging is unavailable.",
            metadata["relation"].as_str().unwrap_or("relation"), metadata["returnedConnections"], omitted);
    }
    format!("Prepared {} — page {}, limit {}, {} of {} connection rows; source may be shared across sites.{}",
        metadata["relation"].as_str().unwrap_or("relation"), metadata["page"], metadata["limit"], metadata["returnedConnections"], metadata["totalConnections"],
        if omitted > 0 { " Page incomplete: selected evidence did not fit; no next page is offered. Reduce limit and restart at page 1.".into() }
        else { metadata["nextPage"].as_u64().map_or_else(|| " End of relation pages.".into(), |next| format!(" Next page: {next}; keep target, relation and limit unchanged.")) })
}

/// Private FILE route on the existing Grep operation. The original request is
/// retained on the outer capture/cursor; an inner ranked query never changes it.
#[allow(clippy::too_many_arguments)]
fn file_output_inner(args: &Value, cache: &OutlineCache, session: &Session, bloom: &Arc<BloomFilterCache>,
    context: &crate::dispatch::OperationContext, resumed: Option<Collection>,
    retained: &mut Option<Collection>, receipt: &mut Progress) -> Result<ToolOutput, String> {
    if args["kind"] != "file" || args["output"] == "matches" || args.get("analysisRelation").is_some() {
        return Err("FILE subject requires private kind file and ranked output".into());
    }
    let subject = args.get("fileSubject").and_then(Value::as_object).ok_or("fileSubject must be an object")?;
    if subject.keys().any(|key| !matches!(key.as_str(), "path" | "question" | "syntax")) {
        return Err("unknown fileSubject field".into());
    }
    let path = subject.get("path").and_then(Value::as_str).filter(|path| !path.is_empty()).ok_or("fileSubject.path must be a nonempty path")?;
    let syntax = subject.get("syntax").and_then(Value::as_str).ok_or("fileSubject.syntax must be auto or symbol")?;
    if !matches!(syntax, "auto" | "symbol") { return Err("fileSubject.syntax must be auto or symbol".into()); }
    let question = subject.get("question").map(|question| question.as_str().filter(|question| !question.trim().is_empty()).ok_or("fileSubject.question must be nonempty text")).transpose()?;
    let query = args.get("query").and_then(Value::as_str).filter(|query| !query.trim().is_empty())
        .ok_or("FILE query must preserve a nonempty authored target or question")?;
    if question.is_some_and(|question| question != query) {
        return Err("FILE query must preserve the authored question".into());
    }
    let target = super::resolve_read_path(Path::new(path), Some(&context.root))?
        .canonicalize().map_err(|error| error.to_string())?;
    if !target.is_file() || !target.starts_with(&context.root) { return Err("FILE subject must be a file in the owning project".into()); }
    if let Some(scope) = args.get("scope") {
        let scope = scope.as_str().ok_or("FILE scope must be a path")?;
        let scope = super::resolve_read_path(Path::new(scope), Some(&context.root))?
            .canonicalize().map_err(|error| error.to_string())?;
        if !target.starts_with(&scope) { return Err("FILE subject is outside the requested scope".into()); }
    }
    let existing = match resumed { Some(Collection::File { base, file }) => Some((*base, file)),
        Some(_) => return Err("FILE capture has a different collection kind".into()), None => None };
    let resumed_file = existing.is_some();
    let preflight = if existing.is_none() { Some(crate::search::OperationSources::from_arguments(args, &context.root)?) } else { None };
    if let Some(sources) = &preflight { crate::search::file_context::admit(&target, context, sources)?; }
    let (mut output, base, mut file) = if let Some((base, file)) = existing {
        // Optional prepared enrichment uses the original retained source image;
        // never rerun file discovery or drop file facts when no symbol matches.
        let mut ordinary = args.clone();
        ordinary.as_object_mut().unwrap().remove("fileSubject");
        ordinary["kind"] = json!(if question.is_some() { if syntax == "symbol" { "symbol" } else { "fuzzy" } } else { "symbol" });
        ordinary["fileQuestionInternal"] = json!(true);
        ordinary["scope"] = json!(target);
        ordinary["query"] = json!(question.unwrap_or(path));
        // A bare FILE is a declaration collection, not one symbol to resolve.
        // Its prepared cross-file reasons are attached below; do not report a
        // failed symbol lookup for a lookup that has no meaning in this route.
        let enrichment = question.map(|_| search_output_inner(&ordinary, cache, session, bloom, context, Some(base.clone()), retained, receipt));
        let output = match enrichment {
            Some(Ok(output)) => output,
            unavailable => {
                let reason = unavailable.and_then(Result::err);
                *retained = None;
                let rendered = crate::search::format_ranked_with_allowance(base.result(), cache, base.lanes(), None, 1_200);
                let (body, rows, snapshots, matching_source) = if let Some(rendered) = rendered {
                    *receipt = rendered.receipt;
                    (rendered.text, rendered.source_rows, rendered.source_snapshots, rendered.matching_source)
                } else { (String::new(), Vec::new(), Vec::new(), Vec::new()) };
                let (matches, locations, source_rows) = search_metadata(base.result(), Some(&context.root),
                    if question.is_some() && syntax == "auto" { "fuzzy" } else { "symbol" }, &rows);
                let data = json!({"mode":"ranked","query":args["query"],"scope":target,"matches":matches,
                    "locations":locations,"sourceRows":source_rows,"definitions":base.result().definitions,"totalFound":base.result().total_found});
                let mut output = if let Some(reason) = reason {
                    ToolOutput::incomplete("pi_nav_search", format!("Optional symbol enrichment unavailable: {reason}; retained live evidence follows.\n{body}"),
                        data, 0, IncompleteReason::Error, vec![reason])
                } else {
                    ToolOutput::bounded("pi_nav_search", body.clone(), data, base.result().total_found, base.result().total_found,
                        crate::budget::clamp(args["budget"].as_u64().unwrap_or(crate::budget::DEFAULT_BUDGET)))
                };
                if args["retainRankedRender"] == true {
                    output.structured["data"]["_matchingSourceSpans"] = crate::search::matching_source_metadata(&output.text, &body, &matching_source);
                }
                output.with_source_snapshots(snapshots)
            }
        };
        (output, retained.take().unwrap_or(base), file)
    } else if let Some(question) = question {
        let mut ordinary = args.clone();
        ordinary.as_object_mut().unwrap().remove("fileSubject");
        // The first FILE answer is live. Optional prepared work belongs to the
        // captured resume; it cannot turn a current source answer into an error.
        ordinary.as_object_mut().unwrap().retain(|key, _| !key.starts_with("analysis"));
        ordinary["kind"] = json!(if syntax == "symbol" { "symbol" } else { "fuzzy" });
        ordinary["fileQuestionInternal"] = json!(true);
        ordinary["scope"] = json!(target);
        ordinary["query"] = json!(question);
        ordinary["expand"] = json!(args["expand"].as_u64().unwrap_or(2).max(1));
        ordinary["captureRanked"] = json!(true);
        ordinary["budget"] = json!(crate::budget::clamp(args["budget"].as_u64().unwrap_or(crate::budget::DEFAULT_BUDGET)) / 2);
        let mut output = search_output_inner(&ordinary, cache, session, bloom, context, None, retained, receipt)?;
        let base = retained.take().ok_or("FILE question produced no retained ranked collection")?;
        let file = match crate::search::file_context::collect(&target, context, bloom, &base.result().sources) {
            Ok(file) => file,
            Err(reason) => {
                output.text.push_str(&format!("\nFILE source facts unavailable: {reason}; the live question evidence above remains valid."));
                output.structured["completeness"]["complete"] = json!(false);
                output.structured["completeness"]["reason"] = json!(IncompleteReason::Error);
                output.structured["diagnostics"].as_array_mut().unwrap().push(json!(reason));
                *retained = Some(base);
                return Ok(output);
            }
        };
        (output, base, file)
    } else {
        let sources = Arc::new(preflight.expect("fresh FILE preflight"));
        let file = crate::search::file_context::collect(&target, context, bloom, &sources)?;
        let text = sources.read_input_text(&target).map_err(|error| error.to_string())?;
        let matches = crate::search::file_context::declarations(&target, &text, context)?;
        let count = matches.len();
        let result = SearchResult { query: path.into(), scope: target.clone(), matches, sources,
            total_found: count, definitions: count, usages: 0, facet_totals: FacetTotals { definitions: count, ..Default::default() } };
        let allowance = crate::budget::clamp(args["budget"].as_u64().unwrap_or(crate::budget::DEFAULT_BUDGET)) / 2;
        let rendered = crate::search::format_ranked_with_allowance(&result, cache, None, None, allowance.min(1_200));
        let (body, rows, snapshots, matching_source) = if let Some(rendered) = rendered {
            *receipt = rendered.receipt;
            (rendered.text, rendered.source_rows, rendered.source_snapshots, rendered.matching_source)
        } else { ("No retained declarations in this file.".into(), Vec::new(), Vec::new(), Vec::new()) };
        let (matches, locations, source_rows) = search_metadata(&result, Some(&context.root), "symbol", &rows);
        let mut output = ToolOutput::bounded("pi_nav_search", body.clone(), json!({"mode":"ranked", "query":args["query"], "scope":target,
            "kind":"file", "visibility":args["visibility"].as_str().unwrap_or("project"), "matches":matches,
            "locations":locations, "sourceRows":source_rows, "definitions":count, "totalFound":count}), count, count,
            crate::budget::clamp(args["budget"].as_u64().unwrap_or(crate::budget::DEFAULT_BUDGET)))
            .with_source_snapshots(snapshots);
        if args["retainRankedRender"] == true {
            output.structured["data"]["_matchingSourceSpans"] = crate::search::matching_source_metadata(&output.text, &body, &matching_source);
        }
        (output, Collection::Symbol { result, candidate_capped: false, lanes: None }, file)
    };
    // First FILE collection is live; only an admitted captured resume can read
    // the existing completed indexed run. Optional failure keeps live facts.
    if resumed_file && args["analysisRevision"] == "codeweave-pi.maintenance.1" && args["analysisDatabase"].is_string() {
        match crate::search::prepared::indexed_file_edges(args, &target, context, base.result().sources.clone()) {
            Ok((edges, omitted, metadata)) => {
                let analysis = &mut output.structured["data"]["analysis"];
                if analysis.is_object() && analysis["indexedRunId"].as_str() != metadata["indexedRunId"].as_str() {
                    file.indexed_note = Some("indexed cross-file reasons unavailable: selected symbol publication differs; live FILE evidence retained".into());
                } else {
                    if !analysis.is_object() { *analysis = metadata; }
                    file.indexed = edges;
                    file.indexed_omitted = omitted;
                    file.indexed_note = Some(format!("best-effort indexed cross-file reasons; {} selected, at least {omitted} omitted; destinations are binding-unverified candidates; zero does not prove no dependencies", file.indexed.len()));
                }
            }
            Err(error) => file.indexed_note = Some(format!("indexed cross-file reasons unavailable: {error}; live FILE evidence retained")),
        }
    }
    let initial_budget = crate::budget::clamp(args["budget"].as_u64().unwrap_or(crate::budget::DEFAULT_BUDGET));
    let visible = output.structured["data"]["sourceRows"].as_array().into_iter().flatten().filter_map(|row| {
        Some(crate::search::RenderedSourceRow { path: context.root.join(row["path"].as_str()?),
            line: row["line"].as_u64()? as u32, text: row["text"].as_str()?.into() })
    }).collect::<Vec<_>>();
    let rendered = crate::search::file_context::render(&file, &base.result().sources, receipt,
        initial_budget.saturating_sub(ranked_estimated_chargeable(&output)), &visible);
    output.text.push_str(&format!("\nFILE {}: {}{}", file.subject.display(), file.coverage,
        file.indexed_note.as_ref().map_or_else(String::new, |note| format!("\nIndexed FILE: {note}"))));
    output.text.push_str(&rendered.text);
    output.structured["data"]["query"] = args["query"].clone();
    output.structured["data"]["kind"] = json!("file");
    output.structured["data"]["visibility"] = json!(args["visibility"].as_str().unwrap_or("project"));
    output.structured["data"]["scope"] = json!(target);
    output.structured["data"]["fileSubject"] = args["fileSubject"].clone();
    output.structured["data"]["fileCoverage"] = json!(file.coverage);
    output.structured["data"]["fileFacts"] = json!(rendered.facts);
    output.structured["data"]["fileFactsReturned"] = json!(rendered.facts.len());
    output.structured["data"]["indexedFileFacts"] = json!(rendered.indexed_facts);
    output.structured["data"]["indexedFileFactsReturned"] = json!(rendered.indexed_facts.len());
    output.structured["data"]["indexedFileFactsOmittedAtLeast"] = json!(file.indexed_omitted);
    output.structured["data"]["indexedFileNote"] = json!(file.indexed_note);
    output.structured["data"]["fileFactsRemaining"] = json!(file.facts.len().saturating_sub(receipt.complete.iter().filter(|key| matches!(key, GroupKey::File(..))).count() + rendered.facts.len()));
    output.structured["data"]["indexedFileFactsRemaining"] = json!(file.indexed.len().saturating_sub(receipt.complete.iter().filter(|key| matches!(key, GroupKey::IndexedFileEdge(..))).count() + rendered.indexed_facts.len()));
    for row in &rendered.rows { output.structured["data"]["sourceRows"].as_array_mut().unwrap().push(json!({
        "path":relative(&row.path, Some(&context.root)), "line":row.line, "text":row.text,
        "visibility":"visible_complete", "transformation":"verbatim" })); }
    for snapshot in rendered.snapshots {
        if !output.source_snapshots.contains(&snapshot) { output.source_snapshots.push(snapshot); }
    }
    receipt.merge(&rendered.receipt);
    if file.coverage.contains("partial") || file.coverage.contains("unsupported for this language") {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Error);
        output.structured["diagnostics"].as_array_mut().unwrap().push(json!(file.coverage));
    }
    if file.indexed_omitted > 0 || file.indexed_note.as_ref().is_some_and(|note| note.contains("unavailable")) {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Error);
        if let Some(note) = &file.indexed_note {
            output.structured["diagnostics"].as_array_mut().unwrap().push(json!(note));
        }
    }
    if args["retainRankedRender"] == true {
        output.ranked_render_frame = Some(crate::search::continuation::RenderFrame {
            prefix: format!("FILE {}: {}{}\n", file.subject.display(), file.coverage,
                file.indexed_note.as_ref().map_or_else(String::new, |note| format!("\nIndexed FILE: {note}"))), suffix: String::new(), exact: false });
    }
    *retained = Some(Collection::File { base: Box::new(base), file });
    Ok(output)
}

#[allow(clippy::too_many_arguments)]
fn search_output_inner(
    args: &Value,
    cache: &OutlineCache,
    session: &Session,
    bloom: &Arc<BloomFilterCache>,
    operation_context: &crate::dispatch::OperationContext,
    resumed: Option<Collection>,
    retained: &mut Option<Collection>,
    receipt: &mut Progress,
) -> Result<ToolOutput, String> {
    operation_context
        .check()
        .map_err(|error| error.to_string())?;
    if args.get("output").and_then(Value::as_str) == Some("matches") || args.get("cursor").is_some()
    {
        return crate::search::matches::execute(args, cache, session, operation_context);
    }
    if args.get("fileSubject").is_some() || args["kind"] == "file" {
        return file_output_inner(args, cache, session, bloom, operation_context, resumed, retained, receipt);
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .ok_or("missing required parameter: query")?;
    let root = args.get("root").and_then(Value::as_str).map(Path::new);
    let explicit_scope = match args.get("scope").and_then(Value::as_str) {
        Some(value) if Path::new(value).is_absolute() || root.is_some() => {
            Some(super::resolve_read_path(Path::new(value), root)?)
        }
        _ => None,
    };
    let mut globs = parse_globs(args.get("glob"))?;
    let (scope, scope_warning) = if let Some(path) = explicit_scope {
        let canonical = path
            .canonicalize()
            .map_err(|error| format!("cannot resolve scope {}: {error}", path.display()))?;
        (canonical, None)
    } else {
        resolve_scope(args, root)?
    };
    if scope.is_file() {
        // Exact files bypass directory globs; filtering after ranking/caps can already lose the target.
        globs.clear();
    } else if !scope.is_dir() {
        return Err(format!(
            "scope is not a file or directory: {}",
            scope.display()
        ));
    }
    let requested_kind = args.get("kind").and_then(Value::as_str).unwrap_or("auto");
    let (kind, query) = if requested_kind == "fuzzy" && args["fileQuestionInternal"] == true {
        ("fuzzy", query)
    } else { resolve_kind(requested_kind, query)? };
    // A ranked focus makes unmarked prose contextual even when punctuation
    // prevents ordinary phrase inference. Explicit kinds and regex keep precedence.
    let kind = if requested_kind == "auto" && kind == "content" && args.get("focus").is_some() {
        "fuzzy"
    } else { kind };
    let case_mode = args.get("case").and_then(Value::as_str).unwrap_or("smart");
    if !matches!(case_mode, "smart" | "sensitive" | "insensitive") {
        return Err(format!(
            "case must be smart, sensitive, or insensitive; got {case_mode:?}"
        ));
    }
    let sensitive =
        case_mode == "sensitive" || (case_mode == "smart" && query.chars().any(char::is_uppercase));
    let visibility =
        crate::walk::Visibility::parse(args.get("visibility").and_then(Value::as_str))?;
    let expand = args.get("expand").and_then(Value::as_u64).unwrap_or(2) as usize;
    let budget = crate::budget::clamp(
        args.get("budget")
            .and_then(Value::as_u64)
            .unwrap_or(crate::budget::DEFAULT_BUDGET),
    );
    let context_path = args
        .get("context")
        .and_then(Value::as_str)
        .map(|value| super::resolve_read_path(Path::new(value), root))
        .transpose()?;
    if resumed.as_ref().is_some_and(|capture| capture.result().scope != scope) {
        return Err("ranked capture canonical scope changed; no search was rerun".into());
    }
    let resuming = resumed.is_some();
    let sources = if let Some(capture) = resumed.as_ref() { capture.result().sources.clone() }
        else { Arc::new(crate::search::OperationSources::from_arguments(args, &operation_context.root)?) };

    let analysis_relation = args.get("analysisRelation").is_some();
    if analysis_relation
        && (kind != "symbol" || !globs.is_empty() || args.get("analysisDatabase").is_none())
    {
        return Err("analysisRelation requires an exact symbol and an admitted analysisDatabase, without globs".into());
    }
    if args.get("focus").is_some() && (!matches!(kind, "symbol" | "fuzzy") || analysis_relation) {
        return Err("focus requires ranked symbol or behavior search, not literal/regex or analysisRelation".into());
    }
    if kind == "fuzzy" || args.get("focus").is_some() || matches!(&resumed, Some(Collection::Fuzzy { .. })) {
        return fuzzy_output(
            query,
            "behavior discovery",
            case_mode,
            &scope,
            root,
            &globs,
            visibility,
            expand,
            session,
            cache,
            bloom,
            budget,
            scope_warning,
            operation_context,
            &sources,
            args,
            resumed, retained, receipt,
        );
    }
    if kind == "callers" {
        return callers_output(
            query,
            case_mode,
            sensitive,
            &scope,
            root,
            &globs,
            visibility,
            expand,
            context_path.as_deref(),
            session,
            bloom,
            budget,
            operation_context,
        );
    }
    let mut resumed_lanes = None;
    let mut live = if let Some(Collection::Symbol { result, candidate_capped, lanes }) = resumed {
        resumed_lanes = lanes;
        Some((result, candidate_capped))
    } else if !analysis_relation
        && kind == "symbol"
        && args.get("analysisDatabase").is_some()
        && expand > 0
        && globs.is_empty()
    {
        Some(gather_search(
            kind,
            query,
            &scope,
            context_path.as_deref(),
            &globs,
            visibility,
            sensitive,
            operation_context,
            sources.clone(),
        )?)
    } else {
        None
    };
    let prepared = if let Some(database) = args
        .get("analysisDatabase")
        .filter(|_| kind == "symbol" && (expand > 0 || analysis_relation) && globs.is_empty())
    {
        let database = database.as_str().ok_or("analysisDatabase must be a path")?;
        let revision = args
            .get("analysisRevision")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .ok_or("analysisRevision must identify the selected producer")?;
        if let Some((live, _)) = &live {
            crate::search::prepared::load_for_live(
                query,
                sensitive,
                revision,
                args,
                &scope,
                Path::new(database),
                operation_context,
                sources.clone(),
                live,
            )?
        } else {
            crate::search::prepared::load(
                query,
                sensitive,
                revision,
                args,
                &scope,
                Path::new(database),
                operation_context,
                sources.clone(),
            )?
        }
    } else {
        None
    };
    if let Some(prepared) = prepared
        .as_ref()
        .filter(|prepared| analysis_relation && prepared.metadata["status"] != "ok")
    {
        let status = prepared.metadata["status"]
            .as_str()
            .unwrap_or("unavailable");
        let mut text = format!(
            "Prepared {} target {query:?}: {status}; no relationships selected.",
            prepared.metadata["relation"].as_str().unwrap_or("relation")
        );
        if let Some(candidates) = prepared.metadata["candidates"]
            .as_array()
            .filter(|candidates| !candidates.is_empty())
        {
            text.push_str("\nExact captured identities (use one unchanged as target):");
            for candidate in candidates {
                let _ = write!(
                    text,
                    "\n  {}::{} — {} at {}:{}; id {}",
                    candidate["filePath"].as_str().unwrap_or(""),
                    candidate["qualifiedName"].as_str().unwrap_or(""),
                    candidate["kind"].as_str().unwrap_or(""),
                    candidate["startLine"],
                    candidate["startColumn"],
                    candidate["id"].as_str().unwrap_or("")
                );
            }
            if prepared.metadata["omittedCandidates"]
                .as_u64()
                .is_some_and(|count| count > 0)
            {
                let _ = write!(
                    text,
                    "\n{} additional exact identities omitted.",
                    prepared.metadata["omittedCandidates"]
                );
            }
        }
        return Ok(ToolOutput::bounded(
            "pi_nav_search",
            text,
            json!({"kind":kind,"analysis":prepared.metadata,"matches":[],"locations":[],"sourceRows":[]}),
            0,
            0,
            budget,
        ));
    }
    let (result, candidate_capped, prepared_lanes, mut prepared_metadata) = if let Some(
        mut prepared,
    ) = prepared
    {
        if let Some((mut live_result, capped)) = live.take() {
            // Prepared declarations can fill a live classifier gap (for example
            // a Go interface), but cannot replace any live declaration or usage.
            let lanes = if live_result.definitions == 0 {
                let added = prepared.result.matches.len();
                let mut matches = std::mem::take(&mut prepared.result.matches);
                matches.append(&mut live_result.matches);
                live_result.matches = matches;
                live_result.definitions = added;
                live_result.facet_totals.definitions += added;
                live_result.total_found += added;
                prepared.lanes
            } else if resuming {
                if let Some(mut lanes) = resumed_lanes.take() {
                    lanes.enrich(prepared.lanes);
                    lanes
                } else {
                    // No live lanes were present in this collected baseline.
                    prepared.lanes
                }
            } else {
                let targets = live_result
                    .matches
                    .iter()
                    .filter(|matched| matched.is_definition)
                    .take(RICH_TARGET_LIMIT)
                    .collect::<Vec<_>>();
                let mut lanes = crate::search::lanes::collect_with_requested_callers(
                    &targets,
                    &live_result,
                    bloom,
                    visibility,
                    &globs,
                    operation_context, false,
                )?;
                lanes.enrich(prepared.lanes);
                lanes
            };
            prepared.metadata["sourceComposition"] = json!("live declarations, usages and ordering retained; prepared associations keep their stated source limitations");
            (live_result, capped, Some(lanes), Some(prepared.metadata))
        } else {
            (
                prepared.result,
                false,
                Some(prepared.lanes),
                Some(prepared.metadata),
            )
        }
    } else {
        let (result, capped) = match live {
            Some(live) => live,
            None => gather_search(
                kind,
                query,
                &scope,
                context_path.as_deref(),
                &globs,
                visibility,
                sensitive,
                operation_context,
                sources.clone(),
            )?,
        };
        (result, capped, if resuming { resumed_lanes.take() } else { None }, None)
    };
    if !resuming && requested_kind == "auto" && kind == "symbol" && result.total_found == 0 {
        return fuzzy_output(
            query,
            "zero-definition symbol fallback",
            case_mode,
            &scope,
            root,
            &globs,
            visibility,
            expand,
            session,
            cache,
            bloom,
            budget,
            scope_warning,
            operation_context,
            &sources,
            args,
            None, retained, receipt,
        );
    }
    operation_context
        .check()
        .map_err(|error| error.to_string())?;
    if !resuming { session.record_search(query); }
    let exact_targets = if result.definitions == 1 {
        result
            .matches
            .iter()
            .filter(|matched| matched.is_definition && matched.exact)
            .take(1)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let lanes = if prepared_lanes.is_some() {
        prepared_lanes
    } else if resuming || expand == 0 || exact_targets.is_empty() {
        None
    } else {
        Some(crate::search::lanes::collect_with_requested_callers(
            &exact_targets,
            &result,
            bloom,
            visibility,
            &globs,
            operation_context, false,
        )?)
    };
    if (!analysis_relation || args["retainRankedRender"] == true) && kind == "symbol" && expand > 0 {
        *retained = Some(Collection::Symbol {
            result: result.clone(), candidate_capped, lanes: lanes.clone(),
        });
    }
    let lane_incomplete = lanes.as_ref().is_some_and(|bundle| !bundle.complete);
    let render_session = if args["retainRankedRender"] == true { None } else { Some(session) };
    // Case-insensitive or qualified queries can select one exact declaration
    // without matching its display spelling. Those use the ranked renderer,
    // including the capture handoff and every subsequent budget refit.
    let exact_render = result.facet_totals.definitions == 1
        && exact_targets.first().is_some_and(|matched| matched.impl_target.is_none()
            && matched.def_name.as_deref() == Some(result.query.as_str()))
        && lanes.as_ref().is_none_or(|bundle| bundle.prepared_cards.is_empty());
    let rendered = if resuming {
        if prepared_metadata.is_none() {
            return Err("ranked capture has no admitted prepared enrichment; retain the live answer".into());
        }
        let rendered = if !exact_render {
            crate::search::format_fuzzy_result_typed(&result, cache, render_session, lanes.as_ref())
        } else {
            crate::search::format_exact_ranked_card(&result, cache, render_session, lanes.as_ref())
        };
        rendered.ok_or_else(|| crate::error::TilthError::InvalidQuery {
            query: query.into(), reason: "captured ranked rendering unavailable; no discovery fallback used".into(),
        })
    } else if !analysis_relation && kind == "symbol" && result.definitions > 1 {
        match crate::search::format_fuzzy_result_typed(
            &result,
            cache,
            render_session,
            lanes.as_ref(),
        ) {
            Some(rendered) => Ok(rendered),
            None => crate::search::format_search_result_typed(
                &result,
                cache,
                render_session,
                bloom,
                expand,
                Some(budget),
            ),
        }
    } else if let Some(bundle) = lanes.as_ref() {
        crate::search::format_search_result_with_lanes(
            &result,
            cache,
            render_session,
            bloom,
            expand,
            Some(budget),
            bundle,
        )
    } else {
        crate::search::format_search_result_typed(
            &result,
            cache,
            render_session,
            bloom,
            expand,
            Some(budget),
        )
    }
    .map_err(|error| error.to_string())?;
    if !lane_incomplete {
        operation_context
            .check()
            .map_err(|error| error.to_string())?;
    }
    *receipt = rendered.receipt.clone();
    let rendering_omitted = rendered.omitted_relationship_evidence;
    if let Some(metadata) = prepared_metadata.as_mut() {
        metadata["omittedRelationshipEvidence"] = json!(rendering_omitted);
        if analysis_relation {
            metadata["pageComplete"] = json!(rendering_omitted == 0);
            if rendering_omitted > 0 {
                // Page numbers use the requested limit. Advancing after render
                // omission would skip selected edges, so offer no continuation.
                metadata["nextPage"] = Value::Null;
            }
        }
    }
    let (matches, locations, source_rows) =
        search_metadata(&result, root, kind, &rendered.source_rows);
    let source_snapshots = rendered.source_snapshots;
    let mut text = scope_warning.unwrap_or_default();
    text.push_str(&rendered.text);
    let extraction_diagnostics = prepared_metadata
        .as_ref()
        .and_then(|metadata| metadata["extractionDiagnostics"].as_array());
    let extraction_notice = extraction_diagnostics.filter(|diagnostics| !diagnostics.is_empty()).map(|diagnostics| {
        if prepared_metadata.as_ref().is_some_and(|metadata| metadata["indexedRunId"].is_string()) {
            format!("Indexed extraction diagnostics affect {} selected files; free text and positions are withheld. Relationship coverage may be partial.", diagnostics.len())
        } else {
            format!("Prepared connection coverage is partial: {} reference sites have no unique source-owner representation in the captured graph. Their exact positions remain in extraction diagnostics; no outer caller was substituted.", diagnostics.len())
        }
    });
    if analysis_relation {
        if let Some(metadata) = &prepared_metadata {
            text = format!("{}\n\n{}", prepared_relation_heading(metadata, rendering_omitted), text);
        }
    }
    if let Some(metadata) = &prepared_metadata {
        if let Some(run) = metadata["indexedRunId"].as_str() {
            let _ = write!(text, "\nPrepared indexed run {run}: best-effort relationships; selected source independently verified; not current relationship or absence proof.");
        } else {
            let _ = write!(text, "\nPrepared capture: generation {}, {} captured files; not whole-project or runtime-dispatch proof.",
                metadata["generation"], metadata["capturedFiles"]);
        }
        if let Some(omitted) = metadata["omittedTargets"]
            .as_u64()
            .filter(|count| *count > 0)
        {
            let _ = write!(text, "\n{omitted} additional exact captured identities omitted; at most five rich targets are projected.");
        }
        if let Some(count) = metadata["unassociatedTargetCount"]
            .as_u64()
            .filter(|count| *count > 0)
        {
            let _ = write!(text, "\nPrepared source association unavailable for {count} matching graph targets; no guessed source identities were attached. Live declarations and evidence remain available.");
        }
    }
    if let Some(notice) = &extraction_notice {
        let _ = write!(text, "\n{notice}");
    }
    let returned = matches.len();
    let data = json!({
        "mode": "ranked", "query": args.get("query").and_then(Value::as_str).unwrap_or(query), "scope": scope,
        "visibility": args.get("visibility").and_then(Value::as_str).unwrap_or("project"),
        "kind": kind,
        "case": case_mode,
        "matches": matches,
        "locations": locations,
        "sourceRows": source_rows,
        "totalFound": result.total_found,
        "analysis": prepared_metadata,
        "definitions": result.definitions,
        "usages": result.usages,
        "facetTotals": {
            "definitions": result.facet_totals.definitions,
            "implementations": result.facet_totals.implementations,
            "tests": result.facet_totals.tests,
            "usagesLocal": result.facet_totals.usages_local,
            "usagesCross": result.facet_totals.usages_cross,
        },
    });
    let prepared_omitted = prepared_metadata.as_ref().is_some_and(|metadata| {
        result.total_found > result.matches.len()
            || metadata["omittedTargets"]
                .as_u64()
                .is_some_and(|count| count > 0)
    });
    let mut output = if candidate_capped || lane_incomplete {
        let mut diagnostics = if candidate_capped {
            vec!["search reached its candidate cap; total is unknown".into()]
        } else {
            Vec::new()
        };
        if let Some(bundle) = lanes.as_ref() {
            diagnostics.extend(bundle.diagnostics.clone());
        }
        let reason = if candidate_capped {
            IncompleteReason::CandidateCap
        } else if operation_context
            .cancelled
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            IncompleteReason::Cancelled
        } else {
            IncompleteReason::Deadline
        };
        ToolOutput::incomplete("pi_nav_search", text, data, returned, reason, diagnostics)
    } else {
        ToolOutput::bounded(
            "pi_nav_search",
            text,
            data,
            returned,
            result.total_found,
            budget,
        )
    };
    if prepared_omitted {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
        let diagnostic = prepared_metadata
            .as_ref()
            .and_then(|metadata| {
                metadata["omittedTargets"]
                    .as_u64()
                    .filter(|count| *count > 0)
            })
            .map_or_else(
                || {
                    format!(
                        "{} search matches counted; {} result records retained",
                        result.total_found,
                        result.matches.len()
                    )
                },
                |omitted| {
                    format!("{omitted} exact captured identities omitted from prepared projection")
                },
            );
        output.structured["diagnostics"]
            .as_array_mut()
            .expect("diagnostics array")
            .push(json!(diagnostic));
    }
    if rendering_omitted > 0 {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
        output.structured["diagnostics"].as_array_mut().expect("diagnostics array")
            .push(json!(format!("{rendering_omitted} relationship evidence groups or annotations omitted during rendering")));
    }
    if let Some(notice) = extraction_notice {
        output.structured["completeness"]["complete"] = json!(false);
        if !prepared_omitted && rendering_omitted == 0 {
            output.structured["completeness"]["reason"] = json!(IncompleteReason::Error);
        }
        output.structured["diagnostics"]
            .as_array_mut()
            .expect("diagnostics array")
            .push(json!(notice));
    }
    if args["retainRankedRender"] == true {
        output.structured["data"]["_matchingSourceSpans"] = crate::search::matching_source_metadata(&output.text, &rendered.text, &rendered.matching_source);
        output.ranked_render_frame = crate::search::continuation::RenderFrame::capture(&output.text, &rendered.text,
            exact_render);
    }
    Ok(output.with_source_snapshots(source_snapshots))
}


fn merge_semantic_metadata(prepared: &mut Value, semantic: &Value) -> Result<(), String> {
    if crate::search::prepared::semantic_publication(semantic).is_none() { return Ok(()); }
    // Both identity variants are compared, so a G1/indexed mix cannot match
    // merely because the other variant's keys are absent on both sides.
    for key in ["generation", "captureDigest", "indexedRunId", "indexedStatusDigest",
        "interpretationRevision", "policyDigest", "corpusDigest"] {
        if semantic.get(key) != prepared.get(key) {
            return Err("prepared publication changed between semantic selection and connections; retain live evidence".into());
        }
    }
    prepared["semantic"] = semantic.clone();
    if semantic["indexedRunId"].is_string() { prepared["semanticStatus"] = semantic["status"].clone(); }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn fuzzy_output(
    query: &str,
    route_label: &'static str,
    case_mode: &str,
    scope: &Path,
    root: Option<&Path>,
    globs: &[String],
    visibility: crate::walk::Visibility,
    expand: usize,
    session: &Session,
    cache: &OutlineCache,
    bloom: &Arc<BloomFilterCache>,
    budget: u64,
    scope_warning: Option<String>,
    operation_context: &crate::dispatch::OperationContext,
    sources: &Arc<crate::search::OperationSources>,
    args: &Value,
    resumed: Option<Collection>,
    retained: &mut Option<Collection>,
    receipt: &mut Progress,
) -> Result<ToolOutput, String> {
    let resuming = resumed.is_some();
    // The focused route parses/validates this emphasis before collection. A
    // plain target or an omitted evidence set retains default test exclusion.
    let requested_callers = args.get("focus").and_then(|value| value.get("evidence"))
        .is_some_and(|evidence| evidence == "callers" || evidence.as_array()
            .is_some_and(|entries| entries.iter().any(|entry| entry == "callers")));
    let (mut fuzzy, mut lanes, route_label) = match resumed {
        Some(Collection::Fuzzy { search, route, lanes }) => (search, lanes, route),
        Some(_) => return Err("ranked capture collection kind changed".into()),
        None => {
            let focus = args.get("focus").map(|value| crate::search::focus::Focus::parse(value, scope, sources)).transpose()?;
            let mut fuzzy = crate::search::fuzzy::search_with_focus_and_cache(
                query,
                scope,
                globs,
                visibility,
                sources.clone(),
                operation_context,
                focus.as_ref(),
                Some(cache),
            )?;
            let zero_terms = fuzzy
                .term_counts
                .iter()
                .filter(|(_, count)| *count == 0 && !focus_targeted(fuzzy.focus.as_ref()))
                .map(|(term, _)| term.clone())
                .collect::<Vec<_>>();
            let mut seen_mentions = HashSet::new();
            let mut exact_mention_counts = HashMap::new();
            for term in zero_terms {
                let (mentions, candidate_capped) = gather_search(
                    "content",
                    &term,
                    scope,
                    None,
                    globs,
                    visibility,
                    false,
                    operation_context,
                    sources.clone(),
                )?;
                if candidate_capped {
                    fuzzy.complete = false;
                    fuzzy.diagnostics.push(format!(
                        "exact-mention fallback for {term:?} reached its candidate cap"
                    ));
                }
                for mut matched in mentions.matches {
                    if matched.is_definition || crate::types::is_test_file(&matched.path) {
                        continue;
                    }
                    let key = (matched.path.clone(), matched.line, matched.text.clone());
                    if seen_mentions.insert(key) {
                        *exact_mention_counts.entry(term.clone()).or_insert(0usize) += 1;
                        matched.exact = true;
                        fuzzy.result.matches.push(matched);
                        fuzzy.result.usages += 1;
                        fuzzy.result.total_found += 1;
                    }
                }
            }
            for (term, count) in exact_mention_counts {
                if let Some((_, status)) = fuzzy
                    .term_fallbacks
                    .iter_mut()
                    .find(|(candidate, _)| candidate == &term)
                {
                    let nearest = status
                        .strip_prefix("nearest-symbol")
                        .map(|suffix| format!(" + nearest-symbol{suffix}"))
                        .unwrap_or_default();
                    *status = format!("exact-mentions:{count}{nearest}");
                }
            }
            let lanes = {
                let targets = crate::search::fuzzy::rich_targets(&fuzzy.result)
                    .into_iter()
                    .filter(|matched| matches!(
                        crate::lang::detect_file_type(&matched.path),
                        crate::types::FileType::Code(_)
                    ))
                    .collect::<Vec<_>>();
                if expand == 0 || targets.is_empty() || (focus_targeted(fuzzy.focus.as_ref())
                    && fuzzy.focus.as_ref().is_some_and(|focus| focus["status"] != "ok")) {
                    None
                } else {
                    Some(crate::search::lanes::collect_with_requested_callers(
                        &targets,
                        &fuzzy.result,
                        bloom,
                        visibility,
                        globs,
                        operation_context,
                        requested_callers,
                    )?)
                }
            };
            (fuzzy, lanes, route_label)
        }
    };
    if resuming { operation_context.check().map_err(|error| error.to_string())?; }
    let semantic_eligible = !focus_targeted(fuzzy.focus.as_ref()) && !query.contains('|')
        && route_label == "behavior discovery" && args["kind"] != "symbol"
        && globs.is_empty() && visibility == crate::walk::Visibility::Project;
    let mut semantic_metadata: Option<Value> = None;
    if semantic_eligible && args.get("analysisDatabase").is_some() {
        match crate::search::prepared::semantic_candidates(query, args, scope, operation_context, sources.clone()) {
            Ok((candidates, metadata)) => {
                if !candidates.is_empty() {
                    crate::search::fuzzy::fuse_semantic(&mut fuzzy, candidates);
                    let targets = crate::search::fuzzy::rich_targets(&fuzzy.result).into_iter()
                        .filter(|matched| matches!(crate::lang::detect_file_type(&matched.path), crate::types::FileType::Code(_)))
                        .collect::<Vec<_>>();
                    lanes = match crate::search::lanes::collect_with_requested_callers(&targets, &fuzzy.result, bloom, visibility, globs, operation_context, requested_callers) {
                        Ok(lanes) => Some(lanes),
                        Err(reason) => { fuzzy.complete = false; fuzzy.diagnostics.push(format!("Selected connections unavailable: {reason}")); None }
                    };
                }
                if metadata["complete"] != true {
                    fuzzy.complete = false;
                    fuzzy.diagnostics.push(format!("Semantic scope coverage: {} examined graph declarations, {} unrepresented, {} missing features, {} invalid features, {} unassociated, {} stale omitted; capped={}, sourceCapped={}. Preparation coverage: {}. Unexamined candidates are not retained for continuation.",
                        metadata["examined"], metadata["unrepresented"], metadata["missingFeatures"], metadata["invalidFeatures"], metadata["unassociated"], metadata["staleCandidates"], metadata["capped"], metadata["sourceCapped"], metadata["preparation"]));
                }
                semantic_metadata = Some(metadata);
            }
            Err(reason) => { semantic_metadata = Some(json!({"status":"unavailable","reason":reason})); }
        }
    }
    // Semantic discovery owns an admitted publication even when no connection can be projected.
    let mut prepared_metadata = semantic_metadata.as_ref().and_then(crate::search::prepared::semantic_publication);
    if let Some(database) = args.get("analysisDatabase").filter(|_| {
        lanes.is_some() && globs.is_empty() && visibility == crate::walk::Visibility::Project
    }) {
        let database = database.as_str().ok_or("analysisDatabase must be a path")?;
        let revision = args
            .get("analysisRevision")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .ok_or("analysisRevision must identify the selected producer")?;
        let sensitive = case_mode == "sensitive"
            || (case_mode == "smart" && query.chars().any(char::is_uppercase));
        let connections = crate::search::prepared::load_for_live(
            query,
            sensitive,
            revision,
            args,
            scope,
            Path::new(database),
            operation_context,
            sources.clone(),
            &fuzzy.result,
        );
        match connections {
        Ok(Some(mut prepared)) => {
            if let Some(semantic) = semantic_metadata.as_ref() {
                merge_semantic_metadata(&mut prepared.metadata, semantic)?;
            }
            if let Some(lanes) = &mut lanes {
                lanes.enrich(prepared.lanes);
            }
            prepared.metadata["sourceComposition"] = json!("source-validated candidates; connections selected by captured graph identity or exact syntax association");
            prepared.metadata["connectionsStatus"] = json!("available");
            prepared.metadata["liveDefinitions"] = json!(fuzzy.result.definitions);
            prepared_metadata = Some(prepared.metadata);
        }
        Ok(None) => {},
        Err(reason) if prepared_metadata.is_some() => {
            fuzzy.complete = false;
            fuzzy.diagnostics.push(format!("Prepared connections unavailable: {reason}"));
        },
        Err(reason) => return Err(reason),
        }
    }
    if let Some(metadata) = prepared_metadata.as_ref().filter(|metadata| metadata.get("semantic").is_some()) {
        sources.validate_retained(operation_context)?;
        let database = Path::new(args["analysisDatabase"].as_str().ok_or("semantic publication has no database")?);
        crate::search::prepared::validate_continuation(args, metadata, database, operation_context, sources.clone())?;
    }
    if resuming && prepared_metadata.is_none() {
        return Err("ranked capture has no admitted prepared enrichment; retain the live answer".into());
    }
    if let Some(categories) = fuzzy.focus.as_ref().and_then(|focus| focus["evidence"].as_array()) {
        let categories = categories.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>();
        if !categories.is_empty() {
            if let Some(bundle) = &mut lanes { bundle.focus(&categories); }
        }
    }
    if let Some(bundle) = lanes.as_ref() {
        fuzzy.complete &= bundle.complete;
        fuzzy.diagnostics.extend(bundle.diagnostics.clone());
    }
    if !resuming { session.record_search(query); }
    if resuming { operation_context.check().map_err(|error| error.to_string())?; }
    let render_session = if args["retainRankedRender"] == true { None } else { Some(session) };
    let rendered = if fuzzy.result.matches.is_empty() && focus_targeted(fuzzy.focus.as_ref()) {
        crate::search::FormattedSearchResult {
            text: "No exact eligible focused declaration was selected; no nearest binding substituted.".into(),
            source_rows: Vec::new(), source_snapshots: Vec::new(), matching_source: Vec::new(), omitted_relationship_evidence: 0,
            receipt: Progress::default(),
        }
    } else if let Some(cards) = crate::search::format_fuzzy_result_typed(
        &fuzzy.result,
        cache,
        render_session,
        lanes.as_ref(),
    ) {
        cards
    } else if resuming {
        return Err("captured fuzzy rendering unavailable; no discovery fallback used".into());
    } else {
        crate::search::format_search_result_typed(
            &fuzzy.result,
            cache,
            render_session,
            bloom,
            expand.max(5),
            Some(budget),
        )
        .map_err(|error| error.to_string())?
    };
    let (matches, locations, source_rows) =
        search_metadata(&fuzzy.result, root, "fuzzy", &rendered.source_rows);
    let returned = matches.len();
    let fallback_by_term = fuzzy
        .term_fallbacks
        .iter()
        .cloned()
        .collect::<HashMap<_, _>>();
    let term_status = fuzzy
        .term_counts
        .iter()
        .map(|(term, count)| {
            let status = fallback_by_term.get(term).map_or("unknown", String::as_str);
            format!("{term}={count} [{status}]")
        })
        .collect::<Vec<_>>()
        .join(" · ");
    let mut text = scope_warning.unwrap_or_default();
    if let Some(focus) = &mut fuzzy.focus {
        let targeted = focus["target"].is_string();
        let associated = prepared_metadata.as_ref().is_some_and(|metadata| metadata["sourceAssociation"] != "unavailable");
        let categories = focus["evidence"].as_array().cloned().unwrap_or_default();
        let target_status = focus["status"].as_str().unwrap_or("unavailable").to_string();
        let mut statuses = serde_json::Map::new();
        let mut unavailable = Vec::new();
        for category in &categories {
            let name = category.as_str().unwrap_or_default();
            let state = match name {
                "documentation" => "unavailable",
                "implementations" if !associated => "unavailable",
                _ if target_status != "ok" && target_status != "connected" => "unavailable",
                _ => "bounded candidates; completeness and binding are not guaranteed",
            };
            statuses.insert(name.to_string(), json!(state));
            if state == "unavailable" { unavailable.push(name.to_string()); }
        }
        focus["prepared"] = json!(if associated { "captured source-associated evidence" } else { "unavailable; live candidates only" });
        focus["evidenceStatus"] = Value::Object(statuses);
        let original_query = args.get("query").and_then(Value::as_str).unwrap_or(query);
        if targeted {
            let _ = writeln!(text, "Question: {original_query}\nFocus: {} — {}", focus["target"].as_str().unwrap_or_default(), target_status);
        } else {
            let _ = writeln!(text, "Question: {original_query}\nFocus: connected candidates — {target_status}");
        }
        if !categories.is_empty() {
            let emphasis = categories.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
            let _ = writeln!(text, "Evidence emphasis: {emphasis}; {}", if targeted {
                "target source and relationship uncertainty retained."
            } else { "ordinary connected candidates retained; no exact owner was selected." });
            for name in &unavailable {
                let reason = if name == "documentation" {
                    "no authored reference owner is integrated; lexical similarity is not a document binding"
                } else { "no unique source target or admitted prepared facet; no relationship was inferred" };
                let _ = writeln!(text, "Requested {name} evidence unavailable: {reason}.");
            }
            if !unavailable.is_empty() {
                fuzzy.complete = false;
                for name in &unavailable { fuzzy.diagnostics.push(format!("focused {name} evidence unavailable")); }
            }
        }
    }
    if !text.is_empty() {
        text.push('\n');
    }
    let resolved = if route_label == "behavior discovery" {
        "auto→fuzzy"
    } else {
        "auto→symbol→fuzzy"
    };
    let ranking = if focus_targeted(fuzzy.focus.as_ref()) { "exact source focus; original question retained" }
        else if semantic_metadata.as_ref().is_some_and(|semantic| semantic["returned"].as_u64().is_some_and(|count| count > 0)) {
            "reciprocal-rank fusion of lexical evidence and scoped code vectors with a conditional fifth-slot safeguard for the best real lexical definition; nearest-name fallbacks receive no lexical vote; similarity is not ownership proof"
        } else { "BM25F over declarations, enclosed source and Markdown; lexical relevance, not semantic ownership" };
    if focus_targeted(fuzzy.focus.as_ref()) {
        let _ = writeln!(text, "Resolved: ranked source focus · original kind={}\nQuestion terms: {term_status}\nSelected by exact path and source qualification, not lexical rank or nearest binding.", args.get("kind").and_then(Value::as_str).unwrap_or("auto"));
    } else {
        let _ = writeln!(
            text,
            "Resolved: {resolved}\nRoute: {route_label} · normalized={}\nTerms: {term_status}\nOrdered by: {ranking}",
            fuzzy.normalized_terms.join("|")
        );
    }
    if fuzzy.diagnostics.iter().any(|diagnostic| diagnostic == LEXICAL_RICH_SLOT_NOTICE) {
        let _ = writeln!(text, "{LEXICAL_RICH_SLOT_NOTICE}");
    }
    if let Some(semantic) = &semantic_metadata {
        let _ = writeln!(text, "Semantic discovery: {}. {}", semantic["status"].as_str().unwrap_or("unavailable"),
            semantic["reason"].as_str().unwrap_or("Scoped graph candidates only; similarity is not a textual hit or ownership proof."));
        if semantic.get("examined").is_some() {
            let _ = writeln!(text, "Semantic scope coverage: examined={}, returned={}, unrepresented={}, missing={}, invalid={}, unassociated={}, capped={}. Counts describe captured graph declarations, not every live declaration; the capped tail is unknown and not retained.",
                semantic["examined"], semantic["returned"], semantic["unrepresented"], semantic["missingFeatures"], semantic["invalidFeatures"], semantic["unassociated"], semantic["capped"]);
        }
    }
    if !focus_targeted(fuzzy.focus.as_ref()) && fuzzy.nearest_fallback {
        text.push_str("Lexical fallback: no lexical-scored declarations; nearest-name candidates retained without a lexical fusion vote.\n");
    } else if fuzzy.result.matches.is_empty() && !focus_targeted(fuzzy.focus.as_ref()) {
        text.push_str("0 results in scope; no nearest real symbol within distance 2\n");
    }
    text.push('\n');
    text.push_str(&rendered.text);
    let extraction_notice = prepared_metadata.as_ref()
        .and_then(|metadata| metadata["extractionDiagnostics"].as_array())
        .filter(|diagnostics| !diagnostics.is_empty())
        .map(|diagnostics| if prepared_metadata.as_ref().is_some_and(|metadata| metadata["indexedRunId"].is_string()) {
            format!("Indexed extraction diagnostics affect {} selected files; free text and positions are withheld. Relationship coverage may be partial.", diagnostics.len())
        } else {
            format!("Prepared connection coverage is partial: {} reference sites have no unique source-owner representation in the captured graph. Their exact positions remain in extraction diagnostics; no outer caller was substituted.", diagnostics.len())
        });
    if let Some(metadata) = &prepared_metadata {
        if let Some(run) = metadata["indexedRunId"].as_str() {
            let _ = write!(text, "\nPrepared indexed run {run}: best-effort relationships; selected source independently verified; not current relationship or absence proof.");
        } else {
            let _ = write!(text, "\nPrepared capture: generation {}, {} captured files; source-associated evidence, not whole-project or runtime-dispatch proof.", metadata["generation"], metadata["capturedFiles"]);
        }
    }
    if let Some(notice) = &extraction_notice {
        let _ = write!(text, "\n{notice}");
        fuzzy.complete = false;
        fuzzy.diagnostics.push(notice.clone());
    }
    *receipt = rendered.receipt.clone();
    if (!fuzzy.result.matches.is_empty() || args["captureRanked"] == true) && expand > 0 {
        *retained = Some(Collection::Fuzzy { search: fuzzy.clone(), route: route_label, lanes: lanes.clone() });
    }
    let mut data = json!({
        "mode": "ranked", "query": args.get("query").and_then(Value::as_str).unwrap_or(query), "scope": scope,
        "visibility": args.get("visibility").and_then(Value::as_str).unwrap_or("project"),
        "focus": fuzzy.focus,
        "kind": "fuzzy",
        "case": case_mode,
        "matches": matches,
        "locations": locations,
        "sourceRows": source_rows,
        "totalFound": fuzzy.result.total_found,
        "definitions": fuzzy.result.definitions,
        "usages": fuzzy.result.usages,
        "fuzzy": {
            "normalizedTerms": fuzzy.normalized_terms,
            "termCounts": fuzzy.term_counts,
            "termFallbacks": fuzzy.term_fallbacks,
            "nearestFallback": fuzzy.nearest_fallback,
            "ranking": ranking,
            "semanticTier": semantic_metadata,
        },
    });
    if let Some(metadata) = prepared_metadata {
        data["analysis"] = metadata;
    }
    let mut output = if fuzzy.complete {
        ToolOutput::bounded(
            "pi_nav_search",
            text,
            data,
            returned,
            fuzzy.result.total_found,
            budget,
        )
    } else {
        ToolOutput::incomplete(
            "pi_nav_search",
            text,
            data,
            returned,
            if fuzzy
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.contains("candidate cap"))
            {
                IncompleteReason::CandidateCap
            } else if operation_context
                .cancelled
                .load(std::sync::atomic::Ordering::Relaxed)
            {
                IncompleteReason::Cancelled
            } else if operation_context.check().is_err() {
                IncompleteReason::Deadline
            } else {
                IncompleteReason::Error
            },
            fuzzy.diagnostics,
        )
    };
    if rendered.omitted_relationship_evidence > 0 {
        output.structured["completeness"]["complete"] = json!(false);
        output.structured["completeness"]["reason"] = json!(IncompleteReason::Budget);
        output.structured["diagnostics"]
            .as_array_mut()
            .expect("diagnostics array")
            .push(json!(format!(
                "{} relationship evidence groups or annotations omitted during rendering",
                rendered.omitted_relationship_evidence
            )));
    }
    if args["retainRankedRender"] == true {
        output.structured["data"]["_matchingSourceSpans"] = crate::search::matching_source_metadata(&output.text, &rendered.text, &rendered.matching_source);
    }
    if args["retainRankedRender"] == true {
        output.ranked_render_frame = crate::search::continuation::RenderFrame::capture(&output.text, &rendered.text, false);
    }
    Ok(output.with_source_snapshots(rendered.source_snapshots))
}

#[allow(clippy::too_many_arguments)]
fn callers_output(
    query: &str,
    case_mode: &str,
    sensitive: bool,
    scope: &Path,
    root: Option<&Path>,
    globs: &[String],
    visibility: crate::walk::Visibility,
    expand: usize,
    context: Option<&Path>,
    session: &Session,
    bloom: &Arc<BloomFilterCache>,
    budget: u64,
    operation_context: &crate::dispatch::OperationContext,
) -> Result<ToolOutput, String> {
    let mut seen = HashSet::new();
    let ordered: Vec<String> = query
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty() && seen.insert((*value).to_string()))
        .map(str::to_string)
        .collect();
    if ordered.is_empty() {
        return Err("missing required parameter: query".into());
    }
    if ordered.len() > 5 {
        return Err(format!(
            "multi-target callers search limited to 5 queries (got {})",
            ordered.len()
        ));
    }
    let mut targets = HashSet::new();
    let mut requested_for_variant = HashMap::new();
    let sources = Arc::new(crate::search::OperationSources::default());
    for requested in &ordered {
        session.record_search(requested);
        let variants = if sensitive {
            vec![requested.clone()]
        } else {
            let discovered = discover_variants(requested, scope, operation_context, &sources)?;
            if discovered.is_empty() {
                vec![requested.clone()]
            } else {
                discovered
            }
        };
        for variant in variants {
            requested_for_variant.insert(variant.clone(), requested.clone());
            targets.insert(variant);
        }
    }
    let options = crate::walk::WalkOptions {
        visibility,
        policy_root: None,
        min_depth: 1,
        max_depth: None,
        patterns: globs.to_vec(),
        deadline: operation_context.deadline,
        cancelled: Some(operation_context.cancelled.clone()),
        candidate_cap: None,
    };
    let batch_quit = crate::search::callers::BATCH_EARLY_QUIT.saturating_mul(targets.len().max(1));
    let batch = crate::search::callers::find_callers_batch_with_options(
        &targets, scope, bloom, &options, batch_quit,
    )
    .map_err(|error| error.to_string())?;
    // Alias-aware current callers: import aliases, chained named re-exports,
    // and tsconfig `baseUrl`/`paths` carriers. Binding fires only for a
    // project-wide unfiltered scope — with a glob or non-project visibility an
    // alias carrier outside the requested filter would surface as if it had
    // passed — and only when the exact query resolves to exactly one current
    // implementation owner; two real owners stay lexical-only.
    let mut alias_rows: Vec<(String, crate::search::callers::CallerMatch)> = Vec::new();
    if globs.is_empty() && visibility == crate::walk::Visibility::Project {
        for requested in &ordered {
            let Some((def_path, def_name)) =
                crate::search::symbol::single_definition_owner(requested, scope)
                    .map_err(|error| error.to_string())?
            else {
                continue;
            };
            for (_, ac) in crate::search::bindings::find_alias_callers_batch(
                &def_path,
                std::slice::from_ref(&def_name),
                scope,
            ) {
                alias_rows.push((
                    requested.clone(),
                    crate::search::callers::CallerMatch::from(ac),
                ));
            }
        }
    }
    let merged = crate::search::callers::merge_caller_rows(batch.matches, alias_rows);
    let raw_total = merged.len();
    let remapped = merged
        .into_iter()
        .map(|(variant, caller)| {
            (
                requested_for_variant
                    .get(&variant)
                    .cloned()
                    .unwrap_or(variant),
                caller,
            )
        })
        .collect();
    let rendered = crate::search::callers::render_callers_batch(
        &ordered,
        remapped,
        scope,
        bloom,
        expand,
        context,
        None,
        Some(&options),
        10,
        batch_quit,
    );
    let text = apply_budget(&rendered.text, Some(budget));
    let mut matches = Vec::new();
    let mut locations = Vec::new();
    let source_rows: Vec<SourceRow> = Vec::new();
    for (symbol, caller) in rendered.displayed {
        matches.push(OutputSearchMatch {
            location: location(&caller.path, caller.line, caller.line, root, Some("caller")),
            role: "caller",
            symbol: Some(symbol),
            source_identity: None,
            exact: sensitive,
        });
        locations.push(location(
            &caller.path,
            caller.line,
            caller.line,
            root,
            Some("caller"),
        ));
    }
    let returned = matches.len();
    let data = json!({ "kind": "callers", "case": case_mode, "matches": matches, "locations": locations, "sourceRows": source_rows });
    if batch.complete {
        Ok(ToolOutput::bounded(
            "pi_nav_search",
            text,
            data,
            returned,
            raw_total,
            budget,
        ))
    } else {
        let reason = match batch.reason {
            Some(crate::walk::StopReason::Deadline) => IncompleteReason::Deadline,
            Some(crate::walk::StopReason::Cancelled) => IncompleteReason::Cancelled,
            Some(crate::walk::StopReason::CandidateCap) => IncompleteReason::CandidateCap,
            _ => IncompleteReason::Error,
        };
        Ok(ToolOutput::incomplete(
            "pi_nav_search",
            text,
            data,
            returned,
            reason,
            batch.diagnostics,
        ))
    }
}

fn resolve_kind<'a>(requested: &'a str, query: &'a str) -> Result<(&'a str, &'a str), String> {
    if requested == "auto" {
        if query.starts_with('/') && query.ends_with('/') && query.len() > 2 {
            return Ok(("regex", &query[1..query.len() - 1]));
        }
        // In a prose question, punctuation is language rather than implicit regex.
        // Explicit kinds and slash-wrapped regex keep their existing precedence.
        if query.trim_end().ends_with('?') && query.split_whitespace().count() >= 3
            && query.split_whitespace().next().is_some_and(|word| matches!(
                word.to_ascii_lowercase().as_str(),
                "how" | "what" | "where" | "when" | "why" | "which" | "who"
                    | "does" | "do" | "is" | "are" | "can" | "could" | "should" | "will"
            )) {
            return Ok(("fuzzy", query));
        }
        let identifier = |term: &str| {
            term.chars()
                .next()
                .is_some_and(|value| value == '_' || value.is_alphabetic())
                && term
                    .chars()
                    .all(|value| value == '_' || value.is_alphanumeric())
        };
        let pipe_terms: Vec<_> = query.split('|').collect();
        if pipe_terms.len() > 1
            && pipe_terms
                .iter()
                .all(|term| !term.is_empty() && identifier(term))
        {
            return Ok(("fuzzy", query));
        }
        if strong_regex_intent(query) {
            grep_regex::RegexMatcher::new(query)
                .map_err(|error| format!("invalid regex {query:?}: {error}"))?;
            return Ok(("regex", query));
        }
        if identifier(query) {
            return if matches!(
                crate::classify::classify(query, Path::new("")),
                crate::types::QueryType::Symbol(_)
            ) {
                Ok(("symbol", query))
            } else {
                Ok(("fuzzy", query))
            };
        }
        if query.split_whitespace().count() > 1 && query.split_whitespace().all(identifier) {
            return Ok(("fuzzy", query));
        }
        return Ok(("content", query));
    }
    matches!(requested, "symbol" | "content" | "regex" | "callers")
        .then_some((requested, query))
        .ok_or_else(|| {
            format!("unknown search kind: {requested}. Use: auto, symbol, content, regex, callers")
        })
}

fn strong_regex_intent(pattern: &str) -> bool {
    let mut escaped = false;
    let mut class_depth = 0usize;
    let mut strong = pattern.starts_with('^')
        || pattern.ends_with('$')
        || pattern.contains(".*")
        || pattern.contains(".+");
    for character in pattern.chars() {
        if escaped {
            strong = true;
            escaped = false;
            continue;
        }
        match character {
            '\\' => escaped = true,
            '[' => {
                class_depth += 1;
                strong = true;
            }
            ']' => class_depth = class_depth.saturating_sub(1),
            '(' => strong = true,
            '|' if class_depth == 0 => strong = true,
            '*' | '+' | '?' if class_depth == 0 => strong = true,
            _ => {}
        }
    }
    strong
}
fn parse_globs(value: Option<&Value>) -> Result<Vec<String>, String> {
    let values = match value {
        None => Vec::new(),
        Some(Value::String(value)) => vec![value.clone()],
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .ok_or("glob must contain strings")
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err("glob must be a string or array of strings".into()),
    };
    if values.len() > 20 {
        return Err(format!(
            "glob limited to 20 patterns (got {})",
            values.len()
        ));
    }
    if values
        .iter()
        .any(|pattern| pattern.is_empty() || pattern == "!")
    {
        return Err("glob patterns and exclusions must not be empty".into());
    }
    for pattern in &values {
        crate::walk::compile_glob(pattern.strip_prefix('!').unwrap_or(pattern))
            .map_err(|error| format!("invalid glob {pattern:?}: {error}"))?;
    }
    Ok(values)
}

#[allow(clippy::too_many_arguments)]
fn gather_search(
    kind: &str,
    query: &str,
    scope: &Path,
    context: Option<&Path>,
    globs: &[String],
    visibility: crate::walk::Visibility,
    sensitive: bool,
    operation_context: &crate::dispatch::OperationContext,
    sources: Arc<crate::search::OperationSources>,
) -> Result<(SearchResult, bool), String> {
    let scopes: Vec<PathBuf> = if scope.is_file() || visibility == crate::walk::Visibility::Project
    {
        vec![scope.to_path_buf()]
    } else {
        crate::walk::walk(
            scope,
            &crate::walk::WalkOptions {
                visibility,
                policy_root: None,
                min_depth: 0,
                max_depth: None,
                patterns: Vec::new(),
                deadline: operation_context.deadline,
                cancelled: Some(operation_context.cancelled.clone()),
                candidate_cap: None,
            },
        )?
        .entries
        .into_iter()
        .filter(|entry| {
            entry.kind == crate::walk::EntryKind::File && glob_allows(&entry.path, globs)
        })
        .map(|entry| scope.join(entry.path))
        .collect()
    };
    let include_globs: Vec<Option<&str>> = if visibility == crate::walk::Visibility::Project {
        let values: Vec<_> = globs
            .iter()
            .filter(|value| !value.starts_with('!'))
            .map(String::as_str)
            .map(Some)
            .collect();
        if values.is_empty() {
            vec![None]
        } else {
            values
        }
    } else {
        vec![None]
    };
    let filtered_mode = visibility != crate::walk::Visibility::Project
        || !sensitive
        || globs.len() > 1
        || globs.iter().any(|value| value.starts_with('!'));
    let mut results = Vec::new();
    for candidate_scope in scopes {
        operation_context
            .check()
            .map_err(|error| error.to_string())?;
        for glob in &include_globs {
            if kind == "symbol" && !sensitive {
                let variants =
                    discover_variants(query, &candidate_scope, operation_context, &sources)?;
                for variant in if variants.is_empty() {
                    vec![query.to_string()]
                } else {
                    variants
                } {
                    results.push(
                        crate::search::symbol::search_with_sources(
                            &variant,
                            &candidate_scope,
                            context,
                            *glob,
                            filtered_mode,
                            sources.clone(),
                            Some(operation_context),
                        )
                        .map_err(|error| error.to_string())?,
                    );
                }
                continue;
            }
            let result = match kind {
                "symbol" => crate::search::symbol::search_with_sources(
                    query,
                    &candidate_scope,
                    context,
                    *glob,
                    filtered_mode,
                    sources.clone(),
                    Some(operation_context),
                ),
                "content" => {
                    let pattern = if sensitive {
                        regex_syntax::escape(query)
                    } else {
                        format!("(?i:{})", regex_syntax::escape(query))
                    };
                    crate::search::content::search_with_sources(
                        &pattern,
                        &candidate_scope,
                        true,
                        context,
                        *glob,
                        filtered_mode,
                        sources.clone(),
                        Some(operation_context),
                    )
                }
                "regex" => {
                    let pattern = if sensitive {
                        query.to_string()
                    } else {
                        format!("(?i:{query})")
                    };
                    crate::search::content::search_with_sources(
                        &pattern,
                        &candidate_scope,
                        true,
                        context,
                        *glob,
                        filtered_mode,
                        sources.clone(),
                        Some(operation_context),
                    )
                }
                _ => unreachable!("validated search kind"),
            }
            .map_err(|error| error.to_string())?;
            results.push(result);
        }
    }
    let candidate_cap = if filtered_mode { 300 } else { 30 };
    let candidate_capped = results
        .iter()
        .any(|result| result.total_found >= candidate_cap);
    Ok((
        merge_results(
            results,
            query,
            scope,
            context,
            globs,
            filtered_mode,
            sources,
        ),
        candidate_capped,
    ))
}

fn merge_results(
    results: Vec<SearchResult>,
    query: &str,
    scope: &Path,
    context: Option<&Path>,
    globs: &[String],
    filtered_mode: bool,
    sources: Arc<crate::search::OperationSources>,
) -> SearchResult {
    let mut matches = Vec::new();
    let mut total_found = 0usize;
    let mut definitions = 0usize;
    let mut usages = 0usize;
    let mut facets = FacetTotals::default();
    for result in results {
        total_found = total_found.saturating_add(result.total_found);
        definitions = definitions.saturating_add(result.definitions);
        usages = usages.saturating_add(result.usages);
        facets.definitions += result.facet_totals.definitions;
        facets.implementations += result.facet_totals.implementations;
        facets.tests += result.facet_totals.tests;
        facets.usages_local += result.facet_totals.usages_local;
        facets.usages_cross += result.facet_totals.usages_cross;
        matches.extend(result.matches.into_iter().filter(|item| {
            glob_allows(item.path.strip_prefix(scope).unwrap_or(&item.path), globs)
        }));
    }
    matches.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.line.cmp(&right.line))
            .then(left.is_definition.cmp(&right.is_definition))
            .then_with(|| {
                left.declaration
                    .as_ref()
                    .map(|d| d.key())
                    .cmp(&right.declaration.as_ref().map(|d| d.key()))
            })
    });
    matches.dedup_by(|left, right| {
        left.path == right.path
            && left.line == right.line
            && left.is_definition == right.is_definition
            && left.def_name == right.def_name
            && left.declaration.as_ref().map(|d| d.key())
                == right.declaration.as_ref().map(|d| d.key())
    });
    if filtered_mode {
        total_found = matches.len();
        definitions = matches.iter().filter(|item| item.is_definition).count();
        usages = total_found.saturating_sub(definitions);
        // Filtering/case folding changes the candidate set, not whether its
        // declarations deserve the same ranked card as case-sensitive lookup.
        let grouped = crate::search::facets::facet_matches(matches.clone(), scope);
        facets = FacetTotals {
            definitions: grouped.definitions.len(),
            implementations: grouped.implementations.len(),
            tests: grouped.tests.len(),
            usages_local: grouped.usages_local.len(),
            usages_cross: grouped.usages_cross.len(),
        };
    }
    crate::search::rank::sort(&mut matches, query, scope, context);
    matches.truncate(10);
    SearchResult {
        query: query.to_string(),
        scope: scope.to_path_buf(),
        matches,
        sources,
        total_found,
        definitions,
        usages,
        facet_totals: facets,
    }
}

fn discover_variants(
    query: &str,
    scope: &Path,
    context: &crate::dispatch::OperationContext,
    sources: &Arc<crate::search::OperationSources>,
) -> Result<Vec<String>, String> {
    let walked = sources.scoped_files(
        scope,
        &crate::walk::WalkOptions {
            visibility: crate::walk::Visibility::Project,
            policy_root: None,
            min_depth: 0,
            max_depth: None,
            patterns: Vec::new(),
            deadline: context.deadline,
            cancelled: Some(context.cancelled.clone()),
            candidate_cap: None,
        },
    )?;
    let folded_query: String = query.chars().flat_map(char::to_lowercase).collect();
    let mut variants = HashSet::new();
    for path in walked.paths {
        context.check().map_err(|error| error.to_string())?;
        let Ok(content) = sources.read_text(&path) else {
            continue;
        };
        for token in content.split(|value: char| !(value == '_' || value.is_alphanumeric())) {
            let folded: String = token.chars().flat_map(char::to_lowercase).collect();
            if folded == folded_query {
                variants.insert(token.to_string());
            }
        }
        if variants.len() >= 20 {
            break;
        }
    }
    let mut values: Vec<_> = variants.into_iter().collect();
    values.sort();
    Ok(values)
}

fn search_metadata(
    result: &SearchResult,
    root: Option<&Path>,
    kind: &str,
    rendered_rows: &[crate::search::RenderedSourceRow],
) -> (Vec<OutputSearchMatch>, Vec<Location>, Vec<SourceRow>) {
    let mut matches = Vec::new();
    let mut locations = Vec::new();
    let rich = if kind == "fuzzy" { crate::search::fuzzy::rich_targets(result) } else { Vec::new() };
    for (index, item) in result.matches.iter().enumerate() {
        // Bound locators, not source collection or rich target selection. Keep
        // promoted parents beyond this window and all existing usage carriers.
        if kind == "fuzzy" && item.is_definition && index >= crate::search::fuzzy::COMPACT_CANDIDATE_LIMIT
            && !rich.iter().any(|target| std::ptr::eq(*target, item)) { continue; }
        let start = item.def_range.map_or(item.line, |range| range.0);
        let end = item.def_range.map_or(item.line, |range| range.1);
        let role = if matches!(kind, "content" | "regex") {
            "content"
        } else if item.is_definition {
            "definition"
        } else {
            "usage"
        };
        matches.push(OutputSearchMatch {
            location: location(&item.path, start, end, root, Some(role)),
            role,
            symbol: item.def_name.clone(),
            exact: item.exact,
            source_identity: item.declaration.as_ref().map(|declaration| {
                let (start_byte, end_byte, syntax_kind) = declaration.key();
                crate::output::SourceIdentity {
                    start_byte,
                    end_byte,
                    syntax_kind: syntax_kind.to_string(),
                }
            }),
        });
        locations.push(location(&item.path, start, end, root, Some(role)));
    }
    let rows = rendered_rows
        .iter()
        .map(|row| SourceRow {
            path: relative(&row.path, root),
            line: row.line,
            text: row.text.clone(),
            visibility: "visible_complete",
            transformation: "verbatim",
        })
        .collect();
    (matches, locations, rows)
}

fn glob_allows(path: &Path, globs: &[String]) -> bool {
    let normalized = path.to_string_lossy().replace('\\', "/");
    let includes: Vec<_> = globs
        .iter()
        .filter(|value| !value.starts_with('!'))
        .collect();
    let include =
        includes.is_empty() || includes.iter().any(|value| glob_match(value, &normalized));
    include
        && !globs
            .iter()
            .filter_map(|value| value.strip_prefix('!'))
            .any(|value| glob_match(value, &normalized))
}

fn glob_match(pattern: &str, path: &str) -> bool {
    let Ok(glob) = crate::walk::compile_glob(pattern) else {
        return false;
    };
    let matcher = glob.compile_matcher();
    let normalized = pattern.replace('\\', "/");
    let trimmed = normalized.strip_prefix("./").unwrap_or(&normalized);
    if trimmed.contains('/') {
        matcher.is_match(path)
    } else {
        path.rsplit('/')
            .next()
            .is_some_and(|name| matcher.is_match(name))
    }
}

fn location(
    path: &Path,
    start: u32,
    end: u32,
    root: Option<&Path>,
    role: Option<&str>,
) -> Location {
    Location {
        path: relative(path, root),
        start,
        end,
        label: None,
        role: role.map(str::to_string),
    }
}

fn relative(path: &Path, root: Option<&Path>) -> String {
    let canonical_root = root.and_then(|root| root.canonicalize().ok());
    let canonical_path = path.canonicalize().ok();
    canonical_root
        .as_deref()
        .and_then(|root| {
            canonical_path
                .as_deref()
                .unwrap_or(path)
                .strip_prefix(root)
                .ok()
        })
        .unwrap_or_else(|| canonical_path.as_deref().unwrap_or(path))
        .to_string_lossy()
        .replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::OutlineCache;
    use crate::index::bloom::BloomFilterCache;
    use crate::session::Session;

    #[test]
    fn matches_render_dispatch_rejects_mixed_and_invalid_private_requests() {
        let directory = tempfile::tempdir().unwrap();
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = Arc::new(BloomFilterCache::new());
        let cases = [
            (json!({"output":"matches", "retainMatchesRender":"true"}), "must be a boolean"),
            (json!({"output":"matches", "matchesRenderBytes":1000}), "requires renderMatches"),
            (json!({"output":"matches", "retainMatchesRender":true, "matchesRenderBytes":16000}), "requires renderMatches"),
            (json!({"cursor":"grep-public", "retainMatchesRender":true, "matchesRenderBytes":16000}), "requires renderMatches"),
            (json!({"retainMatchesRender":true, "query":"Wanted"}), "requires output matches"),
            (json!({"retainMatchesRender":true, "cursor":"grep-ranked-private"}), "cannot resume a ranked cursor"),
            (json!({"renderMatches":""}), "original-progress handle"),
            (json!({"renderMatches":12}), "original-progress handle"),
            (json!({"renderMatches":"origin", "cursor":"public"}), "accepts only"),
            (json!({"renderMatches":"origin", "contextLines":0}), "accepts only"),
            (json!({"renderMatches":"origin", "pattern":"rescan"}), "accepts only"),
            (json!({"renderMatches":"origin", "analysisProjection":{}}), "cannot carry ranked"),
            (json!({"renderMatches":"origin", "corpusAdmission":{}}), "cannot carry ranked"),
            (json!({"renderMatches":"origin", "retainRankedRender":true}), "cannot carry ranked"),
            (json!({"renderMatches":"origin", "matchesRenderBytes":0}), "integer from 1 through 16000"),
            (json!({"renderMatches":"origin", "matchesRenderBytes":16001}), "integer from 1 through 16000"),
            (json!({"renderMatches":"origin", "matchesRenderBytes":1.5}), "integer from 1 through 16000"),
        ];
        for (mut args, expected) in cases {
            args["root"] = json!(directory.path());
            let error = tool_search(&args, &cache, &session, &bloom).unwrap_err();
            assert!(error.contains(expected), "{args}: {error}");
        }
    }

    #[test]
    fn matches_render_dispatch_preserves_initial_audit_route() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("one.txt"), "needle\n").unwrap();
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = Arc::new(BloomFilterCache::new());
        let output = tool_search(&json!({"root":directory.path(), "output":"matches",
            "pattern":"needle", "paths":["one.txt"], "retainMatchesRender":true}),
            &cache, &session, &bloom).unwrap();
        assert!(output.contains("needle"));
        assert!(!output.contains("matchesRenderCursor"));
    }

    #[test]
    fn semantic_composition_requires_same_identity_variant_run_status_policy_and_corpus() {
        let indexed = json!({"indexedRunId":"11111111-1111-4111-8111-111111111111",
            "indexedStatusDigest":"status", "policyDigest":"policy", "corpusDigest":"corpus",
            "interpretationRevision":"codeweave-pi.maintenance.1", "status":"partial"});
        let mut prepared = indexed.clone();
        prepared["semanticStatus"] = json!("unavailable");
        merge_semantic_metadata(&mut prepared, &indexed).unwrap();
        assert_eq!(prepared["semantic"], indexed);
        assert_eq!(prepared["semanticStatus"], "partial");
        for key in ["indexedRunId", "indexedStatusDigest", "policyDigest", "corpusDigest", "interpretationRevision"] {
            let mut changed = indexed.clone(); changed[key] = json!("changed");
            assert!(merge_semantic_metadata(&mut changed, &indexed).is_err(), "{key}");
            let mut absent = indexed.clone(); absent.as_object_mut().unwrap().remove(key);
            assert!(merge_semantic_metadata(&mut absent, &indexed).is_err(), "missing {key}");
        }
        let g1 = json!({"generation":1,"captureDigest":"capture","policyDigest":"policy","interpretationRevision":"g1"});
        assert!(merge_semantic_metadata(&mut indexed.clone(), &g1).is_err());
        assert!(merge_semantic_metadata(&mut g1.clone(), &indexed).is_err());
        let mut same = g1.clone();
        merge_semantic_metadata(&mut same, &g1).unwrap();
        assert_eq!(same["semantic"], g1);
        let mut changed = g1.clone(); changed["policyDigest"] = json!("changed");
        assert!(merge_semantic_metadata(&mut changed, &g1).is_err());
    }

    /// Regression: `kind=callers` with a comma query must search each target
    /// separately, not for a literal symbol named "alpha,beta". Before the
    /// comma-split arm this returned an empty no-callers message.
    #[test]
    fn callers_comma_query_finds_both_targets() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("lib.rs"),
            "fn alpha() {}\n\
             fn beta() {}\n\
             fn uses_alpha() { alpha(); }\n\
             fn uses_beta() { beta(); }\n",
        )
        .unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = std::sync::Arc::new(BloomFilterCache::new());
        let args = serde_json::json!({
            "query": "alpha,beta",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });

        let out = tool_search(&args, &cache, &session, &bloom).unwrap();

        // Both targets must be reported with a real call site, not a single
        // literal "alpha,beta" lookup that finds nothing. Header uses the
        // unified single-target shape: `# Callers of "<target>" in <scope>`.
        assert!(
            out.contains("Callers of \"alpha\""),
            "missing alpha section: {out}"
        );
        assert!(
            out.contains("Callers of \"beta\""),
            "missing beta section: {out}"
        );
        assert!(
            out.contains("uses_alpha"),
            "alpha call site not found: {out}"
        );
        assert!(out.contains("uses_beta"), "beta call site not found: {out}");
        // The literal combined string must never be searched as one symbol.
        assert!(
            !out.contains("\"alpha,beta\""),
            "comma query was treated as a literal symbol: {out}"
        );
    }

    /// Regression for the duplicate-target render bug: query "alpha,alpha"
    /// must still report alpha's call site once, not render an empty
    /// no-callers section on the second occurrence after the first consumed
    /// the matched bucket.
    #[test]
    fn callers_duplicate_target_does_not_render_empty_section() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("lib.rs"),
            "fn alpha() {}\n\
             fn uses_alpha() { alpha(); }\n",
        )
        .unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = std::sync::Arc::new(BloomFilterCache::new());
        let args = serde_json::json!({
            "query": "alpha,alpha",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });

        let out = tool_search(&args, &cache, &session, &bloom).unwrap();

        assert!(
            out.contains("uses_alpha"),
            "alpha call site not found: {out}"
        );
        // The duplicate must collapse to a single section: no no-callers
        // message should appear — that is what the second occurrence rendered
        // before the dedupe consumed the bucket on the first pass.
        assert!(
            !out.contains("no call sites") && !out.contains("no direct call sites"),
            "duplicate target rendered a false no-callers section: {out}"
        );
    }

    /// Multi-target search must retain the same bounded second-hop candidate
    /// evidence as the single-target path, without claiming proven change impact.
    /// `alpha` is called by exactly `IMPACT_FANOUT_THRESHOLD`-or-fewer unique
    /// functions (one: `uses_alpha`), which are themselves called by
    /// `hop2_alpha` — so the 2-target search "alpha,beta" must show a 2nd-hop
    /// section for the alpha bucket, same as a lone `callers("alpha")` would.
    #[test]
    fn callers_multi_target_includes_second_hop_impact_per_bucket() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("lib.rs"),
            "fn alpha() {}\n\
             fn beta() {}\n\
             fn uses_alpha() { alpha(); }\n\
             fn hop2_alpha() { uses_alpha(); }\n\
             fn uses_beta() { beta(); }\n",
        )
        .unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = std::sync::Arc::new(BloomFilterCache::new());

        // Single-target baseline: what callers("alpha") alone produces.
        let single_args = serde_json::json!({
            "query": "alpha",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });
        let single_out = tool_search(&single_args, &cache, &session, &bloom).unwrap();
        assert!(
            single_out.contains("caller candidates (2nd hop; name-only)"),
            "single-target baseline should show second-hop candidates: {single_out}"
        );
        assert!(single_out.contains("hop2_alpha"));

        // Multi-target: "alpha,beta" must not omit what a lone "alpha" search
        // would show for the alpha bucket.
        let multi_args = serde_json::json!({
            "query": "alpha,beta",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });
        let multi_out = tool_search(&multi_args, &cache, &session, &bloom).unwrap();
        assert!(
            multi_out.contains("caller candidates (2nd hop; name-only)"),
            "multi-target alpha bucket dropped the second-hop candidates: {multi_out}"
        );
        assert!(
            multi_out.contains("hop2_alpha"),
            "multi-target alpha bucket missing the hop-2 caller: {multi_out}"
        );
    }

    /// MED finding from PR review: single- and multi-target output must use
    /// the same header shape for the same target — the review found multi
    /// diverging into a `## callers of "foo"` / `### path:line` style while
    /// single used `# Callers of "foo" in <scope> — N call site(s)` /
    /// `## path:line`. A caller diffing single vs. one bucket of multi should
    /// see the identical shape (same target, same scope, same one hit).
    #[test]
    fn callers_multi_target_header_matches_single_target_shape() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("lib.rs"),
            "fn alpha() {}\n\
             fn beta() {}\n\
             fn uses_alpha() { alpha(); }\n\
             fn uses_beta() { beta(); }\n",
        )
        .unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = std::sync::Arc::new(BloomFilterCache::new());

        let single_args = serde_json::json!({
            "query": "alpha",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });
        let single_out = tool_search(&single_args, &cache, &session, &bloom).unwrap();

        let multi_args = serde_json::json!({
            "query": "alpha,beta",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });
        let multi_out = tool_search(&multi_args, &cache, &session, &bloom).unwrap();

        // Top-level bucket header: same "# Callers of ... — N call site(s)" shape.
        assert!(
            single_out.contains("# Callers of \"alpha\""),
            "single-target header shape missing: {single_out}"
        );
        assert!(
            multi_out.contains("# Callers of \"alpha\""),
            "multi-target alpha bucket must render the single-target header shape, \
             not a divergent '## callers of' shape: {multi_out}"
        );
        assert!(
            single_out.contains("1 call site"),
            "single-target count phrase missing: {single_out}"
        );
        assert!(
            multi_out.contains("1 call site"),
            "multi-target alpha bucket must render the same count phrase: {multi_out}"
        );

        // Call-site sub-header: same "## path:line [caller: name]" shape,
        // not multi's divergent "### path:line [caller: name]".
        assert!(
            single_out.contains("[caller: uses_alpha]"),
            "single-target caller label missing: {single_out}"
        );
        assert!(
            multi_out.contains("[caller: uses_alpha]"),
            "multi-target alpha bucket must render the same caller label: {multi_out}"
        );
        assert!(
            !multi_out.contains("### lib.rs"),
            "multi-target must use single-target's '##' sub-header level, not '###': {multi_out}"
        );
    }

    /// MED finding from PR review: `BATCH_EARLY_QUIT` (50 raw matches) is a
    /// walk-wide budget shared by every target in a batch search. The walker
    /// (`find_callers_batch`) checks this budget once per **file** visited
    /// (an `AtomicUsize` compared before each file read — see
    /// `src/search/callers.rs`'s `found_count.load(..) >= early_quit_threshold`
    /// gate), so it only starves later files, not later matches within one
    /// already-open file. To reproduce real starvation this test spreads 60
    /// `alpha` call sites across 60 separate files (one call site per file:
    /// `a_00.rs`..`a_59.rs`) — comfortably above the un-scaled 50-match
    /// walk-wide budget — and puts `beta`'s lone call site in a file that
    /// sorts after all of them (`z_beta.rs`). With an unscaled budget the
    /// walk can quit after visiting ~50 of the `a_*.rs` files, before
    /// `z_beta.rs` is ever read, starving beta entirely. Scaling the budget
    /// by target count (2x for 2 targets = 100) gives the walk enough
    /// headroom to reach `z_beta.rs`.
    #[test]
    fn callers_multi_target_later_target_not_starved_by_hit_rich_earlier_target() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("defs.rs"), "fn alpha() {}\nfn beta() {}\n").unwrap();
        for i in 0..60 {
            std::fs::write(
                tmp.path().join(format!("a_{i:02}.rs")),
                format!("fn uses_alpha_{i}() {{ alpha(); }}\n"),
            )
            .unwrap();
        }
        // Sorts after every "a_*.rs" file — only reached if the walk's
        // early-quit budget has enough headroom to visit all 61 prior files.
        std::fs::write(tmp.path().join("z_beta.rs"), "fn uses_beta() { beta(); }\n").unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = std::sync::Arc::new(BloomFilterCache::new());
        let args = serde_json::json!({
            "query": "alpha,beta",
            "kind": "callers",
            "scope": tmp.path().to_str().unwrap(),
        });

        let out = tool_search(&args, &cache, &session, &bloom).unwrap();

        assert!(
            out.contains("uses_beta"),
            "beta call site starved by alpha's hit-rich budget consumption \
             (early-quit budget was not scaled by target count): {out}"
        );
    }

    /// WHY: the require-root discipline fires ONLY when a caller EXPLICITLY
    /// passes a relative scope/path without an absolute root. A bare
    /// `pi_nav_search(query)` call with no scope is the default flow of every
    /// session and must keep working exactly as it does on main — refusing
    /// here would break every session's default search. This inverts the PR's
    /// original (too strict) assertion.
    ///
    /// Asserts only `is_ok()`, not the response body: the body is real search
    /// output over whatever tree the test runs in (including this very source
    /// file), so substring-matching it is not a reliable way to detect a
    /// require-root refusal. `resolve_scope`'s own unit tests in
    /// `mcp::tools::tests` already pin the exact refusal-vs-default-cwd
    /// behavior directly; this test only pins that `tool_search` propagates
    /// success through to its caller instead of swallowing it into an error.
    #[test]
    fn no_scope_no_root_defaults_to_cwd() {
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = Arc::new(BloomFilterCache::new());
        let args = serde_json::json!({ "query": "anything_unlikely_to_match_zzz" });
        let result = tool_search(&args, &cache, &session, &bloom);
        assert!(
            result.is_ok(),
            "bare search must default to cwd, not refuse: {result:?}"
        );
    }

    /// An EXPLICITLY passed relative scope with no absolute root to anchor it
    /// is unresolvable (the server cannot see the caller's shell cwd) — this
    /// must still refuse.
    #[test]
    fn explicit_relative_scope_no_root_errors() {
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = Arc::new(BloomFilterCache::new());
        let args = serde_json::json!({ "query": "anything", "scope": "some/relative/dir" });
        let err = tool_search(&args, &cache, &session, &bloom).unwrap_err();
        assert!(
            err.contains("relative scope") && err.contains("root"),
            "explicit relative scope without root must refuse: {err}"
        );
    }

    fn native(
        root: &Path,
    ) -> (
        crate::dispatch::NativeSession,
        crate::dispatch::OperationContext,
    ) {
        let session = crate::dispatch::NativeSession::new(root, false).expect("native session");
        let context = crate::dispatch::OperationContext::for_session(
            &session,
            crate::dispatch::ReadFormat::Plain,
            true,
        );
        (session, context)
    }

    #[test]
    fn structured_search_smart_case_globs_visibility_and_file_scope() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join(".git")).unwrap();
        std::fs::write(project.path().join(".gitignore"), "ignored.rs\n").unwrap();
        std::fs::write(project.path().join("visible.rs"), "pub fn CamelCase() {}\n").unwrap();
        std::fs::write(project.path().join("ignored.rs"), "pub fn CamelCase() {}\n").unwrap();
        std::fs::write(project.path().join("other.txt"), "CamelCase\n").unwrap();
        let (session, context) = native(project.path());
        let args = serde_json::json!({
            "root": project.path(), "scope": ".", "query": "camelcase", "kind": "symbol",
            "case": "smart", "glob": ["*.rs", "!ignored.rs"], "visibility": "project", "expand": 0
        });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert_eq!(output.structured["data"]["kind"], "symbol");
        assert!(output.text.contains("CamelCase"));
        assert!(output.structured["data"]["matches"]
            .as_array()
            .is_some_and(|items| !items.is_empty()));
        assert!(output.structured["data"]["sourceRows"]
            .as_array()
            .is_some_and(|items| items.iter().all(|row| row["path"] == "visible.rs")));
        assert_eq!(output.structured["data"]["totalFound"], 1);
        assert_eq!(output.structured["data"]["definitions"], 1);
        assert_eq!(output.structured["data"]["usages"], 0);
        assert!(output.structured["data"]["facetTotals"].is_object());

        let sensitive = serde_json::json!({ "root": project.path(), "query": "camelcase", "kind": "symbol", "case": "sensitive", "expand": 0 });
        let output = tool_search_output(
            &sensitive,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(output.structured["data"]["matches"]
            .as_array()
            .is_some_and(Vec::is_empty));

        let project_filtered = serde_json::json!({ "root": project.path(), "query": "CamelCase", "kind": "content", "case": "sensitive", "visibility": "project", "expand": 0 });
        let output = tool_search_output(
            &project_filtered,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(output.structured["data"]["locations"]
            .as_array()
            .is_some_and(|items| items.iter().all(|item| item["path"] != "ignored.rs")));

        let file_scope = serde_json::json!({ "root": project.path(), "scope": "visible.rs", "query": "CamelCase", "kind": "content", "case": "sensitive", "expand": 0 });
        let output = tool_search_output(
            &file_scope,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(output.structured["data"]["locations"]
            .as_array()
            .is_some_and(
                |items| !items.is_empty() && items.iter().all(|item| item["path"] == "visible.rs")
            ));
        assert!(output.structured["data"]["matches"]
            .as_array()
            .is_some_and(|items| items.iter().all(|item| item["role"] == "content")));
    }

    #[test]
    fn structured_callers_honor_case_globs_visibility_file_scope_and_visible_rows() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join(".git")).unwrap();
        std::fs::write(project.path().join(".gitignore"), "ignored.rs\n").unwrap();
        std::fs::write(
            project.path().join("visible.rs"),
            "pub fn Target() {}\npub fn visible() { Target(); }\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("ignored.rs"),
            "pub fn ignored() { Target(); }\n",
        )
        .unwrap();
        let (session, context) = native(project.path());
        let args = serde_json::json!({ "root": project.path(), "query": "target", "kind": "callers", "case": "insensitive", "glob": ["*.rs", "!ignored.rs"], "visibility": "all", "expand": 1 });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        let locations = output.structured["data"]["locations"].as_array().unwrap();
        assert!(
            !locations.is_empty()
                && locations
                    .iter()
                    .all(|location| location["path"] == "visible.rs")
        );
        for row in output.structured["data"]["sourceRows"].as_array().unwrap() {
            assert!(
                output.text.contains(row["text"].as_str().unwrap()),
                "source row must be visible in rendered text"
            );
        }
        let file = serde_json::json!({ "root": project.path(), "scope": "visible.rs", "query": "Target", "kind": "callers", "case": "sensitive", "visibility": "project", "expand": 0 });
        let output = tool_search_output(
            &file,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(output.structured["data"]["locations"]
            .as_array()
            .is_some_and(
                |items| !items.is_empty() && items.iter().all(|item| item["path"] == "visible.rs")
            ));
    }

    #[test]
    fn callers_recover_alias_reexport_and_tsconfig_carriers() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join(".git")).unwrap();
        std::fs::create_dir_all(project.path().join("src")).unwrap();
        let write = |rel: &str, content: &str| {
            std::fs::write(project.path().join(rel), content).unwrap();
        };
        write(
            "src/manifest.ts",
            "export function loadManifest(raw: string) {\n  return JSON.parse(raw);\n}\n",
        );
        write(
            "src/direct.ts",
            "import { loadManifest as localLoad } from './manifest';\nexport function directCaller(raw: string) {\n  return localLoad(raw);\n}\n",
        );
        write(
            "src/barrel-a.ts",
            "export { loadManifest as parseManifest } from './manifest';\n",
        );
        write(
            "src/barrel-b.ts",
            "export { parseManifest as readManifest } from './barrel-a';\n",
        );
        write(
            "src/reexport.ts",
            "import { readManifest } from './barrel-b';\nexport function reexportCaller(raw: string) {\n  return readManifest(raw);\n}\n",
        );
        write(
            "src/path-alias.ts",
            "import { loadManifest as configLoad } from '@/manifest';\nexport function pathAliasCaller(raw: string) {\n  return configLoad(raw);\n}\n",
        );
        write(
            "src/plain.ts",
            "import { loadManifest } from './manifest';\nexport function plainCaller(raw: string) {\n  return loadManifest(raw);\n}\n",
        );
        // Hard stops: an import whose module does not export the symbol and a
        // namespace import must not produce inferred alias rows.
        write("src/barrel-x.ts", "export const unrelated = 1;\n");
        write(
            "src/decoy.ts",
            "import { loadManifest } from './barrel-x';\nexport function decoy() {\n  return 1;\n}\n",
        );
        write(
            "src/ns-decoy.ts",
            "import * as m from './manifest';\nexport function nsDecoy() {\n  return 1;\n}\n",
        );
        write(
            "tsconfig.json",
            r#"{"compilerOptions":{"baseUrl":"./src","paths":{"@/*":["*"]}}}"#,
        );
        let (session, context) = native(project.path());
        let args = serde_json::json!({ "root": project.path(), "query": "loadManifest", "kind": "callers", "case": "sensitive", "visibility": "project", "expand": 0 });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        let text = &output.text;
        for (file, owner, call) in [
            ("src/direct.ts", "directCaller", "return localLoad(raw);"),
            (
                "src/reexport.ts",
                "reexportCaller",
                "return readManifest(raw);",
            ),
            (
                "src/path-alias.ts",
                "pathAliasCaller",
                "return configLoad(raw);",
            ),
            ("src/plain.ts", "plainCaller", "return loadManifest(raw);"),
        ] {
            let header = format!("## {file}:3 [caller: {owner}]");
            assert!(
                text.contains(&header),
                "missing alias carrier {header:?} in:\n{text}"
            );
            assert!(
                text.contains(&format!("-> {call}")),
                "missing call text {call:?} in:\n{text}"
            );
        }
        // The direct named import is found by both the lexical walk and the
        // alias scan; the exact (path, line, carrier) merge keeps one row.
        assert_eq!(
            text.matches("## src/plain.ts:").count(),
            1,
            "plain.ts must appear exactly once:\n{text}"
        );
        assert!(
            !text.contains("src/decoy.ts"),
            "hard-stop decoy leaked:\n{text}"
        );
        assert!(
            !text.contains("src/ns-decoy.ts"),
            "namespace decoy leaked:\n{text}"
        );
        // Structured rows carry the alias sites with exact lines.
        let matches = output.structured["data"]["matches"].as_array().unwrap();
        for (file, line) in [
            ("src/direct.ts", 3),
            ("src/reexport.ts", 3),
            ("src/path-alias.ts", 3),
        ] {
            assert!(
                matches
                    .iter()
                    .any(|m| m["location"]["path"] == file && m["location"]["start"] == line),
                "missing structured alias match for {file}:{line}: {matches:?}"
            );
        }
        assert_eq!(
            matches
                .iter()
                .filter(|m| m["location"]["path"] == "src/plain.ts")
                .count(),
            1,
            "plain.ts must appear exactly once in structured matches: {matches:?}"
        );
    }

    #[test]
    fn exact_ranked_card_source_rows_match_live_read_lines() {
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            project.path().join("lib.rs"),
            "pub fn internal_helper(\n    value: i32,\n) -> i32 {\n    value + 1\n}\n\npub fn expanded_target() {\n    let alpha = 1;\n\n\n    let beta = internal_helper(2);\n    println!(\"{}\", alpha + beta);\n}\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("caller.rs"),
            "pub fn invoke_target() {\n    expanded_target();\n}\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("shadow.rs"),
            "pub fn shadowed(expanded_target: fn()) {\n    expanded_target();\n}\n",
        )
        .unwrap();
        let mut long_caller = "pub fn invoke_twice(\n    enabled: bool,\n) {\n".to_string();
        for line in 4..=30 {
            if matches!(line, 10 | 25) {
                long_caller.push_str("    expanded_target();\n");
            } else {
                long_caller.push_str(&format!("    let filler_{line} = {line};\n"));
            }
        }
        long_caller.push_str("}\n");
        std::fs::write(project.path().join("long.rs"), long_caller).unwrap();
        let (session, context) = native(project.path());
        let args = serde_json::json!({
            "root": project.path(),
            "query": "expanded_target",
            "kind": "symbol",
            "case": "sensitive",
            "expand": 1,
            "budget": 4000
        });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        assert!(
            rows.len() > 1,
            "ranked target and lane live rows must be typed"
        );
        for row in rows {
            let line = row["line"].as_u64().unwrap();
            let text = row["text"].as_str().unwrap();
            assert_eq!(row["transformation"], "verbatim");
            let source =
                std::fs::read_to_string(project.path().join(row["path"].as_str().unwrap()))
                    .unwrap();
            assert_eq!(
                source.lines().nth(line as usize - 1),
                Some(text),
                "typed evidence must match the actual file, not just the same response"
            );
            assert!(
                output.text.lines().any(|rendered| {
                    let rendered = rendered.trim_start();
                    rendered == format!("{line}: {text}")
                        || (rendered.starts_with(&format!("[{line}.."))
                            && rendered.ends_with(&format!("]: {text}")))
                }),
                "typed row must be visible as a live line or stitched range header: {row:?}"
            );
        }
        assert_eq!(
            rows.iter().filter(|row| row["text"] == "").count(),
            2,
            "fully shown target bytes preserve consecutive blank source lines"
        );
        assert!(output
            .text
            .contains("callers — name/alias candidates; target binding unverified:"));
        assert!(output.text.contains(
            "caller.rs:\n    [1..3]: pub fn invoke_target() {\n    2:     expanded_target();"
        ));
        assert!(
            output.text.contains(
                "long.rs:\n    [1..31]: pub fn invoke_twice(\n    2:     enabled: bool,\n    3: ) {"
            ),
            "missing multiline caller declaration in:\n{}",
            output.text
        );
        // Selected operation windows retain complete context around both calls;
        // unrelated body filler is not automatically restored merely to fill a page.
        for line in (7..=13).chain(22..=28) {
            assert!(rows.iter().any(|row| row["path"] == "long.rs" && row["line"] == line), "missing caller context row {line}");
        }
        assert!(!rows.iter().any(|row| row["path"] == "long.rs" && row["line"] == 15));
        assert!(output
            .text
            .contains("call evidence — source-range origin; target ownership unverified:"));
        assert!(!output
            .text
            .contains("definitions resolved in the same or imported code"));
        assert!(output
            .text
            .contains("same/imported-name candidates; binding unverified"));
        let declaration = "    [1..5]: pub fn internal_helper(\n    2:     value: i32,\n    3: ) -> i32 {";
        let file_start = output.text.find("  lib.rs:\n").unwrap();
        let declaration_start = output.text.find(declaration).expect("complete callee signature");
        // Basis and exact call-site evidence may precede the declaration, but
        // another file heading must not steal its source attribution.
        assert!(declaration_start > file_start);
        assert!(output.text[file_start..declaration_start].lines().skip(1)
            .all(|line| !line.starts_with("  ") || line.starts_with("    ")), "{}", output.text);
        assert!(
            output.text.contains("shadow.rs:"),
            "uncertain candidates remain visible rather than being silently removed"
        );
        assert!(
            !output.text.contains("verified direct call sites"),
            "live bytes cannot certify the shadowed parameter's binding"
        );
    }

    #[test]
    fn structured_search_candidate_cap_has_no_total_and_invalid_inputs_fail() {
        let project = tempfile::tempdir().unwrap();
        for index in 0..40 {
            std::fs::write(project.path().join(format!("f{index}.txt")), "needle\n").unwrap();
        }
        let (session, context) = native(project.path());
        let args = serde_json::json!({ "root": project.path(), "query": "needle", "kind": "content", "case": "sensitive", "expand": 0 });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert_eq!(output.structured["completeness"]["complete"], false);
        assert_eq!(output.structured["completeness"]["reason"], "candidate_cap");
        assert!(output.structured["completeness"].get("total").is_none());

        let globs: Vec<String> = (0..21).map(|index| format!("*.{index}")).collect();
        let invalid =
            serde_json::json!({ "root": project.path(), "query": "needle", "glob": globs });
        assert!(tool_search_output(
            &invalid,
            &session.cache,
            &session.session,
            &session.bloom,
            &context
        )
        .is_err());
        let invalid_case =
            serde_json::json!({ "root": project.path(), "query": "needle", "case": "folded" });
        assert!(tool_search_output(
            &invalid_case,
            &session.cache,
            &session.session,
            &session.bloom,
            &context
        )
        .is_err());
    }

    #[test]
    fn search_defaults_and_typed_rows_follow_the_rendered_budget() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join("src")).unwrap();
        for index in 0..10 {
            std::fs::write(
                project.path().join("src").join(format!("f{index}.txt")),
                format!("needle-text {index} {}\n", "payload".repeat(100)),
            )
            .unwrap();
        }
        let (session, context) = native(project.path());
        let args = serde_json::json!({
            "root": project.path(),
            "query": "needle-text",
            "context": "src/f0.txt",
            "case": "sensitive",
            "expand": 0,
            "budget": 400
        });
        let output = tool_search_output(
            &args,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert_eq!(output.structured["data"]["kind"], "content");
        let matches = output.structured["data"]["matches"].as_array().unwrap();
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        assert!(!rows.is_empty(), "visible preview rows must be emitted");
        assert!(
            rows.len() <= matches.len(),
            "typed source rows must remain a subset of typed matches"
        );
        for row in rows {
            assert_eq!(row["transformation"], "verbatim");
            assert!(output.text.contains(row["text"].as_str().unwrap()));
        }

        for invalid_glob in [serde_json::json!("!"), serde_json::json!(["!"])] {
            let invalid = serde_json::json!({
                "root": project.path(), "query": "needle-text", "glob": invalid_glob
            });
            assert!(tool_search_output(
                &invalid,
                &session.cache,
                &session.session,
                &session.bloom,
                &context,
            )
            .is_err());
        }

        let twenty = vec!["*.txt"; 20];
        let file_scope = serde_json::json!({
            "root": project.path(), "scope": "src/f0.txt", "query": "needle-text", "glob": twenty
        });
        assert!(tool_search_output(
            &file_scope,
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .is_ok());
    }

    #[test]
    fn exact_file_scope_precedes_search_caps_and_never_widens() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("src/nested")).unwrap();
        let selected = "src/lib[1].rs";
        std::fs::write(
            project.path().join(selected),
            "pub fn TokenStore() {}\npub fn Use() { TokenStore(); }\n",
        )
        .unwrap();
        let decoys = "pub fn TokenStore() {}\npub fn Decoy() { TokenStore(); }\n".repeat(200);
        for path in ["src/nested/lib[1].rs", "src/lib1.rs", "src/other.rs"] {
            std::fs::write(project.path().join(path), &decoys).unwrap();
        }
        let mut scopes = vec![selected];
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                project.path().join(selected),
                project.path().join("alias.rs"),
            )
            .unwrap();
            scopes.push("alias.rs");
        }
        let (session, context) = native(project.path());
        for scope in scopes {
            for visibility in ["project", "all"] {
                for (kind, query) in [
                    ("symbol", "tokenstore"),
                    ("content", "TokenStore"),
                    ("regex", "Token(Store)"),
                    ("auto", "token"),
                    ("callers", "TokenStore"),
                ] {
                    let output = tool_search_output(
                        &json!({"root": project.path(), "scope": scope, "query": query, "kind": kind, "case": "insensitive", "visibility": visibility, "glob": ["other.rs", "!lib*"], "expand": 0}),
                        &session.cache, &session.session, &session.bloom, &context,
                    ).unwrap();
                    let locations = output.structured["data"]["locations"].as_array().unwrap();
                    assert!(
                        !locations.is_empty(),
                        "{kind}/{visibility}/{scope}: {}",
                        output.text
                    );
                    assert!(
                        locations
                            .iter()
                            .all(|location| location["path"] == selected),
                        "{kind}/{visibility}/{scope}: {locations:?}"
                    );
                    if kind == "auto" {
                        assert!(
                            output.text.contains("— lib[1].rs #"),
                            "exact-file cards need a usable source header: {}",
                            output.text
                        );
                    }
                    if kind == "callers" {
                        assert!(
                            output.text.contains("## lib[1].rs:"),
                            "exact-file caller headers must not have an empty identity: {}",
                            output.text
                        );
                    }
                }
            }
        }
        let missing = tool_search_output(
            &json!({"root": project.path(), "scope": "src/missing.rs", "query": "TokenStore"}),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        );
        assert!(
            missing.is_err(),
            "a missing exact scope must not fall back to the project"
        );
    }

    #[test]
    fn auto_route_distinguishes_symbol_behavior_pipe_phrase_and_regex() {
        assert_eq!(resolve_kind("auto", "MemoryCache").unwrap().0, "symbol");
        assert_eq!(resolve_kind("auto", "cache").unwrap().0, "fuzzy");
        assert_eq!(
            resolve_kind("auto", "where is token expiry handled")
                .unwrap()
                .0,
            "fuzzy"
        );
        assert_eq!(
            resolve_kind("auto", "token|expiry|backoff").unwrap().0,
            "fuzzy"
        );
        let question = "How does codeweave-pi determine project ownership and automatic preparation when Pi starts in a nested folder inside a home-directory Git checkout, and how do explicit opt-out and normal monorepo boundaries affect the result?";
        assert_eq!(resolve_kind("auto", question).unwrap(), ("fuzzy", question));
        assert_eq!(resolve_kind("regex", question).unwrap(), ("regex", question));
        assert_eq!(resolve_kind("content", question).unwrap(), ("content", question));
        assert_eq!(resolve_kind("auto", "/token|expiry/").unwrap().0, "regex");
        assert_eq!(
            resolve_kind("content", "token|expiry").unwrap().0,
            "content"
        );
    }

    #[test]
    fn auto_closing_punctuation_is_literal_in_ranked_and_matches() {
        let directory = tempfile::tempdir().unwrap();
        let source = "pub const VALUE: &str = \"a)b\";\n";
        std::fs::write(directory.path().join("lib.rs"), source).unwrap();
        let (session, context) = native(directory.path());
        for output in ["ranked", "matches"] {
            let mut args = json!({"root":directory.path(), "scope":directory.path(),
                "query":"a)b", "pattern":"a)b", "output":output, "kind":"auto", "syntax":"auto"});
            let result = tool_search_output(&args, &session.cache, &session.session, &session.bloom, &context).unwrap();
            assert!(result.text.contains(source.trim()), "{output} omitted the literal source: {}", result.text);
            // An explicitly requested invalid regex must still fail, not become literal.
            args["kind"] = json!("regex");
            args["syntax"] = json!("regex");
            assert!(tool_search_output(&args, &session.cache, &session.session, &session.bloom, &context).is_err(), "{output} ignored explicit regex");
        }
        assert_eq!(resolve_kind("auto", "a)b").unwrap(), ("content", "a)b"));
        assert!(resolve_kind("auto", "a(b").is_err(), "an opening regex group retains strong intent");
    }

    #[test]
    fn fuzzy_relocation_cannot_create_evidence_and_scaffolding_can_be_a_symbol() {
        let base = tempfile::tempdir().unwrap();
        for folder in ["neutral", "banana"] {
            let root = base.path().join(folder);
            std::fs::create_dir(&root).unwrap();
            std::fs::write(
                root.join("lib.rs"),
                "pub fn Connect() {}\npub fn find() {}\n",
            )
            .unwrap();
            let (session, context) = native(&root);
            let query = |term: &str| {
                tool_search_output(
                &json!({"root": root, "scope": root, "query": term, "kind": "auto", "expand": 0}),
                &session.cache, &session.session, &session.bloom, &context,
            ).unwrap()
            };
            assert!(
                query("banana").structured["data"]["matches"]
                    .as_array()
                    .unwrap()
                    .is_empty(),
                "an enclosing host folder cannot invent query evidence"
            );
            assert!(query("find").structured["data"]["matches"]
                .as_array()
                .unwrap()
                .iter()
                .any(|matched| matched["symbol"] == "find"));
            std::fs::write(root.join("banana.rs"), "pub fn Load() {}\n").unwrap();
            assert!(
                query("banana").structured["data"]["matches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|matched| matched["symbol"] == "Load"),
                "real project-relative path evidence stays useful"
            );
            let external = base.path().join("banana.rs");
            std::fs::write(&external, "pub fn OutsideLoad() {}\n").unwrap();
            let output = tool_search_output(
                &json!({"root": root, "scope": external, "query": "banana", "kind": "auto", "expand": 0}),
                &session.cache, &session.session, &session.bloom, &context,
            ).unwrap();
            assert!(
                output.structured["data"]["matches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|matched| matched["symbol"] == "OutsideLoad"),
                "an explicit external file retains its own filename evidence"
            );
        }
    }

    #[test]
    fn fuzzy_question_normalization_ranks_structural_owner_first() {
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            project.path().join("retry.ts"),
            "/** Renew a token after expiry with bounded backoff. */\nexport function scheduleTokenRenewal(token: string): number {\n  return token.length;\n}\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("parse.ts"),
            "export function parseToken(token: string): string {\n  return token.trim();\n}\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("inline.rs"),
            "#[cfg(test)]\nmod tests {\n    fn token_expiry_backoff_test_helper() {}\n}\n",
        )
        .unwrap();
        let (session, context) = native(project.path());
        let output = tool_search_output(
            &json!({
                "root": project.path(),
                "query": "How is token-expiry backoff handled?",
                "kind": "auto",
                "focus": {"evidence": ["callers"]},
                "expand": 2,
                "budget": 4_000
            }),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert_eq!(output.structured["data"]["kind"], "fuzzy");
        assert_eq!(
            output.structured["data"]["fuzzy"]["normalizedTerms"],
            json!(["token", "expiry", "backoff"])
        );
        assert_eq!(
            output.structured["data"]["matches"][0]["symbol"],
            "scheduleTokenRenewal"
        );
        assert!(output.text.contains("Route: behavior discovery"));
        assert!(output.text.contains("scheduleTokenRenewal"));
        assert!(!output.text.contains("token_expiry_backoff_test_helper"));
        assert!(output.structured["data"]["fuzzy"]["semanticTier"].is_null());
        assert!(!output.text.contains("Semantic discovery: unavailable"));
    }

    #[test]
    fn fuzzy_legacy_bodies_require_unique_syntax_spans() {
        let project = tempfile::tempdir().unwrap();
        let code = "impl Driver { fn first() { beep(); } fn second() { boop(); } }\n";
        std::fs::write(project.path().join("driver.rs"), code).unwrap();
        let (session, context) = native(project.path());
        let output = tool_search_output(
            &json!({"root": project.path(), "query": "boop", "kind": "auto", "expand": 2}),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        let matches = output.structured["data"]["matches"].as_array().unwrap();
        assert!(
            matches.iter().any(|matched| matched["symbol"] == "second"),
            "{}",
            output.text
        );
        assert!(
            !matches.iter().any(|matched| matched["symbol"] == "first"),
            "{}",
            output.text
        );
        assert!(output.text.contains("kind: fn"), "{}", output.text);
        for row in output.structured["data"]["sourceRows"].as_array().unwrap() {
            assert_eq!(
                row["text"].as_str(),
                code.lines().nth(row["line"].as_u64().unwrap() as usize - 1)
            );
        }

        // Same names and rows are not sufficient to pick one of two bodies.
        let file = project.path().join("shared.rs");
        std::fs::write(
            &file,
            "impl A { fn drive() { emerald(); } } impl B { fn drive() { cobalt(); } }\n",
        )
        .unwrap();
        let fuzzy = crate::search::fuzzy::search(
            "drive|emerald",
            &file,
            &[],
            crate::walk::Visibility::Project,
            Arc::new(crate::search::OperationSources::default()),
            &context,
        )
        .unwrap();
        assert_eq!(
            fuzzy
                .term_counts
                .iter()
                .find(|(term, _)| term == "emerald")
                .unwrap()
                .1,
            0
        );
        assert_eq!(
            fuzzy
                .result
                .matches
                .iter()
                .filter(|matched| matched.def_name.as_deref() == Some("drive"))
                .count(),
            2
        );
        assert!(!fuzzy.complete);
        assert!(fuzzy
            .diagnostics
            .iter()
            .any(|message| message.contains("without unique syntax spans")));
        let output = tool_search_output(
            &json!({"root": project.path(), "query": "drive", "kind": "auto", "scope": file, "expand": 2}),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        ).unwrap();
        assert_eq!(output.structured["completeness"]["reason"], "error");
        assert!(output
            .text
            .contains("lexical relevance, not semantic ownership"));
    }

    #[test]
    fn fuzzy_owned_operations_and_document_sections_enter_before_card_selection() {
        let project = tempfile::tempdir().unwrap();
        let code = "export class Store {\n  flush() {\n    if (this.pending && this.failures < this.limit) {\n      this.retry(this.backoff);\n    }\n  }\n  retry(delay: number) { return delay; }\n}\nexport function Decoy() {\n  function hidden() { return 'quarantine'; }\n  return 'clean';\n}\n";
        let guide = "Writer\n======\nRecovery\n--------\nPending failures use retry backoff; inspect Store.flush before changing the policy.\n";
        std::fs::write(project.path().join("store.ts"), code).unwrap();
        std::fs::write(project.path().join("guide.md"), guide).unwrap();
        std::fs::write(project.path().join("asset.txt"), [0xff, 0xfe, 0x00]).unwrap();
        let discovery = crate::search::fuzzy::search(
            "pending failures retry backoff",
            project.path(),
            &[],
            crate::walk::Visibility::Project,
            Arc::new(crate::search::OperationSources::default()),
            &native(project.path()).1,
        )
        .unwrap();
        assert!(discovery.complete, "{:?}", discovery.diagnostics);
        let (session, context) = native(project.path());
        let query = |pattern: &str| {
            tool_search_output(
            &json!({"root": project.path(), "query": pattern, "kind": "auto", "expand": 2, "budget": 4_000}),
            &session.cache, &session.session, &session.bloom, &context,
        ).unwrap()
        };
        let output = query("pending failures retry backoff");
        let selected = output.structured["data"]["matches"]
            .as_array()
            .unwrap()
            .iter()
            .take(5)
            .collect::<Vec<_>>();
        assert!(
            selected.iter().any(|matched| matched["symbol"] == "flush"),
            "{}",
            output.text
        );
        assert!(
            selected
                .iter()
                .any(|matched| matched["symbol"] == "Recovery"),
            "{}",
            output.text
        );
        assert!(output.text.contains("kind: document section"));
        assert!(output.text.contains("in Writer [1..5]"), "{}", output.text);
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        assert!(rows
            .iter()
            .any(|row| row["path"] == "store.ts" && row["line"] == 4));
        assert!(rows
            .iter()
            .any(|row| row["path"] == "guide.md" && row["line"] == 5));
        for row in rows {
            let content =
                std::fs::read_to_string(project.path().join(row["path"].as_str().unwrap()))
                    .unwrap();
            assert_eq!(
                content
                    .lines()
                    .nth(row["line"].as_u64().unwrap() as usize - 1),
                row["text"].as_str()
            );
        }
        let nested = query("quarantine");
        let symbols = nested.structured["data"]["matches"].as_array().unwrap();
        assert!(symbols.iter().any(|matched| matched["symbol"] == "hidden"));
        assert!(
            !symbols.iter().any(|matched| matched["symbol"] == "Decoy"),
            "a containing declaration must not inherit a nested implementation's terms"
        );
        // Every query term already has a code candidate: zero-term fallback
        // cannot compensate for missing headerless prose or a document prefix.
        for (path, bytes) in [
            ("plain.md", "Pending failures use retry backoff without headings.\n"),
            ("preamble.md", "Pending failures use retry backoff before a heading.\n\n# Quiet\nUnrelated section text.\n"),
            ("empty.md", "\n  \n"),
        ] {
            std::fs::write(project.path().join(path), bytes).unwrap();
        }
        let output = query("pending|failures|retry|backoff");
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        for path in ["plain.md", "preamble.md"] {
            assert!(
                rows.iter()
                    .any(|row| row["path"] == path && row["line"] == 1),
                "{}",
                output.text
            );
            let bytes = std::fs::read_to_string(project.path().join(path)).unwrap();
            assert!(
                output.text.contains(bytes.lines().next().unwrap()),
                "{}",
                output.text
            );
        }
        assert!(
            output.text.contains("kind: document preamble"),
            "{}",
            output.text
        );
        assert!(!rows.iter().any(|row| row["path"] == "empty.md"));
    }

    #[test]
    fn fuzzy_pipe_keeps_each_hit_bearing_term_in_the_top_five() {
        let project = tempfile::tempdir().unwrap();
        for (file, name) in [
            ("token.ts", "tokenWorker"),
            ("expiry.ts", "expiryWorker"),
            ("backoff.ts", "backoffWorker"),
        ] {
            let body = (0..60)
                .map(|index| format!("  const step_{index} = {index};"))
                .collect::<Vec<_>>()
                .join("\n");
            std::fs::write(
                project.path().join(file),
                format!("export function {name}(): void {{\n{body}\n}}\n"),
            )
            .unwrap();
        }
        let (session, context) = native(project.path());
        let output = tool_search_output(
            &json!({
                "root": project.path(),
                "query": "token|expiry|backoff",
                "kind": "auto",
                "expand": 2,
                "budget": 4_000
            }),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        let symbols: HashSet<_> = output.structured["data"]["matches"]
            .as_array()
            .unwrap()
            .iter()
            .take(5)
            .filter_map(|matched| matched["symbol"].as_str())
            .collect();
        for expected in ["tokenWorker", "expiryWorker", "backoffWorker"] {
            assert!(
                symbols.contains(expected),
                "missing {expected}: {symbols:?}"
            );
        }
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        for file in ["token.ts", "expiry.ts", "backoff.ts"] {
            let visible = rows.iter().filter(|row| row["path"] == file).count();
            assert!(
                (20..=50).contains(&visible),
                "{file} should retain a useful mini-card without exceeding the 50-line ceiling: {visible}\n{}", output.text
            );
        }
        assert!(output.text.contains("remaining target"));
    }

    #[test]
    fn fuzzy_n0_falls_back_to_exact_mentions_then_nearest_and_preserves_honest_zero() {
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            project.path().join("config.rs"),
            "const AUTH_TOKEN_TTL: u64 = 3600;\n",
        )
        .unwrap();
        std::fs::write(project.path().join("cache.ts"), "export class Cache {}\n").unwrap();
        std::fs::write(
            project.path().join("validate.ts"),
            "export function validate(): boolean { return true; }\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("notes.ts"),
            "// validte is deliberately misspelled in this cache migration note\n",
        )
        .unwrap();
        std::fs::write(
            project.path().join("guide.md"),
            "# Cache migration\nRun validte before replacing the cache.\n",
        )
        .unwrap();
        let (session, context) = native(project.path());
        let nearest = tool_search_output(
            &json!({
                "root": project.path(),
                "query": "AUTHTOKENTTL",
                "kind": "auto",
                "expand": 2,
                "budget": 4_000
            }),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(nearest
            .text
            .contains("Route: zero-definition symbol fallback"));
        assert!(nearest
            .text
            .contains("authtokenttl=0 [nearest-symbol:normalized-name]"));
        assert!(
            nearest.structured["data"]["fuzzy"]["nearestFallback"] == true,
            "unexpected fallback metadata: {}",
            nearest.structured["data"]
        );
        assert_eq!(
            nearest.structured["data"]["matches"][0]["symbol"],
            "AUTH_TOKEN_TTL"
        );

        let mentions = tool_search_output(
            &json!({
                "root": project.path(),
                "query": "cache|validte",
                "kind": "auto",
                "expand": 2,
                "budget": 4_000
            }),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(mentions
            .text
            .contains("validte=0 [exact-mentions:2 + nearest-symbol:edit-distance]"));
        assert!(mentions
            .text
            .contains("exact non-definition mentions (fallback):"));
        assert!(mentions
            .text
            .contains("notes.ts:\n    top-level\n    1: // validte"));
        let document_rows = mentions.structured["data"]["sourceRows"]
            .as_array()
            .unwrap();
        assert!(document_rows.iter().any(|row| row["path"] == "guide.md"
            && row["line"] == 2
            && row["text"] == "Run validte before replacing the cache."));
        assert!(mentions.text.contains("kind: document section"));
        assert!(mentions
            .text
            .contains("2: Run validte before replacing the cache."));
        assert!(
            mentions.structured["data"]["matches"]
                .as_array()
                .unwrap()
                .iter()
                .any(|matched| matched["symbol"] == "validate"),
            "nearest code alternative survives document retrieval"
        );

        let zero = tool_search_output(
            &json!({
                "root": project.path(),
                "query": "ZXQ_UNRELATED_MISSING_SYMBOL",
                "kind": "auto",
                "expand": 2,
                "budget": 4_000
            }),
            &session.cache,
            &session.session,
            &session.bloom,
            &context,
        )
        .unwrap();
        assert!(zero.text.contains("0 results in scope"));
        assert!(zero.structured["data"]["matches"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn ranked_focus_preserves_question_source_qualification_scope_and_ambiguity() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("owners.ts");
        let source = "class Wanted { run(value: number) {\n  const retained = value + 1;\n  return retained;\n} }\nclass Decoy { run() { return 'expiry retry'; } }\nfunction duplicate() {} function duplicate() {}\nfunction envelope() { (() => { function hidden() {} })(); }\n";
        std::fs::write(&path, source).unwrap();
        std::fs::write(root.join("other.ts"), "function Elsewhere() {}\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let mut args = json!({"root":root,"scope":root,"query":"expiry retry question","kind":"auto",
            "focus":{"target":format!("{}::Wanted.run", path.display())}});
        let output = call(&args).unwrap();
        assert_eq!(output.structured["data"]["mode"], "ranked");
        assert_eq!(output.structured["data"]["query"], "expiry retry question");
        assert_eq!(output.structured["data"]["focus"]["status"], "ok");
        assert_eq!(output.structured["data"]["matches"].as_array().unwrap().len(), 1);
        assert!(output.text.contains("const retained = value + 1;"), "{}", output.text);
        assert!(output.text.contains("return retained;"));
        assert!(!output.text.contains("class Decoy"));
        for row in output.structured["data"]["sourceRows"].as_array().unwrap() {
            let text = std::fs::read_to_string(root.join(row["path"].as_str().unwrap())).unwrap();
            assert_eq!(row["text"].as_str().unwrap(), text.lines().nth(row["line"].as_u64().unwrap() as usize - 1).unwrap());
        }
        args["query"] = json!("before changing repeated-source suppression which written guarantees constrain it");
        let contextual = call(&args).unwrap();
        assert_eq!(contextual.structured["data"]["query"], args["query"]);
        assert_eq!(contextual.structured["data"]["focus"]["status"], "ok");
        assert!(contextual.text.contains("return retained;"));
        for explicit in ["content", "regex"] {
            args["kind"] = json!(explicit);
            assert!(call(&args).unwrap_err().contains("focus requires ranked"));
        }
        args["kind"] = json!("auto");
        args["query"] = json!("/retry.*/");
        assert!(call(&args).unwrap_err().contains("focus requires ranked"));
        args["query"] = json!("expiry retry question");
        args["focus"]["target"] = json!(format!("{}::duplicate", path.display()));
        let output = call(&args).unwrap();
        assert_eq!(output.structured["data"]["focus"]["status"], "ambiguous");
        let alternatives = output.structured["data"]["focus"]["alternatives"].as_array().unwrap();
        assert_eq!(alternatives.len(), 2);
        assert_ne!(alternatives[0]["sourceIdentity"], alternatives[1]["sourceIdentity"]);
        assert!(!output.text.contains("connections for"));
        for missing in ["Wanted.rum", "envelope.hidden"] {
            args["focus"]["target"] = json!(format!("{}::{missing}", path.display()));
            let output = call(&args).unwrap();
            assert_eq!(output.structured["data"]["focus"]["status"], "not_found");
            assert!(!output.text.contains("nearest real symbols shown"));
        }
        args["focus"]["target"] = json!(format!("{}::Wanted.run", path.display()));
        args["scope"] = json!(root.join("other.ts"));
        assert!(call(&args).unwrap_err().contains("outside"));
        args["scope"] = json!(root);
        args["glob"] = json!("other.ts");
        assert_eq!(call(&args).unwrap().structured["data"]["focus"]["status"], "not_found");
        args.as_object_mut().unwrap().remove("glob");
        args["focus"]["evidence"] = json!("documentation");
        let output = call(&args).unwrap();
        assert_eq!(output.structured["data"]["focus"]["evidence"], json!(["documentation"]));
        assert_eq!(output.structured["data"]["focus"]["evidenceStatus"]["documentation"], "unavailable");
        assert!(output.text.contains("return retained;"));
        assert!(output.text.contains("authored reference owner"));
        args["output"] = json!("matches");
        assert!(call(&args).unwrap_err().contains("ranked-only"));
    }

    #[test]
    fn focused_code_inventory_ignores_unrelated_missing_spans_but_requires_selected_identity() {
        for (extension, source, target, spanless) in [
            ("rs", "struct Worker;\nimpl Worker { pub fn process(&self) { run(); } }\n", "process", "impl Worker"),
            ("java", "class Worker {\n  Worker() {}\n  void process() { run(); }\n}\n", "process", "Worker::Worker"),
        ] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let file = root.join(format!("worker.{extension}"));
            std::fs::write(&file, source).unwrap();
            let (session, context) = native(&root);
            let call = |name: &str| tool_search_output(&json!({"root":root,"scope":file,"query":name,
                "kind":"symbol","focus":{"target":format!("{}::{name}",file.display())}}),
                &session.cache,&session.session,&session.bloom,&context).unwrap();
            let method = call(target);
            assert_eq!(method.structured["data"]["focus"]["status"], "ok", "{extension}: {}", method.text);
            assert!(method.structured["data"]["focus"]["alternatives"][0]["sourceIdentity"].is_object(), "{extension}");
            assert_eq!(method.structured["completeness"]["complete"], false, "{extension}: global implementation coverage remains partial");
            assert!(method.structured["diagnostics"].as_array().unwrap().iter()
                .any(|d| d.as_str().unwrap().contains("without unique syntax spans")), "{extension}: {:?}", method.structured["diagnostics"]);
            let container = call(spanless);
            assert_eq!(container.structured["data"]["focus"]["status"], "unavailable", "{extension}: {}", container.text);
            assert!(container.structured["data"]["focus"]["alternatives"][0]["sourceIdentity"].is_null(), "{extension}");
        }
    }

    #[test]
    fn focused_source_ignores_languages_without_declaration_parsers() {
        for (name, source) in [("Dockerfile", "FROM scratch\n"), ("Makefile", "build:\n\t@echo build\n")] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let file = root.join("worker.ts");
            std::fs::write(&file, "export function process() { return 42; }\n").unwrap();
            std::fs::write(root.join(name), source).unwrap();
            let (session, context) = native(&root);
            for target in [format!("{}::process", file.display()), "process".into()] {
                let output = tool_search_output(&json!({"root":root,"scope":root,"query":"process",
                    "kind":"symbol","focus":{"target":target}}),
                    &session.cache,&session.session,&session.bloom,&context).unwrap();
                assert_eq!(output.structured["data"]["focus"]["status"], "ok", "{name}: {}", output.text);
            }
        }
    }

    #[test]
    fn focused_inventory_refuses_partial_syntax_and_preserves_markdown_sections() {
        for (extension, source) in [
            ("rs", "fn process() {}\nfn broken(\n"),
            ("java", "class Worker { void process() {} }\nclass Broken { void missing(\n"),
            ("ts", "function process() {}\nfunction broken(\n"),
        ] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            std::fs::write(root.join(format!("worker.{extension}")), source).unwrap();
            let (session, context) = native(&root);
            let output = tool_search_output(&json!({"root":root,"scope":root,"query":"process",
                "kind":"symbol","focus":{"target":"process"}}),
                &session.cache,&session.session,&session.bloom,&context).unwrap();
            assert_ne!(output.structured["data"]["focus"]["status"], "ok", "{extension}: {}", output.text);
            assert!(output.structured["diagnostics"].as_array().unwrap().iter()
                .any(|diagnostic| diagnostic.as_str().unwrap().contains("partial syntax")));
        }
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let file = root.join("guide.md");
        std::fs::write(&file, "# Process\n\nRun the worker.\n").unwrap();
        let (session, context) = native(&root);
        let output = tool_search_output(&json!({"root":root,"scope":file,"query":"Process",
            "kind":"symbol","focus":{"target":format!("{}::Process",file.display())}}),
            &session.cache,&session.session,&session.bloom,&context).unwrap();
        assert_eq!(output.structured["data"]["focus"]["status"], "ok", "{}", output.text);
        assert!(output.text.contains("Run the worker."));
    }

    #[test]
    fn ranked_refits_and_continuations_preserve_missing_span_diagnostics_once() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let methods = (0..100).map(|i| format!("pub fn process_{i}(&self) {{ let value = {i}; }}\n")).collect::<String>();
        std::fs::write(root.join("worker.rs"), format!("struct Worker;\nimpl Worker {{\n{methods}}}\n")).unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache,&session.session,&session.bloom,&context).unwrap();
        let first = call(&json!({"root":root,"scope":root,"query":"process value","kind":"auto","retainRankedRender":true}));
        let check = |output: &ToolOutput| {
            let diagnostics = output.structured["diagnostics"].as_array().unwrap();
            assert_eq!(diagnostics.iter().filter(|d| d.as_str().unwrap().contains("without unique syntax spans")).count(), 1, "{diagnostics:?}");
            assert_eq!(diagnostics.iter().map(Value::to_string).collect::<HashSet<_>>().len(), diagnostics.len());
            assert_eq!(output.structured["completeness"]["complete"], false);
        };
        check(&first);
        let origin = first.ranked_render_cursor.as_ref().unwrap();
        for allowance in [4000, 3000] {
            let refitted = call(&json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":allowance}));
            check(&refitted);
        }
        let next = call(&json!({"root":root,"cursor":first.structured["data"]["cursor"],"retainRankedRender":true}));
        check(&next);
        assert!(next.structured["data"]["completedGroups"].as_u64().unwrap() > first.structured["data"]["completedGroups"].as_u64().unwrap());
    }

    #[test]
    fn rust_file_and_plain_method_focus_preserves_source_and_ambiguity() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("gitignore.rs");
        std::fs::write(&path, "struct First;\nimpl First { pub fn matched_path_or_any_parents(&self) -> bool { true } }\nstruct Second;\nimpl Second { pub fn other(&self) -> bool { false } }\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let args = json!({"root":root,"scope":path,"query":"matched_path_or_any_parents","kind":"symbol",
            "focus":{"target":format!("{}::matched_path_or_any_parents",path.display())},"expand":2});
        let unique = call(&args).unwrap();
        assert_eq!(unique.structured["data"]["matches"].as_array().unwrap().len(), 1, "{}", unique.text);
        assert!(unique.text.contains("pub fn matched_path_or_any_parents"), "{}", unique.text);
        assert!(unique.structured["data"]["sourceRows"].as_array().unwrap().iter().any(|row|
            row["line"] == 2 && row["text"].as_str().unwrap().contains("pub fn matched_path_or_any_parents")));
        let mut qualified = args.clone();
        qualified["focus"]["target"] = json!(format!("{}::impl First::matched_path_or_any_parents", path.display()));
        let selected = call(&qualified).unwrap();
        assert_eq!(selected.structured["data"]["matches"].as_array().unwrap().len(), 1, "{}", selected.text);
        assert!(selected.text.contains("pub fn matched_path_or_any_parents"));

        std::fs::write(&path, "struct First;\nimpl First { pub fn matched_path_or_any_parents(&self) -> bool { true } }\nstruct Second;\nimpl Second { pub fn matched_path_or_any_parents(&self) -> bool { false } }\n").unwrap();
        let (session, context) = native(&root);
        let ambiguous = tool_search_output(&args, &session.cache, &session.session, &session.bloom, &context).unwrap();
        assert_eq!(ambiguous.structured["data"]["focus"]["status"], "ambiguous", "{}", ambiguous.text);
        assert_eq!(ambiguous.structured["data"]["focus"]["alternatives"].as_array().unwrap().len(), 2);
        assert!(!ambiguous.text.contains("connections for"), "ambiguous owners cannot claim one graph binding");
        let mut missing = args.clone();
        missing["focus"]["target"] = json!(format!("{}::missing_method", path.display()));
        let absent = tool_search_output(&missing, &session.cache, &session.session, &session.bloom, &context).unwrap();
        assert!(absent.structured["data"]["matches"].as_array().unwrap().is_empty());
        assert!(["not_found", "unavailable"].contains(&absent.structured["data"]["focus"]["status"].as_str().unwrap()));
        assert!(absent.text.contains("No exact eligible focused declaration"));
    }

    #[test]
    fn empty_target_keeps_capture_eligible_without_a_ranked_render_origin() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("owner.ts");
        std::fs::write(&path, "class Owner { run() { return 1; } }\n").unwrap();
        let (session, context) = native(&root);
        let args = json!({"root":root,"scope":path,"query":"Missing","kind":"symbol",
            "focus":{"target":format!("{}::Missing",path.display())},"expand":2,
            "captureRanked":true,"retainRankedRender":true,"rankedRenderAllowance":4000});
        let output = tool_search_output(&args, &session.cache, &session.session, &session.bloom, &context).unwrap();
        assert_eq!(output.structured["data"]["focus"]["status"], "not_found", "{}", output.text);
        assert!(output.structured["data"]["matches"].as_array().unwrap().is_empty());
        assert!(output.text.contains("No exact eligible focused declaration"), "{}", output.text);
        assert!(output.search_capture.is_some(), "empty source candidates remain eligible for semantic enrichment");
        assert!(output.ranked_render_cursor.is_none());
        assert!(output.ranked_render_unavailable.is_some());
    }

    #[test]
    fn explicit_caller_focus_shows_test_callback_assertions_without_changing_default() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("lib.ts");
        std::fs::write(&target, "export function Wanted() { return 1; }\nexport function Caller() { return Wanted(); }\n").unwrap();
        let test = root.join("lib.test.ts");
        let source = "describe('suite', () => {\n  test('first', () => {\n    const value = Wanted();\n    assert.equal(value, 1);\n  });\n  test('second', () => { const value = Wanted(); assert.equal(value, 2); });\n});\n";
        std::fs::write(&test, source).unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let mut args = json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"target":format!("{}::Wanted", target.display())},"retainRankedRender":true});
        let ordinary = call(&args).unwrap();
        assert!(ordinary.text.contains("tests: 2 caller candidate(s) excluded by default"), "{}", ordinary.text);
        assert!(!ordinary.text.contains("assert.equal(value"), "{}", ordinary.text);
        args["focus"]["evidence"] = json!(["callers"]);
        let focused = call(&args).unwrap();
        assert!(focused.text.contains("assert.equal(value, 1)"), "{}", focused.text);
        assert!(focused.text.contains("assert.equal(value, 2)"), "{}", focused.text);
        assert!(!focused.text.contains("excluded by default"), "{}", focused.text);
        assert!(focused.text.contains("target binding unverified"), "{}", focused.text);
        let rows = focused.structured["data"]["sourceRows"].as_array().unwrap();
        for line in [2, 3, 4, 5, 6] {
            assert!(rows.iter().any(|row| row["path"] == "lib.test.ts"
                && row["line"] == line && row["text"] == source.lines().nth(line - 1).unwrap()),
                "missing callback row {line}: {}", focused.text);
        }
        assert!(focused.source_snapshots.iter().any(|snapshot|
            snapshot.canonical_path == test.to_str().unwrap() && snapshot.text == source),
            "the visible test rows need their original source snapshot for hash validation");
        assert_eq!(focused.structured["data"]["remainingGroups"], 0, "{}", focused.text);
    }

    #[test]
    fn caller_focus_keeps_distinct_same_row_callback_identities_without_inventing_row_ownership() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("lib.ts");
        std::fs::write(&target, "export function Wanted() { return 1; }\n").unwrap();
        let source = "describe('suite', () => { test('one', () => { const x = Wanted(); assert.equal(x, 1); }); test('two', () => { const y = Wanted(); assert.equal(y, 2); }); });\n";
        std::fs::write(root.join("lib.test.ts"), source).unwrap();
        let (native, context) = native(&root);
        let output = tool_search_output(&json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"target":format!("{}::Wanted", target.display()),"evidence":["callers"]},
            "retainRankedRender":true}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.text.contains("assert.equal(x, 1)") && output.text.contains("assert.equal(y, 2)"), "{}", output.text);
        assert_eq!(output.text.matches("test-file invocation candidate — immediate callable bytes").count(), 2, "{}", output.text);
        assert!(output.text.contains("physical rows may also contain adjacent callbacks"), "{}", output.text);
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        let shared = rows.iter().filter(|row| row["path"] == "lib.test.ts" && row["line"] == 1).collect::<Vec<_>>();
        assert_eq!(shared.len(), 1, "{}", output.text);
        assert_eq!(shared[0]["text"], source.trim_end());
        assert_eq!(output.structured["data"]["remainingGroups"], 0, "{}", output.text);
    }

    #[test]
    fn requested_test_caller_oversize_reports_read_handoff_without_assertion_credit() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("lib.ts");
        std::fs::write(&target, "export function Wanted() { return 1; }\n").unwrap();
        let test = root.join("lib.test.ts");
        let source = format!("test('large', () => {{\n  const value = Wanted();\n  assert.equal(value, '{}');\n}});\n", "x".repeat(2000));
        std::fs::write(&test, &source).unwrap();
        let (native, context) = native(&root);
        let args = json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"target":format!("{}::Wanted", target.display()),"evidence":["callers"]},
            "retainRankedRender":true});
        let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.text.contains("assertion context unavailable") && output.text.contains("Exact source: read("), "{}", output.text);
        assert!(!output.text.contains(&"x".repeat(100)), "{}", output.text);
        assert!(output.structured["data"]["remainingGroups"].as_u64().unwrap() > 0, "{}", output.text);
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        assert!(!rows.iter().any(|row| row["path"] == "lib.test.ts"), "{rows:?}");
        assert!(output.structured["data"]["cursor"].is_null(), "no cursor can advance a permanently withheld assertion");
        assert!(output.ranked_render_unavailable.is_none(), "pending assertion context is not whole-render refusal");
        let origin = output.ranked_render_cursor.as_ref().unwrap();
        let refit = json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":300});
        let first = tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).unwrap();
        let repeat = tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert_eq!(first.text, repeat.text);
        assert!(first.text.contains("assertion context unavailable") && first.text.contains("Exact source: read("), "{}", first.text);
        assert!(first.structured["data"]["cursor"].is_null());
        std::fs::write(&test, source.replace("const value", "const other")).unwrap();
        assert!(tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).is_err(),
            "retained source drift must invalidate the read handoff and source identity");
    }

    #[test]
    fn class_comments_continue_until_all_attached_source_is_delivered() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("fixture.ts");
        let mut lines = vec!["/** Keep state across callbacks; replacing this instance loses pending work. */".to_string(),
            "export class ContextFixture {".to_string()];
        lines.extend((0..160).map(|index| format!("  field{index} = 0;")));
        lines.extend(["  /** This updates local state only; persistence must finish separately. */".into(),
            "  prepare(): number { return this.field0; }".into(), "}".into()]);
        std::fs::write(&target, lines.join("\n") + "\n").unwrap();
        let (native, context) = native(&root);
        let mut args = json!({"root":root,"scope":root,"query":"ContextFixture","kind":"symbol",
            "focus":{"target":format!("{}::ContextFixture",target.display()),"evidence":[]},"retainRankedRender":true});
        let mut delivered = std::collections::BTreeSet::new();
        for page in 0..5 {
            let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
            let before = delivered.len();
            let mut unique = std::collections::HashSet::new();
            for row in output.structured["data"]["sourceRows"].as_array().unwrap() {
                let line = row["line"].as_u64().unwrap() as usize;
                assert!(unique.insert(line));
                assert_eq!(row["text"].as_str().unwrap(), lines[line - 1]);
                delivered.insert(line);
            }
            assert!(delivered.len() > before, "continuation must deliver new target rows");
            let remaining = output.structured["data"]["remainingGroups"].as_u64().unwrap();
            if remaining == 0 {
                assert!(delivered.contains(&1) && delivered.contains(&163), "class/method comments cannot disappear behind complete headers: {delivered:?}");
                assert!((2..=162).chain([164]).all(|line| delivered.contains(&line)));
                assert!(output.structured["data"]["cursor"].is_null());
                return;
            }
            let cursor = output.structured["data"]["cursor"].as_str().expect("affordable pending target comments need continuation");
            args = json!({"root":root,"cursor":cursor});
            assert!(page < 4, "bounded fixture failed to finish");
        }
    }

    #[test]
    fn class_comment_shared_oversized_row_hands_off_affected_signature_without_a_cursor() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("shared.ts");
        let source = format!("class Shared {{\n  good() {{ return 1; }}\n  /** {} */ bad(\n    value: number\n  ): number {{ return value; }}\n}}\n", "x".repeat(1100));
        std::fs::write(&path, source).unwrap();
        let (native, context) = native(&root);
        let args = json!({"root":root,"scope":root,"query":"Shared","kind":"symbol",
            "focus":{"target":format!("{}::Shared", path.display()),"evidence":[]},"retainRankedRender":true});
        let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.text.contains("good()"), "{}", output.text);
        assert!(output.structured["data"]["cursor"].is_null(), "an oversized comment row also refuses the coupled complete header: {}", output.text);
        assert!(output.text.contains(&format!("{}:3..5", path.display())), "{}", output.text);
        assert_eq!(output.structured["data"]["remainingGroups"], json!(1));
        assert!(output.ranked_render_unavailable.is_none());
        assert!(!output.structured["data"]["sourceRows"].as_array().unwrap().iter()
            .any(|row| (3..=5).contains(&row["line"].as_u64().unwrap())));
    }

    #[test]
    fn class_comment_safeguards_keep_source_and_support_target_only_handoffs() {
        for safeguard in ["rows", "line", "page"] { for no_lanes in [false, true] { for member in [false, true] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let path = root.join("comments.ts");
            let comment = match safeguard {
                "rows" => format!("/**\n{} */\n", " * indivisible rationale\n".repeat(160)),
                "line" => format!("/** {} */\n", "x".repeat(1100)),
                _ => format!("/**\n{} */\n", format!(" * {}\n", "x".repeat(200)).repeat(100)),
            };
            let comment_start = if member { 5 } else { 1 };
            let comment_end = comment_start + comment.lines().count() as u64 - 1;
            let source = if member {
                format!("export class CommentTarget {{\n  kept = 1;\n  /** Affordable method contract. */\n  safe() {{ return this.kept; }}\n{comment}  run() {{ return this.kept; }}\n}}\n")
            } else {
                format!("{comment}export class CommentTarget {{\n  kept = 1;\n  /** Affordable method contract. */\n  run() {{ return this.kept; }}\n}}\n")
            };
            std::fs::write(&path, &source).unwrap();
            let (native, context) = native(&root);
            let args = json!({"root":root,"scope":root,"query":"CommentTarget","kind":"symbol",
                "focus":{"target":format!("{}::CommentTarget", path.display()),"evidence":[]},"retainRankedRender":true});
            let output = if no_lanes {
                let result = crate::search::symbol::search("CommentTarget", &root, None, None, false).unwrap();
                let evidence = RetainedRanked::new(root.clone(), &args, Collection::Symbol { result, candidate_capped: false, lanes: None },
                    &json!({"kind":"symbol","query":"CommentTarget"})).unwrap();
                let cursor = Arc::new(RankedCursor { evidence, progress: Progress::default() });
                let refit = ranked_cursor_output(&json!({"root":root,"retainRankedRender":true,"rankedRenderAllowance":450}),
                    cursor.clone(), &native.cache, &native.session, &context).unwrap();
                assert!(ranked_estimated_chargeable(&refit) <= 450, "{}", refit.text);
                assert!(!refit.structured["data"]["sourceRows"].as_array().unwrap().is_empty());
                ranked_cursor_output(&json!({"root":root,"retainRankedRender":true}), cursor, &native.cache, &native.session, &context).unwrap()
            } else {
                tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap()
            };
            assert!(output.text.contains("kept = 1") && output.text.contains("Affordable method contract"), "{safeguard}/{no_lanes}: {}", output.text);
            if safeguard == "page" {
                let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
                assert!((comment_start..=comment_end).all(|line| rows.iter().any(|row| row["line"].as_u64() == Some(line))), "dense matching comments fit the existing nonblank allowance: {}", output.text);
                assert!(output.structured["data"]["cursor"].is_null());
                assert_eq!(output.structured["data"]["remainingGroups"], json!(0));
                assert!(ranked_estimated_chargeable(&output) <= 4000);
                continue;
            }
            assert!(output.text.contains("Attached declaration comment unavailable") && output.text.contains("Exact source: read("), "{}", output.text);
            assert!(!output.text.contains("Signature-only exception"));
            let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
            assert!(!rows.is_empty());
            assert!(rows.iter().all(|row| !(comment_start..=comment_end).contains(&row["line"].as_u64().unwrap())), "withheld comments earn no source authority: {rows:?}");
            assert_eq!(output.structured["data"]["remainingGroups"], json!(1));
            assert!(output.structured["data"]["cursor"].is_null(), "{safeguard}/{no_lanes}: {}", output.text);
            assert!(output.ranked_render_unavailable.is_none(), "useful partial source is not a whole-render refusal");
            assert!(ranked_estimated_chargeable(&output) <= 4000);
        }}}
    }

    #[test]
    fn class_comment_rows_advance_without_group_completion_before_mixed_handoff() {
        for byte_pressure in [false, true] {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("mixed.ts");
        let mut source = format!("/**\n{} */\nexport class Mixed {{\n", " * oversized class contract\n".repeat(160));
        for name in ["alpha", "beta"] {
            source.push_str("  /**\n");
            // Density no longer makes matching source unaffordable; the two
            // indivisible comments still compete for the 150-row cap.
            for _ in 0..80 {
                source.push_str(&format!("   * {name} contract{}\n", if byte_pressure { "x".repeat(140) } else { String::new() }));
            }
            source.push_str(&format!("   */\n  {name}() {{ return 1; }}\n"));
        }
        source.push_str("}\n");
        std::fs::write(&path, &source).unwrap();
        let callee = root.join("impossible.ts");
        std::fs::write(&callee, format!("function impossible() {{\n  return '{}';\n}}\n", "x".repeat(1100))).unwrap();
        let result = crate::search::symbol::search("Mixed", &root, None, None, false).unwrap();
        result.sources.read_text(&callee).unwrap();
        let mut lanes = crate::search::lanes::LaneBundle::from_prepared(&result.matches[0], crate::search::lanes::SymbolLanes {
            callees: vec![crate::search::callees::DeclarationCandidate { file: callee, name: "impossible".into(),
                start_line: 1, end_line: 3, signature: None, declaration: None }], ..Default::default()
        }, "class".into(), Some(1));
        lanes.focus(&["callees".into()]);
        let args = json!({"root":root,"scope":root,"query":"Mixed","kind":"symbol","retainRankedRender":true});
        let evidence = RetainedRanked::new(root.clone(), &args, Collection::Symbol { result, candidate_capped: false, lanes: Some(lanes) },
            &json!({"kind":"symbol","query":"Mixed"})).unwrap();
        let (native, context) = native(&root);
        let first = ranked_cursor_output(&json!({"root":root,"retainRankedRender":true}), Arc::new(RankedCursor { evidence, progress: Progress::default() }),
            &native.cache, &native.session, &context).unwrap();
        assert!(first.text.contains("alpha contract") && !first.text.contains("beta contract"), "{}", first.text);
        assert_eq!(first.structured["data"]["remainingGroups"], json!(2));
        let cursor = first.structured["data"]["cursor"].as_str().expect("new target rows are useful even while both groups remain incomplete");
        let retained = native.session.get_ranked_cursor(cursor).unwrap();
        let before = retained.progress.clone();
        let searches = native.session.snapshot().searches;
        let (preview, proposed, _) = compose_ranked_projection(&retained.evidence, &before, &native.cache, 4000, true);
        let (repeat, repeated_progress, _) = compose_ranked_projection(&retained.evidence, &before, &native.cache, 4000, true);
        assert_eq!(preview.text, repeat.text);
        assert_eq!(preview.structured, repeat.structured);
        assert_eq!(proposed, repeated_progress);
        assert!(proposed.advances(&before));
        assert_eq!(native.session.get_ranked_cursor(cursor).unwrap().progress, before, "lookahead cannot credit a page that was not returned");
        assert_eq!(native.session.snapshot().searches, searches, "lookahead cannot rediscover evidence");
        let refused = tool_search_output(&json!({"root":root,"renderRanked":cursor,"rankedRenderAllowance":1}),
            &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(refused.ranked_render_unavailable.is_some() && refused.ranked_render_cursor.is_some());
        assert!(refused.structured["data"]["sourceRows"].as_array().unwrap().is_empty());
        assert!(refused.structured["data"]["cursor"].is_null());
        let next = tool_search_output(&json!({"root":root,"cursor":cursor}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(next.text.contains("beta contract") && !next.text.contains("oversized class contract"), "{}", next.text);
        assert_eq!(next.structured["data"]["remainingGroups"], json!(2));
        assert!(next.text.contains("Attached declaration comment unavailable") && (next.text.contains("callee form limited") || next.text.contains("callee context unavailable")), "{}", next.text);
        assert!(!next.structured["data"]["sourceRows"].as_array().unwrap().is_empty());
        assert!(next.structured["data"]["cursor"].is_null());
        assert!(next.ranked_render_unavailable.is_none());
        }
    }

    #[test]
    fn requested_callee_unrenderable_context_has_handoff_not_cursor() {
        for safeguard in ["source-line", "whole-card"] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let target = root.join("target.ts");
            std::fs::write(&target, "import { transform } from './callee';\nfunction independent(input) { return input + 1; }\nexport function Target(input) { return transform(input) + independent(input); }\n").unwrap();
            let mut source = String::from("export function transform(input) {\n");
            if safeguard == "source-line" {
                source.push_str(&format!("  input += '{}';\n", "x".repeat(2000)));
            } else {
                for _ in 0..120 { source.push_str(&format!("  input += '{}';\n", "x".repeat(150))); }
            }
            source.push_str("  return input;\n}\n");
            std::fs::write(root.join("callee.ts"), &source).unwrap();
            let (native, context) = native(&root);
            let args = json!({"root":root,"scope":root,"query":"Target","kind":"symbol",
                "focus":{"target":format!("{}::Target",target.display()),"evidence":["callees"]},"retainRankedRender":true});
            let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
            assert!(output.text.contains("return input + 1"), "independent evidence must survive: {}", output.text);
            assert!((output.text.contains("callee form limited") || output.text.contains("callee context unavailable")) && output.text.contains("Exact source: read("), "{safeguard}: {}", output.text);
            assert!(!output.text.contains(&"x".repeat(100)), "no incoherent partial body: {}", output.text);
            assert!(output.structured["data"]["remainingGroups"].as_u64().unwrap() > 0);
            assert!(output.structured["data"]["cursor"].is_null(), "{safeguard}: a cursor must not promise impossible context: {}", output.text);
            assert!(output.ranked_render_unavailable.is_none(), "nonempty partial evidence is not whole-render refusal");
            let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
            assert!(!rows.iter().any(|row| row["path"] == "callee.ts" && row["line"].as_u64().unwrap() > 1), "withheld rows cannot earn authority");
            let refit = json!({"root":root,"renderRanked":output.ranked_render_cursor.as_ref().unwrap(),"rankedRenderAllowance":500});
            let first = tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).unwrap();
            let repeated = tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).unwrap();
            assert_eq!(first.text, repeated.text);
            assert!(first.structured["data"]["cursor"].is_null(), "{}", first.text);
            assert!(first.text.contains("Exact source: read("), "{}", first.text);
        }
    }

    #[test]
    fn fresh_qualified_limit_on_completed_target_row_is_useful_without_source_completion() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("target.ts");
        let source = format!("export function Target(input) {{ return impossible(input); }} function impossible(input) {{\n  return input + '{}';\n}}\n", "x".repeat(2000));
        std::fs::write(&path, &source).unwrap();
        let (native, context) = native(&root);
        let first = tool_search_output(&json!({"root":root,"scope":root,"query":"Target","kind":"symbol",
            "focus":{"target":format!("{}::Target",path.display()),"evidence":["callees"]},"retainRankedRender":true}),
            &native.cache, &native.session, &native.bloom, &context).unwrap();
        let retained = native.session.get_ranked_cursor(first.ranked_render_cursor.as_ref().unwrap()).unwrap();
        let matched = retained.evidence.collection.result().matches.iter().find(|matched| matched.def_name.as_deref() == Some("Target")).unwrap();
        let key = GroupKey::Target(crate::search::lanes::target_key(matched));
        let mut prior = Progress::default();
        prior.record(key.clone(), &[(path.clone(), 1)], &[crate::search::RenderedSourceRow {
            path: path.clone(), line: 1, text: source.lines().next().unwrap().into() }], None);
        assert!(prior.complete.contains(&key));
        let origin = native.session.put_ranked_cursor(RankedCursor { evidence: retained.evidence.clone(), progress: prior.clone() }, None).unwrap();
        let request = json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":1000});
        let output = tool_search_output(&request, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.ranked_render_unavailable.is_none(), "fresh qualified limits are not empty refusal: {}", output.text);
        assert!(output.text.contains("candidate 1/1 — impossible") && output.text.contains("per-line safeguard")
            && output.text.contains("Exact source: read("), "{}", output.text);
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        assert!(!rows.is_empty() && rows.iter().all(|row| row["line"] == 1), "unsafe context gained source authority: {rows:?}");
        assert_eq!(output.structured["data"]["remainingGroups"], 1);
        assert!(output.structured["data"]["cursor"].is_null(), "a genuine source limit cannot create a futile cursor");
        assert_eq!(native.session.get_ranked_cursor(&origin).unwrap().progress, prior, "private preview advanced its origin");
        assert_eq!(tool_search_output(&request, &native.cache, &native.session, &native.bloom, &context).unwrap().text, output.text);
    }

    #[test]
    fn requested_callee_budget_deferral_advances_before_unrenderable_handoff() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("target.ts");
        let mut source = format!("function impossible(input) {{\n  return input + '{}';\n}}\nfunction affordable(input) {{\n", "x".repeat(2000));
        for index in 0..70 { source.push_str(&format!("  input += {index}; // retained calculation step\n")); }
        source.push_str("  return input;\n}\nexport function Target(input) { return impossible(input) + affordable(input); }\n");
        std::fs::write(&target, source).unwrap();
        let (native, context) = native(&root);
        let args = json!({"root":root,"scope":root,"query":"Target","kind":"symbol",
            "focus":{"target":format!("{}::Target",target.display()),"evidence":["callees"]},"retainRankedRender":true});
        let initial = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        let refit = json!({"root":root,"renderRanked":initial.ranked_render_cursor.as_ref().unwrap(),"rankedRenderAllowance":450});
        let first = tool_search_output(&refit, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(!first.text.contains("input += 69;"), "the operation must genuinely exceed this page allowance: {}", first.text);
        let cursor = first.structured["data"]["cursor"].as_str().expect("a source-safe operation deferred by this page must remain pageable");
        let tiny = tool_search_output(&json!({"root":root,"renderRanked":cursor,"rankedRenderAllowance":1}),
            &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(tiny.text.contains("No additional coherent ranked source group fits this render allowance"), "{}", tiny.text);
        assert!(!tiny.text.contains("do not fit the default ranked page"), "current-page refusal must not become permanent impossibility: {}", tiny.text);
        assert_eq!(tiny.structured["data"]["remainingGroups"], first.structured["data"]["remainingGroups"]);
        let next = tool_search_output(&json!({"root":root,"cursor":cursor}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(next.text.contains("input += 69;"), "{}", next.text);
        assert!(next.structured["data"]["remainingGroups"].as_u64().unwrap() < first.structured["data"]["remainingGroups"].as_u64().unwrap());
        assert!((next.text.contains("callee form limited") || next.text.contains("callee context unavailable")) && next.text.contains("Exact source: read("), "{}", next.text);
        assert!(next.structured["data"]["cursor"].is_null(), "after useful work advances, only the source-unrenderable context remains: {}", next.text);
    }

    #[test]
    fn requested_callee_combined_group_uses_actual_default_page_feasibility() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("target.ts");
        let mut source = String::new();
        for name in ["Left", "Right"] {
            source.push_str(&format!("class {name} {{\n  process(input) {{\n"));
            for _ in 0..55 { source.push_str(&format!("    input += 1; // {}\n", "padding".repeat(25))); }
            source.push_str("    return input;\n  }\n}\n");
        }
        source.push_str("function independent(input) { return input + 1; }\nexport function Target(worker, input) { return worker.process(input) + independent(input); }\n");
        std::fs::write(&target, &source).unwrap();
        let (native, context) = native(&root);
        let args = json!({"root":root,"scope":root,"query":"Target","kind":"symbol",
            "focus":{"target":format!("{}::Target",target.display()),"evidence":["callees"]},"retainRankedRender":true});
        let mut output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.text.contains("return input + 1"), "independent evidence must survive page one: {}", output.text);
        let retained = native.session.get_ranked_cursor(output.ranked_render_cursor.as_ref().unwrap()).unwrap();
        let collection = &retained.evidence.collection;
        assert!(crate::search::requested_context_handoffs(collection.result(), collection.lanes(), &Progress::default(), false).is_empty(),
            "each candidate must be individually renderable, or this does not test the combined group limit");
        let matched = collection.result().matches.iter().find(|matched| matched.is_definition && matched.def_name.as_deref() == Some("Target")).unwrap();
        let connections = &collection.lanes().unwrap().get(matched).unwrap().connections;
        let connection_index = connections.iter().position(|connection| connection.site.name == "process").unwrap();
        let connection = &connections[connection_index];
        assert_eq!(connection.candidates.len(), 2);
        let body_ranges = connection.candidates.iter().map(|candidate| (candidate.start_line, candidate.end_line)).collect::<HashSet<_>>();
        assert_eq!(body_ranges, HashSet::from([(2, 59), (62, 119)]), "both fixture methods must retain their whole body ranges");
        let key = GroupKey::Lane(crate::search::lanes::target_key(matched), "connections", connection_index);
        let mut seen = HashSet::new();
        let mut cursors = HashSet::new();
        let mut terminated = false;
        for page in 0..8 {
            let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
            for (ordinal, candidate) in connection.candidates.iter().enumerate() {
                let start = candidate.start_line as u64;
                let end = candidate.end_line as u64;
                // A minimum header is not context; any body row must belong to
                // the complete operation qualified on this very page.
                if rows.iter().any(|row| row["path"] == "target.ts" && row["line"].as_u64().is_some_and(|line| start < line && line <= end)) {
                    assert!(output.text.contains("receiver type unresolved"), "page {page}: {}", output.text);
                    assert!(output.text.contains(&format!("candidate {}/2 — {}; declaration candidate, target binding unverified:", ordinal + 1, candidate.name)), "page {page}: {}", output.text);
                    for line in start..=end {
                        let exact = source.lines().nth(line as usize - 1).unwrap();
                        assert!(rows.iter().any(|row| row["path"] == "target.ts" && row["line"].as_u64() == Some(line) && row["text"] == exact),
                            "page {page} omitted exact candidate {ordinal} row {line}: {}", output.text);
                        let printed = if line == start { exact.to_string() } else { format!("{line}: {exact}") };
                        assert!(output.text.contains(&printed), "page {page} did not print candidate {ordinal} row {line}: {}", output.text);
                    }
                    seen.insert(ordinal);
                }
            }
            let Some(cursor) = output.structured["data"]["cursor"].as_str().map(str::to_owned) else {
                assert_eq!(seen.len(), 2, "pagination exhausted before both whole bodies arrived: {}", output.text);
                assert_eq!(output.structured["data"]["remainingGroups"], json!(0), "minimum evidence cannot complete context: {}", output.text);
                terminated = true;
                break;
            };
            assert!(cursors.insert(cursor.clone()), "repeated cursor on page {page}: {cursor}");
            let next = native.session.get_ranked_cursor(&cursor).unwrap();
            assert!(Arc::ptr_eq(&next.evidence, &retained.evidence), "continuation must retain the same frozen evidence");
            assert!(next.progress.required.contains_key(&key), "candidate paging must retain the original carrier");
            for ordinal in 0..2 {
                assert_eq!(next.progress.delivered(&key, &crate::search::continuation::Delivery::Fulfilled(
                    crate::search::continuation::Obligation::CandidateContextAssociation(ordinal))), seen.contains(&ordinal),
                    "a minimum must not earn rich-context completion");
            }
            let before = next.progress.clone();
            output = tool_search_output(&json!({"root":root,"cursor":cursor,"retainRankedRender":true}),
                &native.cache, &native.session, &native.bloom, &context).unwrap();
            if let Some(after) = output.structured["data"]["cursor"].as_str() {
                assert!(native.session.get_ranked_cursor(after).unwrap().progress.advances(&before), "continuation stalled: {}", output.text);
            }
        }
        assert!(terminated, "fixture traversal exceeded eight actual pages; not exhaustion");
    }

    #[test]
    fn requested_callee_handoff_pressure_keeps_native_reply_bounded() {
        let mut failures = Vec::new();
        for candidates in [12, 80] {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let target = root.join("target.ts");
            let mut source = String::new();
            for index in 0..candidates {
                source.push_str(&format!("class Candidate{index} {{\n  process(input) {{\n    return input + '{}';\n  }}\n}}\n", "x".repeat(1100)));
            }
            source.push_str("function independent(input) { return input + 1; }\nexport function Target(worker, input) { return worker.process(input) + independent(input); }\n");
            std::fs::write(&target, source).unwrap();
            let (native, context) = native(&root);
            let args = json!({"root":root,"scope":root,"query":"Target","kind":"symbol",
                "focus":{"target":format!("{}::Target",target.display()),"evidence":["callees"]},"retainRankedRender":true});
            let initial = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
            let origin = initial.ranked_render_cursor.as_ref().unwrap();
            let retained = native.session.get_ranked_cursor(origin).unwrap();
            let collection = &retained.evidence.collection;
            let matched = collection.result().matches.iter().find(|matched| matched.is_definition && matched.def_name.as_deref() == Some("Target")).unwrap();
            let connections = &collection.lanes().unwrap().get(matched).unwrap().connections;
            let connection_index = connections.iter().position(|connection| connection.site.name == "process").unwrap();
            let connection = &connections[connection_index];
            let key = GroupKey::Lane(crate::search::lanes::target_key(matched), "connections", connection_index);
            assert_eq!(connection.candidates.len(), candidates, "the test must actually collect the pressured alternatives");
            let refit = tool_search_output(&json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":450}),
                &native.cache, &native.session, &native.bloom, &context).unwrap();
            let tight = tool_search_output(&json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":300}),
                &native.cache, &native.session, &native.bloom, &context).unwrap();
            let expected_origin = origin.to_string();
            // Inspect printed, qualified limits rather than accepting receipt
            // bookkeeping as proof that the caller received the exact source.
            let inspect = |output: &ToolOutput, allowance: u64, expected_origin: &str| {
                let exempt = output.structured["data"]["_matchingSourceSpans"].as_array().unwrap().iter().map(|span| {
                    span["endByte"].as_u64().unwrap().saturating_sub(span["startByte"].as_u64().unwrap())
                }).sum::<u64>();
                let cost = crate::types::estimate_tokens((output.text.len() as u64).saturating_sub(exempt));
                assert!(cost <= allowance, "candidates={candidates} allowance={allowance} native_tokens={cost}: {}", output.text);
                let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
                assert!(!rows.iter().any(|row| row["path"] == "target.ts" && row["line"].as_u64().is_some_and(|line|
                    (0..candidates).any(|index| line == (index * 5 + 3) as u64))), "withheld unsafe body rows earn no authority: {rows:?}");
                assert!(!output.text.contains(&"x".repeat(100)), "unsafe bodies must not be printed: {}", output.text);
                let lines = output.text.lines().collect::<Vec<_>>();
                let mut qualified = None;
                let mut block_start = 0;
                let mut shown = HashSet::new();
                let mut spans = HashSet::new();
                let mut captions = HashSet::new();
                let mut terminal = false;
                let mut terminal_ranges = HashSet::new();
                for (line_index, line) in lines.iter().enumerate() {
                    let line = line.trim();
                    if line == "Pending context:" {
                        assert!(output.structured["data"]["cursor"].is_null(), "recovery locators belong only on terminal pages");
                        terminal = true;
                        qualified = None;
                        continue;
                    }
                    if terminal {
                        assert!(!line.starts_with("candidate "), "a terminal locator is not a newly qualified candidate form");
                        if let Some((_, selector)) = line.split_once("read({path: ") {
                            let selector: String = serde_json::from_str(selector.strip_suffix("})").unwrap()).unwrap();
                            let (path, ranges) = selector.rsplit_once(':').unwrap();
                            assert_eq!(path, target.to_str().unwrap(), "terminal selectors must retain the canonical file");
                            for range in ranges.split(',') {
                                assert!(terminal_ranges.insert(range.to_string()), "duplicate terminal selector range");
                                assert!(connection.candidates.iter().any(|candidate| candidate.file == target
                                    && range == format!("{}..{}", candidate.start_line, candidate.end_line)),
                                    "terminal locator is not a frozen whole candidate operation: {range}");
                            }
                        }
                        continue;
                    }
                    if line.starts_with("candidate ") {
                        qualified = connection.candidates.iter().enumerate().find_map(|(ordinal, candidate)|
                            (line == format!("candidate {}/{} — {}; declaration candidate, target binding unverified:", ordinal + 1, candidates, candidate.name)).then_some(ordinal));
                        block_start = line_index;
                    }
                    if !line.contains("callee form limited:") && !line.contains("callee context unavailable:") { continue; }
                    assert!(captions.insert(line.to_string()), "duplicate source-limit caption: {line}");
                    assert!(line.contains("per-line safeguard"), "page pressure must not masquerade as a real source limit: {line}");
                    let ordinal = qualified.expect("a source-bound limit must retain its frozen candidate qualification");
                    let candidate = &connection.candidates[ordinal];
                    let index = (candidate.start_line as usize - 2) / 5;
                    assert_eq!(candidate.start_line as usize, index * 5 + 2);
                    assert_eq!(candidate.end_line as usize, index * 5 + 4);
                    let owner = format!("class Candidate{index} {{");
                    assert!(lines[block_start..line_index].iter().any(|line| line.contains(&owner)), "limit lost candidate hierarchy: {line}");
                    assert!(rows.iter().any(|row| row["path"] == "target.ts" && row["line"].as_u64() == Some((index * 5 + 1) as u64) && row["text"] == owner),
                        "limit lost exact candidate owner source: {line}");
                    assert!(output.text.contains("receiver type unresolved"), "binding uncertainty must survive on every limit page: {}", output.text);
                    let selector = line.split_once("read({path: ").unwrap().1.strip_suffix("})").unwrap();
                    let selector: String = serde_json::from_str(selector).unwrap();
                    let (path, ranges) = selector.rsplit_once(':').unwrap();
                    assert_eq!(path, target.to_str().unwrap(), "handoff selectors must retain their canonical file");
                    assert_eq!(candidate.file, target, "frozen candidate file must match its selector");
                    assert_eq!(ranges, format!("{}..{}", index * 5 + 2, index * 5 + 4), "limit must address this qualified candidate's whole operation");
                    assert!(spans.insert(ranges.to_string()), "each atomic selector range must appear at most once");
                    assert!(shown.insert(ordinal), "a candidate limit must appear at most once per page");
                }
                // Footer locators are bounded access, not candidate delivery.
                // Only qualified forms above the boundary enter `shown`.
                assert_eq!(output.structured["data"]["remainingGroups"], json!(1), "limits are not context completion");
                // pi-nav-native.ts::validateOutput reserves retained + refused
                // for empty projections, not meaningful partial evidence.
                assert_eq!(output.ranked_render_cursor.as_deref(), Some(expected_origin));
                assert!(output.ranked_render_unavailable.is_none(), "meaningful partial output is not whole-render refusal");
                assert_eq!(output.structured["completeness"]["complete"], false);
                assert!(output.structured["completeness"]["returned"].as_u64().unwrap() > 0);
                assert!(!rows.is_empty());
                if !shown.is_empty() {
                    assert!(output.structured["diagnostics"].as_array().unwrap().iter().any(|reason| reason.as_str().is_some_and(|reason| reason.contains("requires an exact source read"))), "delivered source-limit reasons belong in diagnostics");
                }
                shown
            };
            for (allowance, output) in [(4000, &initial), (450, &refit), (300, &tight)] {
                inspect(output, allowance, &expected_origin);
                let independent = output.text.contains("return input + 1;") && output.structured["data"]["sourceRows"].as_array().unwrap().iter()
                    .any(|row| row["text"] == "function independent(input) { return input + 1; }");
                if !independent { failures.push(format!("candidates={candidates} allowance={allowance} lost independent evidence: {}", output.text)); }
            }
            let mut output = initial;
            let mut page_origin = expected_origin;
            let mut seen = HashSet::new();
            let mut cursors = HashSet::new();
            let mut terminated = false;
            for page in 0..candidates + 2 {
                let shown = inspect(&output, 4000, &page_origin);
                assert!(!shown.is_empty(), "normal page {page} stalled before unseen source limits: {}", output.text);
                for ordinal in shown {
                    assert!(seen.insert(ordinal), "repeated candidate {ordinal} limit crowds out unseen candidates on page {page}: {}", output.text);
                }
                let Some(cursor) = output.structured["data"]["cursor"].as_str().map(str::to_owned) else {
                    assert_eq!(seen.len(), candidates, "exhausted before every frozen candidate's qualified source limit arrived: {}", output.text);
                    eprintln!("source-limit traversal candidates={candidates} pages={} newly_delivered={}", page + 1, seen.len());
                    terminated = true;
                    break;
                };
                assert!(seen.len() < candidates, "after every genuine limit arrives, no futile cursor may promise rich context: {}", output.text);
                assert!(cursors.insert(cursor.clone()), "repeated cursor on page {page}: {cursor}");
                let next = native.session.get_ranked_cursor(&cursor).unwrap();
                assert!(Arc::ptr_eq(&next.evidence, &retained.evidence), "paging must not rediscover or reorder frozen candidates");
                assert!(next.progress.required.contains_key(&key), "limits must retain the original carrier");
                assert!(!next.progress.complete.contains(&key), "limits must not complete rich context");
                for (ordinal, candidate) in connection.candidates.iter().enumerate() {
                    let limit = crate::search::continuation::Delivery::ContextLimit { ordinal,
                        source: (candidate.file.clone(), candidate.start_line, candidate.end_line), kind: crate::search::continuation::ContextLimitKind::SourceLine };
                    assert_eq!(next.progress.delivered(&key, &limit), seen.contains(&ordinal), "receipts must match actual qualified printed limits");
                    assert!(!next.progress.delivered(&key, &crate::search::continuation::Delivery::Fulfilled(
                        crate::search::continuation::Obligation::CandidateContextAssociation(ordinal))), "a limit is never rich-context completion");
                }
                let before = next.progress.clone();
                output = tool_search_output(&json!({"root":root,"cursor":cursor,"retainRankedRender":true}),
                    &native.cache, &native.session, &native.bloom, &context).unwrap();
                page_origin = cursor;
                if let Some(after) = output.structured["data"]["cursor"].as_str() {
                    assert!(native.session.get_ranked_cursor(after).unwrap().progress.advances(&before), "continuation stalled: {}", output.text);
                }
            }
            assert!(terminated, "fixture traversal exceeded its candidate bound; not exhaustion");
        }
        assert!(failures.is_empty(), "handoffs must share the allocated page without losing independent evidence:\n{}", failures.join("\n"));
    }

    #[test]
    fn requested_handoff_fitter_preserves_source_when_notice_cannot_fit() {
        let first = "callee context unavailable: source safeguard. Exact source: read({path: \"odd\\\"name.ts:2..5\"})\n".to_string();
        let second = "callee context unavailable: source safeguard. Exact source: read({path: \"other.ts:9..12\"})\n".to_string();
        let handoff = |caption| crate::search::ContextHandoff { caption, source: None };
        let groups = vec![vec![handoff(first.clone()), handoff(second.clone())], vec![handoff(first.clone())]];
        let source = "1: independent();\n";
        let mut output = source.to_string();
        let allowance = crate::types::estimate_tokens(output.len() as u64);
        let notice = crate::search::append_requested_context_handoffs(&mut output, &groups, allowance).unwrap();
        assert_eq!(output, source, "never cut source or append an over-budget notice");
        assert!(notice.contains("2 handoff detail(s) omitted"), "caller metadata must retain the truthful count: {notice}");
        let mut output = format!("{source}    {first}");
        let prefix = output.clone();
        assert!(crate::search::append_requested_context_handoffs(&mut output, &groups, 1000).is_none());
        assert!(output.starts_with(&prefix));
        assert_eq!(output.matches(first.trim()).count(), 1);
        assert_eq!(output.matches(second.trim()).count(), 1);

        let path = PathBuf::from("odd\"name.ts");
        let groups = vec![(0..100).map(|index| crate::search::ContextHandoff {
            caption: format!("callee context unavailable: candidate {index}; {}", "source safeguard ".repeat(20)),
            source: Some((path.clone(), index * 5 + 2, index * 5 + 4)),
        }).collect::<Vec<_>>()];
        let mut output = source.to_string();
        let notice = crate::search::append_requested_context_handoffs(&mut output, &groups, 80).unwrap();
        assert!(output.starts_with(source));
        assert!(crate::types::estimate_tokens(output.len() as u64) <= 80, "{output}");
        let selector = output.lines().find_map(|line| line.split_once("read({path: ")).unwrap().1.strip_suffix("})").unwrap();
        let selector: String = serde_json::from_str(selector).unwrap();
        let (shown_path, ranges) = selector.rsplit_once(':').unwrap();
        assert_eq!(shown_path, path.to_str().unwrap(), "compact selectors must preserve quoting and file identity");
        let ranges = ranges.split(',').collect::<Vec<_>>();
        assert!(!ranges.is_empty() && ranges.len() < 100, "exercise partial selector admission: {output}");
        for (index, range) in ranges.iter().enumerate() {
            assert_eq!(*range, format!("{}..{}", index * 5 + 2, index * 5 + 4), "preserve atomic ranges and their order");
        }
        assert!(notice.contains(&format!("{} handoff detail(s) omitted", 100 - ranges.len())));
        assert!(output.contains(&notice));
    }

    #[test]
    fn requested_test_callers_refit_repeat_and_page_without_partial_assertion_credit() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let target = root.join("lib.ts");
        std::fs::write(&target, "export function Wanted() { return 1; }\n").unwrap();
        let test = root.join("lib.test.ts");
        let source = (0..12).map(|index| format!("test('case {index}', () => {{\n  const value = Wanted();\n  assert.equal(value, {index});\n}});\n")).collect::<String>();
        std::fs::write(&test, &source).unwrap();
        let (native, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        let initial = call(&json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"target":format!("{}::Wanted", target.display()),"evidence":["callers"]},
            "retainRankedRender":true}));
        let origin = initial.ranked_render_cursor.as_ref().unwrap();
        let refit = json!({"root":root,"renderRanked":origin,"rankedRenderAllowance":300});
        let first = call(&refit);
        let repeat = call(&refit);
        assert_eq!(first.text, repeat.text);
        assert_eq!(first.structured["data"]["sourceRows"], repeat.structured["data"]["sourceRows"]);
        assert!(first.structured["data"]["remainingGroups"].as_u64().unwrap() > 0, "{}", first.text);
        let cursor = first.structured["data"]["cursor"].as_str().expect("next page must advance");
        let next = call(&json!({"root":root,"cursor":cursor,"retainRankedRender":true}));
        assert!(next.structured["data"]["remainingGroups"].as_u64().unwrap() < first.structured["data"]["remainingGroups"].as_u64().unwrap());
        let shown = [first.text.as_str(), next.text.as_str()].concat();
        for index in 0..12 { assert!(shown.contains(&format!("assert.equal(value, {index})")), "missing case {index}: {shown}"); }
        assert_eq!(next.structured["data"]["remainingGroups"], 0, "{}", next.text);
    }

    /// List focus keeps every requested category: unrequested evidence is never
    /// deleted, requested categories are presented in the supplied order, and
    /// each requested category carries an honest status. Scalar evidence stays
    /// accepted and normalizes to a one-item list.
    #[test]
    fn ranked_focus_list_retains_categories_and_presents_requested_first() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let path = root.join("lib.ts");
        std::fs::write(&path, "export function helper() { return 1; }\n\
            export function Wanted() { return helper(); }\n\
            export function Caller() { return Wanted(); }\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let caller_heading = "callers — name/alias candidates";
        let callee_heading = "call evidence —";
        let mut args = json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"target":format!("{}::Wanted", path.display())}});
        let baseline = call(&args).unwrap();
        assert!(baseline.text.contains(caller_heading), "{}", baseline.text);
        assert!(baseline.text.contains(callee_heading), "{}", baseline.text);
        args["focus"]["evidence"] = json!("callers");
        let retained = call(&args).unwrap();
        assert_eq!(retained.structured["data"]["focus"]["evidence"], json!(["callers"]));
        assert_eq!(retained.structured["data"]["focus"]["evidenceStatus"]["callers"],
            "bounded candidates; completeness and binding are not guaranteed");
        assert!(retained.text.contains(caller_heading), "{}", retained.text);
        assert!(retained.text.contains(callee_heading), "scalar focus deleted unrelated evidence: {}", retained.text);
        args["focus"]["evidence"] = json!(["callees", "callers", "callees"]);
        let ordered = call(&args).unwrap();
        assert_eq!(ordered.structured["data"]["focus"]["evidence"], json!(["callees", "callers"]));
        assert!(ordered.structured["data"]["focus"]["evidenceStatus"]["callees"].is_string());
        assert!(ordered.structured["data"]["focus"]["evidenceStatus"]["callers"].is_string());
        let callee_at = ordered.text.find(callee_heading).expect("callee evidence");
        let caller_at = ordered.text.find(caller_heading).expect("caller evidence");
        assert!(callee_at < caller_at, "requested order not presented: {}", ordered.text);
        let mut invalid = args.clone();
        invalid["focus"]["evidence"] = json!(["callers", "retry"]);
        assert!(call(&invalid).unwrap_err().contains("focus.evidence"));
    }

    /// Name-only targets resolve by exact identity across the admitted scope:
    /// qualified and plain spellings select a unique owner, several owners stay
    /// honest alternatives, and a missing name is never rescued lexically.
    #[test]
    fn ranked_focus_name_only_resolves_exact_identity_and_keeps_alternatives_honest() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        std::fs::write(root.join("one.ts"), "export function Wanted() { return 1; }\n\
            export class Worker { flush() { return 2; } }\n\
            export function WantedRetry() { return 3; }\n").unwrap();
        std::fs::write(root.join("two.ts"), "export function Wanted() { return 4; }\n").unwrap();
        std::fs::write(root.join("one.test.ts"), "test('candidate', () => { const value = Wanted(); assert.equal(value, 1); });\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let query = "which wanted value returns";
        let mut args = json!({"root":root,"scope":root,"query":query,"kind":"auto",
            "focus":{"target":"Wanted","evidence":["callers"]}});
        let ambiguous = call(&args).unwrap();
        assert_eq!(ambiguous.structured["data"]["focus"]["status"], "ambiguous");
        let alternatives = ambiguous.structured["data"]["focus"]["alternatives"].as_array().unwrap();
        assert_eq!(alternatives.len(), 2, "{}", ambiguous.text);
        assert_ne!(alternatives[0]["path"], alternatives[1]["path"]);
        assert!(!ambiguous.text.contains("assert.equal(value"), "ambiguous name must not select a single target: {}", ambiguous.text);
        std::fs::remove_file(root.join("two.ts")).unwrap();
        let resolved = call(&args).unwrap();
        assert_eq!(resolved.structured["data"]["focus"]["status"], "ok");
        assert_eq!(resolved.structured["data"]["matches"].as_array().unwrap().len(), 1);
        assert!(resolved.text.contains("assert.equal(value, 1)"), "{}", resolved.text);
        assert!(resolved.text.contains("target binding unverified"), "name-only focus cannot bind a lexical call: {}", resolved.text);
        args["focus"]["target"] = json!("Worker.flush");
        let qualified = call(&args).unwrap();
        assert_eq!(qualified.structured["data"]["focus"]["status"], "ok");
        assert_eq!(qualified.structured["data"]["matches"].as_array().unwrap().len(), 1);
        args["focus"]["target"] = json!("WantedNowhere");
        let missing = call(&args).unwrap();
        assert_eq!(missing.structured["data"]["focus"]["status"], "not_found");
        assert!(!missing.text.contains("# Wanted"), "{}", missing.text);
        assert!(!missing.text.contains("nearest real symbols shown"), "{}", missing.text);
    }

    /// Evidence-only focus emphasizes the ordinary connected candidates and
    /// selects no owner: the metadata carries no target and the candidates keep
    /// their lexical ordering.
    #[test]
    fn ranked_focus_evidence_only_emphasizes_connected_candidates_without_an_owner() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        std::fs::write(root.join("lib.ts"), "export function helper() { return 1; }\n\
            export function Wanted() { return helper(); }\n\
            export function Caller() { return Wanted(); }\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let output = call(&json!({"root":root,"scope":root,"query":"Wanted","kind":"symbol",
            "focus":{"evidence":["callers","documentation"]}})).unwrap();
        assert!(output.structured["data"]["focus"]["target"].is_null());
        assert_eq!(output.structured["data"]["focus"]["status"], "connected");
        assert_eq!(output.structured["data"]["focus"]["evidence"], json!(["callers", "documentation"]));
        assert_eq!(output.structured["data"]["focus"]["evidenceStatus"]["documentation"], "unavailable");
        assert_eq!(output.structured["data"]["focus"]["evidenceStatus"]["callers"],
            "bounded candidates; completeness and binding are not guaranteed");
        assert!(output.text.contains("Focus: connected candidates — connected"), "{}", output.text);
        assert!(output.text.contains("Evidence emphasis: callers, documentation;"), "{}", output.text);
        assert!(output.text.contains("# Wanted — lib.ts"), "{}", output.text);
        assert!(output.text.contains("callers — name/alias candidates"), "{}", output.text);
    }

    /// A focus without a subject and a path-only target are refused instead of
    /// guessed, while the existing absolute path validation stays intact.
    #[test]
    fn ranked_focus_refuses_empty_and_path_only_forms() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        std::fs::write(root.join("lib.ts"), "export function Wanted() { return 1; }\n").unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let empty = call(&json!({"root":root,"scope":root,"query":"Wanted","kind":"auto","focus":{}})).unwrap_err();
        assert!(empty.contains("focus requires a target or at least one evidence category"), "{empty}");
        let pathy = call(&json!({"root":root,"scope":root,"query":"Wanted","kind":"auto",
            "focus":{"target":"src/lib.ts"}})).unwrap_err();
        assert!(pathy.contains("cannot be a path"), "{pathy}");
        let outside = call(&json!({"root":root,"scope":root,"query":"Wanted","kind":"auto",
            "focus":{"target":"/etc/hosts::Wanted"}})).unwrap_err();
        assert!(outside.contains("outside the original requested scope"), "{outside}");
    }

    /// `Worker::flush` is a qualified name, not a relative pathname: the colon
    /// spelling selects the same exact identity as `Worker.flush`, keeps several
    /// owners as honest alternatives, never rescues a missing name, and leaves
    /// relative path spellings refused.
    #[test]
    fn ranked_focus_colon_qualified_names_resolve_like_dot_spellings() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let body = "export class Worker {\n    flush() { return 1; }\n}\n";
        std::fs::write(root.join("one.ts"), body).unwrap();
        std::fs::write(root.join("two.ts"), body).unwrap();
        let (session, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &session.cache, &session.session, &session.bloom, &context);
        let mut args = json!({"root":root,"scope":root,"query":"how does worker flush behave","kind":"auto",
            "focus":{"target":"Worker::flush"}});
        let ambiguous = call(&args).unwrap();
        assert_eq!(ambiguous.structured["data"]["focus"]["status"], "ambiguous");
        assert_eq!(ambiguous.structured["data"]["focus"]["alternatives"].as_array().unwrap().len(), 2);
        std::fs::remove_file(root.join("two.ts")).unwrap();
        let colon = call(&args).unwrap();
        assert_eq!(colon.structured["data"]["focus"]["status"], "ok");
        assert_eq!(colon.structured["data"]["matches"].as_array().unwrap().len(), 1);
        args["focus"]["target"] = json!("Worker.flush");
        let dot = call(&args).unwrap();
        assert_eq!(dot.structured["data"]["focus"]["status"], "ok");
        assert_eq!(dot.structured["data"]["matches"].as_array().unwrap().len(), 1);
        args["focus"]["target"] = json!("Worker::missing");
        let missing = call(&args).unwrap();
        assert_eq!(missing.structured["data"]["focus"]["status"], "not_found");
        assert!(!missing.text.contains("# Worker"), "{}", missing.text);
        assert!(!missing.text.contains("nearest real symbols shown"), "{}", missing.text);
        for spelling in ["src/one.ts::Worker.flush", "one.ts::Worker.flush"] {
            let mut relative = args.clone();
            relative["focus"]["target"] = json!(spelling);
            assert!(call(&relative).unwrap_err().contains("absolute"), "{spelling}");
        }
    }

    /// Corpus admission belongs to ranked discovery: widened `all` visibility and
    /// text (content/regex) discovery may carry it, explicit audits and legacy
    /// callers may not.
    #[test]
    fn corpus_admission_is_legal_for_widened_and_text_discovery() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = Arc::new(BloomFilterCache::new());
        let admission = json!({ "root": root, "files": [], "policyDigest": "a".repeat(64),
            "policyFiles": [{ "path": root.join(".pi-navigation.json"), "digest": null }] });
        let accepted = [
            json!({ "query": "token", "kind": "content", "scope": root, "corpusAdmission": admission }),
            json!({ "query": "token", "kind": "regex", "scope": root, "corpusAdmission": admission }),
            json!({ "query": "token", "kind": "symbol", "scope": root, "visibility": "all", "corpusAdmission": admission }),
        ];
        for args in accepted {
            let error = tool_search(&args, &cache, &session, &bloom).unwrap_err();
            assert!(!error.contains("ranked-discovery-only"), "{args}: {error}");
        }
        let rejected = [
            json!({ "pattern": "token", "output": "matches", "paths": [root], "corpusAdmission": admission }),
            json!({ "query": "token", "kind": "callers", "scope": root, "corpusAdmission": admission }),
        ];
        for args in rejected {
            let error = tool_search(&args, &cache, &session, &bloom).unwrap_err();
            assert!(error.contains("ranked-discovery-only"), "{args}: {error}");
        }
    }
    #[test]
    fn file_subject_retains_real_import_sites_and_rejects_excluded_importers_and_drift() {
        use sha2::{Digest, Sha256};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join(".pi-navigation.json"), "{}").unwrap();
        std::fs::create_dir(root.join("private")).unwrap();
        std::fs::write(root.join("subject.ts"), "export function Widget() { return 1; }\nimport './side';\nexport { Other as Alias } from './other';\nimport './later';\n").unwrap();
        std::fs::write(root.join("side.ts"), "export const side = 1;\n").unwrap();
        std::fs::write(root.join("other.ts"), "export const Other = 2;\n").unwrap();
        std::fs::write(root.join("caller.ts"), "import {\n  Widget as Local\n} from './subject';\nexport function run() { return Local(); }\n").unwrap();
        std::fs::write(root.join("private/hidden.ts"), "import { Widget } from '../subject';\n").unwrap();
        let admission = json!({"root":root,"files":["subject.ts","side.ts","other.ts","caller.ts"],
            "policyDigest":"a".repeat(64), "policyFiles":[{"path":root.join(".pi-navigation.json"),
                "digest":format!("{:x}", Sha256::digest(b"{}"))}]});
        let (native, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &native.cache, &native.session, &native.bloom, &context);
        let args = json!({"root":root,"query":"subject.ts","kind":"file",
            "fileSubject":{"path":"subject.ts","syntax":"auto"},"corpusAdmission":admission,"captureRanked":true});
        let output = call(&args).unwrap();
        assert!(output.structured.to_string().contains("Widget"), "{}", output.text);
        let facts = output.structured["data"]["fileFacts"].as_array().unwrap();
        assert!(facts.iter().any(|fact| fact["specifier"] == "./side" && fact["bindings"].as_array().unwrap().is_empty() && fact["status"] == "resolved"));
        assert!(facts.iter().any(|fact| fact["reexport"] == true && fact["destination"] == root.join("other.ts").to_string_lossy().as_ref()));
        assert!(facts.iter().any(|fact| fact["incoming"] == true && fact["startLine"] == 1 && fact["endLine"] == 3
            && fact["statement"] == "import {\n  Widget as Local\n} from './subject';"));
        for row in output.structured["data"]["sourceRows"].as_array().unwrap() {
            let path = root.join(row["path"].as_str().unwrap());
            let source = std::fs::read_to_string(path).unwrap();
            assert_eq!(source.lines().nth(row["line"].as_u64().unwrap() as usize - 1).unwrap(), row["text"].as_str().unwrap());
        }
        assert!(output.source_snapshots.iter().any(|snapshot| snapshot.canonical_path.ends_with("caller.ts")));
        assert!(output.source_snapshots.iter().all(|snapshot| !snapshot.canonical_path.ends_with("hidden.ts")));
        assert!(!output.text.contains("hidden.ts"), "{}", output.text);
        let mut excluded = args.clone(); excluded["fileSubject"]["path"] = json!("private/hidden.ts"); excluded["query"] = json!("private/hidden.ts");
        assert!(call(&excluded).unwrap_err().contains("outside the admitted"));
        assert!(output.search_capture.is_some(), "{:?}", output.search_capture_unavailable);
        let capture = native.session.take_ranked_capture(output.search_capture.as_ref().unwrap()).unwrap();
        capture.validate(&args, &context).unwrap();
        std::fs::write(root.join("later.ts"), "export const later = true;\n").unwrap();
        capture.validate(&args, &context).unwrap(); // unadmitted new files cannot rewrite the admitted answer
        std::fs::remove_file(root.join("later.ts")).unwrap();
        std::fs::write(root.join("subject.ts"), "export function Widget() { return 2; }\nimport './side';\nexport { Other as Alias } from './other';\nimport './later';\n").unwrap();
        assert!(capture.validate(&args, &context).unwrap_err().contains("source changed"));
    }

    #[test]
    fn file_subject_preserves_question_and_retained_cursor_without_rediscovery() {
        use sha2::Digest;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join(".pi-navigation.json"), "{}").unwrap();
        std::fs::write(root.join("target.ts"), "export function parseToken(value: string) { return value.trim(); }\nimport './side';\n").unwrap();
        std::fs::write(root.join("side.ts"), "export const side = 1;\n").unwrap();
        let (native, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &native.cache, &native.session, &native.bloom, &context);
        let question = "How does parseToken trim its input?";
        let admission = json!({"root":root,"files":["target.ts","side.ts"],"policyDigest":"a".repeat(64),
            "policyFiles":[{"path":root.join(".pi-navigation.json"),"digest":format!("{:x}",sha2::Sha256::digest(b"{}"))}]});
        let args = json!({"root":root,"query":question,"kind":"file",
            "fileSubject":{"path":"target.ts","syntax":"auto","question":question},"captureRanked":true,"budget":800,"corpusAdmission":admission});
        let output = call(&args).unwrap();
        assert_eq!(output.structured["data"]["query"], question);
        assert!(output.structured["data"]["matches"].as_array().unwrap().iter().any(|item| item["symbol"] == "parseToken"));
        let mut unmatched = args.clone();
        unmatched["query"] = json!("Where is quantum friction orchestration?");
        unmatched["fileSubject"]["question"] = unmatched["query"].clone();
        let unmatched = call(&unmatched).unwrap();
        assert!(unmatched.structured["data"]["fileFacts"].as_array().unwrap().iter().any(|fact| fact["specifier"] == "./side"),
            "empty behavior matches must not erase FILE facts: {}", unmatched.text);
        assert!(output.search_capture.is_some(), "capture unavailable: {:?}; output={}", output.search_capture_unavailable, output.text);
        let capture = native.session.take_ranked_capture(output.search_capture.as_ref().unwrap()).unwrap();
        assert_eq!(capture.collection.file().unwrap().subject, root.join("target.ts"));
        let reads = capture.collection.result().sources.counters().0;
        let mut retry = args.clone(); retry["captureRanked"] = json!(false); retry["resumeRanked"] = json!("taken");
        // The capture was consumed above; no silent rerun may replace it.
        assert!(call(&retry).is_err());
        assert_eq!(capture.collection.result().sources.counters().0, reads);
        let mut excluded = args.clone(); excluded["fileSubject"]["path"] = json!("missing.ts");
        assert!(call(&excluded).is_err());
    }
    #[test]
    fn file_only_cursor_pages_same_line_sites_without_another_search() {
        use sha2::Digest;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join(".pi-navigation.json"), "{}").unwrap();
        let source = (0..8).map(|index| format!("import './part{index}';\n")).collect::<String>()
            + "import './part0'; import './part1';\n";
        std::fs::write(root.join("subject.ts"), source).unwrap();
        for index in 0..8 { std::fs::write(root.join(format!("part{index}.ts")), "export const value = 1;\n").unwrap(); }
        let files = std::iter::once("subject.ts".to_string()).chain((0..8).map(|index| format!("part{index}.ts"))).collect::<Vec<_>>();
        let admission = json!({"root":root,"files":files,"policyDigest":"a".repeat(64),
            "policyFiles":[{"path":root.join(".pi-navigation.json"),"digest":format!("{:x}",sha2::Sha256::digest(b"{}"))}]});
        let (native, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &native.cache, &native.session, &native.bloom, &context);
        let initial = call(&json!({"root":root,"scope":root,"kind":"file","query":"subject.ts",
            "fileSubject":{"path":"subject.ts","syntax":"auto"}, "corpusAdmission":admission,
            "retainRankedRender":true,"rankedRenderAllowance":500})).unwrap();
        assert_eq!(native.session.snapshot().searches, 0, "a bare FILE has no invented lexical question");
        let mut facts = initial.structured["data"]["fileFacts"].as_array().unwrap().clone();
        let mut cursor = initial.structured["data"]["cursor"].as_str().expect("pending FILE facts require a cursor").to_string();
        for _ in 0..12 {
            let page = call(&json!({"root":root,"cursor":cursor,"corpusAdmission":admission,"rankedRenderAllowance":500,"retainRankedRender":true})).unwrap();
            facts.extend(page.structured["data"]["fileFacts"].as_array().unwrap().iter().cloned());
            if let Some(next) = page.structured["data"]["cursor"].as_str() { cursor = next.to_string(); }
            else { break; }
        }
        assert_eq!(facts.len(), 10, "same-line sites need separate byte identities and receipts");
        assert_eq!(facts.iter().filter(|fact| fact["startLine"] == 9).count(), 2);
        assert_eq!(native.session.snapshot().searches, 0, "cursor must not rediscover");
    }
    #[test]
    fn file_subject_negative_resolution_probe_invalidates_capture() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("subject.ts"), "import './later';\n").unwrap();
        let (native, context) = native(&root);
        let args = json!({"root":root,"kind":"file","query":"subject.ts",
            "fileSubject":{"path":"subject.ts","syntax":"auto"},"captureRanked":true});
        let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(output.structured["data"]["fileFacts"].as_array().unwrap().iter().any(|fact| fact["status"] == "unresolved-or-excluded"));
        let capture = native.session.take_ranked_capture(output.search_capture.as_ref().expect("negative probe must be retained")).unwrap();
        capture.validate(&args, &context).unwrap();
        std::fs::write(root.join("later.ts"), "export const later = true;\n").unwrap();
        assert!(capture.validate(&args, &context).unwrap_err().contains("source input changed"));
    }
    #[test]
    fn file_subject_never_promotes_an_independent_child_even_if_admitted() {
        use sha2::Digest;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join(".pi-navigation.json"), "{}").unwrap();
        std::fs::create_dir(root.join("child")).unwrap();
        std::fs::write(root.join("child/.pi-navigation.json"), "{}").unwrap();
        std::fs::write(root.join("subject.ts"), "import './child/hidden';\n").unwrap();
        std::fs::write(root.join("child/hidden.ts"), "import '../subject';\n").unwrap();
        let admission = json!({"root":root,"files":["subject.ts","child/hidden.ts"],"policyDigest":"a".repeat(64),
            "policyFiles":[{"path":root.join(".pi-navigation.json"),"digest":format!("{:x}",sha2::Sha256::digest(b"{}"))}]});
        let (native, context) = native(&root);
        let args = json!({"root":root,"kind":"file","query":"subject.ts",
            "fileSubject":{"path":"subject.ts","syntax":"auto"},"corpusAdmission":admission,"captureRanked":true});
        let output = tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
        let facts = output.structured["data"]["fileFacts"].as_array().unwrap();
        assert!(facts.iter().any(|fact| fact["status"] == "outside-owning-project" && fact["destination"].is_null()));
        assert!(!facts.iter().any(|fact| fact["incoming"] == true));
        assert!(output.search_capture.is_none(), "untracked child-owner policy cannot be retained");
    }
    #[test]
    fn file_subject_non_ts_code_has_live_deps_and_non_code_is_partial() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(root.join("src/helper.rs"), "pub fn compute_value() -> i32 { 42 }\n").unwrap();
        std::fs::write(root.join("src/main.rs"), "use crate::helper::compute_value;\npub fn run() -> i32 { compute_value() }\n").unwrap();
        std::fs::write(root.join("notes.txt"), "plain text file\n").unwrap();
        let (native, context) = native(&root);
        let rs_out = tool_search_output(&json!({"root":root,"kind":"file","query":"src/helper.rs",
            "fileSubject":{"path":"src/helper.rs","syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        let rs_facts = rs_out.structured["data"]["fileFacts"].as_array().unwrap();
        assert!(rs_facts.iter().any(|fact| fact["incoming"] == true && fact["path"].as_str().unwrap_or("").ends_with("src/main.rs")),
            "Rust FILE subject must surface incoming caller fact: {}", rs_out.text);
        let txt_out = tool_search_output(&json!({"root":root,"kind":"file","query":"notes.txt",
            "fileSubject":{"path":"notes.txt","syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(txt_out.text.contains("unsupported for this language"));
        assert_eq!(txt_out.structured["completeness"]["complete"], false);
        assert_eq!(txt_out.structured["data"]["fileFacts"].as_array().unwrap().len(), 0);
    }
    #[test]
    fn resumed_file_render_preserves_cursor_admission_descriptor() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("module.rs"), "pub fn run() { let retained = 1; }\n").unwrap();
        let (native, context) = native(&root);
        let call = |args: &Value| tool_search_output(args, &native.cache, &native.session, &native.bloom, &context);
        for visibility in ["project", "all"] {
            let mut args = json!({"root":root,"kind":"file","query":"module.rs","visibility":visibility,
                "fileSubject":{"path":"module.rs","syntax":"auto"},"captureRanked":true,"retainRankedRender":true});
            let first = call(&args).unwrap();
            args["captureRanked"] = json!(false);
            args["resumeRanked"] = json!(first.search_capture.as_ref().expect("live FILE capture"));
            let resumed = call(&args).unwrap();
            let descriptor = native.session.cursor_owner_data(resumed.ranked_render_cursor.as_ref().expect("retained FILE render"));
            assert_eq!(descriptor["rankedCursor"]["query"], "module.rs");
            assert_eq!(descriptor["rankedCursor"]["visibility"], visibility);
            assert_eq!(descriptor["rankedCursor"]["scope"], json!(root.join("module.rs")));
        }
    }

    #[test]
    fn file_packet_keeps_authored_target_separate_from_canonical_subject() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("source space")).unwrap();
        std::fs::write(root.join("source space/worker.ts"), "export function work() { return 3; }\n").unwrap();
        let (native, context) = native(&root);
        let path = root.join("source space/worker.ts");
        for query in ["worker.ts", "source space/worker.ts", "./source space/../source space/worker.ts"] {
            let output = tool_search_output(&json!({"root":root,"scope":"source space", "kind":"file","query":query,
                "fileSubject":{"path":path,"syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
            assert_eq!(output.structured["data"]["query"], query);
            assert!(output.text.contains("work"), "{}", output.text);
        }
        let bad = json!({"root":root,"kind":"file","query":"another question",
            "fileSubject":{"path":path,"syntax":"auto","question":"What does work return?"}});
        assert!(tool_search_output(&bad, &native.cache, &native.session, &native.bloom, &context).is_err());
    }

    #[test]
    fn file_source_rows_are_numbered_once_even_for_overlap_and_same_line_sites() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("subject.ts"), "import './one'; import './two';\nexport function run() {\n  import('./one');\n\n  return 1;\n}\n").unwrap();
        let (native, context) = native(&root);
        let output = tool_search_output(&json!({"root":root,"kind":"file","query":"subject.ts",
            "fileSubject":{"path":"subject.ts","syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let line = row["line"].as_u64().unwrap();
            assert!(seen.insert(line), "duplicate physical row {line}: {}", output.text);
            let source = row["text"].as_str().unwrap();
            let displayed = output.text.lines().filter(|text| {
                let text = text.trim_start();
                text.strip_prefix(&format!("{line}: ")).is_some_and(|text| text == source)
                    || text.strip_prefix(&format!("[{line}..")).and_then(|text| text.split_once("]: "))
                        .is_some_and(|(_, text)| text == source)
            }).count();
            assert_eq!(displayed, 1, "row {line}: {source}: {}", output.text);
        }
        assert!(output.text.contains("1: import './one'; import './two';"), "{}", output.text);
        assert!(output.text.contains("4: \n"), "blank row must be preserved: {}", output.text);
        assert_eq!(output.structured["data"]["fileFacts"].as_array().unwrap().len(), 2);
        let paths: std::collections::BTreeSet<_> = output.source_snapshots.iter().map(|snapshot| &snapshot.canonical_path).collect();
        assert_eq!(paths.len(), output.source_snapshots.len(), "FILE evidence must not duplicate declaration snapshots");
        let retained = tool_search_output(&json!({"root":root,"kind":"file","query":"subject.ts","retainRankedRender":true,
            "fileSubject":{"path":"subject.ts","syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
        let paths: std::collections::BTreeSet<_> = retained.source_snapshots.iter().map(|snapshot| &snapshot.canonical_path).collect();
        assert_eq!(paths.len(), retained.source_snapshots.len(), "retained FILE rendering must preserve unique snapshots");
    }

    #[test]
    fn file_renderer_skips_oversized_fact_and_delivers_later_independent_site() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("subject.ts"), format!("import '{}';\nimport './small';\n", "x".repeat(2400))).unwrap();
        let (native, context) = native(&root);
        let output = tool_search_output(&json!({"root":root,"kind":"file","query":"subject.ts",
            "fileSubject":{"path":"subject.ts","syntax":"auto"},"retainRankedRender":true,"rankedRenderAllowance":500}),
            &native.cache, &native.session, &native.bloom, &context).unwrap();
        let facts = output.structured["data"]["fileFacts"].as_array().unwrap();
        assert!(facts.iter().any(|fact| fact["specifier"] == "./small"), "{}", output.text);
        assert!(output.text.contains("2: import './small';"));
        let cursor = output.structured["data"]["cursor"].as_str().expect("oversized site remains pending");
        let next = tool_search_output(&json!({"root":root,"cursor":cursor,"retainRankedRender":true,"rankedRenderAllowance":500}),
            &native.cache, &native.session, &native.bloom, &context).unwrap();
        assert!(next.structured["data"]["cursor"].is_null(), "refusal must not offer a public cursor");
        assert!(next.ranked_render_unavailable.is_some(), "private fitting reports refusal without advancing evidence");
        assert!(next.ranked_render_cursor.is_some(), "retain the origin even when this projection is refused");
        assert_eq!(next.structured["completeness"]["complete"], false);
        assert_eq!(next.structured["completeness"]["returned"], 0);
        assert!(next.structured["data"]["sourceRows"].as_array().unwrap().is_empty());
    }

    #[test]
    fn file_without_question_preserves_rust_and_python_structure() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("module.rs"), "use crate::other;\n\npub fn run() -> u8 { 3 }\n").unwrap();
        std::fs::write(root.join("module.py"), "import other\n\ndef process():\n    return 3\n").unwrap();
        let (native, context) = native(&root);
        for (name, symbol) in [("module.rs", "run"), ("module.py", "process")] {
            let output = tool_search_output(&json!({"root":root,"kind":"file","query":name,
                "fileSubject":{"path":name,"syntax":"auto"}}), &native.cache, &native.session, &native.bloom, &context).unwrap();
            assert!(output.structured["data"]["matches"].as_array().unwrap().iter().any(|item| item["symbol"] == symbol), "{}", output.text);
            assert!(output.text.contains(symbol) && output.text.contains("live AST/outline dependency candidates across local files"), "{}", output.text);
            assert!(!output.structured["data"]["sourceRows"].as_array().unwrap().is_empty());
        }
    }
    #[test]
    fn file_intent_cannot_fall_through_audit_or_ordinary_search() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("subject.ts"), "export const value = 1;\n").unwrap();
        let (native, context) = native(&root);
        for args in [json!({"root":root,"kind":"file","query":"subject.ts","fileSubject":{"path":"subject.ts","syntax":"auto"},"output":"matches"}),
            json!({"root":root,"kind":"auto","query":"subject.ts","fileSubject":{"path":"subject.ts","syntax":"auto"}})] {
            assert!(tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).is_err());
        }
    }
}
