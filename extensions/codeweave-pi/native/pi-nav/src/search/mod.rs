mod alloc;
pub mod blast;
pub mod callees;
pub mod callers;
pub(crate) mod capture;
pub mod content;
pub(crate) mod continuation;
pub(crate) mod declarations;
pub mod deps;
pub mod facets;
pub mod fuzzy;
pub(crate) mod focus;
pub(crate) mod file_context;
pub mod glob;
pub mod grok;
pub mod lanes;
pub mod matches;
pub(crate) mod prepared;
pub mod rank;
pub mod siblings;
pub mod strip;
pub mod symbol;
pub mod truncate;

pub(crate) mod bindings;
mod bloom_walk;
mod callee_query;
pub mod scope;

use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use crate::cache::OutlineCache;
use crate::error::TilthError;
use crate::format;
use crate::read;
use crate::session::Session;
use crate::types::{estimate_tokens, FileType, Match, SearchResult};

/// Keep an exact-file search's own source identity visible rather than stripping it to "".
pub(crate) fn rel(path: &Path, scope: &Path) -> String {
    if path == scope {
        return path.file_name().map_or_else(
            || path.display().to_string(),
            |name| name.to_string_lossy().into_owned(),
        );
    }
    crate::format::rel(path, scope)
}

/// Foreground search candidates. An explicit file is an identity, not a basename glob.
pub(crate) struct ScopedFiles {
    pub paths: Vec<PathBuf>,
    pub complete: bool,
    pub reason: Option<crate::walk::StopReason>,
    pub diagnostics: Vec<String>,
}

pub(crate) fn scoped_files(
    scope: &Path,
    options: &crate::walk::WalkOptions,
) -> Result<ScopedFiles, String> {
    if scope.is_file() {
        let reason = if options
            .cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            Some(crate::walk::StopReason::Cancelled)
        } else if options
            .deadline
            .is_some_and(|deadline| std::time::Instant::now() >= deadline)
        {
            Some(crate::walk::StopReason::Deadline)
        } else {
            None
        };
        return Ok(ScopedFiles {
            paths: if reason.is_none() {
                vec![scope.to_path_buf()]
            } else {
                Vec::new()
            },
            complete: reason.is_none(),
            reason,
            diagnostics: Vec::new(),
        });
    }
    let walked = crate::walk::walk(scope, options)?;
    Ok(ScopedFiles {
        paths: walked
            .entries
            .into_iter()
            .filter(|entry| entry.kind == crate::walk::EntryKind::File)
            .map(|entry| scope.join(entry.path))
            .collect(),
        complete: walked.complete,
        reason: walked.reason,
        diagnostics: walked.diagnostics,
    })
}

/// A resolution decision can depend on an absent preferred file or a symlink
/// destination without ever reading its bytes. Keep these actual probes only.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SourceInputProbe {
    Missing,
    Present { canonical: PathBuf, file: bool, directory: bool, file_size: Option<u64> },
}

impl SourceInputProbe {
    fn observe(path: &Path) -> std::io::Result<Self> {
        match fs::metadata(path) {
            Ok(metadata) => Ok(Self::Present {
                canonical: path.canonicalize()?, file: metadata.is_file(), directory: metadata.is_dir(),
                file_size: metadata.is_file().then(|| metadata.len()),
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::Missing),
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug, Default, Clone)]
struct SourceInputs {
    probes: HashMap<PathBuf, SourceInputProbe>,
    path_bytes: usize,
    unavailable: Option<String>,
}

#[cfg(test)]
mod ranked_corpus_tests {
    use super::*;
    use serde_json::json;

    fn admission(root: &Path, files: &[&str]) -> serde_json::Value {
        let policy = root.join(".pi-navigation.json");
        fs::write(&policy, "{}").unwrap();
        json!({"corpusAdmission":{"root":root,"files":files,"policyDigest":"a".repeat(64),
            "policyFiles":[{"path":policy,"digest":format!("{:x}", Sha256::digest(b"{}"))}]}})
    }

    fn context(root: &Path) -> crate::dispatch::OperationContext {
        crate::dispatch::OperationContext { root: root.to_path_buf(), deadline: None,
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)), confine_to_root: true,
            read_format: crate::dispatch::ReadFormat::Plain }
    }

    #[test]
    fn ranked_corpus_excludes_candidates_and_callers_before_content_reads() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        for directory in ["private", "independent", "sibling"] { fs::create_dir(root.join(directory)).unwrap(); }
        fs::write(root.join("target.ts"), "export function Wanted() { return 7; }\n").unwrap();
        fs::write(root.join("sibling/caller.ts"), "import { Wanted } from '../target'; export function Caller() { return Wanted(); }\n").unwrap();
        fs::write(root.join("private/caller.ts"), "export function PrivateCaller() { return Wanted(); }\n").unwrap();
        fs::write(root.join("independent/caller.ts"), "export function Wanted() { return 'independent'; }\n").unwrap();
        let args = admission(&root, &["target.ts", "sibling/caller.ts"]);
        let sources = Arc::new(OperationSources::from_arguments(&args, &root).unwrap());
        let context = context(&root);
        let result = fuzzy::search("where does Wanted get its return value", &root, &[], crate::walk::Visibility::Project, sources.clone(), &context).unwrap();
        assert!(!result.result.matches.iter().any(|item| item.path.starts_with(root.join("private")) || item.path.starts_with(root.join("independent"))));
        let scoped = fuzzy::search("Wanted", &root.join("target.ts"), &[], crate::walk::Visibility::Project, sources.clone(), &context).unwrap();
        let targets = scoped.result.matches.iter().collect::<Vec<_>>();
        let lanes = lanes::collect(&targets, &scoped.result, &crate::index::bloom::BloomFilterCache::new(), crate::walk::Visibility::Project, &[], &context).unwrap();
        assert!(targets.iter().any(|target| lanes.get(target).is_some_and(|lane| lane.callers.iter().any(|caller| caller.path == root.join("sibling/caller.ts")))));
        let reads = sources.content_reads.lock().unwrap();
        assert!(reads.contains(&root.join("target.ts")) && reads.contains(&root.join("sibling/caller.ts")));
        assert!(reads.iter().all(|path| sources.admits(path, false)), "{reads:?}");
    }

    #[test]
    fn callback_reference_admission_and_retained_version_are_enforced() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("private")).unwrap();
        fs::write(root.join("target.ts"), "export function Wanted() { return 7; }\n").unwrap();
        let consumer = "import { Wanted as callback } from './target';\nexport function Register(api) {\n  api.register({\n    renderResult: callback,\n  });\n}\n";
        fs::write(root.join("consumer.ts"), consumer).unwrap();
        fs::write(root.join("private/consumer.ts"), consumer.replace("'./target'", "'../target'")).unwrap();
        let mut args = admission(&root, &["target.ts", "consumer.ts"]);
        args["query"] = json!("Wanted"); args["kind"] = json!("auto"); args["scope"] = json!(root.join("target.ts"));
        let sources = Arc::new(OperationSources::from_arguments(&args, &root).unwrap());
        let context = context(&root);
        let search = fuzzy::search("Wanted", &root.join("target.ts"), &[], crate::walk::Visibility::Project, sources.clone(), &context).unwrap();
        let targets = search.result.matches.iter().collect::<Vec<_>>();
        let bundle = lanes::collect(&targets, &search.result, &crate::index::bloom::BloomFilterCache::new(), crate::walk::Visibility::Project, &[], &context).unwrap();
        let references = targets.iter().flat_map(|target| bundle.get(target).unwrap().function_references.iter()).collect::<Vec<_>>();
        assert_eq!(references.len(), 1);
        assert_eq!(references[0].source.path, root.join("consumer.ts"));
        assert!(sources.content_reads.lock().unwrap().iter().all(|path| sources.admits(path, false)));
        let collection = capture::Collection::Fuzzy { search, route: "symbol inspection", lanes: Some(bundle) };
        let retained = continuation::RetainedRanked::new(root.clone(), &args, collection, &json!({"query":"Wanted","visibility":"project"})).unwrap();
        let next = json!({"cursor":"test", "corpusAdmission":args["corpusAdmission"]});
        retained.validate(&next, &context).unwrap();
        fs::write(root.join("consumer.ts"), consumer.replace("renderResult: callback", "renderResult: other")).unwrap();
        assert!(retained.validate(&next, &context).is_err(), "a stale reference must refuse continuation, not retain authority");
    }

    #[test]
    fn ranked_corpus_refuses_import_neighbor_bloom_and_symlink_reads() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("private")).unwrap();
        let text = "package probe\nfunc Caller() int { return Secret() }\n";
        fs::write(root.join("caller.go"), text).unwrap();
        fs::write(root.join("hidden.go"), "package probe\nfunc Secret() int { return 42 }\n").unwrap();
        fs::write(root.join("private/helper.ts"), "export function Secret() { return 42; }\n").unwrap();
        let args = admission(&root, &["caller.go", "target.ts"]);
        let sources = OperationSources::from_arguments(&args, &root).unwrap();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let _ = callees::connections(&root.join("caller.go"), text, crate::types::Lang::Go, Some((2,2)), None, &bloom, &sources);
        let imported = "import { Secret } from './private/helper'; export function Wanted() { return Secret(); }\n";
        fs::write(root.join("target.ts"), imported).unwrap();
        let _ = callees::connections(&root.join("target.ts"), imported, crate::types::Lang::TypeScript, Some((1,1)), None, &bloom, &sources);
        assert!(bloom_walk::read_with_sources(&root.join("hidden.go"), ["Secret"], &bloom, 100_000, Some(&sources)).is_none());
        assert!(sources.content_reads.lock().unwrap().is_empty(), "excluded candidates must never reach a content read");
        #[cfg(unix)] {
            fs::remove_file(root.join("target.ts")).unwrap();
            std::os::unix::fs::symlink(root.join("private/helper.ts"), root.join("target.ts")).unwrap();
            assert!(sources.read_text(&root.join("target.ts")).is_err());
            assert!(sources.content_reads.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn admitted_import_reads_bound_allocation_and_refuse_incomplete_capture() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("src")).unwrap();
        let main = root.join("src/lib.rs");
        let helper = root.join("src/helper.rs");
        let caller = "use crate::helper::helper;\npub fn run() { helper(); }\n";
        fs::write(&main, caller).unwrap();
        fs::File::create(&helper).unwrap().set_len(32 * 1024 * 1024).unwrap();
        let args = admission(&root, &["src/lib.rs", "src/helper.rs"]);
        let sources = OperationSources::from_arguments(&args, &root).unwrap();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        callees::connections(&main, caller, crate::types::Lang::Rust, None, None, &bloom, &sources);
        assert!(!sources.files.lock().unwrap().contains_key(&helper), "oversized imports must not enter the retained image");
        assert!(sources.capture_size().unwrap_err().contains("bounded source"));

        // A previously cached image must obey a later caller's smaller bound too.
        fs::write(&helper, "éé").unwrap();
        let cached = OperationSources::from_arguments(&args, &root).unwrap();
        assert_eq!(cached.read_text(&helper).unwrap().len(), 4);
        assert!(cached.read_text_bounded(&helper, 3).unwrap_err().to_string().contains("exceeds"));
        let fresh = OperationSources::from_arguments(&args, &root).unwrap();
        assert!(fresh.read_text_bounded(&helper, 2).unwrap_err().to_string().contains("exceeds"), "report the bound before decoding a truncated UTF-8 character");
        let exact = OperationSources::from_arguments(&args, &root).unwrap();
        assert_eq!(exact.read_text_bounded(&helper, 4).unwrap().as_str(), "éé");
        assert!(exact.capture_size().is_ok());
    }

    #[test]
    fn ranked_corpus_rechecks_policy_before_capture_and_cursor_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("target.ts"), "export function Wanted() { return 7; }\n").unwrap();
        let mut args = admission(&root, &["target.ts"]);
        args["query"] = json!("Wanted"); args["kind"] = json!("fuzzy"); args["scope"] = json!(root);
        let sources = Arc::new(OperationSources::from_arguments(&args, &root).unwrap());
        let context = context(&root);
        let search = fuzzy::search("Wanted", &root, &[], crate::walk::Visibility::Project, sources.clone(), &context).unwrap();
        let collection = capture::Collection::Fuzzy { search, route: "behavior discovery", lanes: None };
        let capture = capture::RankedCapture::new(root.clone(), &args, collection.clone()).unwrap();
        let retained = continuation::RetainedRanked::new(root.clone(), &args, collection, &json!({"query":"Wanted","visibility":"project"})).unwrap();
        let count = sources.content_reads.lock().unwrap().len();
        fs::write(root.join(".pi-navigation.json"), "{\"scope\":{\"exclude\":[\"target.ts\"]}}").unwrap();
        assert!(capture.validate(&args, &context).unwrap_err().contains("policy changed"));
        assert!(retained.validate(&json!({"cursor":"test", "corpusAdmission":args["corpusAdmission"]}), &context).unwrap_err().contains("policy changed"));
        assert_eq!(sources.content_reads.lock().unwrap().len(), count);
        assert_eq!(retained.collection.result().sources.content_reads.lock().unwrap().len(), count);
    }
    #[test]
    fn ranked_corpus_import_precedence_uses_retained_binder_not_legacy_probes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        for directory in ["src", "lib", "private"] { fs::create_dir(root.join(directory)).unwrap(); }
        let caller = "import { Wanted as Pick } from '../lib/wanted.js';\nimport { Hidden } from '../private/hidden';\nexport function Caller() { return Pick() + Hidden(); }\n";
        fs::write(root.join("src/caller.ts"), caller).unwrap();
        fs::write(root.join("lib/wanted.js"), "export function Wanted() { return 1; }\n").unwrap();
        fs::write(root.join("lib/wanted.js.ts"), "export function Wanted() { return 99; }\n").unwrap();
        fs::write(root.join("private/hidden.ts"), "export function Hidden() { return 42; }\n").unwrap();
        let args = admission(&root, &["src/caller.ts", "lib/wanted.js", "lib/wanted.js.ts"]);
        let sources = OperationSources::from_arguments(&args, &root).unwrap();
        let path = root.join("src/caller.ts");
        let content = sources.read_text(&path).unwrap();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let calls = callees::connections(&path, &content, crate::types::Lang::TypeScript, None, None, &bloom, &sources);
        let selected = calls.iter().find(|call| call.site.name == "Pick").unwrap();
        assert_eq!(selected.candidates.len(), 1);
        assert_eq!(selected.candidates[0].file, root.join("lib/wanted.js"));
        assert!(calls.iter().find(|call| call.site.name == "Hidden").unwrap().candidates.is_empty());
        assert!(sources.capture_size().is_ok());
        sources.validate_retained(&context(&root)).unwrap();
        let reads = sources.content_reads.lock().unwrap().clone();
        assert!(!reads.contains(&root.join("lib/wanted.js.ts")));
        assert!(!reads.contains(&root.join("private/hidden.ts")));
        // A new higher-precedence source changes census admission, before any
        // old retained image may be reopened under that different membership.
        fs::write(root.join("lib/wanted.ts"), "export function Wanted() { return 2; }\n").unwrap();
        let mut changed = args.clone();
        changed["corpusAdmission"]["files"].as_array_mut().unwrap().push(json!("lib/wanted.ts"));
        assert!(sources.validate_admission(&changed, &root).is_err());
        assert_eq!(*sources.content_reads.lock().unwrap(), reads);
        // Ordinary callers still use their old resolver and remain honestly
        // non-retainable when its precedence probes are not tracked.
        let ordinary = OperationSources::default();
        callees::connections(&path, caller, crate::types::Lang::TypeScript, None, None, &bloom, &ordinary);
        assert!(ordinary.capture_size().unwrap_err().contains("legacy explicit-extension"));
    }

    #[test]
    fn ranked_corpus_sibling_import_connections_remain_capturable() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("src")).unwrap();
        fs::create_dir(root.join("sibling")).unwrap();
        fs::write(root.join("src/target.ts"), "function Left() { return 1; }\nexport function Wanted() { return Left(); }\n").unwrap();
        let caller = "import { Wanted } from '../src/target';\nexport function Caller() { const first = Wanted(); return Wanted() + first; }\nexport function Outer() { function Inner() { return Wanted(); } return Inner(); }\n";
        fs::write(root.join("sibling/caller.ts"), caller).unwrap();
        let mut args = admission(&root, &["src/target.ts", "sibling/caller.ts"]);
        args["query"] = json!("Wanted"); args["kind"] = json!("auto"); args["scope"] = json!(root);
        let sources = Arc::new(OperationSources::from_arguments(&args, &root).unwrap());
        let context = context(&root);
        let search = fuzzy::search("Wanted", &root, &[], crate::walk::Visibility::Project, sources, &context).unwrap();
        let collection = capture::Collection::Fuzzy { search, route: "behavior discovery", lanes: None };
        let capture = capture::RankedCapture::new(root.clone(), &args, collection).unwrap();
        capture.validate(&args, &context).unwrap();
        // Resume adds this target's outgoing evidence after the initial capture,
        // as semantic selection does; it must not poison the retained baseline.
        let resumed = Arc::new(capture.collection.result().sources.fork());
        let path = root.join("sibling/caller.ts");
        let content = resumed.read_text(&path).unwrap();
        let calls = callees::connections(&path, &content, crate::types::Lang::TypeScript, Some((2, 2)), None, &crate::index::bloom::BloomFilterCache::new(), &resumed);
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|call| call.candidates.iter().any(|candidate| candidate.name == "Wanted" && candidate.file == root.join("src/target.ts"))));
        assert!(resumed.capture_size().is_ok(), "sibling/caller.ts::Caller invalidates capture: {:?}", resumed.capture_size());
        resumed.validate_retained(&context).unwrap();
        capture.validate(&args, &context).unwrap();
        let mut enriched = capture.collection.clone();
        enriched.result_mut().sources = resumed;
        let retained = continuation::RetainedRanked::new(root.clone(), &args, enriched, &json!({"query":"Wanted","visibility":"project"})).unwrap();
        let next = json!({"cursor":"test", "corpusAdmission":args["corpusAdmission"]});
        retained.validate(&next, &context).unwrap();
        fs::write(root.join("src/target.ts"), "export function Wanted() { return 2; }\n").unwrap();
        assert!(retained.validate(&next, &context).is_err(), "imported source drift must invalidate the enriched cursor");
    }

    #[test]
    fn ranked_corpus_rendering_uses_captured_text_for_scope_and_outline() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let code = root.join("source.ts");
        let document = root.join("guide.md");
        let before = format!("function Before() {{\n  needle();\n  needle();\n}}\n{}", "// padding to put this fixture above the outline threshold\n".repeat(50));
        fs::write(&code, &before).unwrap();
        fs::write(&document, "# Before docs\n\nneedle\n").unwrap();
        let sources = Arc::new(OperationSources::from_arguments(&admission(&root, &["source.ts", "guide.md"]), &root).unwrap());
        let result = content::search_with_sources("needle", &root, false, None, None, false, sources.clone(), Some(&context(&root))).unwrap();
        assert_eq!(result.matches.len(), 3);
        let reads = sources.content_reads.lock().unwrap().clone();

        // Even a populated shared cache must not substitute the later version.
        fs::write(&code, before.replace("Before", "After")).unwrap();
        fs::write(&document, "# After docs\n\nneedle\n").unwrap();
        let cache = OutlineCache::new();
        cache.get_or_parse(&code).unwrap();
        cache.get_or_compute(&code, fs::metadata(&code).unwrap().modified().unwrap(), || "[1-4] function After()".into());
        let code_matches = result.matches.iter().filter(|item| item.path == code).cloned().collect::<Vec<_>>();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        for count in [1, 2] {
            let mut output = String::new();
            format_matches(&code_matches[..count], &root, &cache, None, &bloom, &sources,
                &mut 0, &mut HashSet::new(), &mut output, &mut Vec::new(), &mut Vec::new());
            assert!(output.contains("Before"), "{output}");
            assert!(!output.contains("After"), "{output}");
        }
        for matches in [&result.matches[..], &[]] {
            let overview = basename_file_outline("source", matches, &root, &sources).unwrap();
            assert!(overview.contains("Before"), "{overview}");
            assert!(!overview.contains("After"), "{overview}");
        }
        let mut output = String::new();
        append_ranked_references_with_progress(&mut output, &mut Vec::new(), &result, None, &cache,
            4_000, None, &mut continuation::Progress::default(), &mut scope::RenderScopeCache::default());
        assert!(output.contains("Before docs"), "{output}");
        assert!(!output.contains("After"), "{output}");
        assert_eq!(*sources.content_reads.lock().unwrap(), reads, "formatting must reuse the captured bytes");
        assert!(sources.validate_retained(&context(&root)).is_err(), "later source drift still refuses reuse");
    }

    #[test]
    fn ranked_corpus_render_decorations_refuse_excluded_sources() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let code = root.join("excluded.ts");
        let document = root.join("excluded.md");
        fs::write(&code, "function Hidden() {\n  hidden();\n}\n").unwrap();
        fs::write(&document, "# Hidden\n\nsecret\n").unwrap();
        let sources = OperationSources::from_arguments(&admission(&root, &[]), &root).unwrap();
        assert!(get_outline_str(&code, &sources).is_none());
        assert!(find_enclosing_outline_idx(&code, 2, &sources).is_none());
        assert!(outline_context_for_match(&code, 2, &sources).is_none());
        assert!(enclosing_scope_label(&code, 2, &sources).is_none());
        assert!(enclosing_scope_label(&document, 3, &sources).is_none());
        assert!(basename_file_outline("excluded", &[], &root, &sources).is_none());
        assert!(sources.content_reads.lock().unwrap().is_empty());
    }

    #[test]
    fn ranked_corpus_search_transport_and_proof_use_the_same_admission() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("private")).unwrap();
        fs::write(root.join("target.ts"), "export function Wanted() { return 7; }\n").unwrap();
        fs::write(root.join("private/hidden.ts"), "export function Wanted() { return 42; }\n").unwrap();
        let mut args = admission(&root, &["target.ts"]);
        args["query"] = json!("Wanted"); args["scope"] = json!(root); args["root"] = json!(root);
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = context(&root);
        for (kind, query) in [("symbol", "Wanted"), ("auto", "where does Wanted get its return value")] {
            for glob in [json!(null), json!(["*.ts"])] {
                args["kind"] = json!(kind);
                args["query"] = json!(query);
                if glob.is_null() { args.as_object_mut().unwrap().remove("glob"); } else { args["glob"] = glob; }
                let output = crate::ops::tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
                assert!(output.text.contains("Wanted"));
                assert!(!output.text.contains("hidden.ts"));
                assert!(!output.structured.to_string().contains("hidden.ts"));
                assert!(output.source_snapshots.iter().all(|snapshot| !snapshot.canonical_path.contains("hidden.ts")));
            }
        }
        #[cfg(feature = "napi-addon")] {
            args["paths"] = json!(["target.ts", "private/hidden.ts"]);
            let output = crate::source_proof::prove(&args, &context).unwrap();
            assert_eq!(output.source_snapshots.len(), 1);
            assert!(output.source_snapshots[0].canonical_path.ends_with("target.ts"));
            assert_eq!(output.structured["data"]["files"][1]["status"], "rejected");
        }
    }
}

/// A query-local census from the existing corpus owner, independent of a database.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CorpusAdmission {
    root: PathBuf,
    files: std::collections::BTreeSet<PathBuf>,
    policy_digest: String,
    policy_files: Vec<PolicyInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct PolicyInput { path: PathBuf, digest: Option<String> }

impl CorpusAdmission {
    fn validate(&self) -> std::io::Result<()> { validate_policy_inputs(&self.policy_files) }
}

fn validate_policy_inputs(inputs: &[PolicyInput]) -> std::io::Result<()> {
        use std::io::Read;
        for input in inputs {
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)] {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK);
            }
            let actual = match options.open(&input.path) {
                Ok(file) => {
                    if !file.metadata()?.is_file() { return Err(std::io::Error::other("corpus policy is not a regular file")); }
                    let mut bytes = Vec::new();
                    file.take(1_048_577).read_to_end(&mut bytes)?;
                    if bytes.len() > 1_048_576 { return Err(std::io::Error::other("corpus policy exceeds its bound")); }
                    Some(format!("{:x}", Sha256::digest(&bytes)))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            };
            if actual != input.digest { return Err(std::io::Error::other("corpus policy changed; restart the ranked query")); }
        }
        Ok(())
    }

// Same no-follow, regular-file boundary as native evidence capture. Compare the
// opened handle to the path before reading, not just after consuming its bytes.
pub(crate) fn open_source(path: &Path) -> std::io::Result<fs::File> {
    if let Some(parent) = path.parent() {
        if parent.canonicalize()? != parent {
            return Err(std::io::Error::other("corpus source path changed"));
        }
    }
    open_source_leaf(path)
}

fn open_source_cached(path: &Path, verified_dirs: &Mutex<HashSet<PathBuf>>) -> std::io::Result<fs::File> {
    if let Some(parent) = path.parent() {
        let already_verified = verified_dirs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(parent);
        if !already_verified {
            if parent.canonicalize()? != parent {
                return Err(std::io::Error::other("corpus source path changed"));
            }
            verified_dirs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(parent.to_path_buf());
        }
    }
    open_source_leaf(path)
}

fn open_source_leaf(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() { return Err(std::io::Error::other("corpus source handle changed")); }
    #[cfg(unix)] {
        use std::os::unix::fs::MetadataExt;
        let current = fs::symlink_metadata(path)?;
        if current.file_type().is_symlink() || (metadata.dev(), metadata.ino()) != (current.dev(), current.ino()) {
            return Err(std::io::Error::other("corpus source was replaced"));
        }
    }
    Ok(file)
}

/// Current text retained only for one search operation. Workers, rendering,
/// and proof snapshots share this owner so each canonical file is read once.
#[derive(Debug, Default)]
pub(crate) struct OperationSources {
    admission: Option<Arc<CorpusAdmission>>,
    #[cfg(test)]
    content_reads: Mutex<Vec<PathBuf>>,
    files: Mutex<HashMap<PathBuf, Arc<String>>>,
    verified_dirs: Mutex<HashSet<PathBuf>>,
    inputs: Mutex<SourceInputs>,
    reads: AtomicUsize,
    validate_ticks: AtomicUsize,
    duplicate_paths: AtomicUsize,
    canonical_aliases: AtomicUsize,
}

impl OperationSources {
    pub(crate) fn from_arguments(args: &serde_json::Value, root: &Path) -> Result<Self, String> {
        let Some(value) = args.get("corpusAdmission") else { return Ok(Self::default()); };
        if value.to_string().len() > 8 * 1024 * 1024 { return Err("corpus admission exceeds 8 MiB".into()); }
        let admission: CorpusAdmission = serde_json::from_value(value.clone()).map_err(|_| "invalid corpus admission")?;
        let digest = |value: &str| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit());
        if admission.root != root || !root.is_absolute() || root.canonicalize().ok().as_deref() != Some(root)
            || admission.files.len() > 100_000 || admission.policy_files.len() > 16 || admission.policy_files.is_empty()
            || !digest(&admission.policy_digest)
            || admission.files.iter().any(|file| file.as_os_str().is_empty() || file.is_absolute()
                || file.components().any(|part| !matches!(part, std::path::Component::Normal(_))))
            || admission.policy_files.iter().any(|input| !input.path.is_absolute() || input.digest.as_ref().is_some_and(|value| !digest(value))) {
            return Err("invalid corpus admission identity or bounds".into());
        }
        admission.validate().map_err(|error| error.to_string())?;
        Ok(Self { admission: Some(Arc::new(admission)), ..Self::default() })
    }

    pub(crate) fn validate_admission(&self, args: &serde_json::Value, root: &Path) -> Result<(), String> {
        let current = Self::from_arguments(args, root)?;
        if current.admission != self.admission { return Err("ranked corpus admission changed; restart the query".into()); }
        Ok(())
    }

    pub(crate) fn corpus_root(&self) -> Option<&Path> { self.admission.as_ref().map(|admission| admission.root.as_path()) }

    fn admits(&self, path: &Path, directories: bool) -> bool {
        self.admission.as_ref().is_none_or(|admission| path.strip_prefix(&admission.root).ok().is_some_and(|local|
            admission.files.contains(local) || directories && (local.as_os_str().is_empty() || admission.files.iter().any(|file| file.starts_with(local)))))
    }

    pub(crate) fn admits_file(&self, path: &Path) -> bool {
        self.admits(path, false)
    }

    pub(crate) fn scoped_files(&self, scope: &Path, options: &crate::walk::WalkOptions) -> Result<ScopedFiles, String> {
        let Some(admission) = &self.admission else { return scoped_files(scope, options); };
        admission.validate().map_err(|error| error.to_string())?;
        if !scope.starts_with(&admission.root) { return Err("search scope is outside the admitted corpus".into()); }
        let (includes, excludes) = crate::walk::compile_patterns(&options.patterns)?;
        let exact = scope.is_file();
        let paths = admission.files.iter().map(|file| admission.root.join(file)).filter(|file|
            if exact { file == scope } else { file.strip_prefix(scope).is_ok_and(|relative|
                crate::walk::matches_patterns(relative, includes.as_ref(), excludes.as_ref())) }).collect();
        Ok(ScopedFiles { paths, complete: true, reason: None, diagnostics: Vec::new() })
    }

    /// Fast parallel file visitor. When an admitted corpus is present, iterates
    /// the pre-enumerated admitted paths directly with `rayon` (avoiding
    /// `ignore::WalkBuilder::add` O(N) root-stack construction over thousands of files).
    pub(crate) fn for_each_file_with_state<S, Init, F>(
        &self,
        scope: &Path,
        glob: Option<&str>,
        init: Init,
        visit: F,
    ) -> Result<(), TilthError>
    where
        S: Send,
        Init: Fn() -> S + Send + Sync,
        F: Fn(&mut S, &Path) -> ignore::WalkState + Send + Sync,
    {
        if self.admission.is_some() {
            use rayon::prelude::*;
            let options = crate::walk::WalkOptions {
                patterns: glob
                    .filter(|value| !value.is_empty())
                    .map(|value| vec![value.to_owned()])
                    .unwrap_or_default(),
                ..Default::default()
            };
            let files = self
                .scoped_files(scope, &options)
                .map_err(|reason| TilthError::InvalidQuery {
                    query: scope.display().to_string(),
                    reason,
                })?
                .paths;
            let quit = std::sync::atomic::AtomicBool::new(false);
            files.par_iter().for_each_init(&init, |state, path| {
                if quit.load(Ordering::Relaxed) {
                    return;
                }
                if visit(state, path.as_path()) == ignore::WalkState::Quit {
                    quit.store(true, Ordering::Relaxed);
                }
            });
            return Ok(());
        }
        let w = walker(scope, glob)?;
        w.run(|| {
            let mut state = init();
            let visit = &visit;
            Box::new(move |entry| {
                let Ok(entry) = entry else {
                    return ignore::WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    return ignore::WalkState::Continue;
                }
                visit(&mut state, entry.path())
            })
        });
        Ok(())
    }

    /// A continuation owns fixed input maps. Optional work may extend its own
    /// operation, but cannot mutate the baseline cursor's validation boundary.
    pub(crate) fn fork(&self) -> Self {
        let inputs = self.inputs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let files = self.files.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let verified_dirs = self.verified_dirs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        Self {
            files: Mutex::new(files),
            verified_dirs: Mutex::new(verified_dirs),
            inputs: Mutex::new(inputs),
            admission: self.admission.clone(),
            #[cfg(test)]
            content_reads: Mutex::new(self.content_reads.lock().unwrap().clone()),
            reads: AtomicUsize::new(self.reads.load(Ordering::Relaxed)),
            validate_ticks: AtomicUsize::new(self.validate_ticks.load(Ordering::Relaxed)),
            duplicate_paths: AtomicUsize::new(self.duplicate_paths.load(Ordering::Relaxed)),
            canonical_aliases: AtomicUsize::new(self.canonical_aliases.load(Ordering::Relaxed)),
        }
    }

    pub(crate) fn read_text(&self, path: &Path) -> std::io::Result<Arc<String>> {
        self.read_text_inner(path, None)
    }

    pub(crate) fn read_text_bounded(&self, path: &Path, max_bytes: u64) -> std::io::Result<Arc<String>> {
        let result = self.read_text_inner(path, Some(max_bytes));
        if let Err(error) = &result {
            // A skipped input with unknown contents cannot certify a retained answer.
            self.capture_unavailable(format!("unverifiable bounded source {}: {error}", path.display()));
        }
        result
    }

    fn read_text_inner(&self, path: &Path, max_bytes: Option<u64>) -> std::io::Result<Arc<String>> {
        use std::io::Read;
        let check_size = |bytes: usize| -> std::io::Result<()> {
            if max_bytes.is_some_and(|limit| bytes as u64 > limit) {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "source exceeds its retained-read byte bound"));
            }
            Ok(())
        };
        if let Some(admission) = &self.admission {
            if !self.admits(path, false) {
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "source is outside the admitted corpus"));
            }
            if (self.validate_ticks.fetch_add(1, Ordering::Relaxed) & 63) == 0 {
                admission.validate()?;
            }
            if let Some(text) = self
                .files
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(path)
                .cloned()
            {
                check_size(text.len())?;
                self.duplicate_paths.fetch_add(1, Ordering::Relaxed);
                return Ok(text);
            }
        }
        let canonical = if self.admission.is_some() {
            path.to_path_buf()
        } else {
            let resolved = path.canonicalize()?;
            if resolved != path {
                self.canonical_aliases.fetch_add(1, Ordering::Relaxed);
            }
            resolved
        };
        if self.admission.is_none() {
            if let Some(text) = self
                .files
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&canonical)
                .cloned()
            {
                check_size(text.len())?;
                self.duplicate_paths.fetch_add(1, Ordering::Relaxed);
                return Ok(text);
            }
        }

        let mut file = if self.admission.is_some() {
            let file = open_source_cached(path, &self.verified_dirs)?;
            #[cfg(test)] self.content_reads.lock().unwrap().push(path.to_path_buf());
            file
        } else {
            fs::File::open(&canonical)?
        };
        let text = Arc::new(if let Some(limit) = max_bytes {
            let mut bytes = Vec::new();
            file.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
            check_size(bytes.len())?;
            String::from_utf8(bytes).map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?
        } else {
            let mut text = String::new();
            file.read_to_string(&mut text)?;
            text
        });
        let mut files = self
            .files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(retained) = files.get(&canonical) {
            check_size(retained.len())?;
            self.duplicate_paths.fetch_add(1, Ordering::Relaxed);
            return Ok(retained.clone());
        }
        self.reads.fetch_add(1, Ordering::Relaxed);
        files.insert(canonical, text.clone());
        Ok(text)
    }

    pub(crate) fn capture_unavailable(&self, reason: String) {
        self.inputs.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
            .unavailable.get_or_insert(reason);
    }

    fn input_probe(&self, path: &Path) -> std::io::Result<SourceInputProbe> {
        if !self.admits(path, true) { return Ok(SourceInputProbe::Missing); }
        let probe = SourceInputProbe::observe(path);
        let mut inputs = self.inputs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if inputs.unavailable.is_none() {
            match &probe {
                Err(error) => { inputs.unavailable = Some(format!("unverifiable source input {}: {error}", path.display())); }
                Ok(probe) => {
                    let bytes = path.as_os_str().len() + match probe {
                        SourceInputProbe::Missing => 0,
                        SourceInputProbe::Present { canonical, .. } => canonical.as_os_str().len(),
                    };
                    if let Some(previous) = inputs.probes.get(path) {
                        if previous != probe {
                            inputs.unavailable = Some(format!("source input changed during collection: {}", path.display()));
                        }
                    } else if inputs.probes.len() >= 4096 || inputs.path_bytes.saturating_add(bytes) > 8 * 1024 * 1024 {
                        inputs.unavailable = Some("source inputs exceed the 4096-probe or 8-MiB path bound".into());
                    } else {
                        inputs.path_bytes += bytes;
                        inputs.probes.insert(path.to_path_buf(), probe.clone());
                    }
                }
            }
        }
        probe
    }

    pub(crate) fn input_exists(&self, path: &Path) -> bool {
        matches!(self.input_probe(path), Ok(SourceInputProbe::Present { .. }))
    }

    pub(crate) fn input_is_file(&self, path: &Path) -> bool {
        matches!(self.input_probe(path), Ok(SourceInputProbe::Present { file: true, .. }))
    }

    /// Retain size-based eligibility even for siblings whose bodies are not read.
    pub(crate) fn input_file_size(&self, path: &Path) -> Option<u64> {
        match self.input_probe(path) {
            Ok(SourceInputProbe::Present { canonical, file_size, .. }) if canonical == path => file_size,
            _ => None,
        }
    }

    pub(crate) fn input_canonicalize(&self, path: &Path) -> std::io::Result<PathBuf> {
        match self.input_probe(path)? {
            SourceInputProbe::Present { canonical, .. } => Ok(canonical),
            SourceInputProbe::Missing => Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
        }
    }

    pub(crate) fn read_input_text(&self, path: &Path) -> std::io::Result<Arc<String>> {
        let _ = self.input_probe(path);
        let text = self.read_text(path);
        if let Err(error) = &text {
            self.capture_unavailable(format!("unverifiable source input {}: {error}", path.display()));
        }
        let _ = self.input_probe(path);
        text
    }

    pub(crate) fn retained_text(&self, path: &Path) -> Option<Arc<String>> {
        let canonical = path.canonicalize().ok()?;
        if !self.admits(&canonical, false) || self.admission.as_ref().is_some_and(|admission| admission.validate().is_err()) { return None; }
        self.files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&canonical)
            .cloned()
    }

    pub(crate) fn capture_size(&self) -> Result<(usize, usize), String> {
        let inputs = self.inputs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(reason) = &inputs.unavailable { return Err(reason.clone()); }
        let files = self.files.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok((files.len(), files.iter().fold(inputs.path_bytes, |bytes, (path, text)| {
            bytes.saturating_add(text.len()).saturating_add(path.as_os_str().len())
        })))
    }

    /// Independently re-read captured bytes; cache hits cannot establish freshness
    /// across native calls. This does not discover added files or refresh a corpus.
    pub(crate) fn validate_retained(&self, context: &crate::dispatch::OperationContext) -> Result<(), String> {
        use std::io::Read;
        context.check().map_err(|error| error.to_string())?;
        if let Some(admission) = &self.admission { admission.validate().map_err(|error| error.to_string())?; }
        {
            let inputs = self.inputs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(reason) = &inputs.unavailable { return Err(reason.clone()); }
            for (path, previous) in &inputs.probes {
                context.check().map_err(|error| error.to_string())?;
                if SourceInputProbe::observe(path).map_err(|error| error.to_string())? != *previous {
                    return Err(format!("ranked capture source input changed: {}", path.display()));
                }
            }
        }
        let files = self.files.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        for (path, text) in files.iter() {
            context.check().map_err(|error| error.to_string())?;
            if path.canonicalize().map_err(|error| error.to_string())? != *path {
                return Err(format!("ranked capture source path changed: {}", path.display()));
            }
            let mut current = Vec::new();
            let file = if self.admission.is_some() {
                let file = open_source(path).map_err(|error| error.to_string())?;
                #[cfg(test)] self.content_reads.lock().unwrap().push(path.clone());
                file
            } else { std::fs::File::open(path).map_err(|error| error.to_string())? };
            file
                .take(text.len() as u64 + 1).read_to_end(&mut current).map_err(|error| error.to_string())?;
            if current != text.as_bytes()
                || path.canonicalize().map_err(|error| error.to_string())? != *path {
                return Err(format!("ranked capture source changed: {}", path.display()));
            }
            context.check().map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn counters(&self) -> (usize, usize, usize) {
        (
            self.reads.load(Ordering::Relaxed),
            self.duplicate_paths.load(Ordering::Relaxed),
            self.canonical_aliases.load(Ordering::Relaxed),
        )
    }
}

// Directories that are always skipped — build artifacts, dependencies, VCS internals.
// We skip these explicitly instead of relying on .gitignore so that locally-relevant
// gitignored files (docs/, configs, generated code) are still searchable.
pub(crate) const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "__pycache__",
    ".pycache",
    "vendor",
    ".next",
    ".nuxt",
    "coverage",
    ".cache",
    ".tox",
    ".venv",
    ".eggs",
    ".mypy_cache",
    ".ruff_cache",
    ".pytest_cache",
    ".turbo",
    ".parcel-cache",
    ".svelte-kit",
    "out",
    ".output",
    ".vercel",
    ".netlify",
    ".gradle",
    ".idea",
    ".scala-build",
    ".bloop",
    ".metals",
    ".codanna",
    ".codescope",
    ".codedb-mcp",
    ".codesearch.db",
    ".fastembed_cache",
    ".pluck",
    ".rtfm",
    "graphify-out",
    ".tmp",
];

const EXPAND_FULL_FILE_THRESHOLD: u64 = 800;

/// Cap for inlined markdown section bodies in the default preview slot.
/// Long sections get a tail "… (N more lines — pass --expand to see the full
/// section)" so the user knows to expand for the rest.
const MARKDOWN_PREVIEW_MAX_LINES: usize = 40;

/// Build a parallel directory walker that searches ALL files except known junk directories.
/// Does NOT respect .gitignore — ensures gitignored but locally-relevant files are found.
/// When `glob` is Some, applies a file-pattern override (whitelist or negation).
pub(crate) fn walker(scope: &Path, glob: Option<&str>) -> Result<ignore::WalkParallel, TilthError> {
    let threads = std::env::var("PI_NAV_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or_else(|| {
            std::thread::available_parallelism().map_or(4, |n| (n.get() / 2).clamp(2, 6))
        });

    let mut builder = crate::walk::builder(scope, crate::walk::Visibility::Project);
    builder.threads(threads);

    if let Some(pattern) = glob {
        if !pattern.is_empty() {
            let mut overrides = ignore::overrides::OverrideBuilder::new(scope);
            overrides
                .add(pattern)
                .map_err(|e| TilthError::InvalidQuery {
                    query: pattern.to_string(),
                    reason: format!("invalid glob: {e}"),
                })?;
            builder.overrides(overrides.build().map_err(|e| TilthError::InvalidQuery {
                query: pattern.to_string(),
                reason: format!("invalid glob: {e}"),
            })?);
        }
    }

    Ok(builder.build_parallel())
}

/// Parse `/pattern/` regex syntax. Returns (pattern, `is_regex`).
fn parse_pattern(query: &str) -> (&str, bool) {
    if query.starts_with('/') && query.ends_with('/') && query.len() > 2 {
        (&query[1..query.len() - 1], true)
    } else {
        (query, false)
    }
}

/// Get `file_lines` estimate and mtime from metadata. One `stat()` per file.
pub(crate) fn file_metadata(path: &Path) -> (u32, SystemTime) {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let est_lines = (meta.len() / 40).max(1) as u32;
            (est_lines, mtime)
        }
        Err(_) => (0, SystemTime::UNIX_EPOCH),
    }
}

/// Dispatch search by query type.
pub fn search_symbol(
    query: &str,
    scope: &Path,
    cache: &OutlineCache,
    glob: Option<&str>,
) -> Result<String, TilthError> {
    let result = symbol::search(query, scope, None, glob, false)?;
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(&result, cache, None, &bloom, 0, None)
}

pub fn search_symbol_expanded(
    query: &str,
    scope: &Path,
    cache: &OutlineCache,
    session: &Session,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand: usize,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
    budget: Option<u64>,
) -> Result<String, TilthError> {
    let result = symbol::search(query, scope, context, glob, full)?;
    format_search_result(&result, cache, Some(session), bloom, expand, budget)
}

pub fn search_multi_symbol_expanded(
    queries: &[&str],
    scope: &Path,
    cache: &OutlineCache,
    session: &Session,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand: usize,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
    budget: Option<u64>,
) -> Result<String, TilthError> {
    // Shared expand budget: at least 1 slot per query, or explicit expand if higher.
    // expand=0 means no expansion at all.
    let mut expand_remaining = if expand == 0 {
        0
    } else {
        expand.max(queries.len())
    };
    let mut expanded_files = HashSet::new();
    let mut sections = Vec::with_capacity(queries.len());

    for query in queries {
        let result = symbol::search(query, scope, context, glob, full)?;
        let mut out = format::search_header(
            &result.query,
            &result.scope,
            result.matches.len(),
            result.definitions,
            result.usages,
        );
        let mut segments: Vec<(i64, usize, usize)> = Vec::new();
        let mut segment_rows = Vec::new();
        format_matches(
            &result.matches,
            &result.scope,
            cache,
            Some(session),
            bloom,
            &result.sources,
            &mut expand_remaining,
            &mut expanded_files,
            &mut out,
            &mut segments,
            &mut segment_rows,
        );
        if result.total_found > result.matches.len() {
            let omitted = result.total_found - result.matches.len();
            let _ = write!(
                out,
                "\n\n... and {omitted} more matches. Narrow with scope."
            );
        }
        // budget.unwrap_or(DEFAULT_BUDGET): keeps the no-budget path byte-
        // identical to before this fix (see format_search_result's own comment).
        let budget_tokens = crate::budget::clamp(budget.unwrap_or(crate::budget::DEFAULT_BUDGET));
        out = crate::search::alloc::fit_to_budget(&out, &segments, budget_tokens);
        sections.push(out);
    }

    Ok(sections.join("\n\n---\n"))
}

pub fn search_content(
    query: &str,
    scope: &Path,
    cache: &OutlineCache,
    glob: Option<&str>,
) -> Result<String, TilthError> {
    let (pattern, is_regex) = parse_pattern(query);
    let result = content::search(pattern, scope, is_regex, None, glob, false)?;
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(&result, cache, None, &bloom, 0, None)
}

pub fn search_regex(
    pattern: &str,
    scope: &Path,
    cache: &OutlineCache,
    glob: Option<&str>,
) -> Result<String, TilthError> {
    let result = content::search(pattern, scope, true, None, glob, false)?;
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(&result, cache, None, &bloom, 0, None)
}

pub fn search_content_expanded(
    query: &str,
    scope: &Path,
    cache: &OutlineCache,
    session: &Session,
    expand: usize,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
    budget: Option<u64>,
) -> Result<String, TilthError> {
    let (pattern, is_regex) = parse_pattern(query);
    let result = content::search(pattern, scope, is_regex, context, glob, full)?;
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(&result, cache, Some(session), &bloom, expand, budget)
}

/// Expanded regex search — takes raw pattern, no slash wrapping needed.
pub fn search_regex_expanded(
    pattern: &str,
    scope: &Path,
    cache: &OutlineCache,
    session: &Session,
    expand: usize,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
    budget: Option<u64>,
) -> Result<String, TilthError> {
    let result = content::search(pattern, scope, true, context, glob, full)?;
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(&result, cache, Some(session), &bloom, expand, budget)
}

/// Raw symbol search — returns structured result for programmatic inspection.
pub fn search_symbol_raw(
    query: &str,
    scope: &Path,
    glob: Option<&str>,
) -> Result<SearchResult, TilthError> {
    symbol::search(query, scope, None, glob, false)
}

/// Raw content search — returns structured result for programmatic inspection.
pub fn search_content_raw(
    query: &str,
    scope: &Path,
    glob: Option<&str>,
) -> Result<SearchResult, TilthError> {
    let (pattern, is_regex) = parse_pattern(query);
    content::search(pattern, scope, is_regex, None, glob, false)
}

/// Raw regex search — returns structured result for programmatic inspection.
pub fn search_regex_raw(
    pattern: &str,
    scope: &Path,
    glob: Option<&str>,
) -> Result<SearchResult, TilthError> {
    content::search(pattern, scope, true, None, glob, false)
}

/// Format a raw search result (symbol or content — both use the same pipeline).
pub fn format_raw_result(
    result: &SearchResult,
    cache: &OutlineCache,
) -> Result<String, TilthError> {
    let bloom = crate::index::bloom::BloomFilterCache::new();
    format_search_result(result, cache, None, &bloom, 0, None)
}

pub fn search_glob(pattern: &str, scope: &Path) -> Result<String, TilthError> {
    let result = glob::search(pattern, scope)?;
    format_glob_result(&result, scope)
}

/// Render the count for a facet section heading. Returns the bare displayed
/// count when nothing was hidden (`shown == total`), or `displayed/total`
/// when the cap dropped some entries — so a reader sees at a glance whether
/// the facet was truncated.
fn count_label(shown: usize, total: usize) -> String {
    if shown >= total {
        format!("{shown}")
    } else {
        format!("{shown}/{total}")
    }
}

/// Emit a per-facet hidden-count tail line after a truncated facet's entries.
/// Wording mirrors the linear-path global tail so a reader sees a single
/// consistent shape — only the noun changes per facet kind.
fn write_hidden_tail(out: &mut String, shown: usize, total: usize, kind: &str) {
    if shown < total {
        let hidden = total - shown;
        let _ = write!(out, "\n\n... and {hidden} more {kind}. Narrow with scope.");
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RenderedSourceRow {
    pub(crate) path: PathBuf,
    pub(crate) line: u32,
    pub(crate) text: String,
}

// Reply-local occurrences, not seen-source history. Only selected code cards
// mint these; numbered supporting rows and inline captions cannot earn credit.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MatchingSourceSpan {
    role: &'static str,
    path: PathBuf,
    raw_digest: String,
    line: u32,
    start_byte: usize,
    end_byte: usize,
    target_start: u32,
    target_end: u32,
    source_identity: Option<serde_json::Value>,
}

fn matching_card_kind(matched: &Match, regions: &[RankedRegion], content: &str, kind: &str) -> bool {
    if !matched.is_definition { return false; }
    if let Some(declaration) = &matched.declaration {
        use crate::tsjs_source::Kind;
        let region = declaration.region();
        if region.recovered { return false; }
        if matches!(region.kind, Kind::Function | Kind::Method | Kind::MethodSignature
            | Kind::Class | Kind::Interface | Kind::Enum | Kind::TypeAlias) { return true; }
        // Existing small enclosing-callable promotion keeps the binding identity,
        // but only its structurally owned callable region is matching source.
        return region.kind == Kind::Binding && declaration.ancestors().iter().any(|owner| {
            let (start, end) = declarations::lines_for(content, &owner.declaration);
            !owner.recovered && matches!(owner.kind, Kind::Function | Kind::Method)
                && regions.iter().any(|region| region.start == start && region.end == end)
        });
    }
    matches!(kind.split_whitespace().next(), Some("fn" | "function" | "method" | "class" | "struct" | "trait" | "interface" | "type" | "enum"))
}

fn matching_row_owned(matched: &Match, content: &str, regions: &[RankedRegion], line: u32, fallback: &[crate::types::OutlineEntry]) -> bool {
    use crate::types::{OutlineEntry, OutlineKind};
    let Some(declaration) = &matched.declaration else {
        let Some((start, end)) = matched.def_range else { return false; };
        let Some(primary) = find_outline_entry(fallback, start, end, matched.def_name.as_deref()) else { return false; };
        fn contains(entry: &OutlineEntry, primary: &OutlineEntry) -> bool {
            std::ptr::eq(entry, primary) || entry.children.iter().any(|child| contains(child, primary))
        }
        fn conflicts(entry: &OutlineEntry, primary: &OutlineEntry, line: u32, range: (u32, u32), regions: &[RankedRegion]) -> bool {
            if std::ptr::eq(entry, primary) || entry.kind == OutlineKind::Module && rust_impl_targets_symbol(&entry.name, &primary.name) && regions.iter().any(|region| {
                (region.start, region.end) != range && region.start <= entry.start_line && entry.end_line <= region.end
            }) { return false; }
            if entry.start_line <= line && line <= entry.end_line {
                if !contains(entry, primary) || line == entry.start_line || line == entry.end_line { return true; }
            }
            entry.children.iter().any(|child| conflicts(child, primary, line, range, regions))
        }
        let owned = line <= primary.end_line || regions.iter().any(|region| {
            (region.start, region.end) != (start, end) && region.start <= line && line <= region.end
        });
        return owned && !fallback.iter().any(|entry| conflicts(entry, primary, line, (start, end), regions));
    };
    let ancestors = declaration.ancestors();
    let owner = if declaration.region().kind == crate::tsjs_source::Kind::Binding {
        ancestors.iter().rev().find(|owner| {
            let (start, end) = declarations::lines_for(content, &owner.declaration);
            matches!(owner.kind, crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method)
                && regions.iter().any(|region| region.start == start && region.end == end)
        }).copied().unwrap_or(declaration.region())
    } else { declaration.region() };
    let start = content.split_inclusive('\n').take(line.saturating_sub(1) as usize).map(str::len).sum::<usize>();
    let end = start + content.lines().nth(line.saturating_sub(1) as usize).map_or(0, str::len);
    // A complete physical row can carry another declaration or parent framing.
    // Keep such mixed boundary rows charged rather than invent partial-row credit.
    !declaration.facts().regions.iter().any(|other| {
        let range = &other.declaration;
        let own = &owner.declaration;
        range.start < end && start < range.end && !(own.start <= range.start && range.end <= own.end)
            && (!(range.start <= own.start && own.end <= range.end)
                || range.start >= start && range.start < own.start || range.end <= end && range.end > own.end)
    })
}

fn capture_matching_source(output: &str, from: usize, rows: &[RenderedSourceRow], matched: &Match,
    content: &str, regions: &[RankedRegion], kind: &str, spans: &mut Vec<MatchingSourceSpan>) {
    if !matching_card_kind(matched, regions, content, kind) { return; }
    let Some((target_start, target_end)) = matched.def_range else { return; };
    let Ok(path) = matched.path.canonicalize() else { return; };
    let raw_digest = format!("{:X}", Sha256::digest(content.as_bytes()));
    let fallback = if matched.declaration.is_none() {
        if let FileType::Code(lang) = crate::lang::detect_file_type(&matched.path) { crate::lang::outline::get_outline_entries(content, lang) } else { Vec::new() }
    } else { Vec::new() };
    let mut offset = from;
    for display in output[from..].split_inclusive('\n') {
        let display = display.strip_suffix('\n').unwrap_or(display);
        // Both full rows and inventory range gutters are structurally emitted.
        let gutter = display.split_once(": ").and_then(|(prefix, _)| {
            let number = prefix.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
                .map_or(prefix, |s| s.split("..").next().unwrap_or(s));
            number.parse::<u32>().ok().map(|line| (line, prefix.len() + 2))
        });
        if let Some((line, gutter)) = gutter {
            let source = &display[gutter..];
            if regions.iter().any(|region| region.start <= line && line <= region.end)
                && content.lines().nth(line.saturating_sub(1) as usize) == Some(source)
                && rows.iter().any(|row| row.path == matched.path && row.line == line && row.text == source)
                && matching_row_owned(matched, content, regions, line, &fallback)
                && !spans.iter().any(|span| span.path == path && span.raw_digest == raw_digest && span.line == line)
            {
                spans.push(MatchingSourceSpan { role: "matching", path: path.clone(), raw_digest: raw_digest.clone(),
                    line, start_byte: offset + gutter, end_byte: offset + display.len(), target_start, target_end,
                    source_identity: matched.declaration.as_ref().map(|declaration| {
                        let (start, end, kind) = declaration.key();
                        serde_json::json!({"startByte":start,"endByte":end,"syntaxKind":kind})
                    }) });
            }
        }
        offset += display.len() + 1;
    }
}

pub(crate) fn matching_chargeable_bytes(text: &str, spans: &[MatchingSourceSpan]) -> usize {
    text.len().saturating_sub(spans.iter().filter(|span| span.end_byte <= text.len())
        .map(|span| span.end_byte - span.start_byte).sum::<usize>())
}

pub(crate) fn matching_source_metadata(text: &str, body: &str, spans: &[MatchingSourceSpan]) -> serde_json::Value {
    let Some(offset) = text.find(body).filter(|_| !body.is_empty() && text.matches(body).count() == 1) else {
        return serde_json::json!([]);
    };
    let mut shifted = spans.to_vec();
    for span in &mut shifted { span.start_byte += offset; span.end_byte += offset; }
    serde_json::json!(shifted)
}

struct ExpandedMatch {
    code: String,
    content: String,
    source_rows: Vec<RenderedSourceRow>,
}

pub(crate) struct FormattedSearchResult {
    pub(crate) text: String,
    pub(crate) source_rows: Vec<RenderedSourceRow>,
    pub(crate) matching_source: Vec<MatchingSourceSpan>,
    pub(crate) source_snapshots: Vec<crate::source_proof::SourceSnapshot>,
    pub(crate) omitted_relationship_evidence: usize,
    pub(crate) receipt: continuation::Progress,
}

fn optional_matching_expansion_fits_transport(expanded: &FormattedSearchResult) -> bool {
    // Mirror the existing bridge byte guards (src/core/pi-nav-native.ts), with
    // its ordinary 4k allocation's byte headroom for outer framing/sidecars.
    // This only rejects discretionary depth; source/token limits are not raised.
    let framing = FUZZY_CARD_HARD_TOKENS as usize * 4;
    if expanded.text.len() > 128 * 1024 - framing { return false; }
    let rows = expanded.source_rows.iter().map(|row| serde_json::json!({"path":row.path,"line":row.line,
        "text":row.text,"visibility":"visible_complete","transformation":"verbatim"})).collect::<Vec<_>>();
    serde_json::json!({"sourceRows":rows,"_matchingSourceSpans":expanded.matching_source}).to_string().len() <= 256 * 1024 - framing
}

fn required_source_lines(path: &Path, content: &str, regions: &[RankedRegion]) -> Vec<continuation::SourceLine> {
    content.lines().enumerate().filter_map(|(index, text)| {
        let line = index as u32 + 1;
        (!text.trim().is_empty() && regions.iter().any(|region| region.start <= line && line <= region.end))
            .then(|| (path.to_path_buf(), line))
    }).collect()
}

struct ClassComment<'a> {
    owner: &'a crate::tsjs_source::Region,
    regions: Vec<RankedRegion>,
}

// Captured ownership is shared by delivery, completion and exact-read handoffs.
// In particular, line arithmetic around a header loses comments on the same row.
fn class_comments<'a>(matched: &'a Match, content: &str) -> Vec<ClassComment<'a>> {
    let Some(declaration) = &matched.declaration else { return Vec::new(); };
    let Some(class) = declaration.class_region() else { return Vec::new(); };
    declaration.facts().regions.iter().filter(|region| {
        use crate::tsjs_source::Kind;
        region.id == declaration.region().id || region.id == class.id
            || (region.parent.as_ref() == Some(&class.id)
                && matches!(region.kind, Kind::Method | Kind::MethodSignature | Kind::Field | Kind::PropertySignature))
    }).filter(|region| !region.comments.is_empty()).map(|owner| ClassComment {
        owner,
        regions: owner.comments.iter().map(|span| {
            let (start, end) = declarations::lines_for(content, span);
            RankedRegion { start, end }
        }).collect(),
    }).collect()
}

pub(crate) fn has_target_comment_context(result: &SearchResult) -> bool {
    result.matches.iter().any(|matched| result.sources.retained_text(&matched.path)
        .is_some_and(|content| !class_comments(matched, &content).is_empty()))
}

fn target_requirements(matched: &Match, content: &str, regions: &[RankedRegion]) -> Vec<continuation::SourceLine> {
    if let (Some(declaration), FileType::Code(lang)) = (&matched.declaration, crate::lang::detect_file_type(&matched.path)) {
        if let Some(headers) = declaration.class_inventory(content, lang) {
            let mut headers = headers.iter().map(|(_, span)| {
                let (start, end) = declarations::lines_for(content, span);
                RankedRegion { start, end }
            }).collect::<Vec<_>>();
            headers.extend(class_comments(matched, content).into_iter().flat_map(|comment| comment.regions));
            return required_source_lines(&matched.path, content, &headers);
        }
    }
    required_source_lines(&matched.path, content, regions)
}

fn remaining_target_regions(matched: &Match, content: &str, regions: &[RankedRegion], progress: Option<&continuation::Progress>) -> Vec<RankedRegion> {
    let Some(progress) = progress else { return regions.to_vec(); };
    let key = continuation::GroupKey::Target(lanes::target_key(matched));
    if !progress.rows.contains_key(&key) || matched.declaration.as_ref().is_some_and(|declaration| declaration.class_region().is_some()) {
        return regions.to_vec();
    }
    let signature = matched.declaration.as_ref().and_then(|declaration| {
        let region = declaration.region();
        (region.body.is_some() || matches!(region.kind, crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method | crate::tsjs_source::Kind::MethodSignature))
            .then(|| declarations::lines_for(content, &region.signature))
    }).or_else(|| matched.def_range.and_then(|(start, end)| scope::signature_end_line(&matched.path, content, start, end).map(|end| (start, end))))
        .unwrap_or((matched.line, matched.line));
    let mut lines = std::collections::BTreeSet::new();
    for region in regions {
        lines.extend((region.start..=region.end).filter(|line| (signature.0 <= *line && *line <= signature.1)
            || !progress.contains(&key, &matched.path, *line)));
    }
    let mut remaining: Vec<RankedRegion> = Vec::new();
    for line in lines {
        if let Some(last) = remaining.last_mut().filter(|last| last.end + 1 == line) { last.end = line; }
        else { remaining.push(RankedRegion { start: line, end: line }); }
    }
    remaining
}

/// Format match entries with optional expansion.
/// Groups consecutive usage matches in the same enclosing function to reduce token noise.
/// Shared expand state enables cross-query dedup in multi-symbol search.
fn format_matches(
    matches: &[Match],
    scope: &Path,
    cache: &OutlineCache,
    session: Option<&Session>,
    bloom: &crate::index::bloom::BloomFilterCache,
    sources: &OperationSources,
    expand_remaining: &mut usize,
    expanded_files: &mut HashSet<PathBuf>,
    out: &mut String,
    segments: &mut Vec<(i64, usize, usize)>,
    segment_rows: &mut Vec<Vec<RenderedSourceRow>>,
) {
    // Multi-file: one expand per unique file. Single-file: sequential per-match.
    // expanded_files may contain entries from prior queries (cross-query dedup).
    let multi_file = matches
        .first()
        .is_some_and(|first| matches.iter().any(|m| m.path != first.path));

    // Group consecutive non-definition matches by (path, enclosing_outline_idx).
    // Same-line source declarations share one allocation/source block, not identity.
    let groups = group_matches(matches, sources);

    for group in &groups {
        if group.len() == 1 || group[0].declaration.is_some() {
            let start = out.len();
            let mut rows = format_single_match_with_sources(
                group[0],
                scope,
                cache,
                session,
                sources,
                bloom,
                expand_remaining,
                expanded_files,
                multi_file,
                out,
            );
            for matched in group.iter().skip(1) {
                if let (Some(declaration), Ok(content)) =
                    (&matched.declaration, sources.read_text(&matched.path))
                {
                    let _ = write!(
                        out,
                        "\n\n### {}:{} [definition] {}\n",
                        rel(&matched.path, scope),
                        declaration.position(&content),
                        result_name(matched)
                    );
                    let allowance = RANKED_TARGET_NONBLANK_CAP.saturating_sub(
                        rows.iter()
                            .filter(|row| !row.text.trim().is_empty())
                            .count(),
                    );
                    let (start, end) =
                        declarations::lines_for(&content, &declaration.region().signature);
                    render_ranked_regions(
                        out,
                        &mut rows,
                        matched,
                        &content,
                        &[RankedRegion { start, end }],
                        None,
                        allowance,
                    );
                    if let FileType::Code(lang) = crate::lang::detect_file_type(&matched.path) {
                        append_match_connections(
                            matched, &content, lang, bloom, scope, out, sources,
                        );
                    }
                }
            }
            segments.push((i64::from(group[0].def_weight), start, out.len()));
            segment_rows.push(rows);
        } else {
            let start = out.len();
            format_grouped_usages(group, scope, sources, out);
            let value = group
                .iter()
                .map(|m| i64::from(m.def_weight))
                .max()
                .unwrap_or(0);
            segments.push((value, start, out.len()));
            segment_rows.push(Vec::new());
        }
    }
}

/// Group consecutive non-definition matches by (path, enclosing outline entry).
/// Definition dedup extends the legacy line/name/range key with source identity.
type DefKey<'a> = (
    &'a Path,
    u32,
    Option<(u32, u32)>,
    Option<&'a str>,
    Option<&'a str>,
    Option<(usize, usize, &'a str)>,
);

/// Returns a Vec of groups, where each group is a slice of matches.
/// Same-line source declarations share a source block but retain separate headings.
fn group_matches<'a>(matches: &'a [Match], sources: &OperationSources) -> Vec<Vec<&'a Match>> {
    let mut groups: Vec<Vec<&Match>> = Vec::new();
    let mut seen_defs: HashSet<DefKey<'_>> = HashSet::new();

    for m in matches {
        if m.is_definition || m.impl_target.is_some() {
            let key = (
                m.path.as_path(),
                m.line,
                m.def_range,
                m.def_name.as_deref(),
                m.impl_target.as_deref(),
                m.declaration.as_ref().map(|declaration| declaration.key()),
            );
            if !seen_defs.insert(key) {
                continue;
            }
        }
        // Only single-line source declarations share a definition group.
        if m.is_definition || m.impl_target.is_some() {
            // A physical line is one source-evidence unit, not one declaration.
            // Keep all identities/headings together so allocation cannot orphan
            // a later "source above" reference by removing its source block.
            if m.declaration.is_some() && m.def_range.is_some_and(|(start, end)| start == end) {
                if let Some(group) = groups.iter_mut().find(|group| {
                    let first = group[0];
                    first.declaration.is_some()
                        && first.path == m.path
                        && first.def_range == m.def_range
                }) {
                    group.push(m);
                    continue;
                }
            }
            groups.push(vec![m]);
            continue;
        }

        // For usages: try to merge with previous group if same (path, outline_idx)
        if let Some(last_group) = groups.last_mut() {
            let prev = last_group[0];
            // Only merge usages (previous must also be a usage in the same file)
            if !prev.is_definition
                && prev.impl_target.is_none()
                && prev.path == m.path
                && m.file_lines >= 50
            {
                let prev_idx = find_enclosing_outline_idx(&prev.path, prev.line, sources);
                let curr_idx = find_enclosing_outline_idx(&m.path, m.line, sources);
                if prev_idx.is_some() && prev_idx == curr_idx {
                    last_group.push(m);
                    continue;
                }
            }
        }
        groups.push(vec![m]);
    }
    groups
}

/// Format a group of usages collapsed into a single entry.
fn format_grouped_usages(group: &[&Match], scope: &Path, sources: &OperationSources, out: &mut String) {
    let first = group[0];
    let path_str = rel(&first.path, scope);

    // Build comma-separated line list, collapsing consecutive runs (e.g. 55,56,57 → 55-57)
    let lines: Vec<u32> = group.iter().map(|m| m.line).collect();
    let line_str = format_line_list(&lines);

    let scope_label = enclosing_scope_label(&first.path, first.line, sources);

    let _ = write!(out, "\n\n### {path_str}:{line_str} [{} usages", group.len());
    if let Some(ref label) = scope_label {
        let _ = write!(out, " in {label}");
    }
    out.push(']');

    // Show outline context once for the group
    if let Some(context) = outline_context_for_match(&first.path, first.line, sources) {
        out.push_str(&context);
    }
}

/// Format a comma-separated line list, collapsing consecutive runs.
/// e.g. [50, 55, 56, 57, 58, 63, 67] → "50,55..58,63,67"
fn format_line_list(lines: &[u32]) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut parts: Vec<String> = Vec::new();
    let mut run_start = lines[0];
    let mut run_end = lines[0];
    for &line in &lines[1..] {
        if line == run_end + 1 {
            run_end = line;
        } else {
            if run_end > run_start + 1 {
                parts.push(format!("{run_start}..{run_end}"));
            } else if run_end > run_start {
                parts.push(format!("{run_start},{run_end}"));
            } else {
                parts.push(format!("{run_start}"));
            }
            run_start = line;
            run_end = line;
        }
    }
    if run_end > run_start + 1 {
        parts.push(format!("{run_start}..{run_end}"));
    } else if run_end > run_start {
        parts.push(format!("{run_start},{run_end}"));
    } else {
        parts.push(format!("{run_start}"));
    }
    parts.join(",")
}

/// The symbol to feed query-aware truncation when expanding a match's body.
///
/// For `impl`/`implements` matches the user searched for the trait or interface,
/// which is held in `impl_target` — `def_name` is the rendered label
/// (`"impl Trait for Type"` / `"Type implements Trait"`) and never appears
/// verbatim in the body, so boosting on it is a no-op. For plain definitions
/// `impl_target` is `None` and the searched token is the symbol name in
/// `def_name`. Preferring `impl_target` routes the real query into the boost for
/// both shapes.
fn boost_query(m: &Match) -> Option<&str> {
    m.impl_target.as_deref().or(m.def_name.as_deref())
}

#[cfg(test)]
fn format_single_match(
    m: &Match,
    scope: &Path,
    cache: &OutlineCache,
    session: Option<&Session>,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand_remaining: &mut usize,
    expanded_files: &mut HashSet<PathBuf>,
    multi_file: bool,
    out: &mut String,
) -> Vec<RenderedSourceRow> {
    format_single_match_with_sources(
        m,
        scope,
        cache,
        session,
        &OperationSources::default(),
        bloom,
        expand_remaining,
        expanded_files,
        multi_file,
        out,
    )
}

fn format_single_match_with_sources(
    m: &Match,
    scope: &Path,
    _cache: &OutlineCache,
    session: Option<&Session>,
    sources: &OperationSources,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand_remaining: &mut usize,
    expanded_files: &mut HashSet<PathBuf>,
    multi_file: bool,
    out: &mut String,
) -> Vec<RenderedSourceRow> {
    let mut visible_rows = Vec::new();
    let kind = if m.impl_target.is_some() {
        "impl"
    } else if m.is_definition {
        "definition"
    } else {
        "usage"
    };

    // For usages, append the enclosing function/section if we can recover one.
    // Definitions and impls already are the named scope.
    let scope_suffix = if m.is_definition || m.impl_target.is_some() {
        String::new()
    } else {
        enclosing_scope_label(&m.path, m.line, sources)
            .map(|s| format!(" in {s}"))
            .unwrap_or_default()
    };

    // Show line range for definitions with def_range, otherwise just the line
    if m.is_definition {
        if let Some((start, end)) = m.def_range {
            let _ = write!(
                out,
                "\n\n### {}:{}..{} [{kind}]",
                rel(&m.path, scope),
                start,
                end
            );
        } else {
            let _ = write!(out, "\n\n### {}:{} [{kind}]", rel(&m.path, scope), m.line);
        }
    } else {
        let _ = write!(
            out,
            "\n\n### {}:{} [{kind}{scope_suffix}]",
            rel(&m.path, scope),
            m.line
        );
    }

    if let Some(declaration) = &m.declaration {
        if let Ok(content) = sources.read_text(&m.path) {
            let _ = writeln!(
                out,
                " {} @{}\n",
                result_name(m),
                declaration.position(&content)
            );
            let expanded =
                *expand_remaining > 0 && !(multi_file && expanded_files.contains(&m.path));
            let end = if expanded {
                m.def_range.map_or(m.line, |range| range.1)
            } else {
                declarations::lines_for(&content, &declaration.region().signature).1
            };
            render_ranked_regions(
                out,
                &mut visible_rows,
                m,
                &content,
                &[RankedRegion {
                    start: declaration.context_start(&content),
                    end,
                }],
                None,
                RANKED_TARGET_NONBLANK_CAP,
            );
            if expanded {
                if let FileType::Code(lang) = crate::lang::detect_file_type(&m.path) {
                    append_match_connections(m, &content, lang, bloom, scope, out, sources);
                }
                *expand_remaining -= 1;
                expanded_files.insert(m.path.clone());
            }
            return visible_rows;
        }
    }
    // Markdown-heading defs (`def_weight == 30`): the heading text alone is
    // just the query, so the default preview slot would carry no information.
    // Inline the section body directly. Bypasses the --expand budget — this
    // is a fixed-cost preview, not the on-demand expand — and short-circuits
    // the rest of the function (no callees / siblings etc. apply to a
    // markdown section). On any read failure or empty body, fall through to
    // the existing outline / single-line preview branches.
    if m.is_definition && m.def_weight == 30 {
        if let Some((heading_line_1, section_end_1)) = m.def_range {
            if let Ok(content) = sources.read_text(&m.path) {
                let lines: Vec<&str> = content.lines().collect();
                // def_range is `(heading_line, section_end)` in 1-indexed
                // inclusive form (see `find_defs_markdown_buf`). The body
                // starts at the line *after* the heading. In 0-indexed
                // half-open form: `[heading_line_1 .. section_end_1)`.
                let body_start = heading_line_1 as usize;
                let body_end = (section_end_1 as usize).min(lines.len());
                if body_start < body_end {
                    let total_body_lines = body_end - body_start;
                    let take_n = total_body_lines.min(MARKDOWN_PREVIEW_MAX_LINES);
                    for (offset, line) in lines[body_start..body_start + take_n].iter().enumerate()
                    {
                        out.push_str(line);
                        out.push('\n');
                        visible_rows.push(RenderedSourceRow {
                            path: m.path.clone(),
                            line: heading_line_1 + 1 + offset as u32,
                            text: (*line).to_string(),
                        });
                    }
                    if total_body_lines > take_n {
                        let truncated = total_body_lines - take_n;
                        let _ = write!(
                            out,
                            "… ({truncated} more lines — pass --expand to see the full section)"
                        );
                    }
                    return visible_rows;
                }
            }
        }
    }

    // Check session dedup for definitions with def_range. The mtime
    // check ensures a post-edit search re-inlines the body rather than
    // pointing at stale line numbers.
    let current_mtime = std::fs::metadata(&m.path)
        .ok()
        .and_then(|md| md.modified().ok());
    let deduped = m.is_definition
        && m.def_range.is_some()
        && session
            .is_some_and(|s| current_mtime.is_some_and(|t| s.is_expanded(&m.path, m.line, t)));
    // expand_match always prints a range containing m.line (def_range starts
    // at m.line for definitions; the ±10 fallback for def_range: None / usages
    // trivially contains it), so the raw "-> [line] text" preview would
    // reprint m.text byte-for-byte inside the fence below. Only the
    // structural outline_context (neighboring entries' signatures, not the
    // matched line's own source) survives alongside an expansion.
    let fence_will_follow =
        *expand_remaining > 0 && !deduped && !(multi_file && expanded_files.contains(&m.path));

    // Skip outline for small files — the expanded code speaks for itself.
    if m.file_lines < 50 {
        if !fence_will_follow {
            let _ = write!(out, "\n-> [{}]   {}", m.line, m.text);
            visible_rows.push(RenderedSourceRow {
                path: m.path.clone(),
                line: m.line,
                text: m.text.clone(),
            });
        }
    } else if let Some(context) = outline_context_for_match(&m.path, m.line, sources) {
        out.push_str(&context);
    } else if !fence_will_follow {
        let _ = write!(out, "\n-> [{}]   {}", m.line, m.text);
        visible_rows.push(RenderedSourceRow {
            path: m.path.clone(),
            line: m.line,
            text: m.text.clone(),
        });
    }

    if *expand_remaining > 0 {
        if deduped {
            if let Some((start, end)) = m.def_range {
                let _ = write!(
                    out,
                    "\n\n[shown earlier] {}:{}..{} {}",
                    rel(&m.path, scope),
                    start,
                    end,
                    m.text
                );
            }
        } else {
            let skip = multi_file && expanded_files.contains(&m.path);
            if !skip {
                if let Some(expanded) = expand_match(m, scope, sources) {
                    let ExpandedMatch {
                        code,
                        content,
                        mut source_rows,
                    } = expanded;
                    if m.is_definition && m.def_range.is_some() {
                        if let (Some(s), Some(t)) = (session, current_mtime) {
                            s.record_expand(&m.path, m.line, t);
                        }
                    }

                    let file_type = crate::lang::detect_file_type(&m.path);
                    let mut skip_lines = strip::strip_noise(&content, &m.path, m.def_range);

                    if let Some((def_start, def_end)) = m.def_range {
                        if let crate::types::FileType::Code(_) = file_type {
                            if let Some(keep) = truncate::select_diverse_lines(
                                &content,
                                def_start,
                                def_end,
                                boost_query(m),
                            ) {
                                let keep_set: HashSet<u32> = keep.into_iter().collect();
                                for ln in def_start..=def_end {
                                    if !keep_set.contains(&ln) {
                                        skip_lines.insert(ln);
                                    }
                                }

                                // Record token savings: full def body vs kept lines.
                                // Measure raw line content (bytes + 1 for newline each),
                                // independent of any surrounding formatting.
                                if let Some(sess) = session {
                                    let body_lines: Vec<&str> = content
                                        .lines()
                                        .enumerate()
                                        .filter_map(|(i, l)| {
                                            let ln = (i as u32) + 1;
                                            if ln >= def_start && ln <= def_end {
                                                Some(l)
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                    let full_bytes: u64 =
                                        body_lines.iter().map(|l| l.len() as u64 + 1).sum();
                                    let kept_bytes: u64 = body_lines
                                        .iter()
                                        .enumerate()
                                        .filter_map(|(i, l)| {
                                            let ln = def_start + i as u32;
                                            if keep_set.contains(&ln) {
                                                Some(l.len() as u64 + 1)
                                            } else {
                                                None
                                            }
                                        })
                                        .sum();
                                    sess.record_savings(
                                        crate::types::estimate_tokens(full_bytes),
                                        crate::types::estimate_tokens(kept_bytes),
                                    );
                                }
                            }
                        }
                    }

                    let stripped_code = if skip_lines.is_empty() {
                        code
                    } else {
                        filter_code_lines(&code, &skip_lines)
                    };
                    if !skip_lines.is_empty() {
                        source_rows.retain(|row| !skip_lines.contains(&row.line));
                    }

                    out.push('\n');
                    out.push_str(&stripped_code);
                    visible_rows.extend(source_rows);

                    if m.is_definition && m.def_range.is_some() {
                        if let FileType::Code(lang) = file_type {
                            append_match_connections(m, &content, lang, bloom, scope, out, sources);
                        }
                    }

                    *expand_remaining -= 1;
                    expanded_files.insert(m.path.clone());
                }
            }
        }
    }
    visible_rows
}

// Keep the existing connection mechanism separate from declaration discovery.
fn append_match_connections(
    m: &Match,
    content: &str,
    lang: crate::types::Lang,
    bloom: &crate::index::bloom::BloomFilterCache,
    scope: &Path,
    out: &mut String,
    sources: &OperationSources,
) {
    let connections = callees::connections(
        &m.path,
        content,
        lang,
        m.def_range,
        m.declaration.as_ref(),
        bloom,
        sources,
    );
    let mut parents = Vec::new();
    let mut remaining = 8usize;
    for connection in connections.iter().take(8) {
        let _ = write!(
            out,
            "\n\n-- call evidence: {} --\n  {}\n  {}",
            connection.origin,
            connection.site.caption(content),
            connection.basis
        );
        for candidate in connection.candidates.iter().take(remaining) {
            let _ = write!(
                out,
                "\n  declaration candidate: {}  {}:{}..{}",
                candidate.name,
                rel(&candidate.file, scope),
                candidate.start_line,
                candidate.end_line
            );
            if let Some(declaration) = &candidate.declaration {
                let (start, end, _) = declaration.key();
                let _ = write!(out, " bytes {start}..{end}");
            }
            parents.push(candidate.clone());
        }
        let shown = connection.candidates.len().min(remaining);
        remaining -= shown;
        if shown < connection.candidates.len() {
            let _ = write!(
                out,
                "\n  {} declaration alternatives not shown",
                connection.candidates.len() - shown
            );
        } else if connection.candidates.is_empty() {
            out.push_str("\n  no declaration candidate established; binding coverage incomplete");
        }
    }
    if connections.len() > 8 {
        let _ = write!(out, "\n{} call sites not shown", connections.len() - 8);
    }
    let mut remaining = 15usize;
    if !parents.is_empty() {
        out.push_str("\nCandidate-body expansion is capped at 15 call sites; further bodies may be unexamined.");
    }
    for node in callees::candidate_connections(parents, bloom, sources, 15) {
        let Some(content) = sources.retained_text(&node.declaration.file) else {
            continue;
        };
        if node.calls.is_empty() {
            continue;
        }
        let _ = write!(
            out,
            "\n\n-- candidate body: {}  {}:{}..{}; not a resolved call chain --",
            node.declaration.name,
            rel(&node.declaration.file, scope),
            node.declaration.start_line,
            node.declaration.end_line
        );
        if node.calls.len() < node.total_calls {
            let _ = write!(
                out,
                "\n  {} of {} candidate-body call sites shown",
                node.calls.len(),
                node.total_calls
            );
        }
        for connection in &node.calls {
            let _ = write!(
                out,
                "\n  {}: {}\n    {}",
                connection.origin,
                connection.site.caption(&content),
                connection.basis
            );
            for candidate in connection.candidates.iter().take(remaining) {
                let _ = write!(
                    out,
                    "\n    declaration candidate: {}  {}:{}..{}",
                    candidate.name,
                    rel(&candidate.file, scope),
                    candidate.start_line,
                    candidate.end_line
                );
                if let Some(declaration) = &candidate.declaration {
                    let (start, end, _) = declaration.key();
                    let _ = write!(out, " bytes {start}..{end}");
                }
            }
            let shown = connection.candidates.len().min(remaining);
            remaining -= shown;
            if shown < connection.candidates.len() {
                let _ = write!(
                    out,
                    "\n    {} declaration alternatives not shown",
                    connection.candidates.len() - shown
                );
            }
            if connection.candidates.is_empty() {
                out.push_str(
                    "\n    no declaration candidate established; binding coverage incomplete",
                );
            }
        }
    }
    let Some(range) = m.def_range else { return };
    let references = siblings::extract_sibling_references(content, lang, range)
        .into_iter()
        .filter(|name| m.def_name.as_ref() != Some(name))
        .collect::<Vec<_>>();
    if references.is_empty() {
        return;
    }
    if let Some(declaration) = &m.declaration {
        let siblings = declaration
            .siblings()
            .filter(|region| {
                region
                    .name
                    .as_ref()
                    .is_some_and(|name| references.contains(name))
            })
            .collect::<Vec<_>>();
        if !siblings.is_empty() {
            out.push_str("\n\n-- siblings --");
        }
        for sibling in siblings {
            let (start, end) = declarations::lines_for(content, &sibling.declaration);
            let _ = write!(
                out,
                "\n  {}  {}:{}..{}  {}",
                sibling.name.as_deref().unwrap(),
                rel(&m.path, scope),
                start,
                end,
                &content[sibling.signature.clone()]
            );
        }
    } else {
        let entries = crate::lang::outline::get_outline_entries(content, lang);
        if let Some(parent) = siblings::find_parent_entry(&entries, m.line) {
            let resolved = siblings::resolve_siblings(&references, &parent.children);
            if !resolved.is_empty() {
                out.push_str("\n\n-- siblings --");
            }
            for sibling in resolved {
                let _ = write!(
                    out,
                    "\n  {}  {}:{}..{}  {}",
                    sibling.name,
                    rel(&m.path, scope),
                    sibling.start_line,
                    sibling.end_line,
                    sibling.signature
                );
            }
        }
    }
}

/// Format a symbol/content search result.
/// When an outline cache is available, wraps each match in the file's outline context.
/// When `expand > 0`, the top N matches inline actual code (def body or ±10 lines).
/// When there are >5 matches, groups them into facets for easier navigation.
/// Prefer source languages over their compiled equivalents.
/// Higher value = more likely to be the original source.
fn source_priority(path: &Path) -> u8 {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "ts" | "tsx" => 10,
        "rs" | "go" | "py" | "rb" | "java" | "kt" | "scala" | "swift" | "c" | "cpp" | "h"
        | "cs" | "php" => 9,
        "js" | "jsx" | "mjs" | "cjs" => 7,
        _ => 3,
    }
}

/// Find a basename-matching candidate among already-collected search matches.
fn find_basename_candidate(matches: &[Match], query_lower: &str) -> Option<PathBuf> {
    let mut candidate: Option<&Path> = None;
    let mut best_priority: u8 = 0;

    for m in matches {
        let Some(stem) = m.path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem.to_ascii_lowercase() != query_lower {
            continue;
        }
        let ext = m.path.extension().and_then(|e| e.to_str()).unwrap_or("");
        let is_code = matches!(
            ext,
            "rs" | "ts"
                | "tsx"
                | "js"
                | "jsx"
                | "go"
                | "py"
                | "rb"
                | "java"
                | "c"
                | "cpp"
                | "h"
                | "cs"
                | "swift"
                | "kt"
                | "scala"
                | "php"
        );
        if !is_code {
            if candidate.is_none() {
                candidate = Some(&m.path);
            }
            continue;
        }
        let prio = source_priority(&m.path);
        if prio > best_priority {
            best_priority = prio;
            candidate = Some(&m.path);
        }
    }

    candidate.map(Path::to_path_buf)
}

/// Format a token count into a human-readable string (e.g. "~1.2k" or "~743").
pub(crate) fn format_token_count(tokens: u64) -> String {
    if tokens >= 1000 {
        format!("~{}.{}k", tokens / 1000, (tokens % 1000) / 100)
    } else {
        format!("~{tokens}")
    }
}
pub(crate) fn ranked_token_badge(tokens: u64) -> String {
    format!("\n\n({} chargeable tokens estimated; matching source excluded)", format_token_count(tokens))
}

/// Fallback: lightweight directory walk to find a basename-matching file
/// when it didn't survive ranking/truncation in the match set.
fn find_basename_fallback(scope: &Path, query_lower: &str, sources: &OperationSources) -> Option<PathBuf> {
    if sources.corpus_root().is_some() {
        return sources.scoped_files(scope, &crate::walk::WalkOptions::default()).ok()?.paths.into_iter()
            .filter(|path| path.strip_prefix(scope).is_ok_and(|relative| relative.components().count() <= 6)
                && path.file_stem().and_then(|stem| stem.to_str()).is_some_and(|stem| stem.to_ascii_lowercase() == query_lower)
                && source_priority(path) > 0)
            .max_by_key(|path| source_priority(path));
    }
    let mut candidate: Option<PathBuf> = None;
    let mut best_priority: u8 = 0;

    let walker = ignore::WalkBuilder::new(scope)
        .follow_links(true)
        .same_file_system(true) // Stop at mount boundaries (NFS, external volumes).
        .hidden(true)
        .git_ignore(true)
        .max_depth(Some(6))
        .build();

    for entry in walker.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem.to_ascii_lowercase() != *query_lower {
            continue;
        }
        let prio = source_priority(path);
        if prio > best_priority {
            best_priority = prio;
            candidate = Some(path.to_path_buf());
        }
    }

    candidate
}

/// When a file's basename (without extension) matches the query exactly,
/// return a compact outline of that file. Helps concept queries like `cli`
/// surface the file `cli.ts` with structural context instead of scattered text matches.
///
/// Scans the already-collected search results first (fast path), falls back to
/// a lightweight directory walk when the basename file didn't survive truncation.
fn basename_file_outline(
    query: &str,
    matches: &[Match],
    scope: &Path,
    sources: &OperationSources,
) -> Option<String> {
    let query_lower = query.to_ascii_lowercase();

    // Only trigger for short single-word queries (concept/file-level intent)
    if query_lower.is_empty() || query.contains(' ') || query.contains("::") {
        return None;
    }

    // Find the best candidate among existing matches whose basename matches the query
    let matched_path = find_basename_candidate(matches, &query_lower)
        .or_else(|| find_basename_fallback(scope, &query_lower, sources))?;

    // Read file and generate outline
    let content = sources.read_text(&matched_path).ok()?;
    let file_type = crate::lang::detect_file_type(&matched_path);
    let outline = crate::read::outline::generate(
        &matched_path,
        file_type,
        &content,
        content.as_bytes(),
        false,
    );

    if outline.trim().is_empty() {
        return None;
    }

    let rel_path = rel(&matched_path, scope);
    let line_count = content.lines().count();
    Some(format!(
        "## File overview: {rel_path} ({line_count} lines)\n{outline}"
    ))
}

pub(crate) fn format_search_result(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand: usize,
    budget: Option<u64>,
) -> Result<String, TilthError> {
    format_search_result_typed(result, cache, session, bloom, expand, budget)
        .map(|formatted| formatted.text)
}

const RANKED_TARGET_NONBLANK_CAP: usize = 150;
const RANKED_SOURCE_LINE_BYTES: usize = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RankedRegion {
    start: u32,
    end: u32,
}

fn append_live_hierarchy(
    out: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    matched: &Match,
    content: &str,
    allowance: &mut usize,
    reserved_lines: &HashSet<u32>,
) {
    let Some(declaration) = &matched.declaration else {
        return;
    };
    let ancestors = declaration.ancestors();
    if !ancestors.is_empty() {
        let lines = content.lines().collect::<Vec<_>>();
        let (target_start, target_end) =
            declarations::lines_for(content, &declaration.region().signature);
        let displayed = |line| {
            rows.iter()
                .any(|row| row.path == matched.path && row.line == line)
        };
        let nonblank = |line: u32| {
            lines
                .get(line.saturating_sub(1) as usize)
                .is_some_and(|source| !source.trim().is_empty())
        };
        let required = reserved_lines
            .iter()
            .filter(|&&line| !displayed(line) && nonblank(line))
            .count();
        let mut remaining = allowance.saturating_sub(required);
        let mut selected = Vec::new();
        let mut headers = BTreeMap::new();
        let mut omitted = Vec::new();
        // Reserve the target first, then admit whole headers nearest-first.
        // Labels always retain every lexical owner, including omitted headers.
        for ancestor in ancestors.iter().rev() {
            let span = declarations::Declaration::hierarchy_signature(ancestor);
            let (start, end) = declarations::lines_for(content, &span);
            let undisplayable = lines
                [start.saturating_sub(1) as usize..(end as usize).min(lines.len())]
                .iter()
                .any(|source| source.len() > RANKED_SOURCE_LINE_BYTES);
            let candidate = (start..=end)
                .filter(|line| {
                    !(*line >= target_start && *line <= target_end)
                        && !displayed(*line)
                        && !selected.contains(line)
                })
                .collect::<Vec<_>>();
            let cost = candidate.iter().filter(|&&line| nonblank(line)).count();
            if !undisplayable && cost <= remaining {
                remaining -= cost;
                *allowance -= cost;
                if candidate.contains(&start) {
                    headers.entry(start).or_insert(RankedRegion {
                        start,
                        end: declarations::lines_for(content, &ancestor.declaration).1,
                    });
                }
                selected.extend(candidate);
            } else {
                omitted.push((ancestor, start, end, undisplayable));
            }
        }
        let _ = writeln!(
            out,
            "enclosing source: {}",
            ancestors
                .iter()
                .map(|region| {
                    let label = declarations::label(region);
                    if omitted
                        .iter()
                        .any(|(ancestor, _, _, _)| ancestor.id == region.id)
                    {
                        let (start, end) = declarations::lines_for(content, &region.declaration);
                        format!("{label} [{start}..{end}]")
                    } else {
                        label
                    }
                })
                .collect::<Vec<_>>()
                .join(" > ")
        );
        selected.sort_unstable();
        for line in selected {
            if let Some(source) = lines.get(line.saturating_sub(1) as usize) {
                push_ranked_source_line(
                    out,
                    rows,
                    &matched.path,
                    line,
                    source,
                    headers.get(&line).copied(),
                );
            }
        }
        for (ancestor, start, end, undisplayable) in omitted.into_iter().rev() {
            if undisplayable {
                let span = declarations::Declaration::hierarchy_signature(ancestor);
                let _ = writeln!(out, "[{start}..{end}: enclosing {} signature undisplayable at the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard; UTF-8 bytes {}..{}]", declarations::label(ancestor), span.start, span.end);
            } else {
                let _ = writeln!(out, "[{start}..{end}: enclosing {} header omitted at the existing target allowance; target signature takes priority]", declarations::label(ancestor));
            }
        }
    }
    if declaration.region().recovered {
        out.push_str(
            "Source region intersects parser recovery; structural details are uncertain.\n",
        );
    } else if declaration.partial_file() {
        out.push_str(
            "Partial syntax elsewhere in this file; this declaration is outside recovery.\n",
        );
    }
}

fn exact_primary_definition(result: &SearchResult) -> Option<&Match> {
    let mut definitions = result.matches.iter().filter(|matched| {
        matched.is_definition
            && matched.impl_target.is_none()
            && matched.exact
            && matched.def_name.as_deref() == Some(result.query.as_str())
    });
    let definition = definitions.next()?;
    if definitions.next().is_some() || result.facet_totals.definitions != 1 {
        return None;
    }
    Some(definition)
}

fn find_outline_entry<'a>(
    entries: &'a [crate::types::OutlineEntry],
    start: u32,
    end: u32,
    name: Option<&str>,
) -> Option<&'a crate::types::OutlineEntry> {
    for entry in entries {
        if entry.start_line == start
            && entry.end_line == end
            && name.is_none_or(|name| entry.name == name)
        {
            return Some(entry);
        }
        if let Some(found) = find_outline_entry(&entry.children, start, end, name) {
            return Some(found);
        }
    }
    None
}

fn rust_impl_targets_symbol(entry_name: &str, symbol: &str) -> bool {
    let Some(target) = entry_name.strip_prefix("impl ") else {
        return false;
    };
    let base = target
        .split('<')
        .next()
        .unwrap_or(target)
        .trim()
        .rsplit("::")
        .next()
        .unwrap_or(target);
    base == symbol
}

fn ranked_regions(
    matched: &Match,
    content: &str,
    lang: crate::types::Lang,
    syntax: &mut scope::RenderScopeCache,
) -> (Vec<RankedRegion>, String) {
    let Some((start, end)) = matched.def_range else {
        return (Vec::new(), "definition".into());
    };
    if let Some(declaration) = &matched.declaration {
        let mut start = declaration.context_start(content);
        let mut end = end;
        // A discovery hit on a local initializer often hides the control flow
        // that gives it meaning. Reuse its parser-owned enclosing callable only
        // when the whole callable fits the existing minimum rich-card allowance.
        if declaration.region().kind == crate::tsjs_source::Kind::Binding
            && declaration.region().body.is_none()
            && !declaration.region().recovered
        {
            if let Some(owner) = declaration.ancestors().into_iter().rev().find(|owner| {
                matches!(owner.kind, crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method)
            }) {
                if !owner.recovered && content[owner.declaration.clone()].lines()
                    .take(RANKED_CARD_MIN_NONBLANK + 1).count() <= RANKED_CARD_MIN_NONBLANK
                {
                    (start, end) = declarations::lines_for(content, &owner.declaration);
                }
            }
        }
        return (
            vec![RankedRegion {
                start,
                end,
            }],
            declarations::label(declaration.region()),
        );
    }
    let entries = crate::lang::outline::get_outline_entries(content, lang);
    let primary = find_outline_entry(&entries, start, end, matched.def_name.as_deref());
    let source_start = if lang == crate::types::Lang::Rust {
        syntax.leading_declaration_prefix_start(&matched.path, content, start, end).unwrap_or(start)
    } else {
        start
    };
    let mut regions = vec![RankedRegion { start: source_start, end }];
    let mut kind = primary.map_or_else(
        || "definition".into(),
        |entry| entry.kind.as_label().to_string(),
    );

    if lang == crate::types::Lang::Rust
        && primary.is_some_and(|entry| {
            matches!(
                entry.kind,
                crate::types::OutlineKind::Struct
                    | crate::types::OutlineKind::Class
                    | crate::types::OutlineKind::Enum
            )
        })
    {
        for entry in &entries {
            if entry.kind == crate::types::OutlineKind::Module
                && rust_impl_targets_symbol(&entry.name, &result_name(matched))
            {
                regions.push(RankedRegion {
                    start: entry.start_line,
                    end: entry.end_line,
                });
            }
        }
        regions.sort_by_key(|region| (region.start, region.end));
        regions.dedup();
        if regions.len() > 1 {
            kind.push_str(" + impl blocks");
        }
    }
    (regions, kind)
}

fn result_name(matched: &Match) -> String {
    matched
        .def_name
        .clone()
        .unwrap_or_else(|| matched.text.trim().to_string())
}

// Selection and source certification must agree about clipped physical rows.
fn ranked_source_line_is_unclipped(source: &str) -> bool {
    source.len() <= RANKED_SOURCE_LINE_BYTES
}

fn ranked_line_text(source: &str) -> (String, bool) {
    if ranked_source_line_is_unclipped(source) {
        return (source.to_string(), false);
    }
    (
        format!(
            "{}… [line clipped at 250-token safeguard]",
            crate::types::truncate_str(source, RANKED_SOURCE_LINE_BYTES)
        ),
        true,
    )
}

fn push_ranked_source_line(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    path: &Path,
    line_number: u32,
    source: &str,
    region: Option<RankedRegion>,
) {
    if rows
        .iter()
        .any(|row| row.path == path && row.line == line_number && row.text == source)
    {
        return;
    }
    let (display, clipped) = ranked_line_text(source);
    if let Some(region) = region.filter(|region| region.start < region.end) {
        let _ = writeln!(output, "[{}..{}]: {display}", region.start, region.end);
    } else {
        let _ = writeln!(output, "{line_number}: {display}");
    }
    if !clipped {
        rows.push(RenderedSourceRow {
            path: path.to_path_buf(),
            line: line_number,
            text: source.to_string(),
        });
    }
}

// A compact call caption is safe only when its entire expression is already
// literal source in this candidate page. Previous progress, matching text in
// another file and clipped lines cannot stand in for these exact physical rows.
fn ranked_call_caption(site: &callee_query::CallSite, path: &Path, content: &str,
    rows: &[RenderedSourceRow]) -> String {
    ranked_call_caption_rows(site, path, content, rows.iter())
}

fn ranked_call_caption_rows<'a>(site: &callee_query::CallSite, path: &Path, content: &str,
    rows: impl Iterator<Item = &'a RenderedSourceRow> + Clone) -> String {
    let span = &site.expression;
    let shown = span.start < span.end && content.get(span.clone()).is_some_and(|text| !text.is_empty())
        && {
            let (start, end) = declarations::lines_for(content, span);
            let source = content.lines().collect::<Vec<_>>();
            (start..=end).all(|line| source.get(line as usize - 1).is_some_and(|text|
                rows.clone().any(|row| row.path == path && row.line == line && row.text == *text)))
        };
    site.caption_with_source(content, shown)
}

fn nonblank_count(lines: &[&str], region: RankedRegion) -> usize {
    let start = region.start.saturating_sub(1) as usize;
    let end = (region.end as usize).min(lines.len());
    lines[start..end]
        .iter()
        .filter(|line| !line.trim().is_empty())
        .count()
}

/// Return a complete-target expansion only after rendering. The caller records
/// it after page fitting; rendering a subsequently refused card is not delivery.
fn render_ranked_regions(output: &mut String, rows: &mut Vec<RenderedSourceRow>, matched: &Match,
    content: &str, regions: &[RankedRegion], session: Option<&Session>, nonblank_cap: usize) -> Option<std::time::SystemTime> {
    render_ranked_regions_with_progress(output, rows, matched, content, regions, session, nonblank_cap, None)
}

fn render_ranked_regions_with_progress(output: &mut String, rows: &mut Vec<RenderedSourceRow>, matched: &Match,
    content: &str, regions: &[RankedRegion], session: Option<&Session>, nonblank_cap: usize,
    progress: Option<&continuation::Progress>) -> Option<std::time::SystemTime> {
    render_ranked_regions_with_budget(output, rows, matched, content, regions, session, nonblank_cap, progress, FUZZY_CARD_HARD_TOKENS, false)
}

fn render_ranked_regions_with_budget(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    matched: &Match,
    content: &str,
    regions: &[RankedRegion],
    session: Option<&Session>,
    nonblank_cap: usize,
    progress: Option<&continuation::Progress>,
    comment_allowance: u64,
    matching_source: bool,
) -> Option<std::time::SystemTime> {
    // Preserve legacy collapse only where its line key cannot merge source identities.
    let session = session.filter(|_| {
        matched
            .declaration
            .as_ref()
            .is_none_or(|declaration| declaration.has_unique_start_line(content))
    });
    let lines: Vec<&str> = content.lines().collect();
    let target_key = continuation::GroupKey::Target(lanes::target_key(matched));
    let signature = matched
        .declaration
        .as_ref()
        .filter(|declaration| {
            use crate::tsjs_source::Kind;
            let region = declaration.region();
            // A whole initializer/type value is not an oversized callable signature.
            region.body.is_some()
                || matches!(
                    region.kind,
                    Kind::Function | Kind::Method | Kind::MethodSignature
                )
        })
        .map(|declaration| {
            let (start, end) = declarations::lines_for(content, &declaration.region().signature);
            RankedRegion { start, end }
        })
        .or_else(|| {
            let (start, end) = matched
                .def_range
                .filter(|_| matched.is_definition && matched.declaration.is_none())?;
            let end = scope::signature_end_line(&matched.path, content, start, end)?;
            Some(RankedRegion { start, end })
        });
    // Only a full selected class card gets an inventory; compact declaration
    // snippets sharing this renderer must not expand into unrelated members.
    let mut inventory_unavailable = false;
    let inventory = matched.declaration.as_ref().and_then(|declaration| {
        let class = declaration.class_region()?;
        let full = declarations::lines_for(content, &class.declaration);
        if !regions
            .iter()
            .any(|region| region.start <= full.0 && region.end >= full.1)
        {
            return None;
        }
        let FileType::Code(lang) = crate::lang::detect_file_type(&matched.path) else {
            return None;
        };
        let headers = declaration.class_inventory(content, lang);
        inventory_unavailable = headers.is_none();
        headers.map(|headers| {
            headers
                .into_iter()
                .map(|(member, header)| {
                    let (start, end) = declarations::lines_for(content, &header);
                    let (full_start, full_end) =
                        declarations::lines_for(content, &member.region().declaration);
                    (
                        member,
                        RankedRegion { start, end },
                        RankedRegion {
                            start: full_start,
                            end: full_end,
                        },
                    )
                })
                .collect::<Vec<_>>()
        })
    });
    if inventory_unavailable {
        output.push_str("Class declaration inventory unavailable: some member boundaries are not represented; bounded structural source follows.\n");
    }
    let reserved_lines = if let Some(headers) = &inventory {
        headers
            .iter()
            .flat_map(|(_, header, _)| header.start..=header.end)
            .collect::<HashSet<_>>()
    } else {
        matched
            .declaration
            .as_ref()
            .map(|declaration| {
                let (start, end) =
                    declarations::lines_for(content, &declaration.region().signature);
                (start..=end).collect::<HashSet<_>>()
            })
            .unwrap_or_default()
    };
    let mut nonblank_cap = nonblank_cap;
    append_live_hierarchy(
        output,
        rows,
        matched,
        content,
        &mut nonblank_cap,
        &reserved_lines,
    );
    if let Some(signature) = signature {
        if lines
            [signature.start.saturating_sub(1) as usize..(signature.end as usize).min(lines.len())]
            .iter()
            .any(|source| source.len() > RANKED_SOURCE_LINE_BYTES)
        {
            let bytes = matched
                .declaration
                .as_ref()
                .map_or(String::new(), |declaration| {
                    let span = &declaration.region().signature;
                    format!("; UTF-8 bytes {}..{}", span.start, span.end)
                });
            let _ = writeln!(output, "[{}..{}: signature undisplayable at the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard{bytes}; target body not expanded]", signature.start, signature.end);
            return None;
        }
        let required = nonblank_count(&lines, signature);
        if required > nonblank_cap {
            let _ = writeln!(output, "Signature-only exception: {required} nonblank signature lines retained; non-signature allowance unchanged.");
        }
    }
    let current_mtime = std::fs::metadata(&matched.path)
        .ok()
        .and_then(|metadata| metadata.modified().ok());
    let seen = session.is_some_and(|state| {
        current_mtime.is_some_and(|mtime| state.is_expanded(&matched.path, matched.line, mtime))
    });
    // Inventory governs first look, not a new native-session redisplay policy.
    if let Some(headers) = inventory.filter(|_| !seen) {
        let key = target_key.clone();
        let delivered = |line| progress.is_some_and(|prior| prior.contains(&key, &matched.path, line));
        // A shared physical row may begin another multi-line member header.
        // Merge overlapping headers transitively so selecting one never clips its neighbor.
        let mut ordered = headers.iter().map(|(_, header, _)| *header).collect::<Vec<_>>();
        ordered.sort_by_key(|header| (header.start, header.end));
        let mut units: Vec<RankedRegion> = Vec::new();
        for header in ordered {
            if let Some(last) = units.last_mut().filter(|last| header.start <= last.end) {
                last.end = last.end.max(header.end);
            } else { units.push(header); }
        }
        let comments = class_comments(matched, content);
        let comment_lines = comments.iter().flat_map(|comment| comment.regions.iter()
            .flat_map(|region| region.start..=region.end)).collect::<HashSet<_>>();
        let anchored_comments = comments.iter().filter_map(|comment| headers.iter().find(|(member, _, _)|
            member.region().id == comment.owner.id || (member.key() == matched.declaration.as_ref().unwrap().key()
                && matched.declaration.as_ref().unwrap().class_region().is_some_and(|class| class.id == comment.owner.id)))
            .map(|(_, header, _)| (comment, header))).collect::<Vec<_>>();
        let comment_safeguard = comment_lines.iter().any(|line| lines.get(line.saturating_sub(1) as usize)
            .is_some_and(|source| source.len() > RANKED_SOURCE_LINE_BYTES));
        let mut displayed_regions = regions.to_vec();
        displayed_regions.extend(comments.iter().flat_map(|comment| comment.regions.iter().copied()));
        displayed_regions.sort_by_key(|region| (region.start, region.end));

        // One emitter owns both final text and comment-admission pricing. This
        // is the local class source component, never a page/lane recomposition.
        // Shared rows, omission ranges and declaration framing are charged together.
        let emit = |selected: &HashSet<u32>, output: &mut String, rows: &mut Vec<RenderedSourceRow>| {
            let mut selected = selected.clone();
            let (mut omitted, mut complete, mut undisplayable) = (None, true, false);
            let mut refused_rows = HashSet::new();
            let mut retained_member_rows = HashSet::new();
            // Refuse identities independently before unioning shared physical rows.
            for (index, (member, header, full)) in headers.iter().enumerate() {
                if (header.start..=header.end).any(|line| lines.get(line.saturating_sub(1) as usize)
                    .is_some_and(|source| source.len() > RANKED_SOURCE_LINE_BYTES)) {
                    refused_rows.extend(full.start..=full.end);
                    let _ = writeln!(output, "[{}..{}: {} at {} undisplayable at the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard]",
                        full.start, full.end, declarations::label(member.region()), member.position(content));
                    undisplayable = true;
                } else if index != 0 {
                    retained_member_rows.extend((full.start..=full.end).filter(|line| selected.contains(line)));
                }
            }
            selected.retain(|line| !refused_rows.contains(line) || retained_member_rows.contains(line));
            for (comment, header) in &anchored_comments {
                if comment.regions.iter().any(|region| (region.start..=region.end).any(|line| selected.contains(&line) && !delivered(line)))
                    && !(header.start..=header.end).all(|line| selected.contains(&line))
                    && (header.start..=header.end).all(delivered) {
                    let owner = if comment.owner.id == matched.declaration.as_ref().unwrap().region().id {
                        result_name(matched).to_string()
                    } else {
                        format!("{}::{}", result_name(matched), comment.owner.name.as_deref().unwrap_or("anonymous member"))
                    };
                    let _ = writeln!(output, "Attached comment for {} {} at UTF-8 bytes {}..{}; declaration source delivered on a previous page.",
                        declarations::label(comment.owner), owner,
                        comment.owner.id.bytes.start, comment.owner.id.bytes.end);
                }
            }
            if regions.iter().any(|region| (region.start..=region.end).any(|line| !selected.contains(&line))) {
                let _ = writeln!(output, "Class declaration inventory{}; body and context allowance unchanged.",
                    if undisplayable { " incomplete" } else { "" });
            }
            let omission_reason = if undisplayable || comment_safeguard { "omitted for budget or per-line safeguard" } else { "omitted for budget" };
            let mut printed = HashSet::new();
            for region in &displayed_regions {
                for line in region.start..=region.end {
                    if !printed.insert(line) { continue; }
                    if !selected.contains(&line) {
                        omitted.get_or_insert(line);
                        complete = false;
                        continue;
                    }
                    if let Some(start) = omitted.take() { let _ = writeln!(output, "[{start}..{}: {omission_reason}]", line - 1); }
                    let Some(source) = lines.get(line.saturating_sub(1) as usize) else { continue; };
                    let header = headers.iter().filter(|(member, header, full)| header.start == line
                        && (member.key() == matched.declaration.as_ref().unwrap().key()
                            || (full.start..=full.end).any(|line| !selected.contains(&line))))
                        .map(|(_, _, full)| *full).max_by_key(|full| full.end);
                    push_ranked_source_line(output, rows, &matched.path, line, source, header);
                }
                if let Some(start) = omitted.take() { let _ = writeln!(output, "[{start}..{}: {omission_reason}]", region.end); }
            }
            let mut same_row = BTreeMap::<u32, Vec<&declarations::Declaration>>::new();
            for (member, header, full) in headers.iter().skip(1) {
                same_row.entry(header.start).or_default().push(member);
                if full.end != header.start { same_row.entry(full.end).or_default().push(member); }
            }
            for (line, members) in same_row.iter().filter(|(_, members)| members.len() > 1) {
                let _ = writeln!(output, "Shared source row {line}: {}", members.iter().map(|member| format!("{} at {}",
                    member.region().name.as_deref().unwrap_or("anonymous member"), member.position(content))).collect::<Vec<_>>().join("; "));
            }
            complete && !undisplayable
        };

        let class_header = headers[0].1;
        // New comment-only tails need identity framing, not a repeated signature
        // consuming their allowance (a long class signature may use it all).
        let comment_only = !comments.is_empty() && progress.is_some_and(|prior| !prior.complete.contains(&key))
            && headers.iter().all(|(_, header, _)| (header.start..=header.end).all(|line| delivered(line)
                || lines.get(line.saturating_sub(1) as usize).is_none_or(|source| source.trim().is_empty())));
        let mut selected = if comment_only { HashSet::new() } else { (class_header.start..=class_header.end).collect::<HashSet<_>>() };
        let mut remaining = nonblank_cap.saturating_sub(if comment_only { 0 } else { nonblank_count(&lines, class_header) });
        let mut selected_member = false;
        // Keep the existing header reservation and true signature exception.
        for unit in &units {
            if (unit.start..=unit.end).all(|line| delivered(line) || lines.get(line.saturating_sub(1) as usize).is_none_or(|text| text.trim().is_empty())) { continue; }
            let cost = (unit.start..=unit.end).filter(|line| !selected.contains(line)
                && lines.get(line.saturating_sub(1) as usize).is_some_and(|text| !text.trim().is_empty())).count();
            if cost > remaining && selected_member { break; }
            selected.extend(unit.start..=unit.end);
            remaining = remaining.saturating_sub(cost);
            selected_member |= headers.iter().skip(1).any(|(_, header, _)| header.start <= unit.end && unit.start <= header.end);
        }
        for (comment, header) in &anchored_comments {
            if !(header.start..=header.end).all(|line| selected.contains(&line) || delivered(line)) { continue; }
            let mut context = comment.regions.iter().flat_map(|region| region.start..=region.end).collect::<HashSet<_>>();
            if context.iter().all(|line| delivered(*line) || selected.contains(line)) { continue; }
            // Comment rows can intersect a neighboring multi-line signature.
            for unit in &units {
                if (unit.start..=unit.end).any(|line| context.contains(&line)) { context.extend(unit.start..=unit.end); }
            }
            if context.iter().any(|line| lines.get(line.saturating_sub(1) as usize).is_some_and(|source| source.len() > RANKED_SOURCE_LINE_BYTES)) { continue; }
            let cost = context.iter().filter(|line| !selected.contains(line)
                && lines.get(line.saturating_sub(1) as usize).is_some_and(|text| !text.trim().is_empty())).count();
            if cost > remaining { continue; }
            let mut candidate = selected.clone();
            candidate.extend(context);
            let (mut text, mut candidate_rows) = (String::new(), rows.clone());
            emit(&candidate, &mut text, &mut candidate_rows);
            let mut candidate_matching = Vec::new();
            if matching_source {
                capture_matching_source(&text, 0, &candidate_rows, matched, content, &displayed_regions, "", &mut candidate_matching);
            }
            if estimate_tokens((output.len() + matching_chargeable_bytes(&text, &candidate_matching)) as u64) > comment_allowance { continue; }
            selected = candidate;
            remaining -= cost;
        }
        // Preserve optional body selection; it never slices a withheld comment.
        let mut optional = if progress.is_none() && reserved_lines.iter().all(|line| selected.contains(line)) { remaining } else { 0 };
        for region in regions {
            for line in region.start..=region.end {
                if selected.contains(&line) || comment_lines.contains(&line) { continue; }
                let Some(source) = lines.get(line.saturating_sub(1) as usize) else { continue; };
                if optional > 0 {
                    selected.insert(line);
                    optional -= usize::from(!source.trim().is_empty());
                }
            }
        }
        return (emit(&selected, output, rows) && !seen && session.is_some()).then_some(current_mtime).flatten();
    }
    let union = regions.len() > 1;
    let mut nonblank_rendered = 0usize;
    let mut complete = true;
    // Optional owner context must not displace the binding in either formatter.
    // Keep the ordinary initializer budget; it is not a callable signature floor.
    let binding_context = matched.declaration.as_ref().and_then(|declaration| {
        let (start, end) = declarations::lines_for(content, &declaration.region().declaration);
        (declaration.region().kind == crate::tsjs_source::Kind::Binding
            && declaration.region().body.is_none()
            && regions.iter().any(|region| region.start < declaration.context_start(content) || region.end > end))
            .then_some(RankedRegion { start, end })
    });
    let signature_already_delivered = signature.is_some_and(|signature| {
        progress.is_some_and(|prior| {
            (signature.start..=signature.end).all(|line| {
                lines.get(line.saturating_sub(1) as usize).is_none_or(|source| {
                    source.trim().is_empty() || prior.contains(&target_key, &matched.path, line)
                })
            })
        })
    });

    for region in regions {
        let mut region = *region;
        if seen {
            if let Some(binding) = binding_context { region = binding; }
        }
        if let Some(signature) = signature.or(binding_context) {
            let start = signature.start;
            let signature_end = signature.end;
            if region.start < start
                && !signature_already_delivered
                && region.end >= signature_end
                && nonblank_count(
                    &lines,
                    RankedRegion {
                        start: region.start,
                        end: signature_end,
                    },
                ) > nonblank_cap
            {
                let _ = writeln!(
                    output,
                    "[{}..{}: leading comments omitted at the existing card allowance]",
                    region.start,
                    start - 1
                );
                region.start = start;
            }
        }
        let start_index = region.start.saturating_sub(1) as usize;
        let end_index = (region.end as usize).min(lines.len());
        if start_index >= end_index {
            continue;
        }
        let region_nonblank = nonblank_count(&lines, region);
        if signature.is_none() && seen && region_nonblank > 10 && region.end > region.start + 1 {
            push_ranked_source_line(
                output,
                rows,
                &matched.path,
                region.start,
                lines[start_index],
                Some(region),
            );
            let _ = writeln!(
                output,
                "[{}..{}: omitted already read this session]",
                region.start + 1,
                region.end - 1
            );
            push_ranked_source_line(
                output,
                rows,
                &matched.path,
                region.end,
                lines[end_index - 1],
                None,
            );
            continue;
        }

        for (offset, source) in lines[start_index..end_index].iter().enumerate() {
            let line_number = region.start + offset as u32;
            if matched.declaration.is_some()
                && rows.iter().any(|row| {
                    row.path == matched.path && row.line == line_number && row.text == *source
                })
            {
                let _ = writeln!(output, "[{line_number}: source already displayed above]");
                continue;
            }
            let nonblank = !source.trim().is_empty();
            let signature_line =
                signature.is_some_and(|span| span.start <= line_number && line_number <= span.end);
            // A complete signature may cross the card limit, but still consumes
            // its ordinary allowance. Its overflow cannot buy body/context rows.
            if nonblank && nonblank_rendered >= nonblank_cap && !signature_line {
                let remaining = region.end.saturating_sub(line_number) + 1;
                let _ = writeln!(
                    output,
                    "[{line_number}..{}]: remaining target — {remaining} lines omitted at the {nonblank_cap}-line card limit",
                    region.end
                );
                complete = false;
                break;
            }
            if seen
                && signature.is_some_and(|span| line_number > span.end)
                && region_nonblank > 10
                && line_number < region.end
                && nonblank_rendered < nonblank_cap
            {
                let _ = writeln!(
                    output,
                    "[{line_number}..{}: omitted already read this session]",
                    region.end - 1
                );
                push_ranked_source_line(
                    output,
                    rows,
                    &matched.path,
                    region.end,
                    lines[end_index - 1],
                    None,
                );
                nonblank_rendered += usize::from(!lines[end_index - 1].trim().is_empty());
                break;
            }
            let header = if let Some(declaration) = &matched.declaration {
                let start = declarations::line_at(content, declaration.region().declaration.start);
                (line_number == start).then_some(RankedRegion {
                    start,
                    end: declarations::lines_for(content, &declaration.region().declaration).1,
                })
            } else {
                (union && offset == 0).then_some(region)
            };
            push_ranked_source_line(output, rows, &matched.path, line_number, source, header);
            nonblank_rendered += usize::from(nonblank);
        }
        if !complete {
            break;
        }
        if union {
            output.push('\n');
        }
    }

    (complete && !seen && session.is_some())
        .then_some(current_mtime)
        .flatten()
}

#[cfg(test)]
fn append_ranked_references(output: &mut String, rows: &mut Vec<RenderedSourceRow>, result: &SearchResult,
    primary: Option<&Match>, cache: &OutlineCache, budget: u64) -> usize {
    append_ranked_references_with_progress(output, rows, result, primary, cache, budget, None, &mut continuation::Progress::default(), &mut scope::RenderScopeCache::default())
}

fn append_ranked_references_with_progress(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    result: &SearchResult,
    primary: Option<&Match>,
    _cache: &OutlineCache,
    budget: u64,
    progress: Option<&continuation::Progress>,
    receipt: &mut continuation::Progress,
    syntax: &mut scope::RenderScopeCache,
) -> usize {
    let mut by_path: BTreeMap<String, Vec<&Match>> = BTreeMap::new();
    let mut excluded_tests = HashSet::new();
    for reference in &result.matches {
        // Multi-card rendering already owns declarations. A single exact card
        // can also expose other matching declarations through this support lane.
        if primary.is_none() && reference.is_definition {
            continue;
        }
        if primary.is_some_and(|matched| !crate::types::is_test_file(&matched.path))
            && crate::types::is_test_file(&reference.path)
        {
            excluded_tests.insert(reference.path.clone());
            continue;
        }
        by_path
            .entry(rel(&reference.path, &result.scope))
            .or_default()
            .push(reference);
    }
    let support_start = output.len();
    let mut started = false;
    let mut omitted = 0;
    for (path, references) in &mut by_path {
        references.sort_by_key(|reference| reference.line);
        // These are physical source mentions, not the identity-bearing edge rows.
        references.dedup_by_key(|reference| reference.line);
        let mut path_started = false;
        let mut prior_scope = Ok(None);
        for reference in references {
            let key = continuation::GroupKey::Mention(reference.path.clone(), reference.line);
            if progress.is_some_and(|progress| progress.complete.contains(&key)) { continue; }
            // Reuse emitted source, but retain a mixed-owner disclosure even when
            // another declaration already displayed this physical row.
            let already_displayed = rows.iter().any(|row| {
                row.path == reference.path
                    && row.line == reference.line
                    && row.text == reference.text
            });
            if reference.text.len() > RANKED_SOURCE_LINE_BYTES {
                omitted += 1;
                continue;
            }
            let current_scope = match crate::lang::detect_file_type(&reference.path) {
                FileType::Code(_) => enclosing_definition_with_sources(
                    &reference.path,
                    reference.line,
                    &result.sources,
                )
                .map(|scope| {
                    scope.map(|scope| (scope.start, scope.end, scope.kind.to_string(), scope.name))
                }),
                FileType::Markdown => Ok(markdown_enclosing_scope(&reference.path, reference.line, &result.sources)
                    .map(|name| (0, 0, "section".into(), name))),
                _ => Ok(None),
            };
            if already_displayed && current_scope.is_ok() {
                if !reference.is_definition { receipt.record(key, &[(reference.path.clone(), reference.line)], rows, progress); }
                continue;
            }
            let mut block = String::new();
            let mut block_rows = rows.clone();
            let prior_rows = block_rows.len();
            if !already_displayed && (!path_started || current_scope != prior_scope) {
                if let Ok(Some((0, _, kind, name))) = &current_scope {
                    let _ = writeln!(block, "{kind} {name}");
                } else if let Ok(Some((start, end, _, _))) = &current_scope {
                    let Ok(content) = result.sources.read_text(&reference.path) else {
                        omitted += 1;
                        continue;
                    };
                    let source_lines = content.lines().collect::<Vec<_>>();
                    let signature_end =
                        syntax.declaration_end_line(&reference.path, &content, *start, *end)
                            .unwrap_or(*start);
                    let Some(signature) =
                        source_lines.get(start.saturating_sub(1) as usize..signature_end as usize)
                    else {
                        omitted += 1;
                        continue;
                    };
                    if signature
                        .iter()
                        .any(|line| line.len() > RANKED_SOURCE_LINE_BYTES)
                    {
                        omitted += 1;
                        continue;
                    }
                    for (offset, source) in signature.iter().enumerate() {
                        let line = *start + offset as u32;
                        let region = (line == *start).then_some(RankedRegion {
                            start: *start,
                            end: *end,
                        });
                        push_ranked_source_line(
                            &mut block,
                            &mut block_rows,
                            &reference.path,
                            line,
                            source,
                            region,
                        );
                    }
                } else if current_scope.is_err() {
                    let _ = writeln!(block, "{}", scope::MIXED_SCOPES);
                } else {
                    let _ = writeln!(block, "top-level");
                }
            }
            if already_displayed {
                let _ = writeln!(
                    block,
                    "line {}: {}; source displayed above",
                    reference.line,
                    scope::MIXED_SCOPES
                );
            } else {
                push_ranked_source_line(
                    &mut block,
                    &mut block_rows,
                    &reference.path,
                    reference.line,
                    &reference.text,
                    None,
                );
            }
            let block = format!(
                "{}{}{}",
                if started {
                    ""
                } else if primary.is_some() {
                    "\nreferences:\n"
                } else {
                    "\n\nexact non-definition mentions (fallback):\n"
                },
                if path_started {
                    String::new()
                } else {
                    format!("  {path}:\n")
                },
                block
                    .lines()
                    .map(|line| format!("    {line}\n"))
                    .collect::<String>()
            );
            let remaining =
                budget.saturating_sub(estimate_tokens((output.len() - support_start) as u64));
            // Fit the declaration and mention together. A rejected block must
            // not seed coverage or suppress a later block's complete signature.
            if !alloc::select_within_budget(&[(0, estimate_tokens(block.len() as u64))], remaining)
                [0]
            {
                omitted += 1;
                continue;
            }
            output.push_str(&block);
            rows.extend(block_rows.into_iter().skip(prior_rows));
            if !reference.is_definition { receipt.record(key, &[(reference.path.clone(), reference.line)], rows, progress); }
            prior_scope = current_scope;
            path_started = true;
            started = true;
        }
    }
    if !excluded_tests.is_empty() {
        let _ = writeln!(
            output,
            "\ntests: {} matching file(s) excluded by default",
            excluded_tests.len()
        );
    }
    if omitted > 0 {
        let _ = writeln!(output, "\nreferences: {omitted} source mention/declaration block(s) omitted by the support budget or source-row safeguards");
    }
    omitted
}

#[cfg(test)]
fn enclosing_declaration_block(
    path: &Path, content: &str, start: u32, end: u32,
    covered: &[&RenderedSourceRow],
) -> (String, Vec<RenderedSourceRow>) {
    enclosing_declaration_block_cached(path, content, start, end, covered, &mut scope::RenderScopeCache::default())
}

fn enclosing_declaration_block_cached(
    path: &Path, content: &str, start: u32, end: u32,
    covered: &[&RenderedSourceRow], syntax: &mut scope::RenderScopeCache,
) -> (String, Vec<RenderedSourceRow>) {
    enclosing_declaration_block_at_cached(path, content, start, end, covered, None, syntax)
}

fn enclosing_declaration_block_at_cached(
    path: &Path, content: &str, start: u32, end: u32,
    covered: &[&RenderedSourceRow], byte: Option<usize>, syntax: &mut scope::RenderScopeCache,
) -> (String, Vec<RenderedSourceRow>) {
    let lines: Vec<_> = content.lines().collect();
    let mut output = String::new();
    let mut rows: Vec<RenderedSourceRow> = Vec::new();
    for parent in syntax.enclosing_containers_at(path, content, start, byte) {
        if parent.start > start || parent.end < end || (parent.start == start && parent.end == end)
        {
            continue;
        }
        let declaration_end = syntax.declaration_end_line(path, content, parent.start, parent.end)
            .unwrap_or(parent.start);
        // Never emit later parent source before its nested target. A same-line
        // parent is already present in that target's complete physical row.
        for line in parent.start..=declaration_end.min(start.saturating_sub(1)) {
            let Some(source) = lines.get(line.saturating_sub(1) as usize) else {
                continue;
            };
            if covered
                .iter()
                .copied()
                .chain(rows.iter())
                .any(|prior| prior.path == path && prior.line == line && prior.text == *source)
            {
                continue;
            }
            let region = (line == parent.start).then_some(RankedRegion {
                start: parent.start,
                end: parent.end,
            });
            push_ranked_source_line(&mut output, &mut rows, path, line, source, region);
        }
    }
    (output, rows)
}

/// Non-call records own their captured context independently. Unsupported
/// prepared neighbors retain full recorded context (or a read handoff); they
/// cannot turn a supported reference into a generic caller statement.
fn value_reference_lane_block(
    reference: &lanes::FunctionReference, covered: &[&RenderedSourceRow],
) -> (String, Vec<RenderedSourceRow>, Vec<continuation::SourceLine>, bool) {
    let caller = &reference.source;
    let context = reference.occurrence.as_ref().map(|occurrence| occurrence.regions.clone())
        .unwrap_or_else(|| vec![caller.caller_range.unwrap_or((caller.line, caller.line))]);
    let regions = context.iter().map(|&(start, end)| RankedRegion { start, end }).collect::<Vec<_>>();
    let required = required_source_lines(&caller.path, &caller.content, &regions);
    let selected = context.iter().flat_map(|&(start, end)| start..=end).collect::<BTreeSet<_>>();
    let withhold = |reason: &str| {
        let start = selected.first().copied().unwrap_or(caller.line);
        let end = selected.last().copied().unwrap_or(caller.line);
        let selector = format!("{}:{start}..{end}", caller.path.display());
        (format!("reference context withheld at {}: {reason}; target binding unverified. Exact source: read({{path: {}}})",
            caller.line, serde_json::to_string(&selector).expect("string rendering cannot fail")), Vec::new(), required.clone(), true)
    };
    if caller.content.lines().enumerate().any(|(index, source)| selected.contains(&(index as u32 + 1))
        && source.len() > RANKED_SOURCE_LINE_BYTES) {
        return withhold(&format!("supporting line exceeds the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard"));
    }
    let column = reference.position.filter(|byte| *byte <= caller.content.len() && caller.content.is_char_boundary(*byte))
        .map(|byte| caller.content[caller.content[..byte].rfind('\n').map_or(0, |newline| newline + 1)..byte].encode_utf16().count() + 1);
    let location = column.map_or_else(|| caller.line.to_string(), |column| format!("{}:{column}", caller.line));
    let owner = caller.caller_range.map_or_else(|| caller.calling_function.clone(), |(start, end)|
        format!("{} [{start}..{end}]", caller.calling_function));
    let mut text = if let Some(occurrence) = &reference.occurrence {
        let kind = if occurrence.property { "property-value context" } else { "function-value context" };
        let mode = if occurrence.whole_control { "whole controlling context retained" } else { "supporting context only, not the full body" };
        format!("{owner}: {kind} for {:?} at {location}; {mode}; target binding unverified\n", &caller.content[occurrence.value.clone()])
    } else {
        format!("{owner}: recorded function-value candidate at {location}; occurrence unavailable; full recorded owner context, not a recovered property; target binding unverified\n")
    };
    let mut rows = Vec::new();
    for (index, source) in caller.content.lines().enumerate() {
        let line = index as u32 + 1;
        if !selected.contains(&line) || covered.iter().any(|row| row.path == caller.path && row.line == line && row.text == source) { continue; }
        push_ranked_source_line(&mut text, &mut rows, &caller.path, line, source, None);
        if estimate_tokens(text.len() as u64) > FUZZY_CARD_HARD_TOKENS { return withhold("context exceeds the whole-card safeguard"); }
    }
    (text, rows, required, false)
}

#[derive(Clone)]
struct CallerContextSelection {
    // Signature first, then ancestor declarations and coherent body windows.
    // Keep each site's obligations separate until physical windows are merged.
    regions: Vec<RankedRegion>,
    required: Vec<continuation::SourceLine>,
}

fn select_caller_context(
    caller: &crate::search::callers::CallerMatch,
    whole: bool,
    syntax: &mut scope::RenderScopeCache,
) -> CallerContextSelection {
    let recovery = syntax.call_in_recovery_clause(&caller.path, &caller.content,
        caller.line, caller.site.as_ref().map(|site| site.expression.start));
    let test_caller = whole && crate::types::is_test_file(&caller.path);
    let test_owner = caller.site.as_ref().filter(|_| test_caller)
        .and_then(|site| site.owner.as_ref().filter(|owner|
            owner.bytes.start <= site.expression.start && owner.bytes.end >= site.expression.end
                && owner.bytes.end <= caller.content.len()));
    let immediate = test_owner.map(|owner| declarations::lines_for(&caller.content, &owner.bytes))
        .or(caller.caller_range).unwrap_or((caller.line, caller.line));
    let mut owner = immediate;
    let parents = syntax.enclosing_containers_at(&caller.path, &caller.content,
        caller.line, caller.site.as_ref().map(|site| site.expression.start));
    if whole && !test_caller && caller.calling_function == "<anonymous>" {
        if let Some(parent) = parents.iter().rev().find(|parent|
            parent.kind == "function" && (parent.start < owner.0 || parent.end > owner.1)) {
            owner = (parent.start, parent.end);
        }
    }
    let (start, end) = owner;
    let signature_end = caller.site.as_ref().and_then(|site| site.owner_signature.as_ref())
        .filter(|_| immediate == owner)
        .map(|signature| declarations::lines_for(&caller.content, signature).1)
        .unwrap_or_else(|| syntax.declaration_end_line(&caller.path, &caller.content, start, end).unwrap_or(end));
    let mut regions = vec![RankedRegion { start, end: signature_end }];
    if !test_caller {
        for parent in syntax.enclosing_containers_at(&caller.path, &caller.content, start,
            caller.site.as_ref().map(|site| site.expression.start)) {
            if parent.start > start || parent.end < end || (parent.start == start && parent.end == end) { continue; }
            let declaration_end = syntax.declaration_end_line(&caller.path, &caller.content, parent.start, parent.end)
                .unwrap_or(parent.start).min(start.saturating_sub(1));
            if parent.start <= declaration_end {
                regions.push(RankedRegion { start: parent.start, end: declaration_end });
            }
        }
    }
    let ancestor_count = regions.len();
    let lines = caller.content.lines().collect::<Vec<_>>();
    let whole = whole || recovery || test_caller;
    let context_end = if !whole && caller.calling_function == "<anonymous>" {
        syntax.complete_statement_window(&caller.path, &caller.content, start, end).1
    } else { end };
    let owner_available = start > 0 && (start as usize) <= lines.len()
        && start <= context_end.min(lines.len() as u32);
    let nonblank = lines.iter().enumerate().filter(|(index, source)|
        (start..=context_end).contains(&(*index as u32 + 1)) && !source.trim().is_empty()).count();
    if whole || nonblank <= 15 {
        if signature_end < context_end {
            regions.push(RankedRegion { start: signature_end + 1, end: context_end });
        }
    } else {
        let window_start = caller.line.saturating_sub(3).max(signature_end + 1).max(start);
        let window_end = (caller.line + 3).min(end);
        if window_start <= window_end {
            let (start, end) = syntax.complete_statement_window(&caller.path, &caller.content, window_start, window_end);
            regions.push(RankedRegion { start, end });
        }
    }
    let oversized = |region: &RankedRegion| lines.iter().enumerate().any(|(index, source)|
        (region.start..=region.end).contains(&(index as u32 + 1)) && !ranked_source_line_is_unclipped(source));
    let signature_withheld = oversized(&regions[0]);
    let ancestor_rows = lines.iter().enumerate().filter(|(index, source)|
        ranked_source_line_is_unclipped(source) && regions[1..ancestor_count].iter().any(|region|
            region.start <= *index as u32 + 1 && *index as u32 + 1 <= region.end))
        .map(|(index, _)| (caller.path.clone(), index as u32 + 1)).collect::<Vec<_>>();
    // The standalone source safeguards used to decide obligations indirectly
    // through a discarded render. Model their source decisions here instead:
    // an unavailable operation retains its owner; an undisplayable signature
    // can retain only certified ancestor source plus its signature obligation.
    let unavailable = !owner_available || (test_caller && test_owner.is_none())
        || (!signature_withheld && regions[ancestor_count..].iter().any(oversized))
        || (signature_withheld && ancestor_rows.is_empty());
    let required = if whole || unavailable {
        required_source_lines(&caller.path, &caller.content, &[RankedRegion { start: immediate.0, end: immediate.1 }])
    } else if signature_withheld {
        let mut required = required_source_lines(&caller.path, &caller.content, &regions[..1]);
        required.extend(ancestor_rows);
        required
    } else {
        // Ordinary coherent context includes authored blank rows, as did the
        // actual standalone source rows; whole-owner policies omit blanks.
        let mut required = ancestor_rows;
        required.extend(lines.iter().enumerate().filter(|(index, _)|
            regions[..1].iter().chain(&regions[ancestor_count..]).any(|region|
                region.start <= *index as u32 + 1 && *index as u32 + 1 <= region.end))
            .map(|(index, _)| (caller.path.clone(), index as u32 + 1)));
        required
    };
    CallerContextSelection { regions, required }
}

#[cfg(test)]
fn caller_requirements(caller: &crate::search::callers::CallerMatch) -> Vec<continuation::SourceLine> {
    select_caller_context(caller, false, &mut scope::RenderScopeCache::default()).required
}

fn callee_source_range_cached(
    callee: &crate::search::callees::DeclarationCandidate, content: &str,
    context: bool, syntax: &mut scope::RenderScopeCache,
) -> RankedRegion {
    if context {
        // Without a supported smaller cut, offer the coherent operation to the
        // allocator. Size alone cannot prove that a longer operation is useless.
        return RankedRegion {
            start: callee.declaration.as_ref().map_or_else(
                || syntax.leading_declaration_prefix_start(&callee.file, content, callee.start_line, callee.end_line).unwrap_or(callee.start_line),
                |declaration| declaration.context_start(content)),
            end: callee.end_line,
        };
    }
    let end = callee.declaration.as_ref().map_or_else(
        || syntax.declaration_end_line(&callee.file, content, callee.start_line, callee.end_line).unwrap_or(callee.end_line),
        |declaration| declarations::lines_for(content, &declaration.region().signature).1);
    RankedRegion { start: callee.start_line, end }
}

fn callee_requirements_cached(callee: &crate::search::callees::DeclarationCandidate, result: &SearchResult, syntax: &mut scope::RenderScopeCache, context: bool) -> Vec<continuation::SourceLine> {
    let Some(content) = result.sources.retained_text(&callee.file) else { return vec![(callee.file.clone(), callee.start_line)]; };
    let region = callee_source_range_cached(callee, &content, context, syntax);
    required_source_lines(&callee.file, &content, &[region])
}

fn callee_context_handoff(callee: &crate::search::callees::DeclarationCandidate, start: u32, reason: &str) -> String {
    let selector = format!("{}:{}..{}", callee.file.display(), start, callee.end_line);
    format!("callee form limited: {reason}. Exact source: read({{path: {}}})\n", serde_json::to_string(&selector).expect("string rendering cannot fail"))
}

/// A recovery/finalization owner that cannot fit either per-line or whole-card
/// safeguards still exposes its identity/range, the precise reason and an
/// exact read selector, without claiming source authority for the body.
fn whole_recovery_withheld_caption(path: &Path, region: (u32, u32), reason: &str) -> String {
    let (start, end) = region;
    let location = if start == end {
        format!("{start}")
    } else {
        format!("{start}..{end}")
    };
    // Identity/range stays readable for the agent; the suggested read argument
    // is JSON-escaped so quote/backslash filenames cannot break the call.
    let selector = format!("{}:{location}", path.display());
    format!(
        "whole recovery context withheld: {}:{location} — {reason}. Exact source: read({{path: {}}})",
        path.display(),
        serde_json::to_string(&selector).expect("string rendering cannot fail")
    )
}

/// A test-file name and call expression locate a candidate, not a recognized
/// test framework, executed assertion or resolved binding. Withheld source is
/// never placed in sourceRows or credited by the caller receipt.
fn test_caller_withheld_caption(caller: &crate::search::callers::CallerMatch, region: (u32, u32), reason: &str) -> String {
    let selector = format!("{}:{}..{}", caller.path.display(), region.0, region.1);
    let identity = caller.site.as_ref().map_or_else(|| format!("line {}", caller.line),
        |site| format!("call expression bytes {}..{} on line {}", site.expression.start, site.expression.end, caller.line));
    format!("test-file invocation candidate ({identity}); assertion context unavailable: {reason}. Exact source: read({{path: {}}})\n",
        serde_json::to_string(&selector).expect("string rendering cannot fail"))
}

#[cfg(test)]
fn caller_lane_block(callers: &[&crate::search::callers::CallerMatch], session: Option<&Session>, whole: bool,
    covered: &[&RenderedSourceRow]) -> (String, Vec<RenderedSourceRow>) {
    caller_lane_block_cached(callers, session, whole, covered, &mut scope::RenderScopeCache::default())
}

#[cfg(test)]
fn caller_lane_block_cached(callers: &[&crate::search::callers::CallerMatch], session: Option<&Session>, whole: bool,
    covered: &[&RenderedSourceRow], syntax: &mut scope::RenderScopeCache) -> (String, Vec<RenderedSourceRow>) {
    let selections = callers.iter().map(|caller| select_caller_context(caller, whole, syntax)).collect::<Vec<_>>();
    let (text, rows, _) = render_caller_context(callers, &selections, session, whole, covered, false, syntax);
    (text, rows)
}

fn caller_lane_block_progress(
    callers: &[&crate::search::callers::CallerMatch],
    session: Option<&Session>,
    whole: bool,
    covered: &[&RenderedSourceRow],
    minimum: bool,
    syntax: &mut scope::RenderScopeCache,
) -> (String, Vec<RenderedSourceRow>, bool) {
    let selections = callers.iter().map(|caller| select_caller_context(caller, whole, syntax)).collect::<Vec<_>>();
    render_caller_context(callers, &selections, session, whole, covered, minimum, syntax)
}

fn render_caller_context(
    callers: &[&crate::search::callers::CallerMatch],
    selections: &[CallerContextSelection],
    session: Option<&Session>,
    whole: bool,
    covered: &[&RenderedSourceRow],
    minimum: bool,
    syntax: &mut scope::RenderScopeCache,
) -> (String, Vec<RenderedSourceRow>, bool) {
    let first = callers[0];
    // Recovery/finalization cannot be explained by the nearby call alone: the
    // same owner establishes its pending state, outcome and retry conditions.
    // Whole-owner policies remain pending when source cannot fit its safeguards.
    let recovery = callers.iter().any(|caller| syntax.call_in_recovery_clause(
        &caller.path, &caller.content, caller.line, caller.site.as_ref().map(|site| site.expression.start)));
    let test_caller = whole && crate::types::is_test_file(&first.path);
    let minimum = minimum && !recovery && !test_caller;
    let test_owner = first.site.as_ref().filter(|_| test_caller).and_then(|site| site.owner.as_ref()
        .filter(|owner| owner.bytes.start <= site.expression.start && owner.bytes.end >= site.expression.end
            && owner.bytes.end <= first.content.len()));
    let lines = first.content.lines().collect::<Vec<_>>();
    let caller_region = test_owner.map(|owner| declarations::lines_for(&first.content, &owner.bytes))
        .or(first.caller_range).unwrap_or((first.line, first.line));
    if test_caller && test_owner.is_none() {
        return (test_caller_withheld_caption(first, caller_region, "immediate callable byte identity not established"), Vec::new(), true);
    }
    let signature = selections[0].regions[0];
    let region = if whole && !test_caller && first.calling_function == "<anonymous>" {
        (signature.start, selections[0].regions.iter().map(|region| region.end).max().unwrap_or(caller_region.1))
    } else { caller_region };
    let parents = syntax.enclosing_containers_at(
        &first.path,
        &first.content,
        first.line,
        first.site.as_ref().map(|site| site.expression.start),
    );
    let whole = whole || recovery || test_caller;
    let (start, end) = region;
    // Outer context is not a replacement identity. Annotate the callback's
    // existing physical row instead of emitting that source a second time.
    let callback_header = |line| {
        (caller_region != region && caller_region.0 != start && line == caller_region.0).then_some(
            RankedRegion {
                start: caller_region.0,
                end: caller_region.1,
            },
        )
    };
    let start_index = start.saturating_sub(1) as usize;
    let context_end = selections[0].regions.iter().map(|region| region.end).max().unwrap_or(end).max(end);
    let end_index = (context_end as usize).min(lines.len());
    if start_index >= end_index {
        return (String::new(), Vec::new(), false);
    }
    let (mut output, parent_rows) = {
        let mut output = String::new();
        let mut rows = Vec::new();
        for parent in selections[0].regions.iter().skip(1).filter(|region| region.end < start) {
            for line in parent.start..=parent.end {
                if let Some(source) = lines.get(line.saturating_sub(1) as usize) {
                    if covered.iter().any(|row| row.path == first.path && row.line == line && row.text == *source) { continue; }
                    let header = (line == parent.start).then(|| parents.iter().find(|owner| owner.start == parent.start)
                        .map_or(*parent, |owner| RankedRegion { start: owner.start, end: owner.end }));
                    push_ranked_source_line(&mut output, &mut rows, &first.path, line, source, header);
                }
            }
        }
        (output, rows)
    };
    let mut rows = covered
        .iter()
        .map(|row| (**row).clone())
        .collect::<Vec<_>>();
    let prior = rows.len();
    rows.extend(parent_rows);
    if let Some(owner) = test_owner {
        let _ = writeln!(output, "test-file invocation candidate — immediate callable bytes {}..{}; physical rows may also contain adjacent callbacks", owner.bytes.start, owner.bytes.end);
    }
    let captions = |rows: &[RenderedSourceRow]| {
        let captions = callers.iter().filter_map(|caller| caller.site.as_ref().map(|site|
            format!("{}\n", ranked_call_caption(site, &caller.path, &caller.content, rows))))
            .collect::<String>();
        if captions.is_empty()
            && (covered.iter().any(|row| {
                row.path == first.path && row.line == start && row.text == lines[start_index]
            }) || callers.iter().all(|caller| {
                covered.iter().any(|row| {
                    row.path == caller.path && row.line == caller.line && row.text == caller.call_text
                })
            })) {
            let location = if start == end { start.to_string() } else { format!("{start}..{end}") };
            format!("{} [{location}]: source above\n", first.calling_function)
        } else { captions }
    };
    if first.calling_function == "<anonymous>"
        && (caller_region.0 == caller_region.1
            || (caller_region != region && caller_region.0 == start))
    {
        let location = if caller_region.0 == caller_region.1 {
            caller_region.0.to_string()
        } else {
            format!("{}..{}", caller_region.0, caller_region.1)
        };
        let _ = writeln!(output, "<anonymous> [{location}]");
    }
    let signature_end = selections[0].regions[0].end;
    if lines[start_index..(signature_end as usize).min(lines.len())]
        .iter()
        .any(|line| !ranked_source_line_is_unclipped(line))
    {
        if recovery && !test_caller {
            return (whole_recovery_withheld_caption(&first.path, region,
                &format!("owner signature exceeds the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard")), Vec::new(), true);
        }
        if test_caller {
            return (test_caller_withheld_caption(first, region,
                &format!("owner line exceeds the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard")), Vec::new(), true);
        }
        let _ = writeln!(output, "{}[{start}..{signature_end}: signature undisplayable at the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard; caller body not expanded]", captions(&rows));
        return (output, rows.split_off(prior), false);
    }
    push_ranked_source_line(
        &mut output,
        &mut rows,
        &first.path,
        start,
        lines[start_index],
        Some(RankedRegion { start, end }),
    );
    for line in start + 1..=signature_end {
        if let Some(source) = lines.get(line.saturating_sub(1) as usize) {
            push_ranked_source_line(
                &mut output,
                &mut rows,
                &first.path,
                line,
                source,
                callback_header(line),
            );
        }
    }
    let current_mtime = std::fs::metadata(&first.path)
        .ok()
        .and_then(|metadata| metadata.modified().ok());
    let seen = !recovery && !test_caller && session.is_some_and(|state| {
        current_mtime.is_some_and(|mtime| state.is_expanded(&first.path, start, mtime))
    });
    let mut call_lines = callers.iter().map(|caller| caller.line).collect::<Vec<_>>();
    call_lines.sort_unstable();
    call_lines.dedup();
    if seen {
        if caller_region != region {
            let callback_signature_end = syntax.declaration_end_line(
                &first.path,
                &first.content,
                caller_region.0,
                caller_region.1,
            )
            .unwrap_or(caller_region.0);
            call_lines.extend(caller_region.0..=callback_signature_end);
            call_lines.sort_unstable();
            call_lines.dedup();
        }
        for line in call_lines.into_iter().filter(|line| *line > signature_end) {
            let Some(source) = lines.get(line.saturating_sub(1) as usize) else {
                continue;
            };
            push_ranked_source_line(
                &mut output,
                &mut rows,
                &first.path,
                line,
                source,
                callback_header(line),
            );
        }
        output.push_str(&captions(&rows));
        return (output, rows.split_off(prior), false);
    }

    if minimum {
        // An ordinary connection can retain its declaration and complete live
        // expression before optional contextual expansion. Focus never uses this
        // form as a substitute for fresh coherent operation context.
        for caller in callers {
            let (first_line, last_line) = caller.site.as_ref().map_or((caller.line, caller.line),
                |site| declarations::lines_for(&caller.content, &site.expression));
            if lines.iter().enumerate().any(|(index, line)| (first_line..=last_line).contains(&(index as u32 + 1)) && !ranked_source_line_is_unclipped(line)) {
                return (String::new(), Vec::new(), false);
            }
            for line in first_line..=last_line {
                if line <= signature_end { continue; }
                if let Some(source) = lines.get(line.saturating_sub(1) as usize) {
                    push_ranked_source_line(&mut output, &mut rows, &first.path, line, source, callback_header(line));
                }
            }
        }
        output.push_str(&captions(&rows));
        return (output, rows.split_off(prior), false);
    }
    let full_context = selections[0].regions.iter().skip(1).any(|region|
        region.start == signature_end + 1 && region.end == context_end);
    if whole || full_context {
        if lines[start_index..end_index].iter().any(|line| !ranked_source_line_is_unclipped(line)) {
            if recovery && !test_caller {
                return (whole_recovery_withheld_caption(&first.path, region,
                    &format!("one or more owner lines exceed the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard")), Vec::new(), true);
            }
            if test_caller {
                return (test_caller_withheld_caption(first, region,
                    &format!("owner line exceeds the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard")), Vec::new(), true);
            }
            return (String::new(), Vec::new(), false);
        }
        for (offset, source) in lines[signature_end as usize..end_index].iter().enumerate() {
            push_ranked_source_line(
                &mut output,
                &mut rows,
                &first.path,
                signature_end + offset as u32 + 1,
                source,
                callback_header(signature_end + offset as u32 + 1),
            );
            // A complete owner larger than any support page stays unavailable;
            // truncating it must not turn a recovery operation into a fragment.
            if whole && estimate_tokens(output.len() as u64) > FUZZY_CARD_HARD_TOKENS {
                if recovery && !test_caller {
                    return (whole_recovery_withheld_caption(&first.path, region,
                        &format!("whole owner exceeds the {FUZZY_CARD_HARD_TOKENS}-token whole-card safeguard")), Vec::new(), true);
                }
                if test_caller {
                    return (test_caller_withheld_caption(first, region,
                        &format!("whole immediate callable exceeds the {FUZZY_CARD_HARD_TOKENS}-token whole-card safeguard")), Vec::new(), true);
                }
                return (String::new(), Vec::new(), false);
            }
        }
        output.push_str(&captions(&rows));
        return (output, rows.split_off(prior), false);
    }

    let mut windows = selections.iter().flat_map(|selection| selection.regions.iter().skip(1))
        .filter(|region| region.end > signature_end)
        .map(|region| (region.start, region.end)).collect::<Vec<_>>();
    windows.sort_unstable();
    let mut merged = Vec::<(u32, u32)>::new();
    for (window_start, window_end) in windows {
        if let Some((_, prior_end)) = merged.last_mut() {
            if window_start <= prior_end.saturating_add(3) {
                *prior_end = (*prior_end).max(window_end);
                continue;
            }
        }
        merged.push((window_start, window_end));
    }
    if merged.iter().any(|(start, end)| lines.iter().enumerate().any(|(index, line)| (*start..=*end).contains(&(index as u32 + 1)) && !ranked_source_line_is_unclipped(line))) {
        return (String::new(), Vec::new(), false);
    }
    for (window_start, window_end) in merged {
        output.push('\n');
        for line in window_start..=window_end {
            let Some(source) = lines.get(line.saturating_sub(1) as usize) else {
                continue;
            };
            let region = (line == window_start).then_some(RankedRegion {
                start: window_start,
                end: window_end,
            });
            push_ranked_source_line(&mut output, &mut rows, &first.path, line, source, region);
        }
    }
    output.push_str(&captions(&rows));
    (output, rows.split_off(prior), false)
}

#[cfg(test)]
fn callee_lane_block(
    callee: &crate::search::callees::DeclarationCandidate,
    result: &SearchResult,
    covered: &[&RenderedSourceRow],
) -> Option<(String, Vec<RenderedSourceRow>)> {
    callee_lane_block_cached(callee, result, covered, &mut scope::RenderScopeCache::default(), false)
}

fn callee_lane_block_cached(
    callee: &crate::search::callees::DeclarationCandidate,
    result: &SearchResult,
    covered: &[&RenderedSourceRow],
    syntax: &mut scope::RenderScopeCache,
    context: bool,
) -> Option<(String, Vec<RenderedSourceRow>)> {
    callee_lane_block_progress(callee, result, covered, syntax, context).map(|(text, rows, _)| (text, rows))
}

fn callee_lane_block_progress(
    callee: &crate::search::callees::DeclarationCandidate,
    result: &SearchResult, covered: &[&RenderedSourceRow],
    syntax: &mut scope::RenderScopeCache, context: bool,
) -> Option<(String, Vec<RenderedSourceRow>, Option<(continuation::ContextLimitKind, String)>)> {
    let content = result.sources.retained_text(&callee.file)?;
    let lines = content.lines().collect::<Vec<_>>();
    let start_index = callee.start_line.saturating_sub(1) as usize;
    let end_index = (callee.end_line as usize).min(lines.len());
    if start_index >= end_index {
        return None;
    }
    let region = callee_source_range_cached(callee, &content, context, syntax);
    let withhold = |kind, reason: &str, syntax: &mut scope::RenderScopeCache| {
        let (mut text, rows) = callee_lane_block_cached(callee, result, covered, syntax, false)?;
        let caption = callee_context_handoff(callee, region.start, reason);
        text.push_str(&caption);
        Some((text, rows, Some((kind, caption))))
    };
    if context && lines[region.start.saturating_sub(1) as usize..end_index].iter().any(|line| line.len() > RANKED_SOURCE_LINE_BYTES) {
        return withhold(continuation::ContextLimitKind::SourceLine, &format!("one or more operation lines exceed the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard"), syntax);
    }
    let signature_end = callee.declaration.as_ref().map_or_else(
        || {
            syntax.declaration_end_line(&callee.file, &content, callee.start_line, callee.end_line)
                .unwrap_or(callee.end_line)
        },
        |declaration| declarations::lines_for(&content, &declaration.region().signature).1,
    );
    if lines[start_index..(signature_end as usize).min(lines.len())]
        .iter()
        .any(|line| line.len() > RANKED_SOURCE_LINE_BYTES)
    {
        let caption = callee_context_handoff(callee, region.start,
            &format!("owner signature exceeds the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard"));
        return Some((format!("{} [{}..{}]: signature undisplayable at the {RANKED_SOURCE_LINE_BYTES}-byte per-line safeguard\n{caption}", callee.name, callee.start_line, callee.end_line), Vec::new(), Some((continuation::ContextLimitKind::SourceLine, caption))));
    }
    let (mut output, parent_rows) = enclosing_declaration_block_at_cached(
        &callee.file,
        &content,
        callee.start_line,
        callee.end_line,
        covered,
        callee
            .declaration
            .as_ref()
            .map(|declaration| declaration.region().id.bytes.start),
        syntax,
    );
    let mut rows = parent_rows;
    if let Some(declaration) = &callee.declaration {
        let already_displayed = (callee.start_line..=signature_end).all(|line| {
            covered.iter().copied().chain(rows.iter())
                .any(|row| row.path == callee.file && row.line == line)
        });
        if already_displayed || !declaration.has_unique_start_line(&content) {
            let _ = writeln!(
                output,
                "{} at {}: declaration candidate{}",
                declaration.name_terms(),
                declaration.position(&content),
                if already_displayed {
                    "; signature displayed above"
                } else {
                    ""
                }
            );
        }
    }
    for line in region.start..=region.end {
        let source = lines.get(line.saturating_sub(1) as usize)?;
        let region = (line == callee.start_line).then_some(RankedRegion {
            start: callee.start_line,
            end: callee.end_line,
        });
        if !covered.iter().any(|row| row.path == callee.file && row.line == line && row.text == *source) {
            push_ranked_source_line(&mut output, &mut rows, &callee.file, line, source, region);
        }
        if context && estimate_tokens(output.len() as u64) > FUZZY_CARD_HARD_TOKENS {
            return withhold(continuation::ContextLimitKind::Operation, &format!("coherent operation exceeds the {FUZZY_CARD_HARD_TOKENS}-token whole-card safeguard"), syntax);
        }
    }
    if callee.declaration.is_none() {
        let location = if callee.start_line == callee.end_line {
            callee.start_line.to_string()
        } else {
            format!("{}..{}", callee.start_line, callee.end_line)
        };
        let state = if rows.is_empty() {
            "source above"
        } else {
            "declaration candidate"
        };
        let _ = writeln!(output, "{} [{location}]: {state}", callee.name);
    }
    Some((output, rows, None))
}

// The live site is independent of candidate admission. Never rebuild every
// candidate merely to retain the site's source and binding qualification.
fn connection_site_block(
    connection: &callees::CallConnection, result: &SearchResult,
    covered: &[&RenderedSourceRow], prefix: &str,
) -> Option<(String, Vec<RenderedSourceRow>)> {
    let content = result.sources.retained_text(&connection.path)?;
    let mut block = prefix.to_string();
    let unresolved = if connection.candidates.is_empty() { " — no declaration candidate established" } else { "" };
    let mut site_source = String::new();
    let mut rows = Vec::new();
    let (start, end) = declarations::lines_for(&content, &connection.site.target);
    for (index, source) in content.lines().enumerate() {
        let line = index as u32 + 1;
        if (start..=end).contains(&line) && !covered.iter().any(|row|
            row.path == connection.path && row.line == line && row.text == source) {
            push_ranked_source_line(&mut site_source, &mut rows, &connection.path, line, source, None);
        }
    }
    let shown = covered.iter().copied().chain(rows.iter());
    let _ = writeln!(block, "    {}{unresolved}", ranked_call_caption_rows(&connection.site, &connection.path, &content, shown));
    block.push_str(&site_source);
    Some((block, rows))
}

fn callee_context_obligations(
    candidates: &[callees::DeclarationCandidate], site: Vec<continuation::SourceLine>,
    result: &SearchResult, syntax: &mut scope::RenderScopeCache, context: bool,
) -> Vec<continuation::Obligation> {
    let mut required = site.into_iter().map(continuation::Obligation::Source).collect::<Vec<_>>();
    for (ordinal, candidate) in candidates.iter().enumerate() {
        required.extend(callee_requirements_cached(candidate, result, syntax, context).into_iter().map(continuation::Obligation::Source));
        required.push(continuation::Obligation::CandidateContextAssociation(ordinal));
    }
    required
}

struct CalleeCandidateProposal {
    text: String,
    source: Vec<RenderedSourceRow>,
    receipt: continuation::Progress,
}

impl CalleeCandidateProposal {
    fn commit(self, output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress) {
        output.push_str(&self.text);
        rows.extend(self.source);
        receipt.merge(&self.receipt);
    }
}

/// One candidate-local proposal; rejection cannot alter page text, rows or facts.
fn propose_callee_candidate(
    output: &str, rows: &[RenderedSourceRow], receipt: &continuation::Progress,
    key: &continuation::GroupKey, ordinal: usize, total: usize,
    candidate: &callees::DeclarationCandidate, connection: Option<&callees::CallConnection>,
    prefix: &str, required: &[continuation::Obligation], result: &SearchResult,
    context: bool, render_context: bool, minimum_allowed: bool, budget: u64, base_bytes: usize, prior: Option<&continuation::Progress>,
    syntax: &mut scope::RenderScopeCache,
) -> Option<CalleeCandidateProposal> {
    use continuation::{Delivery, Obligation, ContextLimitKind};
    let association = Delivery::Fulfilled(Obligation::CandidateContextAssociation(ordinal));
    if receipt.delivered(key, &association) || prior.is_some_and(|prior| prior.delivered(key, &association)) { return None; }
    let selected = callee_requirements_cached(candidate, result, syntax, context);
    let identified_here = receipt.delivered(key, &Delivery::CandidateIdentified(ordinal));
    if identified_here && !selected.is_empty() && selected.iter().all(|(path, line)|
        rows.iter().any(|row| &row.path == path && row.line == *line)) {
        let mut proposed = continuation::Progress::default();
        proposed.record_candidate(key.clone(), required, ordinal, &selected, rows, None, prior);
        return Some(CalleeCandidateProposal { text: String::new(), source: Vec::new(), receipt: proposed });
    }
    let start = result.sources.retained_text(&candidate.file).map_or(candidate.start_line, |content|
        callee_source_range_cached(candidate, &content, context, syntax).start);
    let mut form = |covered: &[RenderedSourceRow], rich: bool| {
        let covered_refs = covered.iter().collect::<Vec<_>>();
        let (mut text, mut source) = if let Some(connection) = connection {
            connection_site_block(connection, result, &covered_refs, prefix)?
        } else { (prefix.to_string(), Vec::new()) };
        if !identified_here {
            let _ = writeln!(text, "    candidate {}/{} — {}; declaration candidate, target binding unverified:",
                ordinal + 1, total, candidate.name);
        }
        if connection.is_none_or(|site| candidate.file != site.path) {
            let _ = writeln!(text, "  {}:", rel(&candidate.file, &result.scope));
        }
        let coverage = covered.iter().chain(source.iter()).collect::<Vec<_>>();
        let (body, extra, limit) = callee_lane_block_progress(candidate, result,
            &coverage, syntax, rich).unwrap_or_else(|| {
                let caption = callee_context_handoff(candidate, start, "source is unavailable in the retained capture");
                (caption.clone(), Vec::new(), Some((ContextLimitKind::CapturedSource, caption)))
            });
        text.push_str(&body.lines().map(|line| format!("    {line}\n")).collect::<String>());
        source.extend(extra);
        Some((text, source, limit))
    };
    let Some((mut block, mut source, mut limit)) = form(rows, context) else { return None; };
    let fits = |block: &str| estimate_tokens(output.len().saturating_sub(base_bytes).saturating_add(block.len()) as u64) <= budget;
    if !minimum_allowed && (limit.is_some() || !fits(&block)
        || selected.iter().any(|(path, line)| !rows.iter().chain(source.iter()).any(|row| &row.path == path && row.line == *line))) { return None; }
    if minimum_allowed && (!render_context || !fits(&block)) {
        let actual_limit = limit.take();
        let Some((minimum, minimum_source, minimum_limit)) = form(rows, false) else { return None; };
        block = minimum;
        source = minimum_source;
        if minimum_limit.is_some() {
            // The minimum producer already rendered its own source-bound limit.
            limit = minimum_limit;
        } else {
            limit = actual_limit;
            if let Some((_, caption)) = &limit { block.push_str(&format!("    {caption}")); }
            else if selected.iter().any(|(path, line)| !rows.iter().chain(source.iter()).any(|row| &row.path == path && row.line == *line)) {
                block.push_str("    header-only form\n");
            }
        }
    }
    if !fits(&block) { return None; }
    let limit = limit.map(|(kind, _)| Delivery::ContextLimit {
        ordinal, source: (candidate.file.clone(), start, candidate.end_line), kind,
    });
    let mut proposed = continuation::Progress::default();
    proposed.record_candidate_rows(key.clone(), required, ordinal, &selected, rows.iter().chain(source.iter()), limit, prior);
    // Reuse the receipt's actual facts: a repeated minimum or limit must not
    // spend the next page before an unseen candidate gets its opportunity.
    if !proposed.rows.get(key).is_some_and(|facts| facts.iter().any(|fact|
        !receipt.delivered(key, fact) && !prior.is_some_and(|prior| prior.delivered(key, fact)))) {
        return None;
    }
    Some(CalleeCandidateProposal { text: block, source, receipt: proposed })
}

fn admit_callee_candidate(
    output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress,
    key: &continuation::GroupKey, ordinal: usize, total: usize,
    candidate: &callees::DeclarationCandidate, connection: Option<&callees::CallConnection>,
    prefix: &str, required: &[continuation::Obligation], result: &SearchResult,
    context: bool, render_context: bool, minimum_allowed: bool, budget: u64, base_bytes: usize, prior: Option<&continuation::Progress>,
    syntax: &mut scope::RenderScopeCache,
) -> bool {
    let Some(proposal) = propose_callee_candidate(output, rows, receipt, key, ordinal, total, candidate,
        connection, prefix, required, result, context, render_context, minimum_allowed, budget, base_bytes, prior, syntax) else { return false; };
    proposal.commit(output, rows, receipt);
    true
}

fn callee_definition_heading(bundle: &lanes::LaneBundle, facet: &str) -> &'static str {
    match facet {
        "callees" if bundle.prepared_kind.is_some() => "callees — prepared candidate definitions:\n",
        "callees" => "callees — definitions resolved in the same or imported code:\n",
        "referenced_functions" => "referenced function definitions — invocation not established:\n",
        "heuristic_definitions" => "heuristic connections — neither calls nor implementation satisfaction proven:\n",
        "member_definitions" => "captured member definitions — membership, not invocation:\n",
        _ => unreachable!("definition facet"),
    }
}


struct CallerExpansion<'a> {
    text_range: std::ops::Range<usize>,
    row_range: std::ops::Range<usize>,
    preview: String,
    callers: Vec<(crate::search::callers::CallerMatch, CallerContextSelection)>,
    session: Option<&'a Session>,
    prefix: String,
}

/// Spend only unreserved page space, after the other target/relationship evidence exists.
fn expand_reserved_callers(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    expansions: Vec<CallerExpansion<'_>>,
    budget: u64,
    exempt_bytes: usize,
    syntax: &mut scope::RenderScopeCache,
) {
    let remaining = budget.saturating_sub(estimate_tokens(
        output.len().saturating_sub(exempt_bytes) as u64,
    ));
    let costs = expansions
        .iter()
        .map(|expansion| {
            (
                0,
                estimate_tokens(
                    expansion
                        .preview
                        .len()
                        .saturating_sub(expansion.text_range.len()) as u64,
                ),
            )
        })
        .collect::<Vec<_>>();
    let keep = alloc::select_within_budget(&costs, remaining);
    // Both source-row and text coordinates refer to the baseline, so replace backwards.
    for (expansion, retained) in expansions.into_iter().zip(keep).rev() {
        if !retained {
            continue;
        }
        let covered = rows
            .iter()
            .enumerate()
            .filter(|(index, _)| !expansion.row_range.contains(index))
            .map(|(_, row)| row)
            .collect::<Vec<_>>();
        let (callers, selections): (Vec<_>, Vec<_>) = expansion.callers.into_iter().unzip();
        let callers = callers.iter().collect::<Vec<_>>();
        let (text, expanded_rows, _) = render_caller_context(&callers, &selections,
            expansion.session, false, &covered, false, syntax);
        if text.is_empty() {
            continue;
        }
        let expanded = format!(
            "{}{}",
            expansion.prefix,
            text.lines()
                .map(|line| format!("    {line}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        output.replace_range(expansion.text_range, &expanded);
        rows.splice(expansion.row_range, expanded_rows);
    }
}
/// Optional focused source after all admitted relationship records. An offer
/// does not become a continuation obligation until its complete block lands.
fn offer_focused_caller_operations(
    output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress,
    cards: &[(&Match, &lanes::LaneBundle)], prior: Option<&continuation::Progress>,
    scope: &Path, allowance: u64, syntax: &mut scope::RenderScopeCache,
) -> usize {
    let mut omitted = 0;
    for (matched, bundle) in cards {
        if !bundle.emphasizes("callers") { continue; }
        let target = lanes::target_key(matched);
        // A completed source card can still have pending relationships. Only a
        // fully answered target is absent from a real continuation's page_result.
        if prior.is_some_and(|state| state.complete.contains(&continuation::GroupKey::Target(target.clone()))
            && bundle.group_keys(matched).iter().all(|key| state.complete.contains(key))) { continue; }
        let Some(carriers) = bundle.get(matched) else { continue; };
        for (index, caller) in carriers.callers.iter().enumerate() {
            let key = continuation::GroupKey::Lane(target.clone(), "callers", index);
            // Only a relationship admitted on this page or a prior receipt
            // can own an offer. Source alone cannot create a caller.
            if !receipt.required.contains_key(&key)
                && !prior.is_some_and(|state| state.required.contains_key(&key)
                    && state.has_source(&key)) { continue; }
            if crate::types::is_test_file(&caller.path) || caller.calling_function == "<anonymous>"
                || syntax.call_in_recovery_clause(&caller.path, &caller.content, caller.line,
                    caller.site.as_ref().map(|site| site.expression.start)) { continue; }
            let Some(site) = caller.site.as_ref() else { continue; };
            let Some(owner) = site.owner.as_ref() else { continue; };
            if owner.bytes.start > site.expression.start || owner.bytes.end < site.expression.end
                || owner.bytes.end > caller.content.len() { continue; }
            let (start, end) = declarations::lines_for(&caller.content, &owner.bytes);
            if caller.caller_range != Some((start, end)) { continue; }
            let required = required_source_lines(&caller.path, &caller.content,
                &[RankedRegion { start, end }]);
            if required.is_empty() { continue; }
            if prior.is_some_and(|state| required.iter().all(|row|
                state.source_requirements(&key).any(|known| known == row) && state.contains(&key, &row.0, row.1))) { continue; }
            if required.iter().all(|(path, line)| rows.iter().any(|row| &row.path == path && row.line == *line)) {
                // The role was admitted and the entire immediate owner is on
                // this page through shared source. Credit those real rows now;
                // otherwise a later page could offer an already-seen operation.
                receipt.record(key, &required, rows, prior);
                continue;
            }

            let covered = rows.iter().collect::<Vec<_>>();
            // The named, byte-identified immediate owner cannot trigger the
            // renderer's anonymous-callback widening. Reuse its source guards.
            let (source, extra, unavailable) = caller_lane_block_progress(
                &[caller], None, true, &covered, false, syntax);
            let complete = !unavailable && !source.is_empty() && required.iter().all(|(path, line)|
                rows.iter().chain(&extra).any(|row| &row.path == path && row.line == *line));
            let binding = if bundle.prepared_kind.is_some() {
                "prepared static candidate; not runtime-dispatch proof"
            } else { "name/alias candidate; target binding unverified" };
            if complete {
                let digest = format!("{:X}", Sha256::digest(caller.content.as_bytes()));
                let block = format!("\ncaller operation — {binding}:\n  {} #{}:\n{}\n",
                    rel(&caller.path, scope), &digest[..8], source.lines().map(|line| format!("    {line}"))
                        .collect::<Vec<_>>().join("\n"));
                if estimate_tokens(output.len().saturating_add(block.len()) as u64) <= allowance {
                    output.push_str(&block);
                    rows.extend(extra);
                    // Never extend an already-complete receipt with unseen rows.
                    // All required whole rows are in the composed page first.
                    receipt.record(key, &required, rows, prior);
                    continue;
                }
            }
            // Report physical omissions, not an invented consumer explanation.
            // This is optional context, never a reason to mint another cursor.
            let mut gaps = Vec::<(u32, u32)>::new();
            for (_, line) in required.iter().filter(|(path, line)|
                !rows.iter().any(|row| &row.path == path && row.line == *line)) {
                if let Some(last) = gaps.last_mut().filter(|(_, end)| *line == *end + 1) {
                    last.1 = *line;
                } else { gaps.push((*line, *line)); }
            }
            let ranges = gaps.iter().map(|(start, end)| format!("{start}..{end}"))
                .collect::<Vec<_>>().join(",");
            let selector = format!("{}:{ranges}", caller.path.display());
            let reason = if unavailable || !complete { "source safeguard" } else { "page allowance" };
            let marker = format!("\ncaller {} [{ranges}: omitted for {reason}]; optional operation context. Exact source: read({{path: {}}})\n",
                rel(&caller.path, scope), serde_json::to_string(&selector).unwrap());
            if estimate_tokens(output.len().saturating_add(marker.len()) as u64) <= allowance {
                output.push_str(&marker);
            } else { omitted += 1; }
        }
    }
    omitted
}

// Parser-owned prefix source follows an admitted caller. Optional comments
// neither create pending work nor revive a completed target investigation.
fn offer_caller_declaration_prefixes(
    output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress,
    cards: &[(&Match, &lanes::LaneBundle)], prior: Option<&continuation::Progress>,
    protected_len: usize, scope: &Path, allowance: u64, syntax: &mut scope::RenderScopeCache,
) {
    // A compact tail can carry source, but it did not admit any relationship.
    // Only rows present before that tail, plus accepted offers here, earn credit.
    let mut eligible = rows[..protected_len].to_vec();
    for (matched, bundle) in cards {
        let target = lanes::target_key(matched);
        if prior.is_some_and(|state| state.complete.contains(&continuation::GroupKey::Target(target.clone()))
            && bundle.group_keys(matched).iter().all(|key| state.complete.contains(key))) { continue; }
        let Some(carriers) = bundle.get(matched) else { continue; };
        for (index, caller) in carriers.callers.iter().enumerate() {
            let key = continuation::GroupKey::Lane(target.clone(), "callers", index);
            let admitted_here = receipt.required.contains_key(&key);
            let admitted_prior = prior.is_some_and(|state| state.required.contains_key(&key)
                && state.has_source(&key));
            if !admitted_here && !admitted_prior { continue; }
            let Some(site) = caller.site.as_ref() else { continue; };
            let Some(owner) = site.owner.as_ref() else { continue; };
            if owner.bytes.start > site.expression.start || owner.bytes.end < site.expression.end
                || owner.bytes.end > caller.content.len() { continue; }
            let (start, end) = declarations::lines_for(&caller.content, &owner.bytes);
            if caller.caller_range != Some((start, end)) { continue; }
            let lines = caller.content.lines().collect::<Vec<_>>();
            let on_page = |line: u32, source_rows: &[RenderedSourceRow]| source_rows.iter().any(|row|
                row.path == caller.path && row.line == line
                    && lines.get(line.saturating_sub(1) as usize).is_some_and(|source| row.text == *source));
            let Some(prefix_start) = syntax.leading_declaration_prefix_start(&caller.path, &caller.content, start, end)
                .filter(|prefix| *prefix < start) else { continue; };
            let prefix = (prefix_start..start).filter_map(|line|
                lines.get((line - 1) as usize).map(|source| (line, *source))).collect::<Vec<_>>();
            if prefix.len() != (start - prefix_start) as usize
                || prefix.iter().any(|(_, source)| source.len() > RANKED_SOURCE_LINE_BYTES) { continue; }
            let prefix_rows = prefix.iter().map(|(line, _)| (caller.path.clone(), *line)).collect::<Vec<_>>();
            if prior.is_some_and(|state| prefix_rows.iter().all(|(path, line)| state.contains(&key, path, *line))) {
                continue;
            }
            // Never borrow an unadmitted compact-tail row as a caller anchor or
            // as part of a supposedly complete, parser-owned comment prefix.
            if (prefix_start..start).chain([start, caller.line]).any(|line|
                on_page(line, rows) && !on_page(line, &eligible)) { continue; }
            let needs_anchor = !on_page(start, &eligible) || !on_page(caller.line, &eligible);
            let (anchor, anchor_rows) = if needs_anchor {
                if !admitted_prior || crate::types::is_test_file(&caller.path)
                    || caller.calling_function == "<anonymous>"
                    || syntax.call_in_recovery_clause(&caller.path, &caller.content, caller.line,
                        Some(site.expression.start)) { continue; }
                let (text, rendered, unavailable) = caller_lane_block_progress(
                    &[caller], None, false, &eligible.iter().collect::<Vec<_>>(), true, syntax);
                if unavailable || text.is_empty() || [start, caller.line].iter().any(|line|
                    !on_page(*line, &eligible) && !on_page(*line, &rendered)) { continue; }
                (text, rendered)
            } else { (String::new(), Vec::new()) };
            let mut source = String::new();
            let mut offered = Vec::new();
            for (line, text) in prefix {
                if !on_page(line, &eligible) {
                    push_ranked_source_line(&mut source, &mut offered, &caller.path, line, text, None);
                }
            }
            let mut required = receipt.source_requirements(&key).cloned()
                .chain(prior.into_iter().flat_map(|state| state.source_requirements(&key).cloned()))
                .collect::<Vec<_>>();
            required.extend(prefix_rows);
            if offered.is_empty() && !needs_anchor {
                // Same-page shared source carries the comment without another
                // block; still credit this already-admitted caller role.
                receipt.record(key, &required, &eligible, prior);
                continue;
            }
            let digest = format!("{:X}", Sha256::digest(caller.content.as_bytes()));
            let binding = if bundle.prepared_kind.is_some() {
                "prepared static candidate; not runtime-dispatch proof"
            } else { "name/alias candidate; target binding unverified" };
            let block = format!("\ncaller declaration context — {binding}; {} [{start}..{end}]:\n  {} #{}:\n{}{}\n",
                caller.calling_function, rel(&caller.path, scope), &digest[..8],
                source.lines().map(|line| format!("    {line}\n")).collect::<String>(),
                anchor.lines().map(|line| format!("    {line}\n")).collect::<String>());
            if estimate_tokens(output.len().saturating_add(block.len()) as u64) > allowance { continue; }
            output.push_str(&block);
            rows.extend(anchor_rows.iter().cloned().chain(offered.iter().cloned()));
            eligible.extend(anchor_rows.iter().cloned().chain(offered.iter().cloned()));
            receipt.record(key, &required, &eligible, prior);
            // Accepted anchors and prefixes can settle other admitted groups;
            // eligible excludes every unrelated compact-tail row.
            receipt.finish(&eligible, prior);
        }
    }
}

pub(crate) struct ContextHandoff {
    pub caption: String,
    pub source: Option<(PathBuf, u32, u32)>,
}

/// One entry per pending group with atomic handoff captions, never completion credit. Source safeguards
/// are independent of the current page allowance. Page-bound handoffs are only
/// used after the caller proves that a full-size continuation cannot advance.
pub(crate) fn requested_context_handoffs(
    result: &SearchResult, bundle: Option<&lanes::LaneBundle>, progress: &continuation::Progress,
    include_page_bound: bool,
) -> Vec<Vec<ContextHandoff>> {
    let mut syntax = scope::RenderScopeCache::default();
    let mut withheld = BTreeMap::new();
    for matched in result.matches.iter().filter(|matched| matched.is_definition) {
        let target_key = continuation::GroupKey::Target(lanes::target_key(matched));
        if include_page_bound && !progress.complete.contains(&target_key) {
            if let Some(content) = result.sources.retained_text(&matched.path) {
                let comments = class_comments(matched, &content);
                let missing = progress.source_requirements(&target_key).filter(|(path, line)| !progress.contains(&target_key, path, *line)).collect::<Vec<_>>();
                let mut ranges = comments.iter().filter(|comment| comment.regions.iter().any(|region|
                    missing.iter().any(|(_, line)| region.start <= *line && *line <= region.end)))
                    .flat_map(|comment| comment.regions.iter().copied()).collect::<Vec<_>>();
                if !ranges.is_empty() && missing.iter().all(|(path, _)| path == &matched.path) {
                    // A comment can share an unsafe row with a complete header.
                    // Reuse the actual inventory obligations, not a second header
                    // parser or guessed declaration range. The full-page probe
                    // still permits every affordable target-row advance.
                    ranges.extend(missing.iter().map(|(_, line)| RankedRegion { start: *line, end: *line }));
                    ranges.sort_by_key(|range| (range.start, range.end));
                    let mut merged: Vec<RankedRegion> = Vec::new();
                    for range in ranges {
                        if let Some(last) = merged.last_mut().filter(|last| range.start <= last.end.saturating_add(1)) {
                            last.end = last.end.max(range.end);
                        } else { merged.push(range); }
                    }
                    let handoffs = merged.into_iter().map(|range| {
                        let selector = format!("{}:{}..{}", matched.path.display(), range.start, range.end);
                        ContextHandoff {
                            caption: format!("Attached declaration comment unavailable for {} (including pending inventory source): complete context does not fit source safeguards or the default ranked page. Exact source: read({{path: {}}})\n",
                                result_name(matched), serde_json::to_string(&selector).unwrap()),
                            source: Some((matched.path.clone(), range.start, range.end)),
                        }
                    }).collect();
                    withheld.insert(target_key, handoffs);
                }
            }
        }
        let Some(bundle) = bundle else { continue; };
        let card = bundle.prepared_cards.iter().find(|card| card.get(matched).is_some()).unwrap_or(bundle);
        let Some(lanes) = card.get(matched) else { continue; };
        let key = |facet, index| continuation::GroupKey::Lane(lanes::target_key(matched), facet, index);
        if card.emphasizes("callers") {
            for (index, caller) in lanes.callers.iter().enumerate() {
                let key = key("callers", index);
                if progress.complete.contains(&key) { continue; }
                if crate::types::is_test_file(&caller.path) {
                    let (caption, _, unavailable) = caller_lane_block_progress(&[caller], None, true, &[], false, &mut syntax);
                    if unavailable { withheld.insert(key, vec![ContextHandoff { caption, source: None }]); }
                } else if include_page_bound {
                    let range = caller.caller_range.unwrap_or((caller.line, caller.line));
                    let selector = format!("{}:{}..{}", caller.path.display(), range.0, range.1);
                    let caption = format!(
                        "caller context unavailable for {}: call site or owner does not fit source safeguards or default ranked page. Exact source: read({{path: {}}})\n",
                        caller.calling_function,
                        serde_json::to_string(&selector).unwrap()
                    );
                    withheld.insert(key, vec![ContextHandoff { caption, source: Some((caller.path.clone(), range.0, range.1)) }]);
                }
            }
        }
        if !card.emphasizes("callees") { continue; }
        let mut handoff = |key: &continuation::GroupKey, ordinal, callee: &crate::search::callees::DeclarationCandidate| {
            if progress.delivered(key, &continuation::Delivery::Fulfilled(continuation::Obligation::CandidateContextAssociation(ordinal))) { return None; }
            let start = result.sources.retained_text(&callee.file).map_or(callee.start_line, |content|
                callee_source_range_cached(callee, &content, true, &mut syntax).start);
            let caption = match callee_lane_block_progress(callee, result, &[], &mut syntax, true) {
                Some((_, _, Some((_, caption)))) => Some(caption),
                None => Some(callee_context_handoff(callee, start, "source is unavailable in the retained capture")),
                _ if include_page_bound => Some(callee_context_handoff(callee, start,
                    "requested candidate context remains pending after default-page composition")),
                _ => None,
            }?;
            Some(ContextHandoff { caption, source: Some((callee.file.clone(), start, callee.end_line)) })
        };
        for (index, connection) in lanes.connections.iter().enumerate() {
            let key = key("connections", index);
            if progress.complete.contains(&key) { continue; }
            let captions = connection.candidates.iter().enumerate().filter_map(|(ordinal, callee)| handoff(&key, ordinal, callee)).collect::<Vec<_>>();
            if !captions.is_empty() { withheld.insert(key, captions); }
        }
        for (facet, definitions) in [("callees", &lanes.callees),
            ("referenced_functions", &lanes.referenced_functions), ("heuristic_definitions", &lanes.heuristic_definitions)] {
            for (index, callee) in definitions.iter().enumerate() {
                let key = key(facet, index);
                if progress.complete.contains(&key) { continue; }
                if let Some(caption) = handoff(&key, 0, callee) { withheld.insert(key, vec![caption]); }
            }
        }
    }
    withheld.into_values().collect()
}

pub(crate) fn handoff_omission_notice(count: usize) -> String {
    format!("\n{count} handoff detail(s) omitted at page allowance; requested context remains incomplete.\n")
}

// Pressure-only form: preserve candidate order within each file and first-file
// order, using the read tool's existing comma-separated range selector syntax.
fn compact_context_handoffs(handoffs: &[&ContextHandoff]) -> String {
    let mut ranges: HashMap<&PathBuf, Vec<String>> = HashMap::new();
    for handoff in handoffs {
        if let Some((path, start, end)) = &handoff.source {
            ranges.entry(path).or_default().push(format!("{start}..{end}"));
        }
    }
    let mut seen = HashSet::new();
    let mut output = String::new();
    for handoff in handoffs {
        if let Some((path, _, _)) = &handoff.source {
            if seen.insert(path) {
                let selector = format!("{}:{}", path.display(), ranges[path].join(","));
                let _ = write!(output, "\ncallee context unavailable: candidate source (not binding proof). Exact source: read({{path: {}}})\n",
                    serde_json::to_string(&selector).expect("string rendering cannot fail"));
            }
        } else {
            let _ = write!(output, "\n{}\n", handoff.caption.trim());
        }
    }
    output
}

/// Fit handoff detail into the reply's remaining allowance without cutting
/// source or changing group progress. Return an omission notice even when the
/// structural reply leaves no room to append it; the caller retains that notice
/// in its existing unavailable reason/diagnostics rather than overflowing text.
pub(crate) fn append_requested_context_handoffs(
    output: &mut String, groups: &[Vec<ContextHandoff>], allowance: u64,
) -> Option<String> {
    let mut seen = HashSet::new();
    let missing = groups.iter().flatten().filter(|handoff| {
        let caption = handoff.caption.trim();
        !caption.is_empty() && seen.insert(caption) && !output.contains(caption)
    }).collect::<Vec<_>>();
    if missing.is_empty() { return None; }
    let heading = "\nPending context:\n";
    let full = format!("{heading}{}", missing.iter().map(|handoff| format!("\n{}\n", handoff.caption.trim())).collect::<String>());
    if estimate_tokens(output.len().saturating_add(full.len()) as u64) <= allowance {
        output.push_str(&full);
        return None;
    }
    let compact = format!("{heading}{}", compact_context_handoffs(&missing));
    if estimate_tokens(output.len().saturating_add(compact.len()) as u64) <= allowance {
        output.push_str(&compact);
        return None;
    }
    // Shared path costs are not additive: admit in original order against the
    // actual compact form, reserving the maximum possible omission notice.
    let reserve = handoff_omission_notice(missing.len()).len();
    let mut selected = Vec::new();
    let mut detail = String::new();
    for handoff in &missing {
        selected.push(*handoff);
        let candidate = format!("{heading}{}", compact_context_handoffs(&selected));
        if estimate_tokens(output.len().saturating_add(candidate.len()).saturating_add(reserve) as u64) <= allowance {
            detail = candidate;
        } else { selected.pop(); }
    }
    let omitted = missing.len() - selected.len();
    output.push_str(&detail);
    let notice = handoff_omission_notice(omitted);
    let notice = if detail.is_empty() { format!("{heading}{notice}") } else { notice };
    if estimate_tokens(output.len().saturating_add(notice.len()) as u64) <= allowance {
        output.push_str(&notice);
    }
    Some(notice.trim().to_string())
}

/// Native lane stages. Emphasis reorders stages only: it never deletes a
/// category. Requested categories run first in the supplied category order so
/// an earlier stage cannot spend the lane budget ahead of a requested one;
/// remaining stages keep the canonical order and stay eligible afterwards.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LaneStage { Callers, CallEvidence, Heritage, ExcludedTests, Definitions, Unresolved, Notes }

fn lane_stage_plan(focus: Option<&[String]>) -> Vec<LaneStage> {
    const CANONICAL: [LaneStage; 7] = [LaneStage::Callers, LaneStage::CallEvidence, LaneStage::Heritage,
        LaneStage::ExcludedTests, LaneStage::Definitions, LaneStage::Unresolved, LaneStage::Notes];
    let mut plan: Vec<LaneStage> = Vec::with_capacity(CANONICAL.len());
    if let Some(categories) = focus {
        for category in categories {
            // `uses` is the ordinary connected set and `documentation` is
            // associated by the caller's bridge: neither owns a native stage.
            let owned: &[LaneStage] = match category.as_str() {
                "callers" => &[LaneStage::Callers],
                "callees" => &[LaneStage::CallEvidence, LaneStage::Definitions],
                "implementations" => &[LaneStage::Heritage],
                _ => &[],
            };
            for stage in owned {
                if !plan.contains(stage) { plan.push(*stage); }
            }
        }
    }
    for stage in CANONICAL {
        if !plan.contains(&stage) { plan.push(stage); }
    }
    plan
}

// Presentation state only: reuse a heading iff its evidence block is still the
// physical tail of this target's output. It never grants source/group credit.
struct CallEvidenceTail {
    target: lanes::TargetKey,
    output_end: usize,
    origin: &'static str,
    path: PathBuf,
    basis: &'static str,
}

fn append_ranked_lanes<'a>(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    result: &SearchResult,
    matched: &Match,
    bundle: &crate::search::lanes::LaneBundle,
    session: Option<&'a Session>,
    lane_budget: u64,
    progress: Option<&continuation::Progress>,
    receipt: &mut continuation::Progress,
    syntax: &mut scope::RenderScopeCache,
) -> (Vec<CallerExpansion<'a>>, usize) {
    append_ranked_lane_cards(output, rows, result, &[(matched, bundle, String::new())], false,
        session, lane_budget, progress, receipt, syntax)
}

#[cfg(test)]
thread_local! {
    static LANE_COMPOSITIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Traverse frozen owners either to nominate one cheapest coherent opportunity,
/// or to expand later context in original order. Both use the same proposals.
fn append_callee_contexts(
    output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress,
    result: &SearchResult, cards: &[(&Match, &lanes::LaneBundle, String)], headings: bool, last_card: &mut Option<usize>,
    budget: u64, prefix_bytes: usize, progress: Option<&continuation::Progress>,
    syntax: &mut scope::RenderScopeCache, coherent_representative: bool,
) {
    let mut best: Option<(usize, CalleeCandidateProposal)> = None;
    let mut offer = |proposal: Option<CalleeCandidateProposal>, card_index,
        output: &mut String, rows: &mut Vec<RenderedSourceRow>, receipt: &mut continuation::Progress,
        last_card: &mut Option<usize>| {
        let Some(proposal) = proposal else { return; };
        if coherent_representative {
            // Strictly lower emitted byte cost; ties retain original traversal order.
            if best.as_ref().is_none_or(|(_, best)| proposal.text.len() < best.text.len()) {
                best = Some((card_index, proposal));
            }
        } else {
            let emitted = !proposal.text.is_empty();
            proposal.commit(output, rows, receipt);
            if emitted { *last_card = Some(card_index); }
        }
    };
    for (card_index, (matched, bundle, position)) in cards.iter().enumerate() {
        if !bundle.emphasizes("callees") { continue; }
        let Some(lanes) = bundle.get(matched) else { continue; };
        let key = |facet, index| continuation::GroupKey::Lane(lanes::target_key(matched), facet, index);
        for (index, connection) in lanes.connections.iter().enumerate() {
            let key = key("connections", index);
            if progress.is_some_and(|state| state.complete.contains(&key)) { continue; }
            let Some(content) = result.sources.retained_text(&connection.path) else { continue; };
            let (start, end) = declarations::lines_for(&content, &connection.site.target);
            let required = callee_context_obligations(&connection.candidates,
                required_source_lines(&connection.path, &content, &[RankedRegion { start, end }]), result, syntax, true);
            for (ordinal, candidate) in connection.candidates.iter().enumerate() {
                let heading = if headings && *last_card != Some(card_index) {
                    format!("\n\nconnections for {} — {}:{position}\n", result_name(matched), rel(&matched.path, &result.scope))
                } else { String::new() };
                let prefix = if receipt.required.contains_key(&key) {
                    format!("{heading}\ncandidate context — {}; role/binding above:\n  {}:\n", connection.origin, rel(&connection.path, &result.scope))
                } else { format!("{heading}\ncall evidence — {}:\n  {}:\n    {}\n", connection.origin, rel(&connection.path, &result.scope), connection.basis) };
                let proposal = propose_callee_candidate(output, rows, receipt, &key, ordinal, connection.candidates.len(), candidate,
                    Some(connection), &prefix, &required, result, true, true, !coherent_representative,
                    budget, prefix_bytes, progress, syntax).filter(|proposal| !coherent_representative || proposal.receipt.delivered(&key,
                        &continuation::Delivery::Fulfilled(continuation::Obligation::CandidateContextAssociation(ordinal))));
                offer(proposal, card_index, output, rows, receipt, last_card);
            }
        }
        for (facet, candidates) in [("callees", &lanes.callees), ("referenced_functions", &lanes.referenced_functions), ("heuristic_definitions", &lanes.heuristic_definitions)] {
            for (index, candidate) in candidates.iter().enumerate() {
                let key = key(facet, index);
                if progress.is_some_and(|state| state.complete.contains(&key)) { continue; }
                let required = callee_context_obligations(std::slice::from_ref(candidate), Vec::new(), result, syntax, true);
                let heading = if headings && *last_card != Some(card_index) {
                    format!("\n\nconnections for {} — {}:{position}\n", result_name(matched), rel(&matched.path, &result.scope))
                } else { String::new() };
                let prefix = if receipt.delivered(&key, &continuation::Delivery::CandidateIdentified(0)) {
                    format!("{heading}\n")
                } else { format!("{heading}\n{}", callee_definition_heading(bundle, facet)) };
                let proposal = propose_callee_candidate(output, rows, receipt, &key, 0, 1, candidate, None, &prefix, &required,
                    result, true, true, !coherent_representative, budget, prefix_bytes, progress, syntax)
                    .filter(|proposal| !coherent_representative || proposal.receipt.delivered(&key,
                        &continuation::Delivery::Fulfilled(continuation::Obligation::CandidateContextAssociation(0))));
                offer(proposal, card_index, output, rows, receipt, last_card);
            }
        }
    }
    if let Some((card_index, proposal)) = best {
        let emitted = !proposal.text.is_empty();
        proposal.commit(output, rows, receipt);
        if emitted { *last_card = Some(card_index); }
    }
    receipt.finish(rows, progress);
}

fn lane_omission_notice(count: usize) -> String {
    format!("… {count} relationship carrier(s) omitted at the 4,000-token lane boundary\n")
}

/// Protect original representatives/category coverage, then one coherent
/// candidate opportunity before signature breadth and later context expansion.
/// Caller selections and their spans survive unchanged.
fn append_ranked_lane_cards<'a>(
    output: &mut String, rows: &mut Vec<RenderedSourceRow>, result: &SearchResult,
    cards: &[(&Match, &lanes::LaneBundle, String)], headings: bool,
    session: Option<&'a Session>, lane_budget: u64, progress: Option<&continuation::Progress>,
    receipt: &mut continuation::Progress, syntax: &mut scope::RenderScopeCache,
) -> (Vec<CallerExpansion<'a>>, usize) {
    #[cfg(test)]
    LANE_COMPOSITIONS.with(|count| count.set(count.get() + 1));
    let prefix_bytes = output.len();
    // One final omission footer, priced before representatives or context spend.
    let groups = cards.iter().map(|(matched, bundle, _)| bundle.group_keys(matched).len()).sum();
    let lane_budget = lane_budget.saturating_sub(estimate_tokens(format!("\n{}", lane_omission_notice(groups)).len() as u64));
    let (mut expansions, mut omitted, mut omitted_notes) = (Vec::new(), 0, 0);
    let (mut tail, mut withheld, mut last_card) = (None, Vec::new(), None);
    for representative in [true, false] {
        let mut admitted = progress.cloned().unwrap_or_default();
        admitted.merge(receipt);
        for (index, (matched, bundle, position)) in cards.iter().enumerate() {
            let heading = if headings && last_card != Some(index) {
                format!("\n\nconnections for {} — {}:{position}", result_name(matched), rel(&matched.path, &result.scope))
            } else { String::new() };
            let remaining = lane_budget.saturating_sub(estimate_tokens((output.len() - prefix_bytes + heading.len()) as u64));
            let start = output.len();
            output.push_str(&heading);
            let body = output.len();
            let (extra, skipped, skipped_notes) = append_ranked_lane_pass(output, rows, result, matched, bundle, session,
                remaining, Some(&admitted), receipt, representative, &mut tail, &mut withheld, syntax, true);
            if output.len() == body { output.truncate(start); } else { last_card = Some(index); }
            expansions.extend(extra);
            omitted += skipped;
            omitted_notes += skipped_notes;
        }
        if representative {
            let before = output.len();
            append_callee_contexts(output, rows, receipt, result, cards, headings, &mut last_card,
                lane_budget, prefix_bytes, progress, syntax, true);
            if output.len() != before { tail = None; }
        }
    }
    // Finishing a historical carrier does not reduce the unseen-carrier count.
    let new_records = |state: &continuation::Progress| state.required.keys().filter(|key|
        !progress.is_some_and(|prior| prior.required.contains_key(*key))).count();
    let represented = new_records(receipt);
    append_callee_contexts(output, rows, receipt, result, cards, headings, &mut last_card, lane_budget, prefix_bytes, progress, syntax, false);
    omitted = omitted.saturating_sub(new_records(receipt).saturating_sub(represented));
    if omitted > 0 { output.push_str(&format!("\n{}", lane_omission_notice(omitted))); }
    (expansions, omitted + omitted_notes)
}

/// Representative and breadth use the same candidate-local source/receipt owner.
fn append_ranked_lane_pass<'a>(
    output: &mut String,
    rows: &mut Vec<RenderedSourceRow>,
    result: &SearchResult,
    matched: &Match,
    bundle: &crate::search::lanes::LaneBundle,
    session: Option<&'a Session>,
    lane_budget: u64,
    progress: Option<&continuation::Progress>,
    receipt: &mut continuation::Progress,
    representative: bool,
    call_tail: &mut Option<CallEvidenceTail>,
    withheld_this_render: &mut Vec<continuation::GroupKey>,
    syntax: &mut scope::RenderScopeCache,
    defer_omissions: bool,
) -> (Vec<CallerExpansion<'a>>, usize, usize) {
    let Some(lanes) = bundle.get(matched) else {
        return (Vec::new(), 0, 0);
    };
    let incoming_tail = call_tail.take().filter(|tail|
        tail.output_end == output.len() && tail.target == lanes::target_key(matched));
    let mut next_tail = None;
    let group_key = |facet: &'static str, index: usize| continuation::GroupKey::Lane(crate::search::lanes::target_key(matched), facet, index);
    let done = |key: &continuation::GroupKey| progress.is_some_and(|progress| progress.complete.contains(key));
    let omission_notice = lane_omission_notice;
    let note_notice = |count| format!("… {count} connection annotation(s) omitted at the lane boundary; binding/inference explanations are incomplete\n");
    // These notices are emitted after admission. Reserve their actual largest
    // possible forms, plus the pass separator, so coherent fallback also fits.
    let framing = 2 + if defer_omissions { 0 } else { omission_notice(bundle.group_keys(matched).len()).len() }
        + if lanes.connection_notes.is_empty() { 0 } else { note_notice(lanes.connection_notes.len()).len() };
    let lane_budget = lane_budget.saturating_sub(estimate_tokens(framing as u64));
    let mut lane_output = String::new();
    let mut lane_rows = Vec::new();
    let mut omitted = 0usize;
    let mut omitted_notes = 0usize;
    // Later caller expansions remain optional; the first pass admits coherent
    // context before additional carriers can consume its allowance.
    let mut expansions = Vec::new();
    for stage in lane_stage_plan(bundle.focus_evidence.as_deref()) {
        match stage {
        LaneStage::Callers => {
    if representative && lanes.callers.is_empty() && bundle.prepared_relation.is_none()
        && !(bundle.has_focus() && !bundle.emphasizes("callers")) {
        if bundle.complete {
            lane_output.push_str(if bundle.prepared_kind.is_some() {
                "callers: no additional call candidate in the prepared capture; indirect dispatch and other files are not established\n"
            } else if matched.def_name.is_some() && result.matches.iter()
                .filter(|candidate| candidate.is_definition && candidate.def_name == matched.def_name)
                .count() > 1 {
                "callers: this spelling has multiple live declarations; no source-associated caller established for this target\n"
            } else {
                "callers: no name/alias matches found in the searched scope; bindings and indirect calls are not fully resolved\n"
            });
        }
    }
    let caller_heading = if bundle.prepared_kind.as_deref() == Some("interface")
        && bundle.prepared_relation.is_none()
    {
        "interface uses and calls to declared methods — prepared static candidates; not runtime-dispatch proof:\n"
    } else if bundle.prepared_kind.is_some() {
        "callers — prepared static candidates; not runtime-dispatch proof:\n"
    } else {
        "callers — name/alias candidates; target binding unverified:\n"
    };
    let facet = "callers";
    let carriers = &lanes.callers;
        let mut by_path = BTreeMap::<
            PathBuf,
            BTreeMap<
                (u32, u32, String, Option<(usize, usize, String)>),
                Vec<(usize, &crate::search::callers::CallerMatch)>,
            >,
        >::new();
        for (index, caller) in carriers.iter().enumerate() {
            let key = group_key(facet, index);
            if done(&key) || withheld_this_render.contains(&key) { continue; }
            let (start, end) = caller.caller_range.unwrap_or((caller.line, caller.line));
            by_path
                .entry(caller.path.clone())
                .or_default()
                .entry((
                    start,
                    end,
                    caller.calling_function.clone(),
                    caller
                        .site
                        .as_ref()
                        .and_then(|site| site.owner.as_ref())
                        .map(|owner| {
                            (
                                owner.bytes.start,
                                owner.bytes.end,
                                owner.syntax_kind.clone(),
                            )
                        }),
                ))
                .or_default()
                .push((index, caller));
        }
    if !by_path.is_empty() {
        lane_output.push_str(caller_heading);
        let mut visited = false;
        for (path, carriers) in by_path {
            let mut path_started = false;
            for sites in carriers.values() {
                if representative && visited { continue; }
                let covered: Vec<_> = rows.iter().chain(lane_rows.iter()).collect();
                let coherent = representative || bundle.prepared_relation.is_some() || bundle.emphasizes("callers");
                let requested_test = bundle.emphasizes("callers") && crate::types::is_test_file(&path);
                let callers = sites.iter().map(|(_, caller)| *caller).collect::<Vec<_>>();
                let selections = callers.iter().map(|caller| select_caller_context(caller, requested_test, syntax)).collect::<Vec<_>>();
                let (carrier, carrier_rows, recovery_withheld) = render_caller_context(&callers, &selections,
                    session, requested_test, &covered, !coherent, syntax);
                if carrier.is_empty() { omitted += 1; continue; }
                let (full, _, _) = if !coherent { render_caller_context(&callers, &selections,
                    session, false, &covered, false, syntax) } else { (String::new(), Vec::new(), false) };
                let prefix = if path_started {
                    "".to_string()
                } else {
                    format!("  {}:\n", rel(&path, &result.scope))
                };
                let block = format!(
                    "{prefix}{}",
                    carrier
                        .lines()
                        .map(|line| format!("    {line}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                if estimate_tokens((lane_output.len() + block.len()) as u64) > lane_budget {
                    omitted += 1;
                    continue;
                }
                if coherent && !recovery_withheld && selections.iter().flat_map(|selection| &selection.required).any(|(path, line)|
                    !covered.iter().any(|row| &row.path == path && row.line == *line)
                        && !carrier_rows.iter().any(|row| &row.path == path && row.line == *line)) {
                    omitted += 1;
                    continue;
                }
                let full_block = format!(
                    "{prefix}{}",
                    full.lines()
                        .map(|line| format!("    {line}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                if !full.is_empty() && full_block != block {
                    expansions.push(CallerExpansion {
                        text_range: lane_output.len()..lane_output.len() + block.len(),
                        row_range: lane_rows.len()..lane_rows.len() + carrier_rows.len(),
                        preview: full_block,
                        callers: callers.iter().zip(&selections).map(|(caller, selection)| ((**caller).clone(), selection.clone())).collect(),
                        session,
                        prefix: prefix.clone(),
                    });
                }
                // A withheld caption reserves nothing coherent; the pass keeps
                // looking for an affordable group instead of stopping at it.
                if !recovery_withheld { visited = true; }
                path_started = true;
                lane_output.push_str(&block);
                lane_output.push('\n');
                lane_rows.extend(carrier_rows);
                let rendered = rows.iter().chain(lane_rows.iter()).cloned().collect::<Vec<_>>();
                for ((index, _), selection) in sites.iter().zip(&selections) {
                    let key = group_key(facet, *index);
                    if !(recovery_withheld && requested_test) {
                        receipt.record(key.clone(), &selection.required, &rendered, progress);
                    }
                    if recovery_withheld { withheld_this_render.push(key); }
                }
            }
        }
    }
    let mut reference_admitted = false;
    for (index, reference) in lanes.function_references.iter().enumerate() {
        let key = group_key("function_references", index);
        if done(&key) || withheld_this_render.contains(&key) { continue; }
        if representative && reference_admitted { continue; }
        let covered = rows.iter().chain(lane_rows.iter()).collect::<Vec<_>>();
        let (source, extra, required, withheld) = value_reference_lane_block(reference, &covered);
        let heading = if reference_admitted { "" } else { "\nfunction references — value-use candidates, not invocation proof; target binding unverified:\n" };
        let block = format!("{heading}  {}:\n{}\n", rel(&reference.source.path, &result.scope),
            source.lines().map(|line| format!("    {line}")).collect::<Vec<_>>().join("\n"));
        if estimate_tokens((lane_output.len() + block.len()) as u64) > lane_budget {
            omitted += 1;
            continue;
        }
        lane_output.push_str(&block);
        lane_rows.extend(extra);
        let rendered = rows.iter().chain(lane_rows.iter()).cloned().collect::<Vec<_>>();
        receipt.record(key.clone(), &required, &rendered, progress);
        if withheld { withheld_this_render.push(key); } else { reference_admitted = true; }
    }
        }
        LaneStage::CallEvidence => {
    let ordered = lanes.connections.iter().enumerate()
        .filter(|(_, connection)| representative && !connection.candidates.is_empty())
        .chain(lanes.connections.iter().enumerate().filter(|(_, connection)| !representative || connection.candidates.is_empty()));
    let mut admitted = false;
    let mut previous_origin = None;
    let mut previous_path = None;
    let mut previous_basis = None;
    for (index, connection) in ordered {
        let key = group_key("connections", index);
        if done(&key) || withheld_this_render.contains(&key) { continue; }
        if representative && admitted { break; }
        let Some(content) = result.sources.retained_text(&connection.path) else { omitted += 1; continue; };
        let (start, end) = declarations::lines_for(&content, &connection.site.target);
        let site = required_source_lines(&connection.path, &content, &[RankedRegion { start, end }]);
        let focused = bundle.emphasizes("callees");
        let required = callee_context_obligations(&connection.candidates, site.clone(), result, syntax, focused);
        if previous_origin.is_none() && lane_output.is_empty() {
            if let Some(tail) = &incoming_tail {
                previous_origin = Some(tail.origin);
                previous_path = Some(tail.path.clone());
                previous_basis = Some(tail.basis);
            }
        }
        let prefix = if receipt.required.contains_key(&key) {
            format!("\ncandidate context — {}; role/binding above:\n  {}:\n", connection.origin, rel(&connection.path, &result.scope))
        } else if previous_origin == Some(connection.origin) && previous_path.as_ref() == Some(&connection.path) {
            if previous_basis == Some(connection.basis) { String::new() } else { format!("    {}\n", connection.basis) }
        } else { format!("\ncall evidence — {}:\n  {}:\n    {}\n", connection.origin, rel(&connection.path, &result.scope), connection.basis) };
        let mut rendered = rows.iter().chain(lane_rows.iter()).cloned().collect::<Vec<_>>();
        let previous = rendered.len();
        let mut accepted = false;
        if connection.candidates.is_empty() {
            if let Some((block, source)) = connection_site_block(connection, result, &rendered.iter().collect::<Vec<_>>(), &prefix) {
                if estimate_tokens((lane_output.len() + block.len()) as u64) <= lane_budget {
                    lane_output.push_str(&block);
                    rendered.extend(source);
                    receipt.record(key.clone(), &site, &rendered, progress);
                    admitted = true;
                    accepted = true;
                } else { omitted += 1; }
            }
        } else {
            for (ordinal, candidate) in connection.candidates.iter().enumerate() {
                let prefix = if receipt.required.contains_key(&key) {
                    format!("\ncandidate context — {}; role/binding above:\n  {}:\n", connection.origin, rel(&connection.path, &result.scope))
                } else { prefix.clone() };
                if admit_callee_candidate(&mut lane_output, &mut rendered, receipt, &key, ordinal,
                    connection.candidates.len(), candidate, Some(connection), &prefix, &required,
                    result, focused, representative && !focused, !representative || focused, lane_budget, 0, progress, syntax) {
                    admitted = true;
                    accepted = true;
                    if candidate.file != connection.path {
                        previous_origin = None; previous_path = None; previous_basis = None;
                        next_tail = None;
                    } else {
                        previous_origin = Some(connection.origin); previous_path = Some(connection.path.clone()); previous_basis = Some(connection.basis);
                        next_tail = Some(CallEvidenceTail { target: lanes::target_key(matched), origin: connection.origin,
                            path: connection.path.clone(), basis: connection.basis, output_end: lane_output.trim_end_matches('\n').len() });
                    }
                    if representative { break; }
                }
            }
            if !accepted && !representative && !receipt.required.contains_key(&key)
                && !progress.is_some_and(|prior| prior.required.contains_key(&key)) { omitted += 1; }
        }
        if accepted && connection.candidates.is_empty() {
            previous_origin = Some(connection.origin); previous_path = Some(connection.path.clone()); previous_basis = Some(connection.basis);
            next_tail = Some(CallEvidenceTail { target: lanes::target_key(matched), origin: connection.origin,
                path: connection.path.clone(), basis: connection.basis, output_end: lane_output.trim_end_matches('\n').len() });
        }
        lane_rows.extend(rendered.into_iter().skip(previous));
    }
        }
        LaneStage::Heritage => {
    let mut stored_headings = HashSet::new();
    for (index, connection) in lanes.stored_connections.iter().enumerate() {
        let key = group_key("stored_connections", index);
        if done(&key) { continue; }
        if representative && stored_headings.contains(connection.heading) { continue; }
        let mut block = if stored_headings.contains(connection.heading) {
            String::new()
        } else {
            format!("\n{}:\n", connection.heading)
        };
        let _ = writeln!(block, "  {}", connection.note);
        let mut block_rows = rows
            .iter()
            .chain(lane_rows.iter())
            .cloned()
            .collect::<Vec<_>>();
        let prior = block_rows.len();
        let selection = connection.source.as_ref().map(|caller| select_caller_context(caller, false, syntax));
        if let (Some(source), Some(selection)) = (&connection.source, &selection) {
            let (body, new_rows, _) = render_caller_context(&[source], std::slice::from_ref(selection), session, false,
                &block_rows.iter().collect::<Vec<_>>(), false, syntax);
            if !body.is_empty() {
                let _ = writeln!(
                    block,
                    "  {}:\n{}",
                    rel(&source.path, &result.scope),
                    body.lines()
                        .map(|line| format!("    {line}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                block_rows.extend(new_rows);
            }
        }
        if let Some(definition) = &connection.definition {
            if let Some((body, new_rows)) =
                callee_lane_block_cached(definition, result, &block_rows.iter().collect::<Vec<_>>(), syntax, false)
            {
                let _ = writeln!(
                    block,
                    "  {}:\n{}",
                    rel(&definition.file, &result.scope),
                    body.lines()
                        .map(|line| format!("    {line}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                block_rows.extend(new_rows);
            }
        }
        // Source, destination and the meaning of the relationship fit together.
        // Do not retain a binding annotation after dropping its source support.
        if estimate_tokens((lane_output.len() + block.len()) as u64) > lane_budget {
            omitted += 1;
        } else {
            let mut required = selection.map(|selection| selection.required).unwrap_or_default();
            if let Some(definition) = &connection.definition { required.extend(callee_requirements_cached(definition, result, syntax, false)); }
            receipt.record(key, &required, &block_rows, progress);
            stored_headings.insert(connection.heading);
            lane_output.push_str(&block);
            lane_rows.extend(block_rows.split_off(prior));
        }
    }
        }
        LaneStage::ExcludedTests => {
    if representative && lanes.test_callers > 0 {
        let _ = writeln!(lane_output, "tests: {} caller candidate(s) excluded by default", lanes.test_callers);
    }
        }
        LaneStage::Definitions => {

    for (facet, definitions, membership) in [
        ("callees", &lanes.callees, false),
        ("referenced_functions", &lanes.referenced_functions, false),
        ("heuristic_definitions", &lanes.heuristic_definitions, false),
        ("member_definitions", &lanes.member_definitions, true),
    ] {
        let heading = callee_definition_heading(bundle, facet);
        let mut visited = false;
        for (index, callee) in definitions.iter().enumerate() {
            let key = group_key(facet, index);
            if done(&key) || (representative && visited) { continue; }
            let mut rendered = rows.iter().chain(lane_rows.iter()).cloned().collect::<Vec<_>>();
            let previous = rendered.len();
            if membership {
                let required = callee_requirements_cached(callee, result, syntax, false);
                if required.iter().all(|(path, line)| rendered.iter().any(|row| &row.path == path && row.line == *line)) {
                    receipt.record(key, &required, &rendered, progress);
                    continue;
                }
                let Some((text, extra)) = callee_lane_block_cached(callee, result, &rendered.iter().collect::<Vec<_>>(), syntax, false) else { continue; };
                let block = format!("\n{heading}  {}:\n{}", rel(&callee.file, &result.scope), text.lines().map(|line| format!("    {line}\n")).collect::<String>());
                if estimate_tokens((lane_output.len() + block.len()) as u64) > lane_budget { omitted += 1; continue; }
                lane_output.push_str(&block);
                rendered.extend(extra);
                receipt.record(key, &required, &rendered, progress);
                visited = true;
            } else {
                let focused = bundle.emphasizes("callees");
                let required = callee_context_obligations(std::slice::from_ref(callee), Vec::new(), result, syntax, focused);
                if admit_callee_candidate(&mut lane_output, &mut rendered, receipt, &key, 0, 1,
                    callee, None, &format!("\n{heading}"), &required, result, focused,
                    representative && !focused, !representative || focused, lane_budget, 0, progress, syntax) {
                    visited = true;
                } else if !representative && !receipt.required.contains_key(&key)
                    && !progress.is_some_and(|prior| prior.required.contains_key(&key)) { omitted += 1; }
            }
            lane_rows.extend(rendered.into_iter().skip(previous));
        }
    }
        }
        LaneStage::Unresolved => {
    if representative { continue; }
    if !lanes.unresolved_callees.is_empty() {
        let label = if bundle.prepared_kind.is_some() {
            "unresolved call names in this capture"
        } else {
            "unresolved calls — no definition found in the same/imported code"
        };
        if progress.is_none() {
            let unresolved = format!("{label}: {}\n", lanes.unresolved_callees.join(", "));
            if estimate_tokens((lane_output.len() + unresolved.len()) as u64) <= lane_budget {
                lane_output.push_str(&unresolved);
                for index in 0..lanes.unresolved_callees.len() { receipt.record(group_key("unresolved_callees", index), &[], &[], None); }
            } else { omitted += lanes.unresolved_callees.len(); }
        } else { for (index, name) in lanes.unresolved_callees.iter().enumerate() {
            let key = group_key("unresolved_callees", index);
            if done(&key) { continue; }
            let unresolved = format!("{label}: {name}\n");
            if estimate_tokens((lane_output.len() + unresolved.len()) as u64) <= lane_budget {
                lane_output.push_str(&unresolved);
                receipt.record(key, &[], &[], progress);
            } else { omitted += 1; }
        } }
    }
        }
        LaneStage::Notes => {
    if representative { continue; }
    // Preserve source carriers before optional per-site annotations. Repeated
    // annotations add no information; graph identities remain in the sidecar.
    let mut seen_notes = HashSet::new();
    for (index, note) in lanes.connection_notes.iter().enumerate() {
        if done(&group_key("connection_notes", index)) { continue; }
        if !seen_notes.insert(note) {
            continue;
        }
        if estimate_tokens((lane_output.len() + note.len() + 1) as u64) <= lane_budget {
            lane_output.push_str(note);
            lane_output.push('\n');
            for (index, duplicate) in lanes.connection_notes.iter().enumerate().filter(|(_, candidate)| *candidate == note) {
                let _ = duplicate;
                receipt.record(group_key("connection_notes", index), &[], &[], progress);
            }
        } else {
            omitted_notes += 1;
        }
    }
    if omitted_notes > 0 {
        lane_output.push_str(&note_notice(omitted_notes));
    }
        }
        }
    }
    if omitted > 0 && !representative && !defer_omissions {
        lane_output.push_str(&omission_notice(omitted));
    }
    if let Some(state) = session {
        for caller in &lanes.callers {
            if let Some((start, end)) = caller.caller_range {
                if (start..=end).all(|line| {
                    lane_rows
                        .iter()
                        .any(|row| row.path == caller.path && row.line == line)
                }) {
                    if let Ok(mtime) =
                        std::fs::metadata(&caller.path).and_then(|metadata| metadata.modified())
                    {
                        state.record_expand(&caller.path, start, mtime);
                    }
                }
            }
        }
    }
    while lane_output.ends_with('\n') {
        lane_output.pop();
    }
    if !lane_output.is_empty() {
        // Any subsequently emitted section/disclosure ends the shared context.
        *call_tail = next_tail.filter(|tail| tail.output_end == lane_output.len()).map(|mut tail| {
            tail.output_end = output.len() + 2 + lane_output.len();
            tail
        });
        output.push_str("\n\n");
        let text_offset = output.len();
        let row_offset = rows.len();
        for expansion in &mut expansions {
            expansion.text_range.start += text_offset;
            expansion.text_range.end += text_offset;
            expansion.row_range.start += row_offset;
            expansion.row_range.end += row_offset;
        }
        output.push_str(&lane_output);
        rows.extend(lane_rows);
    } else {
        *call_tail = incoming_tail;
    }
    (expansions, if representative { 0 } else { omitted }, if representative { 0 } else { omitted_notes })
}

pub(crate) fn format_exact_ranked_card(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    lanes: Option<&crate::search::lanes::LaneBundle>,
) -> Option<FormattedSearchResult> {
    format_exact_ranked_card_with_allowance(result, cache, session, lanes, FUZZY_CARD_HARD_TOKENS)
}

pub(crate) fn format_exact_ranked_card_with_allowance(
    result: &SearchResult, cache: &OutlineCache, session: Option<&Session>,
    lanes: Option<&crate::search::lanes::LaneBundle>, allowance: u64,
) -> Option<FormattedSearchResult> {
    // A shared expansion key is not same-agent delivered-row coverage, especially
    // for newly added leading context. Prepared cards keep it live until that
    // delivery boundary is integrated; the public N-API already disables dedup.
    let mut syntax = scope::RenderScopeCache::default();
    let session = session.filter(|_| !lanes.is_some_and(|bundle| bundle.prepared_kind.is_some()));
    let matched = exact_primary_definition(result)?;
    let content = result.sources.read_text(&matched.path).ok()?;
    let crate::types::FileType::Code(lang) = crate::lang::detect_file_type(&matched.path) else {
        return None;
    };
    let mut omitted_comments = None;
    let mut required_regions = None;
    let (mut regions, kind) =
        if let Some(kind) = lanes.and_then(|bundle| bundle.prepared_kind.as_ref()) {
            let (start, end) = matched.def_range?;
            let source_start = if lang == crate::types::Lang::Rust {
                syntax.leading_declaration_prefix_start(&matched.path, &content, start, end).unwrap_or(start)
            } else {
                start
            };
            let context_start = lanes
                .and_then(|bundle| bundle.prepared_comment_start)
                .map_or(source_start, |prepared| prepared.min(source_start));
            required_regions = Some(vec![RankedRegion { start: context_start, end }]);
            let lines: Vec<_> = content.lines().collect();
            let context = RankedRegion {
                start: context_start,
                end,
            };
            // Adding context must not evict the declaration or displace target code.
            let start = if context_start < start
                && nonblank_count(&lines, context) > RANKED_TARGET_NONBLANK_CAP
                && matched.declaration.as_ref().is_none_or(|declaration| declaration.class_region().is_none())
            {
                omitted_comments = Some((context_start, start - 1));
                start
            } else {
                context_start
            };
            (vec![RankedRegion { start, end }], kind.clone())
        } else {
            ranked_regions(matched, &content, lang, &mut syntax)
        };
    // Prepared display labels are graph metadata, not source-role authority.
    let source_kind = if matched.declaration.is_none() && lanes.is_some_and(|bundle| bundle.prepared_kind.is_some()) {
        ranked_regions(matched, &content, lang, &mut syntax).1
    } else { kind.clone() };
    if regions.is_empty() {
        return None;
    }
    let required = target_requirements(
        matched,
        &content,
        required_regions.as_deref().unwrap_or(&regions),
    );
    let digest = format!("{:X}", Sha256::digest(content.as_bytes()));
    let mut output = format!(
        "# {} — {} #{} :{}\nkind: {kind}\n\n",
        result.query,
        rel(&matched.path, &result.scope),
        &digest[..8],
        matched
            .declaration
            .as_ref()
            .map_or_else(|| matched.line.to_string(), |d| d.position(&content))
    );
    if let Some(name) = matched.declaration.as_ref().and_then(focus::declaration_name) {
        let _ = writeln!(output, "Address: {}:{}\n", rel(&matched.path, &result.scope), name.replace("::", "."));
    }
    if let Some((start, end)) = omitted_comments {
        if start == end {
            let _ = writeln!(output, "[{start}: omitted for budget]");
        } else {
            let _ = writeln!(output, "[{start}..{end}: omitted for budget]");
        }
    }
    let mut source_rows = Vec::new();
    let mut matching_source = Vec::new();
    let matching_start = output.len();
    let mut target_allowance = if matching_card_kind(matched, &regions, &content, &source_kind) { RANKED_TARGET_NONBLANK_CAP }
        else { (RANKED_TARGET_NONBLANK_CAP as u64 * allowance / FUZZY_CARD_HARD_TOKENS).max(1) as usize };
    if lanes.is_some_and(|bundle| bundle.prepared_kind.is_some()) {
        let (start, end) = matched.def_range?;
        let (parents, parent_rows) =
            enclosing_declaration_block_cached(&matched.path, &content, start, end, &[], &mut syntax);
        let parent_count = parent_rows
            .iter()
            .filter(|row| !row.text.trim().is_empty())
            .count();
        let signature_end =
            syntax.declaration_end_line(&matched.path, &content, start, end).unwrap_or(start);
        let lines: Vec<_> = content.lines().collect();
        let required = nonblank_count(
            &lines,
            RankedRegion {
                start,
                end: signature_end,
            },
        );
        if parent_count + required <= target_allowance {
            target_allowance -= parent_count;
            output.push_str(&parents);
            source_rows.extend(parent_rows);
            if regions[0].start < start
                && nonblank_count(
                    &lines,
                    RankedRegion {
                        start: regions[0].start,
                        end: signature_end,
                    },
                ) > target_allowance
                && matched.declaration.as_ref().is_none_or(|declaration| declaration.class_region().is_none())
            {
                let _ = writeln!(
                    output,
                    "[{}..{}: leading context omitted for budget]",
                    regions[0].start,
                    start - 1
                );
                regions[0].start = start;
            }
        } else if !parent_rows.is_empty() {
            output.push_str("Enclosing declarations omitted at the existing target allowance; target declaration takes priority.\n");
        }
    }
    let expansion = render_ranked_regions_with_budget(
        &mut output,
        &mut source_rows,
        matched,
        &content,
        &regions,
        session,
        target_allowance,
        None,
        allowance,
        matching_card_kind(matched, &regions, &content, &source_kind),
    );
    capture_matching_source(&output, matching_start, &source_rows, matched, &content, &regions, &source_kind, &mut matching_source);
    if let (Some(state), Some(mtime)) = (session, expansion) {
        state.record_expand(&matched.path, matched.line, mtime);
    }
    let mut receipt = continuation::Progress::default();
    receipt.record(continuation::GroupKey::Target(lanes::target_key(matched)), &required, &source_rows, None);
    let reference_allowance = allowance.saturating_sub(estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64));
    let mut omitted_relationship_evidence = append_ranked_references_with_progress(
        &mut output, &mut source_rows, result, Some(matched), cache,
        reference_allowance, None, &mut receipt, &mut syntax,
    );
    if let Some(bundle) = lanes {
        let lane_budget = allowance.saturating_sub(estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64));
        let (expansions, omitted) = append_ranked_lanes(
            &mut output, &mut source_rows, result, matched, bundle, session,
            lane_budget, None, &mut receipt, &mut syntax,
        );
        omitted_relationship_evidence += omitted;
        let output_exempt_bytes = output.len() - matching_chargeable_bytes(&output, &matching_source);
        let support_allowance = allowance + estimate_tokens(output_exempt_bytes as u64);
        expand_reserved_callers(
            &mut output, &mut source_rows, expansions, allowance, output_exempt_bytes, &mut syntax,
        );
        omitted_relationship_evidence += offer_focused_caller_operations(
            &mut output, &mut source_rows, &mut receipt, &[(matched, bundle)],
            None, &result.scope, support_allowance, &mut syntax,
        );
        let protected_len = source_rows.len();
        offer_caller_declaration_prefixes(&mut output, &mut source_rows, &mut receipt,
            &[(matched, bundle)], None, protected_len, &result.scope, support_allowance, &mut syntax);
    }
    while output.ends_with('\n') {
        output.pop();
    }
    let tokens = estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64);
    output.push_str(&ranked_token_badge(tokens));

    receipt.finish(&source_rows, None);
    let mut snapshot_paths = HashSet::new();
    let mut source_snapshots = Vec::new();
    for row in &source_rows {
        let Ok(canonical) = row.path.canonicalize() else { continue; };
        if !snapshot_paths.insert(canonical.clone()) {
            continue;
        }
        if let Some(text) = result.sources.retained_text(&canonical) {
            crate::source_proof::push_search_snapshot(&mut source_snapshots, &canonical, &text);
        }
    }
    Some(FormattedSearchResult {
        text: output,
        source_rows,
        matching_source,
        source_snapshots,
        omitted_relationship_evidence,
        receipt,
    })
}

const RANKED_CARD_MIN_NONBLANK: usize = 20;
const FUZZY_CARD_SOFT_TOKENS: u64 = 3_000;
const FUZZY_CARD_HARD_TOKENS: u64 = 4_000;

/// Use the same source-identity selection as live and prepared relationship
/// collection. Reserve every selected card before completing affordable
/// operations; low-ranked tails cannot displace their source or connections.
pub(crate) fn format_fuzzy_result_typed(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    lanes: Option<&crate::search::lanes::LaneBundle>,
) -> Option<FormattedSearchResult> {
    format_fuzzy_cards(result, cache, session, lanes, None, None, FUZZY_CARD_HARD_TOKENS)
}

pub(crate) fn format_ranked_with_allowance(result: &SearchResult, cache: &OutlineCache,
    lanes: Option<&crate::search::lanes::LaneBundle>, progress: Option<&continuation::Progress>, allowance: u64) -> Option<FormattedSearchResult> {
    format_fuzzy_cards(result, cache, None, lanes, None, progress, allowance)
}

// Allocation previews never mark source as expanded. If fuller operations fit,
// compose once more in source/card order rather than splice text against rows
// from later cards (which could otherwise turn "shown above" into "shown below").
fn format_fuzzy_cards(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    lanes: Option<&crate::search::lanes::LaneBundle>,
    expanded: Option<&[bool]>,
    progress: Option<&continuation::Progress>,
    allowance: u64,
) -> Option<FormattedSearchResult> {
    format_fuzzy_cards_cached(result, cache, session, lanes, expanded, progress, allowance, &mut scope::RenderScopeCache::default())
}

fn format_fuzzy_cards_cached(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    lanes: Option<&crate::search::lanes::LaneBundle>,
    expanded: Option<&[bool]>,
    progress: Option<&continuation::Progress>,
    allowance: u64,
    syntax: &mut scope::RenderScopeCache,
) -> Option<FormattedSearchResult> {
    let definitions = result
        .matches
        .iter()
        .filter(|matched| matched.is_definition)
        .collect::<Vec<_>>();
    if result.matches.is_empty() {
        return None;
    }
    let targets = fuzzy::rich_targets(result);
    let top_count = targets.len();
    let weights = targets
        .iter()
        .map(|matched| if matched.exact { 2u64 } else { 1u64 })
        .collect::<Vec<_>>();
    let weight_total = weights.iter().sum::<u64>().max(1);
    let mut output = String::new();
    let mut source_rows = Vec::new();
    let mut matching_source = Vec::new();

    let mut receipt = continuation::Progress::default();
    let mut omitted_relationship_evidence = 0;
    let mut pending_lanes = Vec::new();
    let mut target_expansions = Vec::new();
    let mut retained_expansions = Vec::new();
    for (index, matched) in targets.iter().enumerate() {
        let content = result.sources.read_text(&matched.path).ok()?;
        let file_type = crate::lang::detect_file_type(&matched.path);
        let card_lanes = lanes
            .and_then(|bundle| {
                bundle
                    .prepared_cards
                    .iter()
                    .find(|card| card.get(matched).is_some())
            })
            .or(lanes)
            .filter(|bundle| bundle.get(matched).is_some());
        let markdown = matches!(file_type, FileType::Markdown)
            .then(|| crate::read::outline::markdown::structure(&content))
            .flatten();
        let section = markdown.as_ref().and_then(|structure| {
            structure
                .sections
                .iter()
                .find(|section| section.heading_start_line == matched.line)
        });
        let (mut regions, kind) = match file_type {
            FileType::Code(lang) => {
                if let Some(prepared) = card_lanes.filter(|bundle| bundle.prepared_kind.is_some()) {
                    let (start, end) = matched.def_range?;
                    let source_start = if lang == crate::types::Lang::Rust {
                        syntax.leading_declaration_prefix_start(&matched.path, &content, start, end).unwrap_or(start)
                    } else {
                        start
                    };
                    (
                        vec![RankedRegion {
                            start: prepared.prepared_comment_start.map_or(source_start, |prepared| prepared.min(source_start)),
                            end,
                        }],
                        prepared.prepared_kind.clone()?,
                    )
                } else {
                    ranked_regions(matched, &content, lang, syntax)
                }
            }
            FileType::Markdown => {
                let (start, end) = matched.def_range?;
                (
                    vec![RankedRegion { start, end }],
                    if section.is_some() {
                        "document section"
                    } else if markdown
                        .as_ref()
                        .is_some_and(|structure| !structure.sections.is_empty())
                    {
                        "document preamble"
                    } else {
                        "document"
                    }
                    .to_string(),
                )
            }
            _ => continue,
        };
        let required = target_requirements(matched, &content, &regions);
        regions = remaining_target_regions(matched, &content, &regions, progress);
        if regions.is_empty() {
            continue;
        }
        let digest = format!("{:X}", Sha256::digest(content.as_bytes()));
        if !output.is_empty() {
            output.push_str("\n\n");
        }
        let heading = if top_count == 1 { "#" } else { "##" };
        let _ = write!(
            output,
            "{heading} {} — {} #{} :{}\nkind: {kind}\n\n",
            result_name(matched),
            rel(&matched.path, &result.scope),
            &digest[..8],
            matched
                .declaration
                .as_ref()
                .map_or_else(|| matched.line.to_string(), |d| d.position(&content))
        );

        if let Some(name) = matched.declaration.as_ref().and_then(focus::declaration_name) {
            let _ = writeln!(output, "Address: {}:{}\n", rel(&matched.path, &result.scope), name.replace("::", "."));
        }
        if let (Some(structure), Some(section)) = (markdown.as_ref(), section) {
            let mut hierarchy = Vec::new();
            let mut parent = section.parent.as_deref();
            while let Some(ancestor) = parent.and_then(|selector| {
                crate::read::outline::markdown::section_by_selector(structure, selector)
            }) {
                hierarchy.push(format!(
                    "{} [{}..{}]",
                    ancestor.title, ancestor.heading_start_line, ancestor.subtree_end_line
                ));
                parent = ancestor.parent.as_deref();
            }
            hierarchy.reverse();
            if !hierarchy.is_empty() {
                let _ = writeln!(output, "in {}\n", hierarchy.join(" > "));
            }
        }
        let matching_start = output.len();
        let source_kind = if matched.declaration.is_none() && card_lanes.is_some_and(|bundle| bundle.prepared_kind.is_some()) {
            if let FileType::Code(lang) = crate::lang::detect_file_type(&matched.path) { ranked_regions(matched, &content, lang, syntax).1 }
            else { kind.clone() }
        } else { kind.clone() };
        let matching_card = matching_card_kind(matched, &regions, &content, &source_kind);
        let mut nonblank_cap = if top_count == 1 {
            if matching_card { RANKED_TARGET_NONBLANK_CAP }
            else { (RANKED_TARGET_NONBLANK_CAP as u64 * allowance / FUZZY_CARD_HARD_TOKENS).max(1) as usize }
        } else {
            let lines = content.lines().collect::<Vec<_>>();
            let mut sampled_bytes = 0usize;
            let mut sampled_lines = 0usize;
            for region in &regions {
                let start = region.start.saturating_sub(1) as usize;
                let end = (region.end as usize).min(lines.len());
                for source in lines.get(start..end).into_iter().flatten() {
                    if source.trim().is_empty() || sampled_lines >= 50 {
                        continue;
                    }
                    sampled_bytes += source.len().min(RANKED_SOURCE_LINE_BYTES) + 8;
                    sampled_lines += 1;
                }
            }
            let average_tokens =
                estimate_tokens((sampled_bytes / sampled_lines.max(1)).max(4) as u64).max(1);
            let share = FUZZY_CARD_SOFT_TOKENS.min(if matching_card { FUZZY_CARD_HARD_TOKENS } else { allowance }) * weights[index] / weight_total;
            (share / average_tokens).clamp(RANKED_CARD_MIN_NONBLANK as u64, 50) as usize
        };
        if expanded.is_some_and(|selected| selected[index]) {
            nonblank_cap = RANKED_TARGET_NONBLANK_CAP;
        }
        if card_lanes.is_some_and(|bundle| bundle.prepared_kind.is_some()) {
            let (start, end) = matched.def_range?;
            let lines: Vec<_> = content.lines().collect();
            let signature_end =
                syntax.declaration_end_line(&matched.path, &content, start, end).unwrap_or(start);
            let (parents, parent_rows) = enclosing_declaration_block_cached(
                &matched.path,
                &content,
                start,
                end,
                &source_rows.iter().collect::<Vec<_>>(), &mut *syntax,
            );
            let parent_count = parent_rows
                .iter()
                .filter(|row| !row.text.trim().is_empty())
                .count();
            if parent_count
                + nonblank_count(
                    &lines,
                    RankedRegion {
                        start,
                        end: signature_end,
                    },
                )
                <= nonblank_cap
            {
                nonblank_cap -= parent_count;
                output.push_str(&parents);
                source_rows.extend(parent_rows);
            } else if !parent_rows.is_empty() {
                output.push_str("Enclosing declarations omitted at the existing target allowance; target declaration takes priority.\n");
            }
            let signature_delivered = progress.is_some_and(|prior| {
                let key = continuation::GroupKey::Target(lanes::target_key(matched));
                (start..=signature_end).all(|line| {
                    lines.get(line.saturating_sub(1) as usize).is_none_or(|source| {
                        source.trim().is_empty() || prior.contains(&key, &matched.path, line)
                    })
                })
            });
            if regions[0].start < start
                && !signature_delivered
                && nonblank_count(
                    &lines,
                    RankedRegion {
                        start: regions[0].start,
                        end: signature_end,
                    },
                ) > nonblank_cap
                && matched.declaration.as_ref().is_none_or(|declaration| declaration.class_region().is_none())
            {
                let _ = writeln!(
                    output,
                    "[{}..{}: leading context omitted for budget]",
                    regions[0].start,
                    start - 1
                );
                regions[0].start = start;
            }
        }
        // Grouped local declarations remain requested evidence, even when a
        // large enclosing operation cannot fit. Reserve their exact signatures
        // inside this card's allowance, not as extra independent target cards.
        let grouped = matched.declaration.as_ref().map(|owner| {
            definitions.iter().take(fuzzy::RICH_TARGET_LIMIT).filter_map(|seed| {
                let declaration = seed.declaration.as_ref()?;
                (seed.path == matched.path
                    && matches!(declaration.region().kind,
                        crate::tsjs_source::Kind::Binding | crate::tsjs_source::Kind::PropertySignature)
                    && declaration.region().body.is_none()
                    && declaration.region().parent.as_ref() == Some(&owner.region().id)
                    && !targets.iter().any(|target| std::ptr::eq(*seed, *target)))
                    .then(|| declarations::lines_for(&content, &declaration.region().signature))
            }).map(|(start, end)| RankedRegion { start, end }).collect::<Vec<_>>()
        }).unwrap_or_default();
        let mut baseline_regions = Vec::new();
        if !grouped.is_empty() {
            let declaration = matched.declaration.as_ref()?;
            let (start, end) = declarations::lines_for(&content, &declaration.region().signature);
            baseline_regions.push(RankedRegion { start, end });
            baseline_regions.extend(grouped);
        }
        baseline_regions.extend_from_slice(&regions);
        let body_start = output.len();
        let body_rows_start = source_rows.len();
        let comment_allowance = allowance + estimate_tokens((output.len() - matching_chargeable_bytes(&output, &matching_source)) as u64);
        let mut expansion = render_ranked_regions_with_budget(
            &mut output, &mut source_rows, matched, &content, &regions, session, nonblank_cap, progress, comment_allowance,
            matching_card,
        );
        if baseline_regions.len() > regions.len() && !baseline_regions[..baseline_regions.len() - regions.len()]
            .iter().all(|region| (region.start..=region.end).all(|line| {
                content.lines().nth(line.saturating_sub(1) as usize).is_some_and(|text| {
                    text.trim().is_empty() || source_rows.iter().any(|row| {
                        row.path == matched.path && row.line == line && row.text == text
                    })
                })
            }))
        {
            output.truncate(body_start);
            source_rows.truncate(body_rows_start);
            expansion = render_ranked_regions_with_budget(&mut output, &mut source_rows, matched, &content,
                &baseline_regions, session, nonblank_cap, progress, comment_allowance, matching_card);
        }
        capture_matching_source(&output, matching_start, &source_rows, matched, &content, &regions, &source_kind, &mut matching_source);
        if top_count > 1
            && matched
                .declaration
                .as_ref()
                .is_some_and(|declaration| declaration.class_region().is_some())
            && estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64) > allowance
        {
            output.truncate(body_start);
            source_rows.truncate(body_rows_start);
            matching_source.retain(|span| span.end_byte <= body_start);
            let (start, end) = matched.def_range?;
            let _ = writeln!(output, "[{start}..{end}: class inventory omitted for budget; complete declarations do not fit the shared page]");
            omitted_relationship_evidence += 1;
            continue;
        }
        // A small card is an allocation baseline, not a reason to cut an
        // affordable operation before its return, failure or retry branches.
        // Previewing source is pure: record expansion only after it is retained.
        if expanded.is_none() && !result.query.contains('|') && result.query.split_whitespace().take(2).count() > 1
            && nonblank_cap < RANKED_TARGET_NONBLANK_CAP
            && matched.declaration.as_ref().is_some_and(|declaration| {
                matches!(declaration.region().kind,
                    crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method)
            })
        {
            let mut full = String::new();
            let mut full_rows = source_rows[..body_rows_start].to_vec();
            render_ranked_regions_with_progress(&mut full, &mut full_rows, matched, &content,
                &regions, session, RANKED_TARGET_NONBLANK_CAP, progress);
            if full_rows.len() > source_rows.len()
                && source_rows[body_rows_start..].iter().all(|row| full_rows.iter().any(|full| {
                    full.path == row.path && full.line == row.line && full.text == row.text
                }))
            {
                let mut full_matching = Vec::new();
                capture_matching_source(&full, 0, &full_rows, matched, &content, &regions, &source_kind, &mut full_matching);
                let full_cost = matching_chargeable_bytes(&full, &full_matching);
                let current_cost = matching_chargeable_bytes(&output, &matching_source)
                    .saturating_sub(matching_chargeable_bytes(&output[..body_start], &matching_source));
                target_expansions.push((index, estimate_tokens(full_cost.saturating_sub(current_cost) as u64)));
            }
        }
        if let Some(mtime) = expansion {
            retained_expansions.push((matched.path.clone(), matched.line, mtime));
        }
        receipt.record(continuation::GroupKey::Target(lanes::target_key(matched)), &required, &source_rows, progress);
        if result.query.split_whitespace().take(2).count() > 1 && !result.query.contains('|') {
            for seed in result.matches.iter().filter(|seed| seed.is_definition).take(fuzzy::RICH_TARGET_LIMIT) {
                let Some(declaration) = seed.declaration.as_ref() else { continue; };
                if seed.path != matched.path || declaration.region().body.is_some()
                    || !matches!(declaration.region().kind, crate::tsjs_source::Kind::Binding | crate::tsjs_source::Kind::PropertySignature)
                    || declaration.region().parent.as_ref().is_none_or(|parent| matched.declaration.as_ref().is_none_or(|owner| &owner.region().id != parent
                        || !matches!(owner.region().kind, crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method))) { continue; }
                let (start, end) = declarations::lines_for(&content, &declaration.region().id.bytes);
                receipt.record(continuation::GroupKey::Target(lanes::target_key(seed)), &required_source_lines(&seed.path, &content, &[RankedRegion { start, end }]), &source_rows, progress);
            }
        }
        if let Some(bundle) = card_lanes {
            let position = matched.declaration.as_ref().map_or_else(
                || matched.line.to_string(),
                |declaration| declaration.position(&content),
            );
            pending_lanes.push((*matched, bundle, position));
        }
    }

    let reference_budget =
        allowance.saturating_sub(estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64));
    omitted_relationship_evidence += append_ranked_references_with_progress(
        &mut output,
        &mut source_rows,
        result,
        None,
        cache,
        reference_budget,
        progress, &mut receipt, syntax,
    );
    // Preserve live occurrence evidence, then the connections that explain the
    // selected declarations. A weak discovery tail cannot spend their allowance.
    let lane_budget = allowance.saturating_sub(estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64));
    let (caller_expansions, omitted) = append_ranked_lane_cards(&mut output, &mut source_rows,
        result, &pending_lanes, true, session, lane_budget, progress, &mut receipt, syntax);
    omitted_relationship_evidence += omitted;
    // Optional target depth cannot bypass protected connection records and
    // affordable fresh context. Existing M2 target priority over optional caller
    // expansion remains; source sharing is recomputed by the same renderer.
    if !target_expansions.is_empty() {
        let costs = target_expansions.iter().map(|(_, cost)| (0, *cost)).collect::<Vec<_>>();
        let remaining = allowance.saturating_sub(estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64));
        let keep = alloc::select_within_budget(&costs, remaining);
        let mut selected = vec![false; targets.len()];
        for ((index, _), keep) in target_expansions.iter().zip(keep) { selected[*index] = keep; }
        if selected.iter().any(|keep| *keep) {
            // Preview without session writes: a rejected target expansion must
            // not leave an expansion hint for source that was never retained.
            if let Some(expanded) = format_fuzzy_cards_cached(result, cache, None, lanes, Some(&selected), progress, allowance, syntax) {
                if optional_matching_expansion_fits_transport(&expanded)
                    && receipt.required.iter().all(|(key, required)| expanded.receipt.required.get(key).is_some_and(|next| required.is_subset(next)))
                    && receipt.complete.is_subset(&expanded.receipt.complete)
                    && receipt.rows.iter().all(|(key, facts)| facts.iter().all(|fact|
                        expanded.receipt.delivered(key, fact) || matches!(fact,
                            continuation::Delivery::ContextLimit { ordinal, .. } if expanded.receipt.delivered(key,
                                &continuation::Delivery::Fulfilled(continuation::Obligation::CandidateContextAssociation(*ordinal)))))) {
                    if let Some(session) = session {
                        for (path, line, mtime) in &retained_expansions { session.record_expand(path, *line, *mtime); }
                    }
                    return Some(expanded);
                }
            }
        }
    }
    if let Some(session) = session {
        for (path, line, mtime) in retained_expansions { session.record_expand(&path, line, mtime); }
    }
    let output_exempt_bytes = output.len() - matching_chargeable_bytes(&output, &matching_source);
    let support_allowance = allowance + estimate_tokens(output_exempt_bytes as u64);
    expand_reserved_callers(
        &mut output,
        &mut source_rows,
        caller_expansions,
        allowance,
        output_exempt_bytes,
        syntax,
    );
    omitted_relationship_evidence += offer_focused_caller_operations(
        &mut output, &mut source_rows, &mut receipt,
        &pending_lanes.iter().map(|(matched, bundle, _)| (*matched, *bundle)).collect::<Vec<_>>(),
        progress, &result.scope, support_allowance, syntax,
    );

    receipt.finish(&source_rows, progress);
    let protected_rows_len = source_rows.len();
    let mut tail_omitted = definitions.iter().skip(fuzzy::COMPACT_CANDIDATE_LIMIT)
        .filter(|matched| !targets.iter().any(|target| std::ptr::eq(**matched, *target))).count();
    for matched in definitions.iter().take(fuzzy::COMPACT_CANDIDATE_LIMIT).filter(|matched| {
        !targets.iter().any(|target| std::ptr::eq(**matched, *target))
    }) {
        let (display, clipped) = ranked_line_text(&matched.text);
        let already_shown = source_rows.iter().any(|row| {
            row.path == matched.path && row.line == matched.line && row.text == matched.text
        });
        let mut include_source = !clipped && !already_shown;
        let row = if let Some(declaration) = &matched.declaration {
            let content = result.sources.read_text(&matched.path).ok()?;
            // Do not repeat an owner's already displayed declaration inventory
            // as a second index. Keep independent identities and partially
            // displayed signatures; sharing a physical line is not ownership.
            let owner_shown = targets.iter().any(|target| {
                target.path == matched.path
                    && target.declaration.as_ref().is_some_and(|owner| {
                        declaration.region().parent.as_ref() == Some(&owner.region().id)
                    })
            });
            if owner_shown {
                let (start, end) =
                    declarations::lines_for(&content, &declaration.region().signature);
                let lines = content.lines().collect::<Vec<_>>();
                if (start..=end).all(|line| {
                    lines.get(line.saturating_sub(1) as usize).is_some_and(|text| {
                        text.trim().is_empty()
                            || source_rows.iter().any(|row| {
                                row.path == matched.path && row.line == line && row.text == *text
                            })
                    })
                }) {
                    continue;
                }
            }
            let parents = declaration
                .ancestors()
                .into_iter()
                .map(declarations::label)
                .collect::<Vec<_>>();
            let hierarchy = if parents.is_empty() {
                String::new()
            } else {
                format!(" in {}", parents.join(" > "))
            };
            let within_card = targets.iter().any(|target| {
                target.path == matched.path
                    && target
                        .def_range
                        .is_some_and(|(start, end)| start <= matched.line && matched.line <= end)
            });
            // Nested tail declarations must not duplicate or bypass the rich
            // card's allowance. Independent tail entries keep their live preview.
            let preview = if already_shown || within_card {
                include_source = false;
                if already_shown {
                    " [source displayed above]".to_string()
                } else {
                    " [source not expanded at the card allowance]".to_string()
                }
            } else {
                format!(": {display}")
            };
            format!(
                "\n- {} — {}:{}{hierarchy}{preview}",
                declarations::label(declaration.region()),
                rel(&matched.path, &result.scope),
                declaration.position(&content)
            )
        } else {
            let range = matched.def_range.map_or_else(
                || matched.line.to_string(),
                |(start, end)| {
                    if start == end {
                        start.to_string()
                    } else {
                        format!("{start}..{end}")
                    }
                },
            );
            let preview = if already_shown {
                format!("{} [source displayed above]", result_name(matched))
            } else {
                display
            };
            format!(
                "\n- {} [{}]: {preview}",
                rel(&matched.path, &result.scope),
                range
            )
        };
        if estimate_tokens((matching_chargeable_bytes(&output, &matching_source) + row.len()) as u64) > allowance {
            tail_omitted += 1;
            continue;
        }
        if include_source {
            source_rows.push(RenderedSourceRow {
                path: matched.path.clone(),
                line: matched.line,
                text: matched.text.clone(),
            });
        }
        output.push_str(&row);
    }
    omitted_relationship_evidence += tail_omitted;
    if tail_omitted > 0 {
        let _ = write!(
            output,
            "\n… {tail_omitted} lower-ranked declaration(s) omitted at the 4,000-token page boundary"
        );
    }
    // Preserve lower-ranked declaration records before optional caller rationale.
    offer_caller_declaration_prefixes(&mut output, &mut source_rows, &mut receipt,
        &pending_lanes.iter().map(|(matched, bundle, _)| (*matched, *bundle)).collect::<Vec<_>>(),
        progress, protected_rows_len, &result.scope, support_allowance, syntax);
    while output.ends_with('\n') {
        output.pop();
    }
    let tokens = estimate_tokens(matching_chargeable_bytes(&output, &matching_source) as u64);
    output.push_str(&ranked_token_badge(tokens));

    let mut snapshot_paths = HashSet::new();
    let mut source_snapshots = Vec::new();
    for row in &source_rows {
        let Ok(canonical) = row.path.canonicalize() else { continue; };
        if !snapshot_paths.insert(canonical.clone()) {
            continue;
        }
        if let Some(text) = result.sources.retained_text(&canonical) {
            crate::source_proof::push_search_snapshot(&mut source_snapshots, &canonical, &text);
        }
    }
    Some(FormattedSearchResult {
        text: output,
        source_rows,
        matching_source,
        source_snapshots,
        omitted_relationship_evidence,
        receipt,
    })
}

pub(crate) fn format_search_result_with_lanes(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand: usize,
    budget: Option<u64>,
    lanes: &crate::search::lanes::LaneBundle,
) -> Result<FormattedSearchResult, TilthError> {
    if !lanes.prepared_cards.is_empty() {
        return format_fuzzy_result_typed(result, cache, None, Some(lanes)).ok_or_else(|| {
            TilthError::InvalidQuery {
                query: result.query.clone(),
                reason: "prepared multi-target rendering unavailable; no lexical fallback used"
                    .into(),
            }
        });
    }
    if expand > 0 {
        if let Some(card) = format_exact_ranked_card(result, cache, session, Some(lanes)) {
            return Ok(card);
        }
    }
    if lanes.prepared_kind.is_some() {
        return Err(TilthError::InvalidQuery {
            query: result.query.clone(),
            reason: "prepared callable rendering unavailable; no lexical fallback used".into(),
        });
    }
    format_search_result_typed(result, cache, session, bloom, expand, budget)
}

pub(crate) fn format_search_result_typed(
    result: &SearchResult,
    cache: &OutlineCache,
    session: Option<&Session>,
    bloom: &crate::index::bloom::BloomFilterCache,
    expand: usize,
    budget: Option<u64>,
) -> Result<FormattedSearchResult, TilthError> {
    if expand > 0 {
        if let Some(card) = format_exact_ranked_card(result, cache, session, None) {
            return Ok(card);
        }
    }
    let header = format::search_header(
        &result.query,
        &result.scope,
        result.matches.len(),
        result.definitions,
        result.usages,
    );
    let mut out = header;
    let mut expand_remaining = expand;
    let mut expanded_files = HashSet::new();
    let mut segments: Vec<(i64, usize, usize)> = Vec::new();
    let mut segment_rows: Vec<Vec<RenderedSourceRow>> = Vec::new();

    // File-level retrieval: when a file basename matches the query exactly,
    // prepend a compact outline so the agent gets file-level context first.
    if let Some(file_outline) = basename_file_outline(
        &result.query,
        &result.matches,
        &result.scope,
        &result.sources,
    ) {
        let _ = write!(out, "\n\n{file_outline}");
    }

    // Apply faceting when there are many matches (>5)
    if result.matches.len() > 5 {
        let faceted = facets::facet_matches(result.matches.clone(), &result.scope);
        let totals = &result.facet_totals;

        // Format each non-empty facet with section headers. After a truncated
        // facet's entries, emit a per-facet hidden-count line (`write_hidden_tail`)
        // so the reader sees which facet got cut. The global tail used to live
        // at the end of `format_search_result`; on the facet path we suppress
        // it to avoid double-counting hidden matches across two surfaces.
        if !faceted.definitions.is_empty() {
            let _ = write!(
                out,
                "\n\n## Definitions ({})",
                count_label(faceted.definitions.len(), totals.definitions)
            );
            format_matches(
                &faceted.definitions,
                &result.scope,
                cache,
                session,
                bloom,
                &result.sources,
                &mut expand_remaining,
                &mut expanded_files,
                &mut out,
                &mut segments,
                &mut segment_rows,
            );
            write_hidden_tail(
                &mut out,
                faceted.definitions.len(),
                totals.definitions,
                "definitions",
            );
        }

        if !faceted.implementations.is_empty() {
            let _ = write!(
                out,
                "\n\n## Implementations ({})",
                count_label(faceted.implementations.len(), totals.implementations)
            );
            format_matches(
                &faceted.implementations,
                &result.scope,
                cache,
                session,
                bloom,
                &result.sources,
                &mut expand_remaining,
                &mut expanded_files,
                &mut out,
                &mut segments,
                &mut segment_rows,
            );
            write_hidden_tail(
                &mut out,
                faceted.implementations.len(),
                totals.implementations,
                "implementations",
            );
        }

        if !faceted.tests.is_empty() {
            let _ = write!(
                out,
                "\n\n## Tests ({})",
                count_label(faceted.tests.len(), totals.tests)
            );
            // Compact test format — one line per match, no expand budget consumed
            for m in &faceted.tests {
                let _ = write!(
                    out,
                    "\n  {}:{} — {}",
                    rel(&m.path, &result.scope),
                    m.line,
                    m.text.trim()
                );
            }
            write_hidden_tail(&mut out, faceted.tests.len(), totals.tests, "tests");
        }

        if !faceted.usages_local.is_empty() {
            let _ = write!(
                out,
                "\n\n## Usages — same package ({})",
                count_label(faceted.usages_local.len(), totals.usages_local)
            );
            format_matches(
                &faceted.usages_local,
                &result.scope,
                cache,
                session,
                bloom,
                &result.sources,
                &mut expand_remaining,
                &mut expanded_files,
                &mut out,
                &mut segments,
                &mut segment_rows,
            );
            write_hidden_tail(
                &mut out,
                faceted.usages_local.len(),
                totals.usages_local,
                "usages",
            );
        }

        if !faceted.usages_cross.is_empty() {
            let _ = write!(
                out,
                "\n\n## Usages — other ({})",
                count_label(faceted.usages_cross.len(), totals.usages_cross)
            );
            format_matches(
                &faceted.usages_cross,
                &result.scope,
                cache,
                session,
                bloom,
                &result.sources,
                &mut expand_remaining,
                &mut expanded_files,
                &mut out,
                &mut segments,
                &mut segment_rows,
            );
            write_hidden_tail(
                &mut out,
                faceted.usages_cross.len(),
                totals.usages_cross,
                "usages",
            );
        }
    } else {
        // Linear display for ≤5 matches
        format_matches(
            &result.matches,
            &result.scope,
            cache,
            session,
            bloom,
            &result.sources,
            &mut expand_remaining,
            &mut expanded_files,
            &mut out,
            &mut segments,
            &mut segment_rows,
        );

        // Global hidden-tail only on the linear path. The faceted path emits
        // a per-facet line for each truncated facet above; printing both
        // would double-count the same hidden matches.
        if result.total_found > result.matches.len() {
            let omitted = result.total_found - result.matches.len();
            let _ = write!(
                out,
                "\n\n... and {omitted} more matches. Narrow with scope."
            );
        }
    }

    // Apply value-based budget allocation before appending the token footer.
    // Under-budget: byte-identical. Over-budget: drops lowest-value match blocks.
    // budget.unwrap_or(DEFAULT_BUDGET) keeps the no-budget path byte-identical
    // to before this fix — DEFAULT_BUDGET remains the default, it is simply no
    // longer a hardcode that shadows a real caller-supplied budget.
    let budget_tokens = crate::budget::clamp(budget.unwrap_or(crate::budget::DEFAULT_BUDGET));
    let (fitted, kept) =
        crate::search::alloc::fit_to_budget_with_selection(&out, &segments, budget_tokens);
    out = fitted;
    let source_rows: Vec<RenderedSourceRow> = segment_rows
        .into_iter()
        .zip(kept)
        .filter(|(_, keep)| *keep)
        .flat_map(|(rows, _)| rows)
        .collect();
    let mut snapshot_paths = HashSet::new();
    let mut source_snapshots = Vec::new();
    for row in &source_rows {
        let Ok(canonical) = row.path.canonicalize() else { continue; };
        if !snapshot_paths.insert(canonical.clone()) {
            continue;
        }
        if let Some(text) = result.sources.retained_text(&canonical) {
            crate::source_proof::push_search_snapshot(&mut source_snapshots, &canonical, &text);
        }
    }

    let tokens = estimate_tokens(out.len() as u64);
    let token_str = format_token_count(tokens);
    let _ = write!(out, "\n\n({token_str} tokens)");

    Ok(FormattedSearchResult {
        text: out,
        source_rows,
        matching_source: Vec::new(),
        source_snapshots,
        omitted_relationship_evidence: 0,
        receipt: continuation::Progress::default(),
    })
}

/// Inline the actual code for a match while carrying the exact displayed source rows.
/// The raw content is returned so the caller can reuse it (e.g. for related-file hints)
/// without a redundant file read.
///
/// For definitions: use tree-sitter node range (`def_range`).
/// For usages: ±10 lines around the match.
fn expand_match(m: &Match, scope: &Path, sources: &OperationSources) -> Option<ExpandedMatch> {
    let content = sources.read_text(&m.path).ok()?;
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len() as u32;

    let (mut start, end) = if estimate_tokens(content.len() as u64) < EXPAND_FULL_FILE_THRESHOLD {
        (1, total)
    } else {
        let (s, e) = m
            .def_range
            .unwrap_or((m.line.saturating_sub(10), m.line.saturating_add(10)));
        (s.max(1), e.min(total))
    };

    // Skip leading import blocks in expanded definitions near top of file
    if m.is_definition && start <= 5 {
        let mut first_non_import = start;
        for i in start..=end {
            let idx = (i - 1) as usize;
            if idx >= lines.len() {
                break;
            }
            let trimmed = lines[idx].trim();
            let is_import = trimmed.starts_with("use ")
                || trimmed.starts_with("import ")
                || trimmed.starts_with("from ")
                || trimmed.starts_with("#include")
                || trimmed.starts_with("require(")
                || trimmed.starts_with("require ")
                || (trimmed.starts_with("const ") && trimmed.contains("= require("));

            if !is_import && !trimmed.is_empty() {
                first_non_import = i;
                break;
            }
        }
        // Guard: only skip if we found at least one non-import line
        if first_non_import > start && first_non_import <= end {
            start = first_non_import;
        }
    }

    let mut out = String::new();
    let mut source_rows = Vec::new();
    let _ = write!(out, "\n```{}:{}..{}", rel(&m.path, scope), start, end);

    // Track consecutive blank lines for collapsing
    let mut prev_blank = false;
    for i in start..=end {
        let idx = (i - 1) as usize;
        if idx < lines.len() {
            let line = lines[idx];
            let is_blank = line.trim().is_empty();

            // Skip consecutive blank lines (keep first, drop rest)
            if is_blank && prev_blank {
                continue;
            }

            let _ = write!(out, "\n{i:>4} | {line}");
            source_rows.push(RenderedSourceRow {
                path: m.path.clone(),
                line: i,
                text: line.to_string(),
            });
            prev_blank = is_blank;
        }
    }
    out.push_str("\n```");
    Some(ExpandedMatch {
        code: out,
        content: (*content).clone(),
        source_rows,
    })
}

/// Filter formatted code lines using a set of line numbers to skip.
/// Input is the fenced code block from `expand_match` (opening/closing fence lines
/// plus numbered content lines). Inserts gap markers for runs of >3 skipped lines.
fn filter_code_lines(code: &str, skip_lines: &HashSet<u32>) -> String {
    let mut kept: Vec<String> = Vec::new();
    let mut consecutive_skipped: u32 = 0;

    for segment in code.split('\n') {
        // Fence lines and the leading empty segment pass through unchanged
        if segment.starts_with("```") || segment.is_empty() {
            flush_gap_marker(&mut kept, &mut consecutive_skipped);
            kept.push(segment.to_owned());
            continue;
        }

        // Extract line number from formatted line: "  42 | content"
        let line_num = segment
            .find('|')
            .and_then(|pos| segment[..pos].trim().parse::<u32>().ok());

        if let Some(num) = line_num {
            if skip_lines.contains(&num) {
                consecutive_skipped += 1;
                continue;
            }
        }

        flush_gap_marker(&mut kept, &mut consecutive_skipped);
        kept.push(segment.to_owned());
    }

    kept.join("\n")
}

/// If >3 lines were skipped consecutively, push a gap marker and reset counter.
fn flush_gap_marker(kept: &mut Vec<String>, consecutive_skipped: &mut u32) {
    if *consecutive_skipped > 3 {
        kept.push(format!(
            "       ... ({} lines omitted)",
            *consecutive_skipped
        ));
    }
    *consecutive_skipped = 0;
}

// Decorations must use the collection's bytes, not a shared path/mtime cache.
// Parsing here also avoids seeding a live-read cache with an older capture.
fn enclosing_definition_with_sources(
    path: &Path,
    match_line: u32,
    sources: &OperationSources,
) -> Result<Option<scope::EnclosingScope>, scope::MixedScopes> {
    let FileType::Code(lang) = crate::lang::detect_file_type(path) else { return Ok(None); };
    let Ok(content) = sources.read_text(path) else { return Ok(None); };
    if content.len() > 500_000 { return Ok(None); }
    let Some(language) = crate::lang::outline::outline_language(lang) else { return Ok(None); };
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&language).is_err() { return Ok(None); }
    let Some(tree) = parser.parse(content.as_str(), None) else { return Ok(None); };
    scope::enclosing_definition_in_source(&crate::cache::ParsedFile { content, tree, lang }, match_line)
}

/// Outline decoration from the operation's admitted source image.
fn get_outline_str(path: &Path, sources: &OperationSources) -> Option<std::sync::Arc<str>> {
    let file_type = crate::lang::detect_file_type(path);
    if !matches!(file_type, FileType::Code(_)) {
        return None;
    }
    let content = sources.read_text(path).ok()?;
    if content.len() > 500_000 {
        return None;
    }
    Some(read::outline::generate(path, file_type, &content, content.as_bytes(), false).into())
}

/// Find the outline entry index that encloses the given line.
fn find_enclosing_outline_idx(
    path: &std::path::Path,
    match_line: u32,
    sources: &OperationSources,
) -> Option<usize> {
    // Mixed usages must not collapse into one legacy outline group: that path
    // otherwise suppresses their literal rows along with the rejected owner.
    if matches!(crate::lang::detect_file_type(path), FileType::Code(lang) if declarations::supports(lang))
        && enclosing_definition_with_sources(path, match_line, sources).is_err()
    {
        return None;
    }
    let outline_str = get_outline_str(path, sources)?;
    let outline_lines: Vec<&str> = outline_str.lines().collect();
    outline_lines.iter().position(|line| {
        extract_line_range(line).is_some_and(|(s, e)| match_line >= s && match_line <= e)
    })
}

/// Build outline context around a match — ±2 entries around the enclosing one.
fn outline_context_for_match(
    path: &std::path::Path,
    match_line: u32,
    sources: &OperationSources,
) -> Option<String> {
    if matches!(crate::lang::detect_file_type(path), FileType::Code(lang) if declarations::supports(lang))
        && enclosing_definition_with_sources(path, match_line, sources).is_err()
    {
        return None;
    }
    let outline_str = get_outline_str(path, sources)?;
    let outline_lines: Vec<&str> = outline_str.lines().collect();
    if outline_lines.is_empty() {
        return None;
    }

    let match_idx = outline_lines.iter().position(|line| {
        extract_line_range(line).is_some_and(|(s, e)| match_line >= s && match_line <= e)
    })?;

    let start = match_idx.saturating_sub(2);
    let end = (match_idx + 3).min(outline_lines.len());

    let mut context = String::new();
    for (i, line) in outline_lines.iter().enumerate().take(end).skip(start) {
        if i == match_idx {
            let _ = write!(context, "\n-> {line}");
        } else {
            let _ = write!(context, "\n  {line}");
        }
    }
    Some(context)
}

/// Annotate a usage match with its enclosing scope: `"function foo"` /
/// `"class Bar"` for code (via tree-sitter), `"§Heading"` for markdown
/// (via line walk). Returns `None` for top-level matches and unsupported
/// file types — the formatter renders those without an `in …` suffix.
fn enclosing_scope_label(
    path: &std::path::Path,
    match_line: u32,
    sources: &OperationSources,
) -> Option<String> {
    match crate::lang::detect_file_type(path) {
        FileType::Code(_) => match enclosing_definition_with_sources(path, match_line, sources) {
            Ok(Some(s)) => Some(format!("{} {}", s.kind, s.name)),
            Err(_) => Some(scope::MIXED_SCOPES.into()),
            Ok(None) => None,
        },
        FileType::Markdown => markdown_enclosing_scope(path, match_line, sources),
        _ => None,
    }
}

/// Find the deepest ATX-heading section that encloses `match_line`. Returns
/// the heading text prefixed with `§`. A `# foo` line inside a fenced or
/// indented code block is NOT a heading — the tree-sitter-md block grammar
/// owns that distinction, so we don't need our own fence pre-pass.
fn markdown_enclosing_scope(path: &Path, match_line: u32, sources: &OperationSources) -> Option<String> {
    if match_line == 0 {
        return None;
    }
    let content = sources.read_text(path).ok()?;
    let tree = crate::lang::outline::parse_markdown(&content)?;
    let lines: Vec<&str> = content.lines().collect();
    let mut best: Option<(tree_sitter::Node, u32)> = None;
    walk_md_for_enclosing(tree.root_node(), match_line, &mut best);
    let (heading, _) = best?;
    let text = crate::lang::outline::heading_text(heading, &lines);
    if text.is_empty() {
        return None;
    }
    let display: String = if text.chars().count() > 60 {
        let mut s: String = text.chars().take(57).collect();
        s.push_str("...");
        s
    } else {
        text
    };
    Some(format!("§{display}"))
}

fn walk_md_for_enclosing<'a>(
    node: tree_sitter::Node<'a>,
    match_line: u32,
    best: &mut Option<(tree_sitter::Node<'a>, u32)>,
) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() != "section" {
            continue;
        }
        let start = (child.start_position().row + 1) as u32;
        let end_excl = child.end_position();
        let end = if end_excl.column == 0 {
            end_excl.row as u32
        } else {
            (end_excl.row + 1) as u32
        };
        if match_line < start || match_line > end {
            continue;
        }
        // Section contains match_line. Record its heading if it has one,
        // then recurse to find a deeper section.
        let mut sec_cursor = child.walk();
        if let Some(heading) = child
            .children(&mut sec_cursor)
            .find(|c| c.kind() == "atx_heading")
        {
            // Update best to the *deepest* (largest start_line) match.
            match best {
                Some((_, prev_start)) if *prev_start >= start => {}
                _ => *best = Some((heading, start)),
            }
        }
        walk_md_for_enclosing(child, match_line, best);
    }
}

/// Extract (`start_line`, `end_line`) from an outline entry like "[20..115]" or "[16]".
fn extract_line_range(line: &str) -> Option<(u32, u32)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') {
        return None;
    }
    let end = trimmed.find(']')?;
    let range_str = &trimmed[1..end];
    if let Some((a, b)) = range_str.split_once("..").or_else(|| range_str.split_once('-')) {
        let start: u32 = a.trim().parse().ok()?;
        // Handle import ranges like "[1..]"
        let end: u32 = if b.trim().is_empty() {
            start
        } else {
            b.trim().parse().ok()?
        };
        Some((start, end))
    } else {
        let n: u32 = range_str.trim().parse().ok()?;
        Some((n, n))
    }
}

/// Format glob search results (file list with previews).
pub(crate) fn format_glob_result(
    result: &glob::GlobResult,
    scope: &Path,
) -> Result<String, TilthError> {
    let header = format!(
        "# Glob: \"{}\" in {} — {} files",
        result.pattern,
        scope.display(),
        result.files.len()
    );

    let mut out = header;
    for file in &result.files {
        let _ = write!(out, "\n  {}", rel(&file.path, scope));
        if let Some(ref preview) = file.preview {
            let _ = write!(out, "  ({preview})");
        }
    }

    if result.total_found > result.files.len() {
        let omitted = result.total_found - result.files.len();
        let _ = write!(out, "\n\n... and {omitted} more files. Narrow with scope.");
    }

    if result.files.is_empty() && !result.available_extensions.is_empty() {
        let _ = write!(
            out,
            "\n\nNo matches. Available extensions in scope: {}",
            result.available_extensions.join(", ")
        );
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::Mutex;

    /// Collect all file paths from a walker into a sorted Vec.
    fn walk_paths(scope: &Path, glob: Option<&str>) -> Vec<PathBuf> {
        let w = walker(scope, glob).expect("walker failed");
        let paths: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
        w.run(|| {
            let paths = &paths;
            Box::new(move |entry| {
                if let Ok(e) = entry {
                    if e.file_type().is_some_and(|ft| ft.is_file()) {
                        paths.lock().unwrap().push(e.into_path());
                    }
                }
                ignore::WalkState::Continue
            })
        });
        let mut v = paths.into_inner().unwrap();
        v.sort();
        v
    }

    fn extensions(paths: &[PathBuf]) -> HashSet<String> {
        paths
            .iter()
            .filter_map(|p| p.extension())
            .map(|e| e.to_string_lossy().to_string())
            .collect()
    }

    // ── walker unit tests ──

    #[test]
    fn walker_none_returns_all_file_types() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let all = walk_paths(&scope, None);
        let exts = extensions(&all);
        assert!(exts.contains("rs"), "expected .rs files, got {exts:?}");
        assert!(!all.is_empty());
    }

    #[test]
    fn walker_whitelist_filters_to_matching_extension() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let filtered = walk_paths(&scope, Some("*.rs"));
        assert!(!filtered.is_empty(), "whitelist should find .rs files");
        for p in &filtered {
            assert_eq!(
                p.extension().and_then(|e| e.to_str()),
                Some("rs"),
                "non-.rs file leaked through whitelist: {}",
                p.display()
            );
        }
    }

    #[test]
    fn walker_negation_excludes_matching_extension() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let without_rs = walk_paths(&scope, Some("!*.rs"));
        for p in &without_rs {
            assert_ne!(
                p.extension().and_then(|e| e.to_str()),
                Some("rs"),
                ".rs file leaked through negation: {}",
                p.display()
            );
        }
    }

    #[test]
    fn walker_empty_string_equals_none() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let all = walk_paths(&scope, None);
        let empty = walk_paths(&scope, Some(""));
        assert_eq!(all.len(), empty.len(), "empty glob should behave like None");
    }

    #[test]
    fn walker_invalid_glob_returns_error() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let result = walker(&scope, Some("[unclosed"));
        match result {
            Err(TilthError::InvalidQuery { query, reason }) => {
                assert_eq!(query, "[unclosed");
                assert!(
                    reason.contains("invalid glob"),
                    "reason should mention 'invalid glob': {reason}"
                );
            }
            Err(other) => panic!("expected InvalidQuery, got {other}"),
            Ok(_) => panic!("expected Err for invalid glob, got Ok"),
        }
    }

    #[test]
    fn walker_brace_expansion_matches_multiple_extensions() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR"));
        let filtered = walk_paths(scope, Some("*.{rs,toml}"));
        let exts = extensions(&filtered);
        assert!(
            exts.contains("rs"),
            "brace expansion should include .rs: {exts:?}"
        );
        assert!(
            exts.contains("toml"),
            "brace expansion should include .toml: {exts:?}"
        );
        for ext in &exts {
            assert!(
                ext == "rs" || ext == "toml",
                "unexpected extension leaked: {ext}"
            );
        }
    }

    #[test]
    fn walker_whitelist_fewer_than_unfiltered() {
        // Use project root (not src/) — project root has .toml, .md, .lock etc.
        // alongside .rs files, so *.rs is guaranteed to be a strict subset.
        let scope = Path::new(env!("CARGO_MANIFEST_DIR"));
        let all = walk_paths(scope, None);
        let rs_only = walk_paths(scope, Some("*.rs"));
        assert!(
            rs_only.len() < all.len(),
            "whitelist ({}) should find fewer files than unfiltered ({})",
            rs_only.len(),
            all.len()
        );
    }

    #[test]
    fn walker_path_pattern_restricts_directory() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR"));
        let filtered = walk_paths(scope, Some("src/**/*.rs"));
        assert!(!filtered.is_empty(), "path pattern should find files");
        let src_dir = scope.join("src");
        for p in &filtered {
            assert!(
                p.starts_with(&src_dir),
                "file outside src/ leaked: {}",
                p.display()
            );
        }
    }

    // ── end-to-end through search functions ──

    #[test]
    fn content_search_glob_restricts_results() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let all =
            content::search("TilthError", &scope, false, None, None, false).expect("search failed");
        let rs_only = content::search("TilthError", &scope, false, None, Some("*.rs"), false)
            .expect("search with glob failed");
        let toml_only = content::search("TilthError", &scope, false, None, Some("*.toml"), false)
            .expect("search with toml glob failed");

        assert!(all.total_found > 0, "unfiltered should find TilthError");
        assert!(rs_only.total_found > 0, "*.rs should find TilthError");
        assert_eq!(
            toml_only.total_found, 0,
            "*.toml should not find TilthError in Rust source"
        );
        for m in &rs_only.matches {
            assert_eq!(
                m.path.extension().and_then(|e| e.to_str()),
                Some("rs"),
                "non-.rs match leaked: {}",
                m.path.display()
            );
        }
    }

    #[test]
    fn symbol_search_glob_restricts_results() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let rs_result = symbol::search("walker", &scope, None, Some("*.rs"), false)
            .expect("symbol search failed");
        let toml_result = symbol::search("walker", &scope, None, Some("*.toml"), false)
            .expect("symbol search with toml failed");

        assert!(rs_result.total_found > 0, "*.rs should find 'walker'");
        assert_eq!(
            toml_result.total_found, 0,
            "*.toml should not find 'walker'"
        );
        for m in &rs_result.matches {
            assert_eq!(
                m.path.extension().and_then(|e| e.to_str()),
                Some("rs"),
                "non-.rs match in symbol search: {}",
                m.path.display()
            );
        }
    }

    #[test]
    fn callers_search_glob_restricts_results() {
        let scope = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let single: std::collections::HashSet<String> =
            std::iter::once("walker".to_string()).collect();
        let rs_callers = callers::find_callers_batch(
            &single,
            &scope,
            &bloom,
            Some("*.rs"),
            callers::BATCH_EARLY_QUIT,
        )
        .expect("callers failed");
        let toml_callers = callers::find_callers_batch(
            &single,
            &scope,
            &bloom,
            Some("*.toml"),
            callers::BATCH_EARLY_QUIT,
        )
        .expect("callers toml failed");

        assert!(
            !rs_callers.is_empty(),
            "*.rs should find callers of 'walker'"
        );
        assert!(
            toml_callers.is_empty(),
            "*.toml should not find callers of 'walker'"
        );
        for (_, c) in &rs_callers {
            assert_eq!(
                c.path.extension().and_then(|e| e.to_str()),
                Some("rs"),
                "non-.rs caller leaked: {}",
                c.path.display()
            );
        }
    }

    #[test]
    fn walker_follows_symlinked_file() {
        let tmp = tempfile::tempdir().unwrap();
        let real_dir = tmp.path().join("real");
        std::fs::create_dir(&real_dir).unwrap();
        std::fs::write(real_dir.join("hello.rs"), "fn main() {}").unwrap();

        let link_dir = tmp.path().join("linked");
        std::fs::create_dir(&link_dir).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(real_dir.join("hello.rs"), link_dir.join("hello.rs")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(real_dir.join("hello.rs"), link_dir.join("hello.rs"))
            .unwrap();

        let paths = walk_paths(tmp.path(), None);
        let names: Vec<&str> = paths
            .iter()
            .filter_map(|p| p.file_name()?.to_str())
            .collect();
        // Should find hello.rs twice: once in real/, once via the symlink in linked/
        assert_eq!(
            names.iter().filter(|n| **n == "hello.rs").count(),
            2,
            "expected hello.rs from both real and symlinked dirs, got: {names:?}"
        );
    }

    #[test]
    fn walker_follows_symlinked_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let real_dir = tmp.path().join("real_pkg");
        std::fs::create_dir(&real_dir).unwrap();
        std::fs::write(real_dir.join("lib.rs"), "pub fn add() {}").unwrap();
        std::fs::write(real_dir.join("util.rs"), "pub fn helper() {}").unwrap();

        // Symlink the entire directory
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_dir, tmp.path().join("deps_link")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&real_dir, tmp.path().join("deps_link")).unwrap();

        let paths = walk_paths(tmp.path(), None);
        let link_files: Vec<_> = paths
            .iter()
            .filter(|p| p.starts_with(tmp.path().join("deps_link")))
            .collect();
        assert_eq!(
            link_files.len(),
            2,
            "expected 2 files via symlinked directory, got: {link_files:?}"
        );
    }

    #[test]
    fn walker_survives_symlink_cycle() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("real.rs"), "fn main() {}").unwrap();

        // Create a symlink cycle: loop -> .
        #[cfg(unix)]
        std::os::unix::fs::symlink(tmp.path(), tmp.path().join("loop")).unwrap();

        // Should complete without hanging — ignore crate detects the cycle via inode tracking
        let paths = walk_paths(tmp.path(), None);
        let names: Vec<&str> = paths
            .iter()
            .filter_map(|p| p.file_name()?.to_str())
            .collect();
        assert!(
            names.contains(&"real.rs"),
            "should find real.rs despite cycle: {names:?}"
        );
    }

    #[test]
    fn content_search_finds_symbol_through_symlink() {
        let tmp = tempfile::tempdir().unwrap();
        let real_dir = tmp.path().join("real");
        std::fs::create_dir(&real_dir).unwrap();
        std::fs::write(
            real_dir.join("api.rs"),
            "pub fn unique_symlink_test_symbol() {}",
        )
        .unwrap();

        // Symlink the directory into the search scope
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_dir, tmp.path().join("linked")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&real_dir, tmp.path().join("linked")).unwrap();

        let result = content::search(
            "unique_symlink_test_symbol",
            tmp.path(),
            false,
            None,
            None,
            false,
        )
        .unwrap();
        // Should find the symbol in both real/api.rs and linked/api.rs
        assert!(
            result.total_found >= 2,
            "expected symbol found via both real and symlinked paths, got {}",
            result.total_found
        );
    }

    // ── enclosing_scope_label / markdown tests ──

    #[test]
    fn scope_label_code_combines_kind_and_name() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.ts");
        std::fs::write(&p, "class Foo {\n  bar() {\n    const x = 1;\n  }\n}\n").unwrap();
        let label = enclosing_scope_label(&p, 3, &OperationSources::default()).unwrap();
        assert_eq!(label, "function Foo.bar");
    }

    #[test]
    fn scope_label_markdown_returns_section() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        std::fs::write(
            &p,
            "# Top\n\n## Cost Accounting\n\nsome text\n\nmore text\n",
        )
        .unwrap();
        let label = enclosing_scope_label(&p, 7, &OperationSources::default()).unwrap();
        assert_eq!(label, "§Cost Accounting");
    }

    #[test]
    fn markdown_scope_truncates_long_headings() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        let long = "x".repeat(80);
        std::fs::write(&p, format!("## {long}\n\nbody\n")).unwrap();
        let label = markdown_enclosing_scope(&p, 3, &OperationSources::default()).unwrap();
        // 60-char window means 57 chars + "..." (display starts after the "§").
        assert!(label.starts_with("§"));
        assert!(label.ends_with("..."));
        assert_eq!(label.chars().count(), 1 + 57 + 3);
    }

    #[test]
    fn markdown_scope_returns_none_before_first_heading() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        std::fs::write(&p, "preamble line one\npreamble line two\n").unwrap();
        assert!(markdown_enclosing_scope(&p, 2, &OperationSources::default()).is_none());
    }

    /// `#`-prefixed lines inside fenced code blocks are NOT headings, so they
    /// must not become the enclosing scope label of usages on adjacent lines.
    /// Pre-fix this returned `§...` derived from a Python comment inside the
    /// fence; post-fix the AST owns the distinction.
    #[test]
    fn markdown_scope_skips_hashes_inside_fenced_code() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        std::fs::write(
            &p,
            "## Outer\n\nbefore fence\n\n```python\n# fake heading\nx = 1\n```\n\nafter fence\n",
        )
        .unwrap();
        // Line 7 (`x = 1`) is inside the fence; the only real heading is `## Outer`.
        let label = markdown_enclosing_scope(&p, 7, &OperationSources::default()).unwrap();
        assert_eq!(label, "§Outer");
    }

    /// `CommonMark` §4.6.1 caps ATX headings at 6 leading `#`s. 7+ hashes is
    /// raw text, not a heading, and must not surface as the enclosing scope.
    /// Pre-AST migration the regex matched `#######` and produced a bogus
    /// `§# Fake Heading 7` label.
    #[test]
    fn markdown_scope_rejects_seven_hash_atx_heading() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        std::fs::write(
            &p,
            "## Real Heading\n\nbody line\n\n####### Fake Heading 7\n\ntrailing line\n",
        )
        .unwrap();
        // Line 5 is the 7-hash line; line 7 is the line after.
        // Both should resolve to the only real heading, "Real Heading".
        assert_eq!(
            markdown_enclosing_scope(&p, 5, &OperationSources::default()),
            Some("§Real Heading".to_string())
        );
        assert_eq!(
            markdown_enclosing_scope(&p, 7, &OperationSources::default()),
            Some("§Real Heading".to_string())
        );
    }

    /// `CommonMark` §4.6.1 requires whitespace after the leading `#`s. `##NoSpace`
    /// is paragraph text, not a heading. Pre-AST migration the regex accepted
    /// it and produced `§NoSpace`.
    #[test]
    fn markdown_scope_rejects_no_space_atx_heading() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.md");
        std::fs::write(&p, "## Real Heading\n\n##NoSpace\n\ntrailing line\n").unwrap();
        // Line 3 is the no-space candidate; both line 3 and line 5 must
        // resolve to the only real heading.
        assert_eq!(
            markdown_enclosing_scope(&p, 3, &OperationSources::default()),
            Some("§Real Heading".to_string())
        );
        assert_eq!(
            markdown_enclosing_scope(&p, 5, &OperationSources::default()),
            Some("§Real Heading".to_string())
        );
    }

    #[test]
    fn format_single_match_renders_usage_scope_suffix() {
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.ts");
        std::fs::write(&p, "class Foo {\n  bar() {\n    const x = 1;\n  }\n}\n").unwrap();

        let m = Match {
            path: p.clone(),
            line: 3,
            text: "    const x = 1;".to_string(),
            is_definition: false,
            exact: false,
            file_lines: 5,
            mtime: SystemTime::now(),
            def_range: None,
            def_name: None,
            def_weight: 0,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let mut expand_remaining = 0usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        assert!(
            out.contains("[usage in function Foo.bar]"),
            "expected scope suffix in output, got: {out}"
        );
    }

    #[test]
    fn format_single_match_does_not_duplicate_expanded_line() {
        use crate::types::Match;

        // Small file (<50 lines) with no doc comment above the definition —
        // the outline-context preview at line 627 prints `m.text` verbatim,
        // and expand_match's whole-file expansion (small files expand fully,
        // see EXPAND_FULL_FILE_THRESHOLD) includes that same source line
        // again in the fence right below it.
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("small.rs");
        let src = "pub struct Thing;\n\nimpl Thing {\n    pub fn exit_code(&self) -> i32 {\n        0\n    }\n}\n";
        std::fs::write(&p, src).unwrap();

        let m = Match {
            path: p.clone(),
            line: 4,
            text: "    pub fn exit_code(&self) -> i32 {".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 7,
            mtime: SystemTime::now(),
            def_range: Some((4, 6)),
            def_name: Some("exit_code".to_string()),
            def_weight: 100,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let mut expand_remaining = 1usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        let needle = "pub fn exit_code(&self) -> i32 {";
        let occurrences = out.matches(needle).count();
        assert_eq!(
            occurrences, 1,
            "expanded line must appear exactly once, got {occurrences} in: {out}"
        );
    }

    #[test]
    fn boost_query_routes_impl_target_into_truncation() {
        use crate::types::Match;

        let base = Match {
            path: PathBuf::from("x.rs"),
            line: 1,
            text: String::new(),
            is_definition: true,
            exact: true,
            file_lines: 200,
            mtime: SystemTime::now(),
            def_range: Some((1, 200)),
            def_name: None,
            def_weight: 0,
            source_association: None,
            declaration: None,
            impl_target: None,
        };

        // Plain definition: the searched token is the symbol name in def_name.
        let plain = Match {
            def_name: Some("handle_request".to_string()),
            ..base.clone()
        };
        assert_eq!(boost_query(&plain), Some("handle_request"));

        // impl match: def_name is the rendered label ("impl Iterator for Counter")
        // which never appears in the body — the searched trait lives in
        // impl_target. Regression guard for the dead-boost bug where def_name was
        // passed and the boost matched nothing.
        let impl_match = Match {
            def_name: Some("impl Iterator for Counter".to_string()),
            impl_target: Some("Iterator".to_string()),
            ..base.clone()
        };
        assert_eq!(boost_query(&impl_match), Some("Iterator"));

        // No names: no boost.
        assert_eq!(boost_query(&base), None);
    }

    #[test]
    fn write_hidden_tail_emits_only_when_truncated() {
        let mut out = String::new();
        write_hidden_tail(&mut out, 3, 3, "definitions");
        assert!(out.is_empty(), "no truncation → no tail line, got {out:?}");

        let mut out = String::new();
        write_hidden_tail(&mut out, 10, 14, "definitions");
        assert_eq!(out, "\n\n... and 4 more definitions. Narrow with scope.");

        let mut out = String::new();
        write_hidden_tail(&mut out, 3, 27, "usages");
        assert_eq!(out, "\n\n... and 24 more usages. Narrow with scope.");
    }

    #[test]
    fn count_label_renders_displayed_over_total_only_when_truncated() {
        // No truncation — bare count.
        assert_eq!(count_label(3, 3), "3");
        // Defensive: shown > total (shouldn't happen in practice) — bare count.
        assert_eq!(count_label(4, 3), "4");
        // Truncated — displayed/total form.
        assert_eq!(count_label(10, 14), "10/14");
        // Zero / zero — still bare (no header is emitted at zero anyway).
        assert_eq!(count_label(0, 0), "0");
    }

    #[test]
    fn format_single_match_inlines_markdown_section_body() {
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("notes.md");
        std::fs::write(
            &p,
            "# Top\n\n## Session 50\n\nFirst paragraph.\n\nSecond line.\n\n## Other\n\nUnrelated.\n",
        )
        .unwrap();

        // Mimic the `Match` `find_defs_markdown_buf` would produce for a
        // markdown-heading def: weight 30, def_range covers the section span.
        let m = Match {
            path: p.clone(),
            line: 3, // `## Session 50`
            text: "## Session 50".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 10,
            mtime: SystemTime::now(),
            def_range: Some((3, 7)), // heading line .. section_end (1-indexed inclusive)
            def_name: Some("Session 50".to_string()),
            def_weight: 30,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let mut expand_remaining = 0usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        assert!(
            out.contains("First paragraph."),
            "section body must be inlined, got: {out:?}"
        );
        assert!(
            out.contains("Second line."),
            "section body must include later body lines, got: {out:?}"
        );
        assert!(
            !out.contains("Unrelated."),
            "must stop at section_end, got: {out:?}"
        );
    }

    #[test]
    fn format_single_match_caps_long_markdown_section() {
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("long.md");
        // Heading on line 1, then 60 body lines.
        let mut content = String::from("## Big Section\n");
        for i in 0..60 {
            let _ = writeln!(content, "body line {i}");
        }
        std::fs::write(&p, &content).unwrap();

        let m = Match {
            path: p.clone(),
            line: 1,
            text: "## Big Section".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 61,
            mtime: SystemTime::now(),
            def_range: Some((1, 61)),
            def_name: Some("Big Section".to_string()),
            def_weight: 30,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let mut expand_remaining = 0usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        // Cap is 40 lines; expect 60 - 40 = 20 truncated.
        assert!(
            out.contains("body line 0"),
            "first body line must appear, got: {out:?}"
        );
        assert!(
            out.contains("body line 39"),
            "last kept body line must appear, got: {out:?}"
        );
        assert!(
            !out.contains("body line 40"),
            "body line beyond cap must be trimmed, got: {out:?}"
        );
        assert!(
            out.contains("20 more lines"),
            "must signal truncated lines, got: {out:?}"
        );
        assert!(
            out.contains("--expand"),
            "tail must point to --expand for full section, got: {out:?}"
        );
    }

    /// 99c4a3d's docstring is explicit: the markdown-section preview is a
    /// fixed-cost short-circuit that bypasses the --expand budget. This pins
    /// that intent — passing a non-zero `expand_remaining` must NOT cause
    /// the renderer to skip the cap. Without this guard, a future refactor
    /// could "fix" the short-circuit by routing through expand and turn
    /// every markdown-heading match into a multi-hundred-line preview.
    #[test]
    fn format_single_match_markdown_cap_bypasses_expand_budget() {
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("long.md");
        let mut content = String::from("## Big Section\n");
        for i in 0..60 {
            let _ = writeln!(content, "body line {i}");
        }
        std::fs::write(&p, &content).unwrap();

        let m = Match {
            path: p.clone(),
            line: 1,
            text: "## Big Section".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 61,
            mtime: SystemTime::now(),
            def_range: Some((1, 61)),
            def_name: Some("Big Section".to_string()),
            def_weight: 30,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        // Non-zero expand budget — should NOT change the cap behavior.
        let mut expand_remaining = 5usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        // Body lines beyond the cap must still be trimmed.
        assert!(
            !out.contains("body line 40"),
            "cap must apply even with non-zero expand budget, got: {out:?}"
        );
        assert!(
            out.contains("20 more lines"),
            "tail must still report truncated lines, got: {out:?}"
        );
        // Budget must be untouched — short-circuit returns before consuming it.
        assert_eq!(
            expand_remaining, 5,
            "markdown short-circuit must not consume expand budget"
        );
    }

    /// Worst-case bound: with `MAX_MATCHES` = 10 markdown-heading defs each
    /// hitting the 40-line preview cap, total inlined preview content is at
    /// most 10 × 40 = 400 lines. This pins the bound by exercising the cap
    /// and asserting the truncation shape, so a future bump of either
    /// constant can't silently inflate worst-case output without updating
    /// the test.
    #[test]
    fn markdown_preview_cap_constant_unchanged() {
        // Pin both constants — if either changes, this assertion fails and
        // the test author has to consider the worst-case product (currently
        // 10 * 40 = 400 lines extra in default preview, on top of the
        // outline context per match).
        assert_eq!(
            MARKDOWN_PREVIEW_MAX_LINES, 40,
            "if you change MARKDOWN_PREVIEW_MAX_LINES, also re-evaluate the \
             MAX_MATCHES * MARKDOWN_PREVIEW_MAX_LINES worst-case bound \
             (currently 10 * 40 = 400 lines per search response)"
        );
    }

    #[test]
    fn format_grouped_usages_emits_h3_heading() {
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.ts");
        std::fs::write(
            &p,
            "function host() {\n  doThing();\n  doThing();\n  doThing();\n}\n",
        )
        .unwrap();

        let mk = |line: u32| Match {
            path: p.clone(),
            line,
            text: "  doThing();".to_string(),
            is_definition: false,
            exact: false,
            file_lines: 5,
            mtime: SystemTime::now(),
            def_range: None,
            def_name: None,
            def_weight: 0,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let m1 = mk(2);
        let m2 = mk(3);
        let m3 = mk(4);
        let group: Vec<&Match> = vec![&m1, &m2, &m3];
        let mut out = String::new();
        format_grouped_usages(&group, tmp.path(), &OperationSources::default(), &mut out);

        assert!(
            out.starts_with("\n\n### "),
            "grouped-usage heading must be H3, got: {out:?}"
        );
        assert!(
            !out.starts_with("\n\n## "),
            "grouped-usage heading must not be H2, got: {out:?}"
        );
    }

    // Verify that format_matches records segment byte ranges correctly.
    // Each push must cover non-empty, non-overlapping ranges that index into `out`.
    #[test]
    fn format_matches_segments_record_correct_byte_ranges() {
        use crate::index::bloom::BloomFilterCache;
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("a.rs");
        std::fs::write(&p, "fn alpha() {}\nfn beta() {}\nfn gamma() {}\n").unwrap();

        let mk = |line: u32, weight: u16, name: &str| Match {
            path: p.clone(),
            line,
            text: format!("fn {name}()"),
            is_definition: true,
            exact: true,
            file_lines: 3,
            mtime: SystemTime::now(),
            def_range: Some((line, line)),
            def_name: Some(name.to_string()),
            def_weight: weight,
            source_association: None,
            declaration: None,
            impl_target: None,
        };

        let matches = vec![mk(1, 30, "alpha"), mk(2, 10, "beta"), mk(3, 50, "gamma")];
        let cache = OutlineCache::new();
        let bloom = BloomFilterCache::new();
        let mut out = String::from("HEADER");
        let mut segments: Vec<(i64, usize, usize)> = Vec::new();
        let mut segment_rows = Vec::new();
        let mut expand_remaining = 0usize;
        let mut expanded_files = HashSet::new();
        let sources = OperationSources::default();

        format_matches(
            &matches,
            tmp.path(),
            &cache,
            None,
            &bloom,
            &sources,
            &mut expand_remaining,
            &mut expanded_files,
            &mut out,
            &mut segments,
            &mut segment_rows,
        );

        // One segment per match (all singletons — definitions are never grouped).
        assert_eq!(segments.len(), 3, "expected one segment per match");

        // Values must match def_weight casts.
        assert_eq!(segments[0].0, 30i64);
        assert_eq!(segments[1].0, 10i64);
        assert_eq!(segments[2].0, 50i64);

        // Ranges must be valid, non-empty, and non-overlapping.
        let mut cursor = "HEADER".len();
        for (i, &(_, start, end)) in segments.iter().enumerate() {
            assert!(start >= cursor, "segment {i} start < cursor");
            assert!(end > start, "segment {i} is empty");
            assert!(end <= out.len(), "segment {i} end out of bounds");
            // Slice must not panic (validates char-boundary alignment).
            let _ = &out[start..end];
            cursor = end;
        }
    }

    // ── SAVINGS tests ───────────────────────────────────────────

    /// A search that expands a definition large enough to trigger
    /// `select_diverse_lines` (>= 80-line body) must record savings.
    /// A search whose body is short records nothing extra from truncation.
    #[test]
    fn search_truncation_records_savings() {
        use crate::session::Session;
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("big.rs");

        // Build a function body >= 80 lines so select_diverse_lines fires.
        let mut src = String::from("pub fn big_fn() {\n");
        for i in 0..85 {
            let _ = writeln!(src, "    let v{i} = {i};");
        }
        src.push_str("}\n");
        std::fs::write(&p, &src).unwrap();

        let total_lines = src.lines().count() as u32;
        let m = Match {
            path: p.clone(),
            line: 1,
            text: "pub fn big_fn() {".to_string(),
            is_definition: true,
            exact: true,
            file_lines: total_lines,
            mtime: std::time::SystemTime::now(),
            def_range: Some((1, total_lines)),
            def_name: Some("big_fn".to_string()),
            def_weight: 0,
            source_association: None,
            declaration: None,
            impl_target: None,
        };

        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let session = Session::default();
        let mut expand_remaining = 5usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            Some(&session),
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        let (baseline, saved) = session.savings();
        assert!(
            baseline > 0,
            "truncation path must record a non-zero baseline, got baseline={baseline}"
        );
        assert!(
            saved > 0,
            "truncation must save tokens vs full body, got saved={saved}"
        );
    }

    /// A search on a small definition (body < 80 lines) goes through
    /// `expand_match` but never hits the truncation branch, so savings
    /// remain zero.
    #[test]
    fn search_no_truncation_records_no_savings() {
        use crate::session::Session;
        use crate::types::Match;

        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("small.rs");
        let src = "pub fn small_fn() {\n    let x = 1;\n    x\n}\n";
        std::fs::write(&p, src).unwrap();

        let m = Match {
            path: p.clone(),
            line: 1,
            text: "pub fn small_fn() {".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 4,
            mtime: std::time::SystemTime::now(),
            def_range: Some((1, 4)),
            def_name: Some("small_fn".to_string()),
            def_weight: 0,
            source_association: None,
            declaration: None,
            impl_target: None,
        };

        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let session = Session::default();
        let mut expand_remaining = 5usize;
        let mut expanded_files: HashSet<PathBuf> = HashSet::new();
        let mut out = String::new();

        format_single_match(
            &m,
            tmp.path(),
            &cache,
            Some(&session),
            &bloom,
            &mut expand_remaining,
            &mut expanded_files,
            false,
            &mut out,
        );

        let (baseline, saved) = session.savings();
        assert_eq!(baseline, 0, "no truncation => no savings recorded");
        assert_eq!(saved, 0, "no truncation => no savings recorded");
    }

    /// Regression proof for the ranked budget boundary: the exact matched
    /// declaration has its dedicated target budget, while references remain
    /// compact live evidence under the shared lane budget. A same-name usage
    /// file ranks strongly enough to ensure this is not an ordering accident.
    /// Neither domain may be positionally tail-cut.
    #[test]
    fn exact_ranked_target_budget_is_separate_from_reference_budget() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("definition.rs"),
            "pub fn budget_probe_target() {\n    let _ = 1;\n}\n",
        )
        .unwrap();
        // A same-name usage file makes the reference rank highly and gives it
        // a large enclosing function. The ranked card must still protect the
        // matched declaration rather than treating target and references as
        // interchangeable value blocks.
        let mut usage_body = String::from("fn calls_it() {\n    budget_probe_target();\n");
        for i in 0..60 {
            let _ = writeln!(usage_body, "    let filler_{i} = {i};");
        }
        usage_body.push_str("}\n");
        std::fs::write(tmp.path().join("budget_probe_target.rs"), &usage_body).unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();

        let out = search_symbol_expanded(
            "budget_probe_target",
            tmp.path(),
            &cache,
            &session,
            &bloom,
            2,
            None,
            None,
            false,
            Some(400),
        )
        .unwrap();

        assert!(
            out.contains("fn budget_probe_target"),
            "the exact matched declaration is outside the shared lane budget: {out}"
        );
        assert!(out.contains("references:"));
        assert!(
            out.contains("budget_probe_target();"),
            "the minimum live reference remains useful under pressure: {out}"
        );
        assert!(
            !out.contains("... truncated ("),
            "the ranked card must not be positionally tail-cut: {out}"
        );
    }

    /// Regression guard: omitting the budget (`None`) must produce byte-
    /// identical output to before this fix — `DEFAULT_BUDGET` remains the
    /// default, it is simply no longer a hardcode that shadows a real
    /// caller-supplied budget.
    #[test]
    fn search_symbol_expanded_no_budget_matches_default_budget_output() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("definition.rs"),
            "pub fn budget_probe_target() {\n    let _ = 1;\n}\n",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("budget_probe_target.rs"),
            "fn calls_it() {\n    budget_probe_target();\n}\n",
        )
        .unwrap();

        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();

        let with_none = search_symbol_expanded(
            "budget_probe_target",
            tmp.path(),
            &cache,
            &session,
            &bloom,
            2,
            None,
            None,
            false,
            None,
        )
        .unwrap();

        let session2 = Session::new();
        let with_explicit_default = search_symbol_expanded(
            "budget_probe_target",
            tmp.path(),
            &cache,
            &session2,
            &bloom,
            2,
            None,
            None,
            false,
            Some(crate::budget::DEFAULT_BUDGET),
        )
        .unwrap();

        assert_eq!(
            with_none, with_explicit_default,
            "omitting budget must be identical to explicitly passing DEFAULT_BUDGET"
        );
    }

    #[test]
    fn search_expansion_and_snapshots_reuse_the_worker_read() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("one.rs"),
            "fn one_read_target() {\n    one_read_target();\n}\n",
        )
        .unwrap();
        let result =
            content::search("one_read_target", root.path(), false, None, None, false).unwrap();
        let before = result.sources.counters();
        assert_eq!(before.0, 1);
        let cache = OutlineCache::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let formatted = format_search_result_typed(&result, &cache, None, &bloom, 1, None).unwrap();
        let after = result.sources.counters();
        assert_eq!(after.0, 1, "expansion must not reopen the matched file");
        assert!(
            after.1 >= 1,
            "expansion should reuse retained operation text"
        );
        assert_eq!(formatted.source_snapshots.len(), 1);
    }

    #[test]
    fn callback_reference_production_registration_keeps_context_without_body_dump() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let owner = root.join("src/core/tui-render.ts");
        let consumer = root.join("src/tools/edit.ts");
        std::fs::create_dir_all(owner.parent().unwrap()).unwrap();
        std::fs::create_dir_all(consumer.parent().unwrap()).unwrap();
        std::fs::write(&owner, "export function renderEditResult(result) { return result; }\n").unwrap();
        let source = include_str!("../../../../src/tools/edit.ts");
        std::fs::write(&consumer, source).unwrap();
        // Derive positions from the live source so edits to edit.ts do not stale the pins.
        let line_of = |needle: &str| source.lines().position(|line| line.contains(needle)).map(|index| index as u32 + 1).expect(needle);
        let shown = [line_of("renderEditCall, renderEditResult }"), line_of("export function registerEditTool"),
            line_of("pi.registerTool({"), line_of("renderResult: renderEditResult")];
        let render_result = shown[3];
        let unrelated = [line_of("    description: "), line_of("    promptGuidelines: "), line_of("    async execute(")];
        let result = symbol::search("renderEditResult", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom, crate::walk::Visibility::Project, &[], &context).unwrap();
        let evidence = bundle.get(target).unwrap();
        assert_eq!(evidence.function_references.len(), 1, "the registration uses a function value, not a call");
        assert!(evidence.callers.is_empty());
        assert!(evidence.function_references[0].source.site.is_none(), "a value reference must not fabricate a selected-renderer CallSite");
        assert!(evidence.stored_connections.iter().any(|connection| connection.kind == "imports"));
        let before = bundle.get(target).unwrap().clone();
        bundle.enrich(lanes::LaneBundle::from_prepared(target, before.clone(), "function".into(), None));
        assert_eq!(bundle.get(target).unwrap().function_references.len(), 1, "identical live/prepared reference carriers must not accumulate");
        assert_eq!(bundle.get(target).unwrap().stored_connections.len(), 1, "one supporting import is shared");
        let mut distinct = before.clone();
        distinct.stored_connections[0].note.push_str("; distinct prepared annotation");
        bundle.enrich(lanes::LaneBundle::from_prepared(target, distinct, "function".into(), None));
        assert_eq!(bundle.get(target).unwrap().stored_connections.len(), 2, "distinct evidence annotations must survive shared source");
        for focus in [vec![], vec!["uses".into(), "callers".into()]] {
            bundle.focus(&focus);
            let card = format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, Some(&bundle), 4_000).unwrap();
            assert!(card.text.contains("function references") && card.text.contains("target binding unverified"), "{}", card.text);
            let rows = card.source_rows.iter().filter(|row| row.path == consumer).collect::<Vec<_>>();
            for line in shown {
                assert!(rows.iter().any(|row| row.line == line), "missing reference context line {line}: {}", card.text);
            }
            assert!(!rows.iter().any(|row| unrelated.contains(&row.line)), "unrelated registration source must not be dumped or credited: {}", card.text);
            let mut unique = HashSet::new();
            for row in rows {
                assert!(unique.insert(row.line), "supporting source must be shared");
                assert_eq!(source.lines().nth(row.line as usize - 1), Some(row.text.as_str()));
            }
            let key = continuation::GroupKey::Lane(lanes::target_key(target), "function_references", 0);
            assert!(card.receipt.complete.contains(&key));
            assert!(!card.receipt.required[&key].contains(&continuation::Obligation::Source((consumer.clone(), unrelated[0]))));
            assert!(estimate_tokens(matching_chargeable_bytes(&card.text, &card.matching_source) as u64) <= 4_000);
            assert!(card.matching_source.iter().all(|span| span.path != consumer), "supporting reference context is chargeable");
            // Exercise the existing transport/proof consumer, not only its
            // formatter seam. A fresh session does not borrow prior source.
            let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
            let args = serde_json::json!({"root":root, "query":"renderEditResult", "kind":"symbol", "scope":root,
                "focus":{"target":format!("{}::renderEditResult", owner.display()), "evidence":focus}});
            let output = crate::ops::tool_search_output(&args, &native.cache, &native.session, &native.bloom, &context).unwrap();
            let visible = output.structured["data"]["sourceRows"].as_array().unwrap();
            for line in shown {
                assert!(visible.iter().any(|row| row["path"] == "src/tools/edit.ts" && row["line"] == line), "native transport dropped reference line {line}: {}", output.text);
            }
            assert!(!visible.iter().any(|row| row["path"] == "src/tools/edit.ts" && unrelated[..2].iter().any(|line| row["line"] == *line)));
            let snapshot = output.source_snapshots.iter().find(|snapshot| snapshot.canonical_path == consumer.to_string_lossy()).unwrap();
            assert_eq!(snapshot.text, source);
            assert_eq!(snapshot.raw_digest, format!("{:X}", Sha256::digest(source.as_bytes())));
        }
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "function_references", 0);
        let (mut text, mut rows, mut first) = (String::new(), Vec::new(), continuation::Progress::default());
        let mut syntax = scope::RenderScopeCache::default();
        append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle, None, 100, None, &mut first, &mut syntax);
        assert!(!first.complete.contains(&key), "an unfit reference context cannot earn completion");
        assert!(!rows.iter().any(|row| row.path == consumer && row.line == render_result));
        let (mut text, mut rows, mut next) = (String::new(), Vec::new(), continuation::Progress::default());
        append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle, None, 1_500, Some(&first), &mut next, &mut syntax);
        assert!(next.complete.contains(&key), "retained reference context must advance: {text}");
        assert!(rows.iter().any(|row| row.path == consumer && row.line == render_result));
        assert!(!rows.iter().any(|row| row.path == consumer && unrelated[..2].contains(&row.line)));
    }

    #[test]
    fn caller_context_keeps_callable_hierarchy_and_live_declarations() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("runner.ts");
        let source = "function needle(value: number) { return value; }\nclass Runner {\n  run(\n    value: number,\n  ) {\n    // Keep the input and result visible.\n    const first = needle(value);\n    const callback = (next: number) => {\n      const second = needle(next);\n      return second;\n    };\n    return callback(first);\n  }\n}\nconst top = needle(0);\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(
            &HashSet::from(["needle".to_string()]),
            root.path(),
            &crate::index::bloom::BloomFilterCache::new(),
            None,
            100,
        )
        .unwrap();
        assert_eq!(matches.len(), 3);
        let caller = |line| {
            &matches
                .iter()
                .find(|(_, caller)| caller.line == line)
                .unwrap()
                .1
        };
        assert_eq!(caller(7).caller_range, Some((3, 13)));
        assert_eq!(caller(9).caller_range, Some((8, 11)));
        for line in [7, 9, 15] {
            let (text, rows) = caller_lane_block(&[caller(line)], None, false, &[]);
            if line != 15 {
                assert!(text.contains("[2..14]: class Runner {"), "{text}");
                assert!(text.contains("[3..13]:   run("), "{text}");
                assert!(text.contains("4:     value: number,"));
                assert!(text.contains("5:   ) {"));
            } else {
                assert!(text.starts_with("15: const top = needle(0);"), "{text}");
                assert!(!text.contains("[15..15]"));
            }
            if line == 7 {
                assert!(text.contains("12:     return callback(first);"));
            }
            if line == 9 {
                assert!(text.contains("[8..11]:     const callback"));
            }
            for row in rows {
                assert_eq!(
                    source.lines().nth(row.line as usize - 1),
                    Some(row.text.as_str())
                );
            }
        }
        let session = Session::new();
        session.record_expand(
            &path,
            3,
            std::fs::metadata(&path).unwrap().modified().unwrap(),
        );
        let (seen, _) = caller_lane_block(&[caller(7)], Some(&session), false, &[]);
        assert!(seen.contains("[2..14]: class Runner {"));
        assert!(seen.contains("7:     const first = needle(value);"));
        assert!(!seen.contains("return callback(first)"));
        session.record_expand(
            &path,
            8,
            std::fs::metadata(&path).unwrap().modified().unwrap(),
        );
        let (seen_callback, _) = caller_lane_block(&[caller(9)], Some(&session), false, &[]);
        assert!(seen_callback.contains("9:       const second = needle(next);"));
        assert!(!seen_callback.contains("return second"));
        // Reach both clipping cases through live parsed caller production, not
        // manually constructed owner ranges or stale call-site byte identities.
        let mut failures = Vec::new();
        for signature_clipped in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("clipped.ts");
            let comment = "x".repeat(RANKED_SOURCE_LINE_BYTES + 1);
            let own_comment = if signature_clipped { format!(" // {comment}") } else { String::new() };
            let source = format!("function needle(value: number) {{ return value; }}\nclass Clipped {{ // {comment}\n  run() {{{own_comment}\n\n    const result = needle(1);\n    return result;\n  }}\n}}\n");
            std::fs::write(&path, &source).unwrap();
            let result = symbol::search("needle", root.path(), None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            let native = crate::dispatch::NativeSession::new(root.path(), false).unwrap();
            let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
            let mut bundle = lanes::collect(&[target], &result, &native.bloom,
                crate::walk::Visibility::Project, &[], &context).unwrap();
            bundle.focus(&["callers".into()]);
            let callers = &bundle.get(target).unwrap().callers;
            let (index, caller) = callers.iter().enumerate().find(|(_, caller)| caller.line == 5).unwrap();
            assert_eq!(caller.caller_range, Some((3, 7)));
            let site = caller.site.as_ref().unwrap();
            assert!(site.owner.is_some() && site.owner_signature.is_some(), "live callable identity must be established");
            let mut syntax = scope::RenderScopeCache::default();
            let selection = select_caller_context(caller, false, &mut syntax);
            assert!(selection.regions.iter().any(|region| region.start == 2 && region.end == 2),
                "the real parser must select the oversized class ancestor");
            let (text, rows, _) = render_caller_context(&[caller], std::slice::from_ref(&selection),
                None, false, &[], false, &mut syntax);
            assert!(text.contains("class Clipped") && !rows.iter().any(|row| row.line == 2),
                "clipped ancestor framing must not become complete source authority");
            assert!(selection.required.contains(&(path.clone(), 3)), "the own signature remains mandatory");
            if selection.required.contains(&(path.clone(), 2)) {
                failures.push(format!("signature_clipped={signature_clipped}: uncertified ancestor row became an obligation"));
            }
            let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", index);
            let card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 4_000).unwrap();
            assert!(!card.source_rows.iter().any(|row| row.line == 2), "the composer must not certify clipped source");
            if signature_clipped {
                assert!(rows.is_empty(), "all ancestor rows and the own signature are clipped");
                for line in [5, 6, 7] {
                    if !selection.required.contains(&(path.clone(), line)) {
                        failures.push(format!("all-clipped ancestors lost whole-owner obligation {line}"));
                    }
                }
                assert!(!card.receipt.complete.contains(&key), "a clipped own signature cannot earn completion");
            } else {
                assert!(rows.iter().any(|row| row.line == 4 && row.text.is_empty()), "ordinary context retains authored blanks");
                assert!(rows.iter().any(|row| row.line == 6 && row.text.trim() == "return result;"));
                if !card.receipt.complete.contains(&key) {
                    failures.push("coherent ordinary caller was discarded despite certifiable signature, call and result".into());
                }
            }
        }
        assert!(failures.is_empty(), "ancestor certification contract violated: {failures:?}");
    }

    #[test]
    fn prepared_comments_remain_live_without_displacing_the_target() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("work.rs");
        for count in [2u32, 12, 160] {
            let source = format!(
                "{}fn Work() {{\n    let value = 1;\n}}\n",
                "// Context\n".repeat(count as usize)
            );
            std::fs::write(&path, &source).unwrap();
            let matched = Match {
                path: path.clone(),
                line: count + 1,
                text: "fn Work() {".into(),
                is_definition: true,
                exact: true,
                file_lines: count + 3,
                mtime: std::fs::metadata(&path).unwrap().modified().unwrap(),
                def_range: Some((count + 1, count + 3)),
                def_name: Some("Work".into()),
                def_weight: 100,
                source_association: None,
                declaration: None,
                impl_target: None,
            };
            let lanes = lanes::LaneBundle::from_prepared(
                &matched,
                Default::default(),
                "function".into(),
                Some(1),
            );
            let result = SearchResult {
                query: "Work".into(),
                scope: directory.path().into(),
                matches: vec![matched],
                sources: Default::default(),
                total_found: 1,
                definitions: 1,
                usages: 0,
                facet_totals: crate::types::FacetTotals {
                    definitions: 1,
                    ..Default::default()
                },
            };
            let session = Session::new();
            session.record_expand(
                &path,
                count + 1,
                std::fs::metadata(&path).unwrap().modified().unwrap(),
            );
            let card = format_exact_ranked_card(
                &result,
                &OutlineCache::new(),
                Some(&session),
                Some(&lanes),
            )
            .unwrap();
            assert!(card
                .source_rows
                .iter()
                .any(|row| row.line == count + 1 && row.text == "fn Work() {"));
            assert!(card.source_rows.len() <= RANKED_TARGET_NONBLANK_CAP);
            if count < 150 {
                assert!(card
                    .source_rows
                    .iter()
                    .any(|row| row.line == 1 && row.text == "// Context"));
            } else {
                assert!(card.text.contains("omitted for budget"));
            }
            assert!(!card.text.contains("already read"));
            for row in card.source_rows {
                assert_eq!(
                    source.lines().nth(row.line as usize - 1),
                    Some(row.text.as_str())
                );
            }
        }
    }

    #[test]
    fn go_nested_targets_render_only_ordered_parent_headings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("worker.go");
        for (source, start, kind, expected) in [
            ("package sample\ntype Worker struct {\n    Earlier int\n    Name string\n}\n", 4, "field", vec![2, 4]),
            ("package sample\ntype Worker interface {\n    Earlier()\n    Run()\n}\n", 4, "method", vec![2, 4]),
            ("package sample\ntype Worker[T interface {\n    ~string | ~int\n}] struct {\n    Earlier int\n    Name T\n}\n", 6, "field", vec![2, 3, 4, 6]),
        ] {
            std::fs::write(&path, source).unwrap();
            let matched = Match {
                path: path.clone(), line: start, text: source.lines().nth(start as usize - 1).unwrap().into(),
                is_definition: true, exact: true, file_lines: source.lines().count() as u32,
                mtime: std::fs::metadata(&path).unwrap().modified().unwrap(),
                source_association: None,
                declaration: None,
                def_range: Some((start, start)), def_name: Some("Worker member".into()), def_weight: 100, impl_target: None,
            };
            let bundle = lanes::LaneBundle::from_prepared(&matched, Default::default(), kind.into(), None);
            let result = SearchResult {
                query: "Worker member".into(), scope: directory.path().into(), matches: vec![matched], sources: Default::default(),
                total_found: 1, definitions: 1, usages: 0,
                facet_totals: crate::types::FacetTotals { definitions: 1, ..Default::default() },
            };
            let card = format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&bundle)).unwrap();
            assert_eq!(card.source_rows.iter().map(|row| row.line).collect::<Vec<_>>(), expected, "{}", card.text);
            assert!(!card.source_rows.iter().any(|row| row.text.trim() == "}" || row.text.contains("Earlier")), "{}", card.text);
            for row in &card.source_rows {
                assert_eq!(source.lines().nth(row.line as usize - 1), Some(row.text.as_str()));
            }
        }
    }

    #[test]
    fn prepared_field_and_method_keep_enclosing_signatures_without_duplicate_parents() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("nested.ts");
        let source = "function make(\n  seed: number,\n) {\n  class Box\n    extends Base {\n    field: number;\n    run(\n      value: number,\n    ) { return value; }\n  }\n}\n";
        std::fs::write(&path, source).unwrap();
        for (kind, start, end) in [("field", 6, 6), ("method", 7, 9)] {
            let matched = Match {
                path: path.clone(),
                line: start,
                text: source.lines().nth(start as usize - 1).unwrap().into(),
                is_definition: true,
                exact: true,
                file_lines: 11,
                mtime: std::fs::metadata(&path).unwrap().modified().unwrap(),
                def_range: Some((start, end)),
                def_name: Some(kind.into()),
                def_weight: 100,
                source_association: None,
                declaration: None,
                impl_target: None,
            };
            let bundle =
                lanes::LaneBundle::from_prepared(&matched, Default::default(), kind.into(), None);
            let result = SearchResult {
                query: kind.into(),
                scope: directory.path().into(),
                matches: vec![matched],
                sources: Default::default(),
                total_found: 1,
                definitions: 1,
                usages: 0,
                facet_totals: crate::types::FacetTotals {
                    definitions: 1,
                    ..Default::default()
                },
            };
            let card = format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&bundle))
                .unwrap();
            assert!(
                card.text.contains("[1..11]: function make("),
                "{}",
                card.text
            );
            assert!(card.text.contains("[4..10]:   class Box"), "{}", card.text);
            for line in (1..=5).chain(start..=end) {
                assert_eq!(
                    card.source_rows
                        .iter()
                        .filter(|row| row.line == line
                            && row.text == source.lines().nth(line as usize - 1).unwrap())
                        .count(),
                    1,
                    "line {line}: {}",
                    card.text
                );
            }
            let definition = callees::DeclarationCandidate {
                name: kind.into(),
                file: path.clone(),
                start_line: start,
                end_line: end,
                signature: None,
                declaration: None,
            };
            let (text, rows) = callee_lane_block(&definition, &result, &[]).unwrap();
            assert!(text.contains("[1..11]: function make("));
            assert!(text.contains("[4..10]:   class Box"));
            let coverage: Vec<_> = card.source_rows.iter().collect();
            let (_, remaining) = callee_lane_block(&definition, &result, &coverage).unwrap();
            assert!(remaining.iter().all(|row| row.line >= start));
            assert!(rows.len() <= RANKED_TARGET_NONBLANK_CAP);
        }
        let inline = "class Box { field: number; run() {} }\n";
        let (_, parents) = enclosing_declaration_block(&path, inline, 1, 1, &[]);
        assert!(
            parents.is_empty(),
            "same-line declaration row already carries its enclosing class"
        );
    }

    #[test]
    fn local_binding_cards_include_short_enclosing_control_flow() {
        let directory = tempfile::tempdir().unwrap();
        let source = "export const parse = (schema) => {\n  const result = schema.run();\n  if (result instanceof Promise) {\n    throw new Error('async schema');\n  }\n  return result;\n};\n";
        for extension in ["ts", "js"] {
            let path = directory.path().join(format!("parse.{extension}"));
            std::fs::write(&path, source).unwrap();
            let mut result = symbol::search("result", &path, None, None, false).unwrap();
            // Behavior discovery carries declarations, not exact-name use-site matches.
            result.matches.retain(|matched| matched.is_definition);
            let target = exact_primary_definition(&result).unwrap();
            assert_eq!(target.def_range, Some((2, 2)), "context must not widen declaration identity");
            let card = format_ranked_with_allowance(&result, &OutlineCache::new(), None, None, 4_000).unwrap();
            assert!(card.text.contains("throw new Error('async schema')"), "{}", card.text);
            assert!(card.text.contains("enclosing source: function parse"), "{}", card.text);
            let delivered = card.source_rows.iter().map(|row| row.line).collect::<Vec<_>>();
            assert_eq!(delivered, (1..=7).collect::<Vec<_>>(), "{}", card.text);
            for row in &card.source_rows {
                assert_eq!(source.lines().nth(row.line as usize - 1), Some(row.text.as_str()));
            }
        }
    }
    #[test]
    fn local_binding_context_keeps_target_during_refit_and_repeat() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("late.ts");
        let source = format!("function owner() {{\n{}  const result = load();\n  return result;\n}}\n", "  prepare();\n".repeat(16));
        std::fs::write(&path, &source).unwrap();
        let mut result = symbol::search("result", &path, None, None, false).unwrap();
        result.matches.retain(|matched| matched.is_definition);
        let session = Session::new();
        let cache = OutlineCache::new();
        for card in [
            format_ranked_with_allowance(&result, &cache, None, None, 400).unwrap(),
            format_exact_ranked_card_with_allowance(&result, &cache, None, None, 400).unwrap(),
            format_fuzzy_result_typed(&result, &cache, Some(&session), None).unwrap(),
            format_fuzzy_result_typed(&result, &cache, Some(&session), None).unwrap(),
        ] {
            assert!(card.source_rows.iter().any(|row| row.line == 18 && row.text == "  const result = load();"),
                "the target must survive optional enclosing context: {}", card.text);
            assert!(!card.text.contains("[18..20]"), "context must not widen the binding header: {}", card.text);
        }
        let first = format_ranked_with_allowance(&result, &cache, None, None, 400).unwrap();
        let next = format_ranked_with_allowance(&result, &cache, None, Some(&first.receipt), 4_000).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let key = continuation::GroupKey::Target(lanes::target_key(target));
        assert!(first.receipt.complete.contains(&key), "the small structurally promoted owner fits without source charges");
        assert!(next.source_rows.iter().all(|row| row.line == 1 || row.line == 18), "only the binding signature and supporting parent header may repeat, never the completed enclosing body: {}", next.text);
        assert!(next.matching_source.is_empty(), "a repeated binding signature cannot inherit its prior enclosing-function role");
    }

    #[test]
    fn local_binding_context_stays_inside_small_nearest_callable() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("scope.ts");
        let cases = [
            ("const result = load();\nconst unrelated = 1;\n".to_string(), 1, 1),
            (format!("function large() {{\n  const result = load();\n{}  return result;\n}}\n", "\n".repeat(30)), 2, 2),
            ("function outer() {\n  const worker = () => {\n    const result = load();\n    if (!result) throw new Error();\n    return result;\n  };\n  unrelated();\n}\n".to_string(), 2, 6),
            ("consume(() => {\n  const result = load();\n  return result;\n});\nunrelated();\n".to_string(), 1, 4),
            ("function broken() {\n  const result = load();\n  return );\n}\n".to_string(), 2, 2),
        ];
        for (source, expected_start, expected_end) in cases {
            std::fs::write(&path, &source).unwrap();
            let mut result = symbol::search("result", &path, None, None, false).unwrap();
            result.matches.retain(|matched| matched.is_definition);
            let target = exact_primary_definition(&result).unwrap();
            let (regions, _) = ranked_regions(target, &source, crate::types::Lang::TypeScript, &mut scope::RenderScopeCache::default());
            assert_eq!(regions.len(), 1);
            assert_eq!((regions[0].start, regions[0].end), (expected_start, expected_end));
            let card = format_ranked_with_allowance(&result, &OutlineCache::new(), None, None, 4_000).unwrap();
            assert!(!card.text.contains("unrelated"), "{}", card.text);
            assert!(card.source_rows.iter().all(|row| source.lines().nth(row.line as usize - 1) == Some(row.text.as_str())));
            let (start, end) = target.def_range.unwrap();
            assert!(!card.text.contains(&format!("[{start}..{}]:", regions[0].end)) || end == regions[0].end,
                "context must not relabel the binding's declaration range: {}", card.text);
        }
    }

    #[test]
    fn compacted_prepared_type_keeps_complete_member_declarations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("box.ts");
        let fields: String = (0..200)
            .map(|index| format!("  field{index}: number;\n"))
            .collect();
        let source = format!("class Box {{\n{fields}  Run(\n    value: number,\n  ): number {{ return value; }}\n}}\n");
        std::fs::write(&path, &source).unwrap();
        let matched = Match {
            path: path.clone(),
            line: 1,
            text: "class Box {".into(),
            is_definition: true,
            exact: true,
            file_lines: 205,
            mtime: std::fs::metadata(&path).unwrap().modified().unwrap(),
            def_range: Some((1, 205)),
            def_name: Some("Box".into()),
            def_weight: 100,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        let bundle = lanes::LaneBundle::from_prepared(
            &matched,
            lanes::SymbolLanes {
                member_definitions: vec![callees::DeclarationCandidate {
                    name: "Box::Run".into(),
                    file: path.clone(),
                    start_line: 202,
                    end_line: 204,
                    signature: None,
                    declaration: None,
                }],
                ..Default::default()
            },
            "class".into(),
            None,
        );
        let result = SearchResult {
            query: "Box".into(),
            scope: directory.path().into(),
            matches: vec![matched],
            sources: Default::default(),
            total_found: 1,
            definitions: 1,
            usages: 0,
            facet_totals: crate::types::FacetTotals {
                definitions: 1,
                ..Default::default()
            },
        };
        let card =
            format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&bundle)).unwrap();
        assert!(card.text.contains("omitted at the 150-line card limit"));
        assert!(card
            .text
            .contains("captured member definitions — membership, not invocation"));
        for line in 202..=204 {
            assert_eq!(
                card.source_rows
                    .iter()
                    .filter(|row| row.path == path
                        && row.line == line
                        && source.lines().nth(line as usize - 1) == Some(row.text.as_str()))
                    .count(),
                1,
                "missing declaration line {line}: {}",
                card.text
            );
        }
    }

    #[test]
    fn class_comment_does_not_inherit_a_long_method_signature_exception() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("long-signature.ts");
        let mut source = "class LongSignature {\n  /**\n   * A required method contract.\n   */\n  run(\n".to_string();
        for index in 0..160 { writeln!(source, "    value{index}: number,").unwrap(); }
        source.push_str("  ): number {\n    return 1;\n  }\n}\n");
        std::fs::write(&path, &source).unwrap();
        let result = symbol::search("LongSignature", directory.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let regions = [RankedRegion { start: 1, end: source.lines().count() as u32 }];
        let (mut text, mut rows) = (String::new(), Vec::new());
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, &source, &regions, None, 150, None);
        assert!((5..=166).all(|line| rows.iter().any(|row| row.line == line)), "a true signature remains whole: {text}");
        assert!(!rows.iter().any(|row| (2..=4).contains(&row.line)), "comments get no signature exception: {text}");
        let key = continuation::GroupKey::Target(lanes::target_key(matched));
        let required = target_requirements(matched, &source, &regions);
        let mut prior = continuation::Progress::default();
        prior.record(key.clone(), &required, &rows, None);
        assert!(!prior.complete.contains(&key));
        text.clear(); rows.clear();
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, &source, &regions, None, 150, Some(&prior));
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![2, 3, 4], "{text}");
        assert!(text.contains("run at UTF-8 bytes"), "{text}");
        let mut next = continuation::Progress::default();
        next.record(key.clone(), &required, &rows, Some(&prior));
        assert!(next.complete.contains(&key));
    }

    #[test]
    fn class_comment_continues_after_a_long_class_signature() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("long-class.ts");
        let mut source = "/**\n * Class contract.\n */\nclass LongClass<\n".to_string();
        for index in 0..160 { writeln!(source, "  T{index},").unwrap(); }
        source.push_str("> {\n  kept = 1;\n}\n");
        std::fs::write(&path, &source).unwrap();
        let result = symbol::search("LongClass", directory.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let regions = [RankedRegion { start: 1, end: 167 }];
        let (mut text, mut rows) = (String::new(), Vec::new());
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, &source, &regions, None, 150, None);
        assert!((4..=166).all(|line| rows.iter().any(|row| row.line == line)), "{text}");
        assert!(!rows.iter().any(|row| row.line <= 3));
        let key = continuation::GroupKey::Target(lanes::target_key(matched));
        let required = target_requirements(matched, &source, &regions);
        let mut prior = continuation::Progress::default();
        prior.record(key.clone(), &required, &rows, None);
        text.clear(); rows.clear();
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, &source, &regions, None, 150, Some(&prior));
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![1, 2, 3], "{text}");
        assert!(text.contains("LongClass at UTF-8 bytes") && text.contains("previous page"), "{text}");
        let mut next = continuation::Progress::default();
        next.record(key.clone(), &required, &rows, Some(&prior));
        assert!(next.complete.contains(&key));
    }

    #[test]
    fn class_comment_only_continuation_preserves_identity_not_body_obligations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comments.ts");
        let source = "/** Class rationale. */\nclass Box {\n  /** Method contract\n   * preserves pending work\n   * until explicit commit.\n   */\n  run(\n    input: string\n  ): string {\n    const optionalBody = input.trim();\n    return optionalBody;\n  }\n}\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Box", directory.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let regions = [RankedRegion { start: 1, end: 13 }];
        let required = target_requirements(matched, source, &regions);
        assert!((1..=9).all(|line| required.contains(&(path.clone(), line))));
        assert!(!required.iter().any(|(_, line)| *line > 9), "method bodies must not become inventory obligations");
        let (mut text, mut rows) = (String::new(), Vec::new());
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, source, &regions, None, 5, None);
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![1, 2, 7, 8, 9], "{text}");
        let key = continuation::GroupKey::Target(lanes::target_key(matched));
        let mut progress = continuation::Progress::default();
        progress.record(key.clone(), &required, &rows, None);
        assert!(!progress.complete.contains(&key));
        text.clear(); rows.clear();
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, source, &regions, None, 5, Some(&progress));
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![3, 4, 5, 6], "{text}");
        assert!(text.contains("run at UTF-8 bytes") && text.contains("declaration source delivered on a previous page"), "{text}");
        assert!(!text.contains("optionalBody"));
        let mut receipt = continuation::Progress::default();
        receipt.record(key.clone(), &required, &rows, Some(&progress));
        assert!(receipt.complete.contains(&key));
        let prepared = lanes::LaneBundle::from_prepared(matched, lanes::SymbolLanes::default(), "class".into(), Some(1));
        for rendered in [format_exact_ranked_card(&result, &OutlineCache::new(), None, None),
            format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&prepared)),
            format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&prepared), None, 4000)] {
            let rendered = rendered.unwrap();
            assert!(rendered.source_rows.iter().any(|row| row.line == 1), "{}", rendered.text);
            assert!((3..=6).all(|line| rendered.source_rows.iter().any(|row| row.line == line)), "{}", rendered.text);
        }
    }

    #[test]
    fn class_comments_share_physical_rows_without_merging_declarations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared-comment.ts");
        let source = "class Shared {\n  /** first */ a() {} /** second */ b(\n    value: string\n  ): string { return value; } c(\n  ): number { return 1; }\n  d() {}\n}\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Shared", directory.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let comments = class_comments(matched, source);
        let identities = comments.iter().map(|comment| &comment.owner.id).collect::<HashSet<_>>();
        assert_eq!(identities.len(), comments.len());
        assert!(comments.iter().any(|comment| comment.owner.name.as_deref() == Some("a")));
        assert!(comments.iter().any(|comment| comment.owner.name.as_deref() == Some("b")));
        let (mut text, mut rows) = (String::new(), Vec::new());
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, source, &[RankedRegion { start: 1, end: 7 }], None, 3, None);
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5], "{text}");
        assert!(text.contains("a at 2:") && text.contains("b at 2:") && text.contains("c at 4:"), "{text}");
    }

    #[test]
    fn class_inventory_paging_keeps_overlapping_header_rows_atomic() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared.ts");
        let source = "class Shared {\n  a() {} b(\n    value: string\n  ): string { return value; } c(\n  ): number { return 1; }\n  d() {}\n}\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Shared", directory.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let regions = [RankedRegion { start: 1, end: 7 }];
        let (mut text, mut rows) = (String::new(), Vec::new());
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, source, &regions, None, 3, None);
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5], "overlapping headers are one indivisible unit: {text}");
        let mut progress = continuation::Progress::default();
        progress.record(continuation::GroupKey::Target(lanes::target_key(matched)), &target_requirements(matched, source, &regions), &rows, None);
        text.clear(); rows.clear();
        render_ranked_regions_with_progress(&mut text, &mut rows, matched, source, &regions, None, 3, Some(&progress));
        assert_eq!(rows.iter().map(|row| row.line).collect::<Vec<_>>(), vec![1, 6], "next page must advance, not repeat prior member headers: {text}");
    }

    #[test]
    fn exact_ranked_typescript_class_is_one_live_region() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("card.ts"),
            "export class Card {\n  private value: number;\n  constructor(value: number) {\n    this.value = value;\n  }\n  refresh(next: number): void {\n    this.value = next;\n  }\n  render(): string {\n    return String(this.value);\n  }\n}\n\nexport function build(): Card {\n  return new Card(1);\n}\n",
        )
        .unwrap();
        let output = search_symbol_expanded(
            "Card",
            root.path(),
            &OutlineCache::new(),
            &Session::new(),
            &crate::index::bloom::BloomFilterCache::new(),
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(output.starts_with("# Card — card.ts #"));
        assert!(output.contains("kind: class"));
        assert!(output.contains("[1..12]: export class Card {"));
        assert!(output.contains("12: }"));
        assert!(!output.contains(" | "));
        assert!(!output.contains("### card.ts"));
        assert!(output.contains("[14..16]: export function build(): Card {"));
        assert!(!output.contains("14: export function build"));
        assert!(!output.contains("[14..16]: function build\n"));
        assert!(output.contains("15:   return new Card(1);"));
    }

    #[test]
    fn caller_regions_keep_callback_chain_and_complete_boundary_statements() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pipeline.ts");
        let source = "function Needle(item: number) { return item; }\nfunction pipeline(items: number[]) {\n  const size = items.length;\n  const ordered = items.map(item => Needle(item))\n    .sort((a, b) => a - b);\n  const payload = {\n    ordered,\n    count: size,\n  };\n  return payload;\n}\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(
            &HashSet::from(["Needle".into()]),
            dir.path(),
            &crate::index::bloom::BloomFilterCache::new(),
            None,
            100,
        )
        .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].1.caller_range, Some((4, 4)));
        let (compact, _) = caller_lane_block(&[&matches[0].1], None, false, &[]);
        assert!(compact.contains("[2..11]: function pipeline"));
        assert!(
            compact.contains("5:     .sort((a, b) => a - b);"),
            "{compact}"
        );
        let (whole, _) = caller_lane_block(&[&matches[0].1], None, true, &[]);
        assert!(whole.contains("3:   const size = items.length;"));
        assert!(whole.contains("10:   return payload;"));
        assert_eq!(
            scope::complete_statement_window(&path, source, 4, 6),
            (4, 9)
        );
        for (path, source) in [
            (
                "a.rs",
                "fn wrap() {\n    let values = [\n        1,\n        2,\n    ];\n}\n",
            ),
            (
                "a.py",
                "def wrap():\n    values = [\n        1,\n        2,\n    ]\n",
            ),
        ] {
            assert_eq!(
                scope::complete_statement_window(Path::new(path), source, 3, 3),
                (2, 5)
            );
        }
        // Two sites can share one display window without inheriting each
        // other's source obligations, including display-only bridge rows.
        let path = dir.path().join("separate.ts");
        let mut source = String::from("function owner() {\n");
        for line in 2..=26 {
            if line == 8 { source.push('\n'); }
            else if [9, 18].contains(&line) { source.push_str("  Needle(1);\n"); }
            else { let _ = writeln!(source, "  const value{line} = {line};"); }
        }
        source.push_str("  return value26;\n}\n");
        std::fs::write(&path, &source).unwrap();
        let matches = callers::find_callers_batch(&HashSet::from(["Needle".into()]), &path,
            &crate::index::bloom::BloomFilterCache::new(), None, 100).unwrap();
        let callers = matches.iter().map(|(_, caller)| caller).collect::<Vec<_>>();
        assert_eq!(callers.len(), 2);
        let mut syntax = scope::RenderScopeCache::default();
        let selections = callers.iter().map(|caller| select_caller_context(caller, false, &mut syntax)).collect::<Vec<_>>();
        let (_, rows, _) = render_caller_context(&callers, &selections, None, false, &[], false, &mut syntax);
        for bridge in [13, 14] {
            assert!(rows.iter().any(|row| row.line == bridge), "merged display keeps bridge {bridge}");
            assert!(selections.iter().all(|selection| !selection.required.contains(&(path.clone(), bridge))),
                "a display bridge cannot become either site's obligation");
        }
        let first = callers.iter().position(|caller| caller.line == 9).unwrap();
        assert!(selections[first].required.contains(&(path.clone(), 8)), "coherent blank rows remain required");
        assert!(!selections[first].required.contains(&(path.clone(), 18)), "separate sites retain separate requirements");
        assert!(!selections[first].required.contains(&(path.clone(), 27)), "ordinary context is not a mandatory whole body");
        let (_, minimum, _) = render_caller_context(&[callers[first]], &selections[first..=first],
            None, false, &[], true, &mut syntax);
        assert!(selections[first].required.iter().any(|(_, line)| !minimum.iter().any(|row| row.line == *line)),
            "the minimum record cannot redefine coherent completion");
        let mut oversized = callers[first].clone();
        oversized.content = Arc::new(source.replace("const value11 = 11;", &format!("const value11 = '{}';", "x".repeat(1100))));
        let selection = select_caller_context(&oversized, false, &mut syntax);
        assert!(selection.required.contains(&(path.clone(), 27)), "unavailable coherent context retains its owner obligation");
        let (_, rows, _) = render_caller_context(&[&oversized], std::slice::from_ref(&selection),
            None, false, &[], false, &mut syntax);
        assert!(rows.is_empty(), "source safeguards must withhold the oversized coherent context");
        let (_, rows, _) = render_caller_context(&[&oversized], &[selection], None, false, &[], true, &mut syntax);
        assert!(rows.iter().any(|row| row.line == 9), "an affordable minimum record does not erase the withheld owner obligation");
        // A complete statement can start on the declaration's physical row.
        // Sharing that row must not discard the rest of the selected statement.
        let path = dir.path().join("overlapping.ts");
        let mut source = String::from("function overlapping() { if (ready) {\n");
        for line in 2..=22 {
            if line == 5 { source.push_str("  Needle(1);\n"); }
            else { let _ = writeln!(source, "  const value{line} = {line};"); }
        }
        source.push_str("  }\n  return ready;\n}\n");
        std::fs::write(&path, &source).unwrap();
        let matches = callers::find_callers_batch(&HashSet::from(["Needle".into()]), &path,
            &crate::index::bloom::BloomFilterCache::new(), None, 100).unwrap();
        let caller = &matches[0].1;
        let selection = select_caller_context(caller, false, &mut syntax);
        assert!(selection.regions.iter().skip(1).any(|region| region.start == 1 && region.end == 23));
        let (_, rows, _) = render_caller_context(&[caller], std::slice::from_ref(&selection),
            None, false, &[], false, &mut syntax);
        assert!(selection.required.iter().all(|(_, line)| rows.iter().any(|row| row.line == *line)),
            "the complete statement survives its overlap with the signature");
        assert!(!selection.required.contains(&(path, 24)), "a coherent statement is not a mandatory whole operation");
    }

    #[test]
    fn focused_retained_oversized_recovery_names_withheld_owner_without_credit() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        for safeguard in ["whole-page", "source-line", "signature"] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let path = root.join("watcher.ts");
            let parameters = if safeguard == "signature" {
                (0..100).map(|index| format!("parameter{index}: string")).collect::<Vec<_>>().join(", ")
            } else { String::new() };
            let padding = if safeguard == "source-line" {
                format!("    this.message = '{}';\n", "x".repeat(RANKED_SOURCE_LINE_BYTES))
            } else {
                "    this.pending += 1; // operation state established before finalization\n".repeat(if safeguard == "whole-page" { 360 } else { 8 })
            };
            let source = format!("class FileWatcher {{\n  private scheduleRetrySync(delayMs: number) {{\n    this.delay = delayMs;\n  }}\n  private flush({parameters}) {{\n    if (this.stopped) return;\n    try {{\n{padding}    }} finally {{\n      this.syncing = false;\n      this.scheduleRetrySync(5);\n    }}\n  }}\n  private steady() {{\n    this.scheduleRetrySync(1);\n    return this.ready;\n  }}\n  unrelated() {{ UNRELATED_SIBLING_SENTINEL(); }}\n}}\n");
            std::fs::write(&path, &source).unwrap();
            let input = source.lines().collect::<Vec<_>>();
            let start = input.iter().position(|line| line.contains("private flush(")).unwrap() as u32 + 1;
            let end = input.iter().position(|line| line.contains("private steady()")).unwrap() as u32;
            let native = NativeSession::new(&root, false).unwrap();
            let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
            let args = serde_json::json!({"query":"FileWatcher.scheduleRetrySync", "kind":"symbol",
                "scope":root, "expand":2, "retainRankedRender":true,
                "focus":{"target":format!("{}::FileWatcher.scheduleRetrySync", path.display())}});
            let first = dispatch_read_only("pi_nav_search", &args, &native, &context).unwrap();
            let origin = first.ranked_render_cursor.as_ref().unwrap();
            let retained = native.session.get_ranked_cursor(origin).unwrap();
            assert!(!retained.evidence.frame.as_ref().unwrap().exact);
            let selected = retained.evidence.collection.result().matches.iter()
                .find(|matched| matched.is_definition).unwrap();
            let callers = &retained.evidence.collection.lanes().unwrap().get(selected).unwrap().callers;
            let (index, caller) = callers.iter().enumerate()
                .find(|(_, caller)| caller.caller_range == Some((start, end))).unwrap();
            let key = continuation::GroupKey::Lane(lanes::target_key(selected), "callers", index);
            let required = caller_requirements(caller);
            for line in start..=end {
                assert!(required.contains(&(path.clone(), line)), "{safeguard}: lost whole-owner obligation {line}");
            }
            let fitted = dispatch_read_only("pi_nav_search", &serde_json::json!({"renderRanked":origin,
                "rankedRenderAllowance":1200}), &native, &context).unwrap();
            for (page, allowance) in [(&first, 4_000), (&fitted, 1_200)] {
                assert!(page.text.contains("whole recovery context withheld"), "{safeguard}: {}", page.text);
                assert!(page.text.contains(&format!("{}:{start}..{end}", path.display())), "{}", page.text);
                assert!(page.text.contains("read({path:"), "{}", page.text);
                assert!(page.text.contains("return this.ready;"), "usable sibling lost: {}", page.text);
                assert!(!page.text.contains("UNRELATED_SIBLING_SENTINEL"));
                let rows = page.structured["data"]["sourceRows"].as_array().unwrap();
                for row in rows {
                    let line = row["line"].as_u64().unwrap() as u32;
                    assert!(!(start..=end).contains(&line), "withheld body received source authority");
                    assert_eq!(row["text"], input[line as usize - 1]);
                }
                // The current gate rejects a predicted no-progress page before
                // advertising a public cursor; useful source and its private
                // retained origin remain available despite withheld context.
                assert!(page.structured["data"]["cursor"].is_null(), "nonprogress must not advertise another public cursor: {}", page.text);
                assert!(page.structured["data"]["remainingGroups"].as_u64().unwrap() > 0);
                assert_eq!(page.structured["completeness"]["complete"], false);
                assert!(page.ranked_render_unavailable.is_none(), "a useful partial page is not a whole-render refusal");
                assert_eq!(page.ranked_render_cursor.as_ref(), Some(origin));
                let composed = format_ranked_with_allowance(retained.evidence.collection.result(), &OutlineCache::new(),
                    retained.evidence.collection.lanes(), None, allowance).unwrap();
                assert!(!composed.receipt.complete.contains(&key), "caption completed recovery group");
                assert!(required.iter().all(|row| composed.receipt.source_requirements(&key).any(|known| known == row)),
                    "source safeguards must retain the whole owner's obligation");
                assert!(!composed.receipt.rows.get(&key).is_some_and(|rows| rows.iter().any(|fact| matches!(fact,
                    continuation::Delivery::Fulfilled(continuation::Obligation::Source((_, line))) if (start..=end).contains(line)))),
                    "a withheld operation cannot earn source credit");
            }
        }
    }

    #[test]
    fn withheld_recovery_caption_escapes_read_selector_for_odd_filenames() {
        // Identity/range stays human-readable; the read argument is rendered
        // with JSON string escaping so quotes/backslashes cannot break it.
        let caption = whole_recovery_withheld_caption(
            Path::new("/tmp/a\"b\\c.ts"),
            (7, 12),
            "whole owner exceeds the 4000-token whole-card safeguard",
        );
        assert!(
            caption.contains("whole recovery context withheld: /tmp/a\"b\\c.ts:7..12"),
            "{caption}"
        );
        assert!(
            caption.contains("Exact source: read({path: \"/tmp/a\\\"b\\\\c.ts:7..12\"})"),
            "{caption}"
        );
    }

    #[test]
    fn requested_test_caller_without_immediate_identity_withholds_assertion_context() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("case.test.ts");
        let source = "test('one', () => {\n  Wanted();\n  assert.equal(true, true);\n});\n";
        std::fs::write(&path, source).unwrap();
        let caller = callers::CallerMatch { path: path.clone(), line: 2,
            calling_function: "<anonymous>".into(), call_text: "Wanted();".into(),
            caller_range: Some((1, 4)), content: Arc::new(source.into()), site: None };
        let (caption, rows, withheld) = caller_lane_block_progress(&[&caller], None, true, &[], false,
            &mut scope::RenderScopeCache::default());
        assert!(withheld && rows.is_empty());
        assert!(caption.contains("line 2") && caption.contains("immediate callable byte identity not established"), "{caption}");
        assert!(caption.contains(&format!("Exact source: read({{path: \"{}:1..4\"}})", path.display())), "{caption}");
        assert!(!caption.contains("assert.equal"), "{caption}");
        assert_eq!(select_caller_context(&caller, true, &mut scope::RenderScopeCache::default()).required.len(), 4);
    }

    #[test]
    fn focused_retained_retry_operation_keeps_recovery_and_pending_requirements() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("watcher.ts");
        // FileWatcher retry witness: retain its guards, scoped input, both
        // failure paths and finalization. No indexed/prepared evidence is used.
        let source = r#"class FileWatcher {
  private scheduleRetrySync(delayMs: number): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flush();
    }, delayMs);
  }
  private async flush(): Promise<void> {
    if (this.syncing || this.stopped) return;
    this.syncStartedMs = Date.now();
    this.syncing = true;
    const scoped =
      !this.needsFullScan && this.pendingFiles.size > 0 && this.pendingFiles.size <= SCOPED_SYNC_MAX_PENDING
        ? [...this.pendingFiles.keys()]
        : undefined;
    try {
      const result = await this.syncFn(scoped);
      if (!scoped) this.needsFullScan = false;
      this.lockRetryCount = 0;
      this.syncFailureRetryCount = 0;
      for (const [filePath, info] of this.pendingFiles) {
        if (info.lastSeenMs <= this.syncStartedMs) {
          this.pendingFiles.delete(filePath);
        }
      }
      this.onSyncComplete?.(result);
    } catch (err) {
      if (err instanceof LockUnavailableError) {
        this.lockRetryCount += 1;
        logDebug('Watch sync skipped: file lock unavailable', {
          pendingFiles: this.pendingFiles.size,
          retryCount: this.lockRetryCount,
        });
        if (this.lockRetryCount > MAX_LOCK_RETRIES) {
          this.degrade('CodeGraph file lock held past the retry budget', {
            pendingFiles: this.pendingFiles.size, retryCount: this.lockRetryCount
          });
        }
      } else {
        this.lockRetryCount = 0;
        this.syncFailureRetryCount += 1;
        const error = err instanceof Error ? err : new Error(String(err));
        logWarn('Watch sync failed', {
          error: error.message,
          retryCount: this.syncFailureRetryCount,
        });
        this.onSyncError?.(error);
        if (this.syncFailureRetryCount > MAX_SYNC_FAILURE_RETRIES) {
          this.degrade('CodeGraph auto-sync disabled after repeated failures', {
            error: error.message, retryCount: this.syncFailureRetryCount
          });
        }
      }
    } finally {
      this.syncing = false;
      if (this.pendingFiles.size > 0 && !this.stopped) {
        const retryCount = Math.max(this.lockRetryCount, this.syncFailureRetryCount);
        if (retryCount > 0) {
          const retryDelayMs = Math.min(
            this.debounceMs * 2 ** Math.max(0, retryCount - 1),
            MAX_RETRY_BACKOFF_MS
          );
          this.scheduleRetrySync(retryDelayMs);
        } else {
          this.scheduleSync();
        }
      }
    }
  }
  unrelated() { UNRELATED_SIBLING_SENTINEL(); }
}
"#;
        std::fs::write(&path, source).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let args = serde_json::json!({
            "query":"FileWatcher.scheduleRetrySync", "kind":"symbol", "case":"smart",
            "scope":root, "visibility":"project", "expand":2, "retainRankedRender":true,
            "focus":{"target":format!("{}::FileWatcher.scheduleRetrySync", path.display())}
        });
        let output = dispatch_read_only("pi_nav_search", &args, &native, &context).unwrap();
        assert!(!output.text.contains("UNRELATED_SIBLING_SENTINEL"), "{}", output.text);
        assert!(output.text.contains("signature displayed above"), "{}", output.text);
        let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
        let input = source.lines().collect::<Vec<_>>();
        let start = input.iter().position(|line| line.contains("private async flush()")).unwrap();
        let end = input.iter().position(|line| line.contains("unrelated()")).unwrap();
        // The independently supplied operation, not renderer-derived expected
        // windows, defines the required guards/input/outcome/recovery evidence.
        for index in start..end {
            let line = (index + 1) as u64;
            assert!(rows.iter().any(|row| row["line"] == line && row["text"] == input[index]),
                "missing operation line {line}: {}\n{}", input[index], output.text);
            if index > start {
                assert!(output.text.contains(&format!("{line}: {}", input[index])), "missing displayed line {line}");
            }
        }
        let identities = rows.iter().map(|row| (row["path"].as_str().unwrap(), row["line"].as_u64().unwrap())).collect::<HashSet<_>>();
        assert_eq!(identities.len(), rows.len(), "source rows must not duplicate");
        for row in rows {
            assert_eq!(row["text"].as_str().unwrap(), input[row["line"].as_u64().unwrap() as usize - 1]);
        }
        assert_eq!(output.structured["data"]["remainingGroups"], 0);
        let origin = output.ranked_render_cursor.as_ref().unwrap();
        let retained = native.session.get_ranked_cursor(origin).unwrap();
        assert!(!retained.evidence.frame.as_ref().unwrap().exact, "focus must use the live fuzzy/focused route");
        assert!(retained.progress.complete.is_empty(), "private origin is not delivery credit");
        let refit = serde_json::json!({"renderRanked":origin, "rankedRenderAllowance":300});
        let pressured = dispatch_read_only("pi_nav_search", &refit, &native, &context).unwrap();
        assert!(!pressured.text.contains("const retryDelayMs"), "an unfit recovery operation must not become a tail window");
        assert!(pressured.structured["data"]["remainingGroups"].as_u64().unwrap() > 0);
        let cursor = pressured.structured["data"]["cursor"].as_str().unwrap();
        let pending = native.session.get_ranked_cursor(cursor).unwrap();
        assert!(!pending.progress.complete.iter().any(|key| matches!(key,
            continuation::GroupKey::Lane(_, "callers", _))), "signature/window is not recovery completion");
        let replay = dispatch_read_only("pi_nav_search", &refit, &native, &context).unwrap();
        assert_eq!(pressured.text, replay.text);
        assert_eq!(pressured.structured["data"]["sourceRows"], replay.structured["data"]["sourceRows"]);
        let resumed = dispatch_read_only("pi_nav_search", &serde_json::json!({"cursor":cursor}), &native, &context).unwrap();
        assert!(resumed.text.contains("if (this.syncing || this.stopped) return;"), "{}", resumed.text);
        assert_eq!(resumed.structured["data"]["remainingGroups"], 0);
        std::fs::write(&path, source.replace("this.syncing = true", "this.syncing = false")).unwrap();
        assert!(dispatch_read_only("pi_nav_search", &refit, &native, &context).is_err(), "changed source must invalidate private rendering");
    }

    #[test]
    fn focused_callee_context_includes_real_clean_path_operation() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("path-resolve.ts");
        let source = include_str!("../../../../src/core/path-resolve.ts");
        std::fs::write(&path, source).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        for query in ["resolvePath", "How does resolvePath handle an initial @ prefix?"] {
            let args = serde_json::json!({
                "query":query, "kind":"symbol", "case":"smart", "scope":root,
                "visibility":"project", "expand":2, "retainRankedRender":true,
                "focus":{"target":format!("{}::resolvePath", path.display()), "evidence":["callees"]}
            });
            let output = dispatch_read_only("pi_nav_search", &args, &native, &context).unwrap();
            let operation = source.lines().nth(10).unwrap();
            assert!(operation.contains("cleanPath("), "expected expandTilde cleanPath call: {operation}");
            assert!(output.text.contains(&format!("11: {operation}")), "{query}: {}", output.text);
            let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
            assert!(rows.iter().any(|row| row["line"] == 11 && row["text"] == operation));
            let identities = rows.iter().map(|row| (row["path"].as_str().unwrap(), row["line"].as_u64().unwrap())).collect::<HashSet<_>>();
            assert_eq!(identities.len(), rows.len());
        }
    }

    #[test]
    fn focused_callee_context_preserves_rust_and_go_rationale_comments() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        let mut missing = Vec::new();
        for (file, source, comment_line, operation) in [
            ("paths.rs", "/// A leading @ escapes shell interpolation; a second @ belongs to the path.\nfn clean_path(input: &str) -> &str {\n  input.strip_prefix('@').unwrap_or(input)\n}\npub fn resolve_path(input: &str) -> &str { clean_path(input) }\n", 1, "input.strip_prefix('@').unwrap_or(input)"),
            ("paths.go", "package paths\n// A leading @ escapes shell interpolation; a second @ belongs to the path.\nfunc clean_path(input string) string {\n  if len(input) > 0 && input[0] == '@' { return input[1:] }\n  return input\n}\nfunc resolve_path(input string) string { return clean_path(input) }\n", 2, "return input[1:]"),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let path = root.join(file);
            std::fs::write(&path, source).unwrap();
            let native = NativeSession::new(&root, false).unwrap();
            let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
            let output = dispatch_read_only("pi_nav_search", &serde_json::json!({
                "query":"resolve_path", "kind":"symbol", "scope":root, "retainRankedRender":true,
                "focus":{"target":format!("{}::resolve_path", path.display()), "evidence":["callees"]}
            }), &native, &context).unwrap();
            assert!(output.text.contains(operation), "the operation must remain visible: {}", output.text);
            let comment = source.lines().nth(comment_line - 1).unwrap();
            let rows = output.structured["data"]["sourceRows"].as_array().unwrap();
            if !output.text.contains(comment) || !rows.iter().any(|row| row["line"] == comment_line && row["text"] == comment) {
                missing.push(format!("{file}: missing certified rationale row {comment_line}\n{}", output.text));
            }
            assert!(output.text.contains("binding unverified"), "comment ownership must not upgrade binding certainty");
            let identities = rows.iter().map(|row| (row["path"].as_str().unwrap(), row["line"].as_u64().unwrap())).collect::<HashSet<_>>();
            assert_eq!(identities.len(), rows.len());
        }
        assert!(missing.is_empty(), "{}", missing.join("\n"));
    }

    #[test]
    fn focused_callee_comment_handoff_includes_the_withheld_rationale() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        for (file, source) in [
            ("paths.rs", format!("/// Rationale exceeds a source-row safeguard: {}\nfn clean_path(input: &str) -> &str {{\n  input.strip_prefix('@').unwrap_or(input)\n}}\npub fn resolve_path(input: &str) -> &str {{ clean_path(input) }}\n", "x".repeat(1100))),
            ("paths.ts", format!("/** Rationale exceeds a source-row safeguard: {} */\nfunction clean_path(input: string) {{\n  return input.startsWith('@') ? input.slice(1) : input;\n}}\nexport function resolve_path(input: string) {{ return clean_path(input); }}\n", "x".repeat(1100))),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let path = root.join(file);
            std::fs::write(&path, source).unwrap();
            let native = NativeSession::new(&root, false).unwrap();
            let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
            let output = dispatch_read_only("pi_nav_search", &serde_json::json!({
                "query":"resolve_path", "kind":"symbol", "scope":root, "retainRankedRender":true,
                "focus":{"target":format!("{}::resolve_path", path.display()), "evidence":["callees"]}
            }), &native, &context).unwrap();
            assert!(output.text.contains("callee form limited") || output.text.contains("callee context unavailable"), "{}", output.text);
            assert!(output.text.contains(&format!("{file}:1..4")), "the exact read must include the missing rationale, not just the declaration: {}", output.text);
            assert!(!output.structured["data"]["sourceRows"].as_array().unwrap().iter().any(|row| row["line"] == 1), "a read handoff is not displayed-source authority");
            if file == "paths.ts" {
                let retained = native.session.get_ranked_cursor(output.ranked_render_cursor.as_ref().unwrap()).unwrap();
                let collection = &retained.evidence.collection;
                let groups = requested_context_handoffs(collection.result(), collection.lanes(), &continuation::Progress::default(), false);
                assert!(groups.iter().flatten().any(|handoff| handoff.source.as_ref().is_some_and(|(file, start, end)| file == &path && *start == 1 && *end == 4)),
                    "compact selectors must retain the same comment-inclusive range as full captions");
            }
        }
    }

    #[test]
    fn focused_callee_context_retains_affordable_larger_operation() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("source.ts");
        let source = "function larger(input, fallback) {\n  if (typeof input !== 'string') {\n    throw new TypeError('path must be a string');\n  }\n  const original = input;\n  const cleaned = input.startsWith('@') ? input.slice(1) : input;\n  let normalized;\n  try {\n    normalized = cleaned.normalize();\n  } catch (error) {\n    if (!fallback) {\n      throw error;\n    }\n    normalized = fallback;\n  }\n  if (!normalized) {\n    return { path: original, changed: false };\n  }\n  return { path: normalized, changed: normalized !== original };\n}\nfunction independent(input) {\n  return input + 1;\n}\nfunction Target(input) { return larger(input, '.') + independent(input); }\n";
        std::fs::write(&path, &source).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let args = serde_json::json!({"query":"Target", "kind":"symbol", "case":"smart", "scope":root,
            "visibility":"project", "expand":2, "retainRankedRender":true,
            "focus":{"target":format!("{}::Target", path.display()), "evidence":["callees"]}});
        let output = dispatch_read_only("pi_nav_search", &args, &native, &context).unwrap();
        assert!(source.lines().take_while(|line| !line.starts_with("function independent")).count() > 15);
        for operation in ["const original = input;", "if (!fallback)", "throw error;", "return { path: normalized, changed: normalized !== original };"] {
            assert!(output.text.contains(operation), "missing coherent operation {operation}: {}", output.text);
        }
        assert!(output.text.contains("return input + 1;"));
        assert_eq!(output.structured["data"]["remainingGroups"], 0, "an affordable larger operation is not unsupported: {}", output.text);
        // Complete source already shown elsewhere on the page is evidence,
        // even when this owner is too large for the compact-operation form.
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        let candidate = &bundle.get(target).unwrap().connections.iter().find(|connection| connection.site.name == "larger").unwrap().candidates[0];
        let covered = source.lines().take(candidate.end_line as usize).enumerate().map(|(index, text)| RenderedSourceRow {
            path: path.clone(), line: index as u32 + 1, text: text.into(),
        }).collect::<Vec<_>>();
        let mut syntax = scope::RenderScopeCache::default();
        let (text, added) = callee_lane_block_cached(candidate, &result, &covered.iter().collect::<Vec<_>>(), &mut syntax, true).unwrap();
        assert!(added.is_empty());
        assert!(!text.contains("callee context pending"), "actual row coverage is not a function-level guess: {text}");
        assert_eq!(callee_requirements_cached(candidate, &result, &mut syntax, true).len(), candidate.end_line as usize);
    }

    #[test]
    fn focused_callee_context_unions_comments_and_already_displayed_rows() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("source.ts");
        let source = "// Preserve the original input when normalization fails.\nfunction normalize(input) {\n  if (!input) return input;\n  const original = input;\n  try {\n    const result = input.trim();\n    return result;\n  } catch {\n    return original;\n  }\n}\nfunction Target(input) { return normalize(input); }\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callees".into()]);
        let candidate = &bundle.get(target).unwrap().connections.iter().find(|connection| connection.site.name == "normalize").unwrap().candidates[0];
        let mut syntax = scope::RenderScopeCache::default();
        let signature = RenderedSourceRow { path: path.clone(), line: 2, text: source.lines().nth(1).unwrap().into() };
        let (text, added) = callee_lane_block_cached(candidate, &result, &[&signature], &mut syntax, true).unwrap();
        assert!(text.contains("signature displayed above"), "{text}");
        assert!(text.contains("1: // Preserve the original input"), "{text}");
        assert!(!added.iter().any(|row| row.line == 2));
        for line in 3..=11 { assert!(added.iter().any(|row| row.line == line), "missing operation row {line}: {text}"); }
        let mut covered = vec![signature];
        covered.extend(added);
        let (text, added) = callee_lane_block_cached(candidate, &result, &covered.iter().collect::<Vec<_>>(), &mut syntax, true).unwrap();
        assert!(added.is_empty(), "same-page source must be unioned: {text}");
        let required = callee_requirements_cached(candidate, &result, &mut syntax, true);
        assert_eq!(required.len(), 11, "comments and complete coherent operation own completion");
        let mut output = String::new();
        let mut receipt = continuation::Progress::default();
        append_ranked_lanes(&mut output, &mut covered, &result, target, &bundle, None, 2000, None, &mut receipt, &mut syntax);
        assert!(bundle.group_keys(target).iter().all(|key| receipt.complete.contains(key)), "already-covered source must still complete the relationship: {output}");
    }

    #[test]
    fn focused_callee_context_pressure_keeps_independent_evidence_and_continues() {
        use crate::dispatch::{dispatch_read_only, NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("source.ts");
        let mut source = String::from("/**\n");
        for _ in 0..12 { writeln!(source, " * {}", "An authored failure and ownership contract. ".repeat(8)).unwrap(); }
        source.push_str(" */\nfunction expensive(input) {\n  return input.trim();\n}\nfunction independent(input) {\n  return input + 1;\n}\nfunction Target(input) { return expensive(input) + independent(input); }\n");
        std::fs::write(&path, &source).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let args = serde_json::json!({"query":"Target", "kind":"symbol", "case":"smart", "scope":root,
            "visibility":"project", "expand":2, "retainRankedRender":true,
            "focus":{"target":format!("{}::Target", path.display()), "evidence":["callees"]}});
        let initial = dispatch_read_only("pi_nav_search", &args, &native, &context).unwrap();
        let origin = initial.ranked_render_cursor.as_ref().unwrap();
        let refit = serde_json::json!({"renderRanked":origin,"rankedRenderAllowance":450});
        let first = dispatch_read_only("pi_nav_search", &refit, &native, &context).unwrap();
        assert!(first.text.contains("return input + 1;"), "independent affordable operation must survive: {}", first.text);
        assert!(!first.text.contains("return input.trim();"), "this operation and its comments exceed the allowance: {}", first.text);
        assert!(first.text.contains("function expensive(input)"), "retain an affordable minimum: {}", first.text);
        assert!(first.text.contains("header-only form"), "{}", first.text);
        assert!(first.structured["data"]["remainingGroups"].as_u64().unwrap() > 0);
        let cursor = first.structured["data"]["cursor"].as_str().expect("undelivered context must remain pageable");
        let retained = native.session.get_ranked_cursor(cursor).unwrap();
        assert!(!retained.progress.complete.contains(&continuation::GroupKey::Lane(
            lanes::target_key(exact_primary_definition(retained.evidence.collection.result()).unwrap()), "connections", 0)), "signature is not rich context");
        let next = dispatch_read_only("pi_nav_search", &serde_json::json!({"cursor":cursor}), &native, &context).unwrap();
        assert!(next.text.contains("return input.trim();"), "{}", next.text);
        assert!(next.text.contains("An authored failure and ownership contract."));
        assert_eq!(next.structured["data"]["remainingGroups"], 0, "{}", next.text);
        // The prepared-definition carrier uses the same context and receipt
        // owner; this is a renderer seam test, not indexed collection proof.
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let live = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        let definitions = live.get(target).unwrap().connections.iter().flat_map(|connection| connection.candidates.iter().cloned()).collect();
        let mut prepared = lanes::LaneBundle::from_prepared(target,
            lanes::SymbolLanes { callees: definitions, ..Default::default() }, "function".into(), None);
        prepared.focus(&["callees".into()]);
        let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        let mut syntax = scope::RenderScopeCache::default();
        append_ranked_lanes(&mut text, &mut rows, &result, target, &prepared, None, 450, None, &mut receipt, &mut syntax);
        assert!(text.contains("function expensive(input)") && text.contains("header-only form"), "{text}");
        assert!(text.contains("return input + 1;") && !text.contains("return input.trim();"), "{text}");
        let pending = continuation::GroupKey::Lane(lanes::target_key(target), "callees", 0);
        assert!(!receipt.complete.contains(&pending));
        let (mut next_text, mut next_rows, mut next_receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        append_ranked_lanes(&mut next_text, &mut next_rows, &result, target, &prepared, None, 3000, Some(&receipt), &mut next_receipt, &mut syntax);
        assert!(next_text.contains("return input.trim();"), "{next_text}");
        assert!(next_receipt.complete.contains(&pending));
    }

    #[test]
    fn connected_pressure_preserves_consequence_before_breadth_and_advances_retained_groups() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        std::fs::write(root.join("items.ts"), "export function recordRemoval(key) { return key; }\nexport function prune(records, now = Date.now()) {\n  for (const [key, entry] of records) {\n    if (entry.deadline < now) { records.delete(key); recordRemoval(key); }\n  }\n}\n").unwrap();
        let caller_path = root.join("lookup.ts");
        let mut caller_source = String::from("import { prune } from './items';\nexport function lookup(records, key) {\n  prune(records);\n  return records.get(key);\n}\n");
        for index in 0..80 { writeln!(caller_source, "export function additionalLookup{index}(records) {{ prune(records); }}").unwrap(); }
        std::fs::write(&caller_path, &caller_source).unwrap();
        std::fs::write(root.join("z.ts"), "export function sweep(records) { return records.size; }\nexport function consumer(records) {\n  const count = sweep(records);\n  return count + 1;\n}\n").unwrap();
        let mut result = symbol::search("prune", &root, None, None, false).unwrap();
        result.matches.retain(|matched| matched.is_definition);
        let target = exact_primary_definition(&result).unwrap().clone();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let cache = OutlineCache::new();
        let mut bundle = lanes::collect(&[&target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        // Model the actual indexed/live seam, including the untrimmed row.
        // No producer/model proof is claimed by this renderer fixture.
        let indexed = callers::find_callers_treesitter_batch(&caller_path, &HashSet::from(["prune".into()]),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), &caller_source, crate::types::Lang::TypeScript)
            .into_iter().map(|(_, mut caller)| {
                caller.call_text = caller_source.lines().nth(caller.line as usize - 1).unwrap().into();
                caller
            }).collect();
        bundle.enrich(lanes::LaneBundle::from_prepared(&target, lanes::SymbolLanes {
            callers: indexed, ..Default::default()
        }, "function".into(), None));
        assert_eq!(bundle.get(&target).unwrap().callers.len(), 81);
        for mode in ["known", "discovery", "focus"] {
            let mut current = result.clone();
            let mut connected = bundle.clone();
            if mode == "discovery" {
                current.query = "expiration cleanup".into();
                let other = symbol::search("sweep", &root, None, None, false).unwrap();
                current.matches.push(exact_primary_definition(&other).unwrap().clone());
                let other_bundle = lanes::collect(&[current.matches.last().unwrap()], &current,
                    &native.bloom, crate::walk::Visibility::Project, &[], &context).unwrap();
                // Card bundles isolate each already-selected identity.
                connected = lanes::LaneBundle::from_prepared_cards(vec![connected, other_bundle]);
            }
            if mode == "focus" { connected.focus(&["callers".into(), "documentation".into()]); }
            for allowance in [1200, 2400] {
                let rendered = if mode == "known" {
                    format_exact_ranked_card_with_allowance(&current, &cache, None, Some(&connected), allowance)
                } else { format_ranked_with_allowance(&current, &cache, Some(&connected), None, allowance) }.unwrap();
                assert!(rendered.text.contains("entry.deadline < now"), "{mode}: {}", rendered.text);
                assert!(rendered.text.contains("return records.get(key)"), "{mode}: {}", rendered.text);
                assert!(rendered.text.contains("function recordRemoval"), "{mode}: {}", rendered.text);
                assert_eq!(rendered.text.matches("lookup [2..5]: call \"prune\" at 3:3 — source shown").count(), 1, "{}", rendered.text);
                if mode == "discovery" {
                    assert!(rendered.text.contains("function sweep"), "{}", rendered.text);
                    assert!(rendered.text.contains("return count + 1"), "{}", rendered.text);
                }
                let mut unique = HashSet::new();
                for row in &rendered.source_rows {
                    assert!(unique.insert((row.path.clone(), row.line)), "duplicate source row");
                    assert_eq!(std::fs::read_to_string(&row.path).unwrap().lines().nth(row.line as usize - 1), Some(row.text.as_str()));
                }
                let keys = bundle.group_keys(&target);
                assert!(keys.iter().any(|key| !rendered.receipt.complete.contains(key)), "pressure must leave retained groups");
                let last = bundle.get(&target).unwrap().callers.iter()
                    .position(|caller| caller.calling_function == "additionalLookup79").unwrap();
                let pending = continuation::GroupKey::Lane(lanes::target_key(&target), "callers", last);
                assert!(!rendered.receipt.complete.contains(&pending));
                assert!(!rendered.source_rows.iter().any(|row| row.path == caller_path && row.line == 85));
                let next = format_ranked_with_allowance(&current, &cache, Some(&connected), Some(&rendered.receipt), allowance).unwrap();
                assert!(next.receipt.complete.iter().any(|key| !rendered.receipt.complete.contains(key)), "retained page must advance: {}", next.text);
                assert!(!next.text.contains("lookup [2..5]: call"), "completed caller repeated: {}", next.text);
            }
        }
    }

    #[test]
    fn fuzzy_connections_heading_tracks_adjacent_target_evidence() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let alpha_path = root.join("alpha.ts");
        let beta_path = root.join("beta.ts");
        std::fs::write(&alpha_path, "export function Alpha() { return 1; }\n").unwrap();
        std::fs::write(&beta_path, "export function Beta() { return 2; }\n").unwrap();
        let mut result = symbol::search("Alpha", &root, None, None, false).unwrap();
        result.matches.retain(|matched| matched.is_definition);
        let alpha = exact_primary_definition(&result).unwrap().clone();
        let other = symbol::search("Beta", &root, None, None, false).unwrap();
        let beta = exact_primary_definition(&other).unwrap().clone();
        result.query = "Alpha|Beta".into();

        let mut alpha_evidence = lanes::SymbolLanes::default();
        alpha_evidence.connection_notes.push("alpha breadth annotation".into());
        let alpha_bundle = lanes::LaneBundle::from_prepared(&alpha, alpha_evidence, "function".into(), None);
        let beta_evidence = lanes::SymbolLanes::default();
        let beta_bundle = lanes::LaneBundle::from_prepared(&beta, beta_evidence, "function".into(), None);
        let cache = OutlineCache::new();

        let one = format_fuzzy_result_typed(&result, &cache, None, Some(&alpha_bundle)).unwrap();
        let blocks = one.text.split("\n\nconnections for ").skip(1).collect::<Vec<_>>();
        assert_eq!(blocks.len(), 1, "{}", one.text);
        assert!(blocks[0].contains("callers: no additional call candidate"), "{}", one.text);
        assert!(blocks[0].contains("alpha breadth annotation"), "{}", one.text);

        result.matches.push(beta);
        let both = lanes::LaneBundle::from_prepared_cards(vec![alpha_bundle, beta_bundle]);
        let many = format_fuzzy_result_typed(&result, &cache, None, Some(&both)).unwrap();
        let blocks = many.text.split("\n\nconnections for ").skip(1).collect::<Vec<_>>();
        assert_eq!(blocks.len(), 3, "{}", many.text);
        assert!(blocks[0].starts_with("Alpha — alpha.ts:"), "{}", many.text);
        assert!(blocks[0].contains("callers: no additional call candidate"), "{}", many.text);
        assert!(!blocks[0].contains("alpha breadth annotation"), "{}", many.text);
        assert!(blocks[1].starts_with("Beta — beta.ts:"), "{}", many.text);
        assert!(blocks[1].contains("callers: no additional call candidate"), "{}", many.text);
        assert!(!blocks[1].contains("alpha breadth annotation"), "{}", many.text);
        assert!(blocks[2].starts_with("Alpha — alpha.ts:"), "{}", many.text);
        assert!(blocks[2].contains("alpha breadth annotation"), "{}", many.text);
    }

    #[test]
    fn ranked_render_shares_one_parse_across_same_source_cards_and_refits() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("shared.ts");
        std::fs::write(&path, "export function Alpha() { return 1; }\nexport function Beta() { return Alpha(); }\n").unwrap();
        let mut result = symbol::search("Alpha", &root, None, None, false).unwrap();
        result.matches.retain(|matched| matched.is_definition);
        let alpha = exact_primary_definition(&result).unwrap().clone();
        let alpha_lane = lanes::LaneBundle::from_prepared(&alpha, lanes::SymbolLanes::default(), "function".into(), None);
        let outline = OutlineCache::new();
        let exact = format_exact_ranked_card_with_allowance(&result, &outline, None, Some(&alpha_lane), 4000).unwrap();
        assert!(exact.source_rows.iter().any(|row| row.path == path && row.line == 1));
        let other = symbol::search("Beta", &root, None, None, false).unwrap();
        let beta = exact_primary_definition(&other).unwrap().clone();
        let beta_lane = lanes::LaneBundle::from_prepared(&beta, lanes::SymbolLanes::default(), "function".into(), None);
        result.matches.push(beta);
        result.query = "Alpha|Beta".into();
        let lanes = lanes::LaneBundle::from_prepared_cards(vec![alpha_lane, beta_lane]);
        for allowance in [4000, 3000] {
            let mut syntax = scope::RenderScopeCache::default();
            let rendered = format_fuzzy_cards_cached(&result, &outline, None, Some(&lanes), None, None, allowance, &mut syntax).unwrap();
            assert!(rendered.source_rows.iter().any(|row| row.path == path && row.line == 1), "{}", rendered.text);
            assert!(rendered.source_rows.iter().any(|row| row.path == path && row.line == 2), "{}", rendered.text);
            assert_eq!(syntax.parse_attempts(), 1, "both declarations and their lanes share one render-local source tree");
        }
    }

    #[test]
    fn call_evidence_tail_only_shares_adjacent_unchanged_context() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        for change in ["none", "external-section", "later-section", "target", "file", "origin", "basis", "callee-file", "callee-file-then-same-file"] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let path = root.join("calls.rs");
            let source = "pub fn CaptureValue(value: &mut Vec<String>) {\n    value.len();\n    value.clear();\n    sink(value);\n}\nfn sink(value: &mut Vec<String>) {}\n";
            std::fs::write(&path, source).unwrap();
            let result = symbol::search("CaptureValue", &path, None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            let native = NativeSession::new(&root, false).unwrap();
            let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
            let live = lanes::collect(&[target], &result, &native.bloom,
                crate::walk::Visibility::Project, &[], &context).unwrap();
            let mut evidence = live.get(target).unwrap().clone();
            assert_eq!(evidence.connections.len(), 3);
            let other = root.join("other.rs");
            std::fs::write(&other, source).unwrap();
            result.sources.read_text(&other).unwrap();
            if change.starts_with("callee-file") {
                for candidate in evidence.connections.iter_mut().flat_map(|connection| &mut connection.candidates) {
                    candidate.file = other.clone();
                    candidate.declaration = None;
                }
            }
            if change == "later-section" {
                evidence.stored_connections.push(lanes::StoredConnection {
                    kind: "reference".into(), heading: "intervening section", note: "different context".into(),
                    source: None, definition: None,
                });
            }
            let bundle = lanes::LaneBundle::from_prepared(target, evidence.clone(), "function".into(), None);
            let (mut text, mut rows, mut receipt, mut tail) =
                (String::new(), Vec::new(), continuation::Progress::default(), None);
            let mut syntax = scope::RenderScopeCache::default();
            append_ranked_lane_pass(&mut text, &mut rows, &result, target, &bundle, None,
                4000, None, &mut receipt, true, &mut tail, &mut Vec::new(), &mut syntax, false);
            assert!(text.contains("call \"sink\" at 4:5 — source shown"));
            assert!(!text.contains("call \"len\" at"), "representative order changed");
            if change == "external-section" { text.push_str("\n\nintervening section: unrelated context\n"); }
            for connection in evidence.connections.iter_mut().filter(|connection| connection.candidates.is_empty()) {
                match change {
                    "file" | "callee-file-then-same-file" => connection.path = other.clone(),
                    "origin" => connection.origin = "other source origin; ownership unverified",
                    "basis" => connection.basis = "other candidate basis; binding unverified",
                    _ => {},
                }
            }
            let mut next_target = target.clone();
            if change == "target" { next_target.path = other.clone(); }
            let next = lanes::LaneBundle::from_prepared(&next_target, evidence, "function".into(), None);
            let prior = receipt.clone();
            append_ranked_lane_pass(&mut text, &mut rows, &result, &next_target, &next, None,
                4000, Some(&prior), &mut receipt, false, &mut tail, &mut Vec::new(), &mut syntax, false);
            assert_eq!(text.matches("call evidence —").count(), if change == "none" || change == "basis" { 1 } else { 2 }, "{change}: {text}");
            if change == "basis" {
                assert!(text.contains("    other candidate basis; binding unverified\n"), "{change}: {text}");
            }
            assert!(text.contains("call \"len\" at 2:5 — source shown"), "{change}: {text}");
            assert!(text.contains("call \"clear\" at 3:5 — source shown"), "{change}: {text}");
            if change == "callee-file" {
                assert_eq!(text.matches(&format!("  {}:\n", rel(&path, &result.scope))).count(), 2, "{text}");
            }
            let identities = rows.iter().map(|row| (&row.path, row.line)).collect::<HashSet<_>>();
            assert_eq!(identities.len(), rows.len(), "{change}: duplicate source rows");
            for row in &rows { assert_eq!(row.text, source.lines().nth(row.line as usize - 1).unwrap()); }
            for index in 0..3 {
                assert!(receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(&next_target), "connections", index)), "{change}: lost group credit");
            }
        }
    }

    fn assert_representative_skips_unadmitted(facet: &'static str) {
        for failure in ["budget", "undisplayable", "missing-source"] {
            if facet == "callers" && failure == "missing-source" { continue; }
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let target_path = root.join("target.ts");
            let bad_path = root.join("a.ts");
            let good_path = root.join("b.ts");
            let target_source = "export function Target() { Oversized(); Affordable(); }\n";
            let bad_source = if failure == "budget" {
                format!("export function Oversized(\n{}) {{\n  Target();\n  return 0;\n}}\n",
                    (0..100).map(|index| format!("  parameter{index}: string,\n")).collect::<String>())
            } else {
                format!("export function Oversized({}: string) {{\n  Target();\n  return 0;\n}}\n", "x".repeat(RANKED_SOURCE_LINE_BYTES + 1))
            };
            let good_source = "export function Affordable() {\n  Target();\n  return 42;\n}\n";
            for (path, source) in [(&target_path, target_source), (&bad_path, bad_source.as_str()), (&good_path, good_source)] {
                std::fs::write(path, source).unwrap();
            }
            let result = symbol::search("Target", &target_path, None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            result.sources.read_text(&good_path).unwrap();
            if failure != "missing-source" { result.sources.read_text(&bad_path).unwrap(); }
            let language = tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into();
            let candidate = |path: &Path, name: &str, content: &str| callees::DeclarationCandidate {
                file: path.into(), name: name.into(), start_line: 1,
                end_line: content.lines().count() as u32, signature: None, declaration: None,
            };
            let bad = candidate(&bad_path, "Oversized", &bad_source);
            let good = candidate(&good_path, "Affordable", good_source);
            let mut evidence = lanes::SymbolLanes::default();
            match facet {
                "callers" => {
                    for (path, source) in [(&bad_path, bad_source.as_str()), (&good_path, good_source)] {
                        evidence.callers.extend(callers::find_callers_treesitter_batch(path,
                            &HashSet::from(["Target".into()]), &language, source, crate::types::Lang::TypeScript)
                            .into_iter().map(|(_, caller)| caller));
                    }
                }
                "callees" => evidence.callees = vec![bad, good],
                "connections" => {
                    let calls = callers::find_callers_treesitter_batch(&target_path,
                        &HashSet::from(["Oversized".into(), "Affordable".into()]), &language,
                        target_source, crate::types::Lang::TypeScript);
                    for ((_, caller), candidate) in calls.into_iter().zip([bad, good]) {
                        evidence.connections.push(callees::CallConnection {
                            path: target_path.clone(), site: caller.site.unwrap(), origin: "direct origin",
                            candidates: vec![candidate], basis: "declaration candidate; binding unverified",
                        });
                    }
                }
                _ => unreachable!(),
            }
            let bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
            let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
            append_ranked_lane_pass(&mut text, &mut rows, &result, target, &bundle, None,
                300, None, &mut receipt, true, &mut None, &mut Vec::new(), &mut scope::RenderScopeCache::default(), false);
            assert!(rows.iter().any(|row| row.path == good_path && row.line == 1), "{facet}/{failure}: {text}");
            if facet == "callers" { assert!(text.contains("return 42"), "{failure}: {text}"); }
            assert!(!receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(target), facet, 0)));
            assert!(receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(target), facet, 1)), "{facet}/{failure}: {text}");
        }
    }

    #[test]
    fn deferred_shared_callee_completes_prior_roles_without_locator_only_text() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let path = root.join("target.ts");
        let source = "function Target(value: number) {\n  shared(value); shared(value);\n  small(value);\n  impossible(value);\n}\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Target", &path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let mut shared = "function shared(value: number) {\n".to_string();
        for index in 0..100 { writeln!(shared, "  value = ((value + {index}) ^ 17) >>> 0;").unwrap(); }
        shared.push_str("  return value;\n}\n");
        let definitions = [("shared", shared), ("small", "function small(value: number) {\n  return value + 1;\n}\n".to_string()),
            ("impossible", format!("function impossible(value: number) {{\n  return '{}';\n}}\n", "x".repeat(1100)))];
        let calls = callers::find_callers_treesitter_batch(&path,
            &definitions.iter().map(|(name, _)| (*name).to_string()).collect(),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), source, crate::types::Lang::TypeScript);
        let mut evidence = lanes::SymbolLanes::default();
        for (name, content) in &definitions {
            let file = root.join(format!("{name}.ts"));
            std::fs::write(&file, content).unwrap(); result.sources.read_text(&file).unwrap();
            for (_, caller) in calls.iter().filter(|(called, _)| called == name) {
                evidence.connections.push(callees::CallConnection { path: path.clone(), site: caller.site.clone().unwrap(),
                    origin: "direct origin", basis: "binding unverified", candidates: vec![callees::DeclarationCandidate {
                        file: file.clone(), name: (*name).into(), start_line: 1, end_line: content.lines().count() as u32,
                        signature: None, declaration: None }] });
            }
        }
        let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        bundle.focus(&["callees".into()]);
        let page = |allowance, prior: Option<&continuation::Progress>| {
            let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
            append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle, None, allowance, prior, &mut receipt,
                &mut scope::RenderScopeCache::default());
            (text, rows, receipt)
        };
        let (first, _, prior) = page(700, None);
        let key = |index| continuation::GroupKey::Lane(lanes::target_key(target), "connections", index);
        for index in [0, 1] {
            assert!(prior.required.contains_key(&key(index)), "both source roles must really be represented: {first}");
            assert!(!prior.complete.contains(&key(index)), "both shared operations must really be deferred: {first}");
        }
        assert!(prior.complete.contains(&key(2)), "independent coherent source must survive: {first}");
        let (second, rows, next) = page(4000, Some(&prior));
        assert!(next.complete.contains(&key(0)) && next.complete.contains(&key(1)), "{second}");
        assert!(!next.complete.contains(&key(3)));
        assert_eq!(second.matches("call \"shared\" at 2:3 — source shown").count(), 1, "a prior role can complete from genuinely shared new source, without another locator: {second}");
        assert!(rows.iter().any(|row| row.path == root.join("shared.ts") && row.text.contains("return value;")));
    }


    #[test]
    fn representative_skips_unadmitted_callers() { assert_representative_skips_unadmitted("callers"); }
    #[test]
    fn representative_skips_unadmitted_callees() { assert_representative_skips_unadmitted("callees"); }
    #[test]
    fn representative_skips_unadmitted_connections() { assert_representative_skips_unadmitted("connections"); }

    #[test]
    fn deferred_callee_context_owns_cross_file_framing_and_shared_rows() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let target_path = root.join("target.ts");
        let foreign_path = root.join("foreign.ts");
        let target_source = "function Target(value: number) {\n  Same(value);\n  Cross(value);\n  Same(value);\n}\nfunction Same(value: number) {\n  return value;\n}\n/** Local rationale. */\nfunction Cross(value: number) {\n  return value + 1;\n}\n";
        let foreign_source = "/** Foreign rationale. */\nfunction Cross(value: number) {\n  return value + 2;\n}\n";
        std::fs::write(&target_path, target_source).unwrap();
        std::fs::write(&foreign_path, foreign_source).unwrap();
        let result = symbol::search("Target", &target_path, None, None, false).unwrap();
        result.sources.read_text(&foreign_path).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let calls = callers::find_callers_treesitter_batch(&target_path, &HashSet::from(["Same".into(), "Cross".into()]),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), target_source, crate::types::Lang::TypeScript);
        let candidate = |file: &PathBuf, name: &str, start_line, end_line| callees::DeclarationCandidate {
            file: file.clone(), name: name.into(), start_line, end_line, signature: None, declaration: None,
        };
        let mut evidence = lanes::SymbolLanes::default();
        for (name, line) in [("Same", 2), ("Cross", 3), ("Same", 4)] {
            let candidates = if name == "Same" { vec![candidate(&target_path, name, 6, 8)] } else {
                vec![candidate(&target_path, name, 10, 12), candidate(&foreign_path, name, 2, 4)]
            };
            evidence.connections.push(callees::CallConnection { path: target_path.clone(),
                site: calls.iter().find(|(called, caller)| called == name && caller.line == line).unwrap().1.site.clone().unwrap(),
                origin: "direct origin", basis: "same-name alternatives; binding unverified", candidates });
        }
        let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        bundle.focus(&["callees".into()]);
        let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        let mut syntax = scope::RenderScopeCache::default();
        append_ranked_lane_pass(&mut text, &mut rows, &result, target, &bundle, None, 4000, None,
            &mut receipt, false, &mut None, &mut Vec::new(), &mut syntax, false);
        let baseline = text.clone();
        let baseline_rows = rows.clone();
        assert_eq!(baseline.matches("call \"Same\" at ").count(), 2);
        assert_eq!(baseline.matches("same-name alternatives; binding unverified").count(), 2,
            "adjacent records must exercise shared basis framing before the cross-file reset");
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "connections", 1);
        let connection = &bundle.get(target).unwrap().connections[1];
        let required = receipt.required[&key].iter().cloned().collect::<Vec<_>>();
        let prefix = format!("\ncandidate context — direct origin; role/binding above:\n  {}:\n", rel(&target_path, &result.scope));
        let before = receipt.clone();
        let (mut priced_text, mut priced_rows, mut priced_receipt) = (text.clone(), rows.clone(), receipt.clone());
        assert!(admit_callee_candidate(&mut priced_text, &mut priced_rows, &mut priced_receipt, &key, 0, 2,
            &connection.candidates[0], Some(connection), &prefix, &required, &result, true, true, false,
            4000, 0, None, &mut syntax));
        let exact_cost = estimate_tokens(priced_text.len() as u64);
        assert!(!admit_callee_candidate(&mut text, &mut rows, &mut receipt, &key, 0, 2,
            &connection.candidates[0], Some(connection), &prefix, &required, &result, true, true, false,
            exact_cost - 1, 0, None, &mut syntax));
        assert_eq!(text, baseline, "unpriced framing crossed the allowance");
        assert_eq!(receipt, before, "rejected context earned progress");
        assert_eq!(rows.len(), baseline_rows.len(), "rejected context earned source");
        // Rejection before the FIRST form must not install any carrier promises.
        let (mut empty_text, mut empty_rows, mut empty_receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        assert!(!admit_callee_candidate(&mut empty_text, &mut empty_rows, &mut empty_receipt, &key, 0, 2,
            &connection.candidates[0], Some(connection), &prefix, &required, &result, true, true, true,
            1, 0, None, &mut syntax));
        assert!(empty_text.is_empty() && empty_rows.is_empty());
        assert_eq!(empty_receipt, continuation::Progress::default());
        assert!(admit_callee_candidate(&mut text, &mut rows, &mut receipt, &key, 0, 2,
            &connection.candidates[0], Some(connection), &prefix, &required, &result, true, true, false,
            exact_cost, 0, None, &mut syntax));
        assert!(estimate_tokens(text.len() as u64) <= exact_cost);
        assert!(!receipt.complete.contains(&key), "one coherent candidate cannot complete its carrier");
        assert!(admit_callee_candidate(&mut text, &mut rows, &mut receipt, &key, 1, 2,
            &connection.candidates[1], Some(connection), &prefix, &required, &result, true, true, false,
            4000, 0, None, &mut syntax));
        assert!(receipt.complete.contains(&key));
        assert!(text.starts_with(&baseline), "candidate admission altered independent evidence");
        for row in &baseline_rows { assert!(rows.iter().any(|next| next.path == row.path && next.line == row.line)); }
        let mut current_path = None;
        let mut visible = HashSet::new();
        for line in text.lines() {
            for path in [&target_path, &foreign_path] {
                if line == format!("  {}:", rel(path, &result.scope)) { current_path = Some(path); }
            }
            let source = line.trim_start();
            let number = source.split(':').next().unwrap().trim_start_matches('[').split("..").next().unwrap();
            if let Ok(number) = number.parse::<u32>() {
                let path = current_path.expect("source row lacks a file heading");
                assert!(visible.insert((path.clone(), number)), "duplicate/shared source row");
                let expected = result.sources.retained_text(path).unwrap();
                assert_eq!(source.split_once(": ").unwrap().1, expected.lines().nth(number as usize - 1).unwrap(),
                    "source text inherited the wrong file framing");
            }
        }
        for path in [&target_path, &foreign_path] {
            let line = if path == &target_path { 11 } else { 3 };
            assert!(visible.contains(&(path.clone(), line)), "missing coherent context");
        }
        assert!(text.contains("Local rationale") && text.contains("Foreign rationale"));
    }

    #[test]
    fn same_page_deferred_context_preserves_roles_without_repeating_admitted_qualification() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let target_path = root.join("target.ts");
        let foreign_path = root.join("foreign.ts");
        let target_source = "function Target(value: number) {\n  Same(value);\n  Cross(value);\n  Same(value);\n}\nfunction Same(value: number) {\n  return value;\n}\n/** Local negative-value guard. */\nfunction Cross(value: number) {\n  if (value < 0) {\n    return -1;\n  }\n  return value + 1;\n}\n";
        let foreign_source = "/** Foreign zero-value guard. */\nfunction Cross(value: number) {\n  if (value === 0) {\n    return 2;\n  }\n  return value + 2;\n}\n";
        std::fs::write(&target_path, target_source).unwrap();
        std::fs::write(&foreign_path, foreign_source).unwrap();
        let result = symbol::search("Target", &target_path, None, None, false).unwrap();
        result.sources.read_text(&foreign_path).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let calls = callers::find_callers_treesitter_batch(&target_path, &HashSet::from(["Same".into(), "Cross".into()]),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), target_source, crate::types::Lang::TypeScript);
        let candidate = |file: &PathBuf, name: &str, start_line, end_line| callees::DeclarationCandidate {
            file: file.clone(), name: name.into(), start_line, end_line, signature: None, declaration: None,
        };
        let mut evidence = lanes::SymbolLanes::default();
        for (name, line, origin, basis) in [
            ("Same", 2, "live first site", "same-file candidate; binding unverified"),
            ("Cross", 3, "live alternatives", "live same-name candidates; binding unverified"),
            ("Cross", 3, "prepared alternatives", "prepared same-name candidates; binding unverified"),
            ("Same", 4, "live distinct site", "distinct call site; binding unverified"),
        ] {
            let candidates = if name == "Same" { vec![candidate(&target_path, name, 6, 8)] } else {
                vec![candidate(&target_path, name, 10, 15), candidate(&foreign_path, name, 2, 7)]
            };
            evidence.connections.push(callees::CallConnection { path: target_path.clone(),
                site: calls.iter().find(|(called, caller)| called == name && caller.line == line).unwrap().1.site.clone().unwrap(),
                origin, basis, candidates });
        }
        let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        bundle.focus(&["callees".into()]);
        let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        let mut syntax = scope::RenderScopeCache::default();
        append_ranked_lane_pass(&mut text, &mut rows, &result, target, &bundle, None, 4000, None,
            &mut receipt, false, &mut None, &mut Vec::new(), &mut syntax, false);
        receipt.finish(&rows, None);
        let baseline = text.clone();
        let baseline_rows = rows.clone();
        let before = receipt.clone();
        let live = continuation::GroupKey::Lane(lanes::target_key(target), "connections", 1);
        let prepared = continuation::GroupKey::Lane(lanes::target_key(target), "connections", 2);
        let order = [live.clone(), prepared.clone()];
        let cards = [(target, &bundle, String::new())];
        for key in &order {
            assert!(receipt.required.contains_key(key), "fixture must admit both current-page roles");
            assert!(!receipt.complete.contains(key), "a candidate signature is not its guarded operation");
        }
        for qualification in ["live same-name candidates; binding unverified", "prepared same-name candidates; binding unverified"] {
            assert_eq!(baseline.matches(qualification).count(), 1, "fixture must qualify each admitted role");
        }
        assert!(baseline.contains("call \"Cross\" at ") && baseline.contains("call \"Same\" at "));

        // No room beyond the independently retained records: rejected bodies
        // cannot add rows, upgrade requirements, or earn completion authority.
        append_callee_contexts(&mut text, &mut rows, &mut receipt, &result, &cards,
            false, &mut None, estimate_tokens(baseline.len() as u64), 0, None, &mut syntax, false);
        assert_eq!(text, baseline, "rejected expansion changed admitted evidence");
        assert_eq!(rows.iter().map(|row| (&row.path, row.line, &row.text)).collect::<Vec<_>>(),
            baseline_rows.iter().map(|row| (&row.path, row.line, &row.text)).collect::<Vec<_>>(),
            "rejected expansion earned displayed-row authority");
        assert_eq!(receipt, before, "rejected expansion changed delivery authority");

        append_callee_contexts(&mut text, &mut rows, &mut receipt, &result, &cards,
            false, &mut None, 4000, 0, None, &mut syntax, false);
        assert!(text.starts_with(&baseline), "expansion must not erase admitted roles or sites");
        for key in &order { assert!(receipt.complete.contains(key), "shared source must satisfy each admitted role"); }
        for row in &baseline_rows { assert!(rows.iter().any(|next| next.path == row.path && next.line == row.line)); }

        let mut current_path = None;
        let mut visible = HashSet::new();
        for line in text.lines() {
            for path in [&target_path, &foreign_path] {
                if line == format!("  {}:", rel(path, &result.scope)) { current_path = Some(path); }
            }
            let source = line.trim_start();
            let number = source.split(':').next().unwrap().trim_start_matches('[').split("..").next().unwrap();
            if let Ok(number) = number.parse::<u32>() {
                let path = current_path.expect("source row lacks current file framing");
                assert!(visible.insert((path.clone(), number)), "same-page source row was repeated");
                let expected = if path == &target_path { target_source } else { foreign_source };
                assert_eq!(source.split_once(": ").unwrap().1, expected.lines().nth(number as usize - 1).unwrap(),
                    "same-name candidates inherited each other's source");
            }
        }
        // These expectations come from the fixture's independent source facts,
        // not the renderer's own required-row calculation.
        for line in [2, 3, 4, 9, 10, 11, 12, 13, 14, 15] {
            assert!(visible.contains(&(target_path.clone(), line)), "local site/guard/result row {line} was lost");
        }
        for line in [1, 2, 3, 4, 5, 6, 7] {
            assert!(visible.contains(&(foreign_path.clone(), line)), "foreign guard/result row {line} was lost");
        }
        assert!(text.contains("call evidence — live alternatives") && text.contains("call evidence — prepared alternatives"));
        assert!(text.contains("Local negative-value guard") && text.contains("Foreign zero-value guard"));
        // History can queue a candidate, but it cannot qualify its context on
        // a new page. A rejected first proposal leaves all current state empty.
        let (mut historical_text, mut historical_rows, mut historical_receipt) =
            (String::new(), Vec::new(), continuation::Progress::default());
        append_callee_contexts(&mut historical_text, &mut historical_rows, &mut historical_receipt,
            &result, &cards, false, &mut None, 1, 0, Some(&before), &mut syntax, false);
        assert!(historical_text.is_empty() && historical_rows.is_empty());
        assert_eq!(historical_receipt, continuation::Progress::default());
        append_callee_contexts(&mut historical_text, &mut historical_rows, &mut historical_receipt,
            &result, &cards, false, &mut None, 4000, 0, Some(&before), &mut syntax, false);
        for qualification in ["live same-name candidates; binding unverified", "prepared same-name candidates; binding unverified"] {
            assert_eq!(historical_text.matches(qualification).count(), 1,
                "history cannot supply qualification for a new page: {historical_text}");
        }
        assert!(historical_text.contains("call evidence — live alternatives")
            && historical_text.contains("call evidence — prepared alternatives"));
        assert!(historical_text.contains("Target [1..5]: call \"Cross\" at 3:3"));
        for (path, line) in [(&target_path, 11), (&target_path, 12), (&target_path, 14), (&target_path, 15),
            (&foreign_path, 3), (&foreign_path, 4), (&foreign_path, 6), (&foreign_path, 7)] {
            let expected = if path == &target_path { target_source } else { foreign_source };
            assert!(historical_rows.iter().any(|row| &row.path == path && row.line == line
                && row.text == expected.lines().nth(line as usize - 1).unwrap()), "historical guard/result source was lost");
        }
        for key in &order { assert!(historical_receipt.complete.contains(key)); }

        for qualification in ["live same-name candidates; binding unverified", "prepared same-name candidates; binding unverified"] {
            assert_eq!(text.matches(qualification).count(), 1,
                "deferred context repeated the qualification of an already admitted current-page role: {text}");
        }
        assert!(text.contains("candidate context — live alternatives; role/binding above:\n  target.ts:\n    Target [1..5]: call \"Cross\" at 3:3"),
            "compacted context must retain its exact original-site/hierarchy anchor: {text}");
    }

    #[test]
    fn candidate_context_association_requires_current_qualified_source_not_history_or_same_row_identity() {
        use continuation::{Delivery, Obligation, Progress};
        for same_row in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("source.ts");
            let source = if same_row {
                "function Target(value: number) { return Cross(value); }\nfunction Cross(value: number) { return value + 1; } function Cross(value: number) { return value + 2; }\n"
            } else {
                "function Target(value: number) {\n  return Cross(value);\n}\nfunction Cross(value: number) {\n  function Cross(inner: number) {\n    if (inner < 0) return -1;\n    return inner + 1;\n  }\n  return Cross(value);\n}\n"
            };
            std::fs::write(&path, source).unwrap();
            let result = symbol::search("Target", &path, None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            let language = tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into();
            let mut parser = tree_sitter::Parser::new();
            parser.set_language(&language).unwrap();
            let tree = parser.parse(source, None).unwrap();
            let candidates = declarations::collect(tree.root_node(), source).into_iter()
                .filter(|declaration| declaration.region().name.as_deref() == Some("Cross"))
                .map(|declaration| {
                    let region = declaration.region();
                    let (start_line, end_line) = declarations::lines_for(source, &region.id.bytes);
                    callees::DeclarationCandidate { file: path.clone(), name: "Cross".into(), start_line, end_line,
                        signature: Some(source[region.signature.clone()].to_owned()), declaration: Some(declaration) }
                }).collect::<Vec<_>>();
            assert_eq!(candidates.len(), 2);
            assert_ne!(candidates[0].declaration.as_ref().unwrap().key(), candidates[1].declaration.as_ref().unwrap().key());
            let site = callers::find_callers_treesitter_batch(&path, &HashSet::from(["Cross".into()]), &language,
                source, crate::types::Lang::TypeScript).into_iter().find(|(_, caller)| caller.line == if same_row { 1 } else { 2 }).unwrap().1.site.unwrap();
            let connection = callees::CallConnection { path: path.clone(), site, origin: "parsed source",
                basis: "same-name declaration alternatives; binding unverified", candidates };
            let mut syntax = scope::RenderScopeCache::default();
            let (start, end) = declarations::lines_for(source, &connection.site.target);
            let required = callee_context_obligations(&connection.candidates,
                required_source_lines(&path, source, &[RankedRegion { start, end }]), &result, &mut syntax, true);
            let key = continuation::GroupKey::Lane(lanes::target_key(target), "connections", 0);
            let association = |ordinal| Delivery::Fulfilled(Obligation::CandidateContextAssociation(ordinal));
            let prefix = "\ncall evidence — parsed source:\n  source.ts:\n    same-name declaration alternatives; binding unverified\n";
            let (mut rejected_text, mut rejected_rows, mut rejected) = ("retained prefix\n".to_string(), Vec::new(), Progress::default());
            assert!(!admit_callee_candidate(&mut rejected_text, &mut rejected_rows, &mut rejected, &key, 0, 2,
                &connection.candidates[0], Some(&connection), prefix, &required, &result,
                true, true, true, 1, 0, None, &mut syntax));
            assert_eq!(rejected_text, "retained prefix\n");
            assert!(rejected_rows.is_empty());
            assert_eq!(rejected, Progress::default(), "a rejected first form must not install carrier obligations");
            let (mut first_text, mut first_rows, mut first) = (String::new(), Vec::new(), Progress::default());
            assert!(admit_callee_candidate(&mut first_text, &mut first_rows, &mut first, &key, 0, 2,
                &connection.candidates[0], Some(&connection), prefix, &required, &result,
                true, true, false, 4000, 0, None, &mut syntax));
            assert!(first.delivered(&key, &association(0)));
            let second_context = callee_requirements_cached(&connection.candidates[1], &result, &mut syntax, true);
            assert!(second_context.iter().all(|(path, line)| first_rows.iter().any(|row| &row.path == path && row.line == *line)),
                "A must actually display every B context row");
            first.finish(&first_rows, None);
            assert!(!first.delivered(&key, &association(1)), "physical source identity cannot create B qualification");
            assert!(!first.complete.contains(&key));
            let prior = first.clone();
            if !same_row {
                let (mut text, mut rows, mut minimum) = (String::new(), Vec::new(), Progress::default());
                assert!(admit_callee_candidate(&mut text, &mut rows, &mut minimum, &key, 1, 2,
                    &connection.candidates[1], Some(&connection), prefix, &required, &result,
                    true, false, true, 4000, 0, Some(&prior), &mut syntax));
                assert!(!rows.iter().any(|row| row.path == path && row.line == 7), "minimum must not contain B's result");
                minimum.finish(&rows, Some(&prior));
                assert!(minimum.delivered(&key, &Delivery::CandidateIdentified(1)));
                assert!(!minimum.delivered(&key, &association(0)), "historical associations are not this page's qualification");
                assert!(!minimum.delivered(&key, &association(1)), "history plus a fresh minimum cannot complete B context");
                let mut after_minimum = prior.clone();
                after_minimum.merge(&minimum);
                assert!(after_minimum.advances(&prior) && !after_minimum.complete.contains(&key));
                let (mut repeat_text, mut repeat_rows, mut repeated) = (String::new(), Vec::new(), Progress::default());
                assert!(!admit_callee_candidate(&mut repeat_text, &mut repeat_rows, &mut repeated, &key, 1, 2,
                    &connection.candidates[1], Some(&connection), prefix, &required, &result,
                    true, false, true, 4000, 0, Some(&after_minimum), &mut syntax));
                let mut repeated_progress = after_minimum.clone();
                repeated_progress.merge(&repeated);
                assert!(!repeated_progress.advances(&after_minimum), "repeated identification is not new evidence");
                assert!(repeat_text.is_empty() && repeat_rows.is_empty(), "old identification must leave room for unseen candidates");
                assert_eq!(repeated, Progress::default());
                let (mut rich_text, mut rich_rows, mut rich) = (String::new(), Vec::new(), Progress::default());
                assert!(admit_callee_candidate(&mut rich_text, &mut rich_rows, &mut rich, &key, 1, 2,
                    &connection.candidates[1], Some(&connection), prefix, &required, &result,
                    true, true, false, 4000, 0, Some(&after_minimum), &mut syntax));
                for line in 5..=8 { assert!(rich_rows.iter().any(|row| row.path == path && row.line == line
                    && row.text == source.lines().nth(line as usize - 1).unwrap())); }
                assert!(rich.delivered(&key, &association(1)));
                after_minimum.merge(&rich);
                assert!(after_minimum.complete.contains(&key));
            }
            let before = first_rows.len();
            assert!(admit_callee_candidate(&mut first_text, &mut first_rows, &mut first, &key, 1, 2,
                &connection.candidates[1], Some(&connection), prefix, &required, &result,
                true, false, true, 4000, 0, None, &mut syntax));
            assert_eq!(first_rows.len(), before, "same-page sharing should not duplicate source");
            assert!(first.delivered(&key, &association(1)) && first.complete.contains(&key));
        }
    }

    #[test]
    fn focused_callee_allocation_preserves_context_inside_an_incomplete_ambiguous_group() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let target_path = root.join("target.ts");
        let target_source = "export function Target(value: number) {\n  maybe(value);\n  Small(value);\n}\n";
        std::fs::write(&target_path, target_source).unwrap();
        let sources = [
            ("good.ts", "maybe", "/** The supported alternative preserves the increment. */\nexport function maybe(value: number) {\n  return value + 1;\n}\n".to_string()),
            ("bad.ts", "maybe", format!("/** {} */\nexport function maybe(value: number) {{\n  return value;\n}}\n", "x".repeat(1100))),
            ("small.ts", "Small", "export function Small(value: number) {\n  return value;\n}\n".to_string()),
        ];
        for (file, _, source) in &sources { std::fs::write(root.join(file), source).unwrap(); }
        let result = symbol::search("Target", &target_path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let calls = callers::find_callers_treesitter_batch(&target_path,
            &HashSet::from(["maybe".into(), "Small".into()]), &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            target_source, crate::types::Lang::TypeScript);
        let mut evidence = lanes::SymbolLanes::default();
        for name in ["maybe", "Small"] {
            let candidates = sources.iter().filter(|(_, candidate, _)| *candidate == name).map(|(file, _, source)| {
                let file = root.join(file);
                result.sources.read_text(&file).unwrap();
                callees::DeclarationCandidate { file, name: name.into(), start_line: if name == "maybe" { 2 } else { 1 },
                    end_line: source.lines().count() as u32, signature: None, declaration: None }
            }).collect();
            evidence.connections.push(callees::CallConnection { path: target_path.clone(),
                site: calls.iter().find(|(called, _)| called == name).unwrap().1.site.clone().unwrap(),
                origin: "direct origin", basis: "same-name alternatives; binding unverified", candidates });
        }
        let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        bundle.focus(&["callees".into()]);
        let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle, None, 4000, None, &mut receipt,
            &mut scope::RenderScopeCache::default());
        assert!(rows.iter().any(|row| row.path == root.join("good.ts") && row.line == 3),
            "one unrenderable alternative must not erase affordable independent context: {text}");
        assert!(text.contains("binding unverified") && text.contains("callee form limited"), "{text}");
        assert!(!rows.iter().any(|row| row.path == root.join("bad.ts") && row.line == 1));
        assert!(!receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(target), "connections", 0)));
        assert!(receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(target), "connections", 1)));
    }

    #[test]
    fn lane_omissions_count_carriers_not_representative_and_breadth_attempts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("target.ts");
        let source = "function Target(value) { missing(value); }\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Target", &path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let calls = callers::find_callers_treesitter_batch(&path, &HashSet::from(["missing".into()]),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), source, crate::types::Lang::TypeScript);
        let caller = calls[0].1.clone();
        for caller_only in [false, true] {
            let mut evidence = lanes::SymbolLanes::default();
            if caller_only { evidence.callers.push(caller.clone()); } else {
                evidence.connections.push(callees::CallConnection { path: path.clone(), site: caller.site.clone().unwrap(),
                    origin: "direct origin", basis: "binding unverified", candidates: Vec::new() });
            }
            let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
            bundle.focus(&[if caller_only { "callers" } else { "callees" }.into()]);
            let facet = if caller_only { "callers" } else { "connections" };
            let key = continuation::GroupKey::Lane(lanes::target_key(target), facet, 0);
            let render = |allowance, prior: Option<&continuation::Progress>| {
                let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
                let (_, omitted) = append_ranked_lane_cards(&mut text, &mut rows, &result,
                    &[(target, &bundle, String::new())], false, None, allowance, prior, &mut receipt,
                    &mut scope::RenderScopeCache::default());
                (text, rows, receipt, omitted)
            };
            let (text, rows, receipt, omitted) = render(1, None);
            assert_eq!(omitted, 1, "one {facet} rejected in both passes: {text}");
            assert!(text.contains("1 relationship carrier(s) omitted") && !text.contains("2 relationship carrier(s) omitted"));
            assert!(rows.is_empty() && receipt.required.is_empty(), "rejection earned credit");
            let (text, _, admitted, omitted) = render(4000, None);
            assert_eq!(omitted, 0, "later represented {facet}: {text}");
            assert!(admitted.complete.contains(&key), "{text}");
            let (text, _, replay, omitted) = render(1, Some(&admitted));
            assert_eq!(omitted, 0, "historical completed carrier is not unseen: {text}");
            assert!(!replay.advances(&admitted), "historical replay earned progress");
        }
    }

    #[test]
    fn coherent_representative_uses_current_marginal_cost_and_stable_frozen_ties() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let target_path = root.join("target.ts");
        std::fs::write(&target_path, "export function Target(value) { return Large(value) + Medium(value) + CheapA(value) + CheapB(value) + Unsafe(value); }\n").unwrap();
        let names = ["Large", "Medium", "CheapA", "CheapB", "Unsafe"];
        let sources = names.iter().map(|name| {
            let mut source = format!("export function {name}(value) {{\n");
            if *name == "Unsafe" { writeln!(source, "  value += '{}';", "x".repeat(2000)).unwrap(); }
            for index in 0..match *name { "Large" => 100, "Medium" => 20, _ => 0 } {
                writeln!(source, "  value += {index}; // retained operation step").unwrap();
            }
            source.push_str("  return value;\n}\n");
            let path = root.join(format!("{name}.ts"));
            std::fs::write(&path, &source).unwrap();
            (path, source)
        }).collect::<Vec<_>>();
        let result = symbol::search("Target", &target_path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let candidates = sources.iter().zip(names).map(|((path, source), name)| {
            result.sources.read_text(path).unwrap();
            callees::DeclarationCandidate { file: path.clone(), name: name.into(), start_line: 1,
                end_line: source.lines().count() as u32, signature: None, declaration: None }
        }).collect();
        let mut bundle = lanes::LaneBundle::from_prepared(target,
            lanes::SymbolLanes { callees: candidates, ..Default::default() }, "function".into(), None);
        bundle.focus(&["callees".into()]);
        let key = |index| continuation::GroupKey::Lane(lanes::target_key(target), "callees", index);
        let medium_rows = sources[1].1.lines().enumerate().map(|(index, text)| RenderedSourceRow {
            path: sources[1].0.clone(), line: index as u32 + 1, text: text.into() }).collect::<Vec<_>>();
        // The same expensive body is either literal CURRENT PAGE coverage or
        // historical source under another role. Only current sharing lowers cost.
        for current_sharing in [false, true] {
            let mut prior = continuation::Progress::default();
            let requirements = medium_rows.iter().map(|row| (row.path.clone(), row.line)).collect::<Vec<_>>();
            prior.record(continuation::GroupKey::Target(lanes::target_key(target)), &requirements, &medium_rows, None);
            let (mut text, mut rows, mut receipt, mut syntax) = (String::new(), Vec::new(),
                continuation::Progress::default(), scope::RenderScopeCache::default());
            if current_sharing {
                text.push_str(&format!("  {}:\n", rel(&sources[1].0, &result.scope)));
                for row in &medium_rows { writeln!(text, "{}: {}", row.line, row.text).unwrap(); }
                rows.extend(medium_rows.iter().cloned());
            }
            append_ranked_lane_pass(&mut text, &mut rows, &result, target, &bundle, None,
                4000, Some(&prior), &mut receipt, true, &mut None, &mut Vec::new(), &mut syntax, false);
            assert!(receipt.required.contains_key(&key(0)), "original representative minimum must survive");
            assert!(!receipt.complete.contains(&key(0)), "Large minimum is not its operation");
            let (before_text, before_rows, before_receipt) = (text.clone(), rows.clone(), receipt.clone());
            let cards = [(target, &bundle, String::new())];
            append_callee_contexts(&mut text, &mut rows, &mut receipt, &result, &cards, false,
                &mut None, estimate_tokens(before_text.len() as u64), 0, Some(&prior), &mut syntax, true);
            assert_eq!(text, before_text, "rejected opportunity changed text");
            assert_eq!(rows.iter().map(|row| (&row.path, row.line, &row.text)).collect::<Vec<_>>(),
                before_rows.iter().map(|row| (&row.path, row.line, &row.text)).collect::<Vec<_>>(), "rejected opportunity credited rows");
            assert_eq!(receipt, before_receipt, "rejected opportunity changed receipts");
            append_callee_contexts(&mut text, &mut rows, &mut receipt, &result, &cards, false,
                &mut None, 4000, 0, Some(&prior), &mut syntax, true);
            let chosen = if current_sharing { 1 } else { 2 };
            assert_eq!(receipt.required.len(), 2, "exactly one coherent representative opportunity");
            assert_eq!(receipt.complete, BTreeSet::from([key(chosen)]),
                "nomination must use current marginal cost; equal CheapA/CheapB costs retain original order");
            assert!(text.contains(&format!("candidate 1/1 — {};", names[chosen])));
            for line in 1..=sources[chosen].1.lines().count() as u32 {
                assert!(rows.iter().any(|row| row.path == sources[chosen].0 && row.line == line), "false source completion");
            }
            assert!(!rows.iter().any(|row| row.path == sources[4].0), "a source-limit form is not a coherent operation");
            assert_eq!(bundle.get(target).unwrap().callees.iter().map(|candidate| candidate.name.as_str()).collect::<Vec<_>>(), names);
            assert_eq!(prior.source_requirements(&continuation::GroupKey::Target(lanes::target_key(target))).count(), medium_rows.len());
        }
        // Three frozen cards force the later (middle) winner to pay a real
        // heading after the last card's mixed caller/callee representatives.
        let mut other_results = Vec::new();
        for name in ["Later", "Last"] {
            let path = root.join(format!("{name}.ts"));
            std::fs::write(&path, format!("export function {name}(value) {{ return value; }}\n")).unwrap();
            result.sources.read_text(&path).unwrap();
            other_results.push(symbol::search(name, &path, None, None, false).unwrap());
        }
        let targets = [target, exact_primary_definition(&other_results[0]).unwrap(),
            exact_primary_definition(&other_results[1]).unwrap()];
        let mut mixed = Vec::new();
        let mut caller_paths = Vec::new();
        for (index, matched) in targets.iter().enumerate() {
            let name = result_name(matched);
            let path = root.join(format!("invoke{index}.ts"));
            let source = format!("export function Invoke{index}(value) {{\n  return {name}(value);\n}}\n");
            std::fs::write(&path, &source).unwrap(); result.sources.read_text(&path).unwrap();
            let calls = callers::find_callers_treesitter_batch(&path, &HashSet::from([name.to_string()]),
                &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), &source, crate::types::Lang::TypeScript);
            let indices = if index == 1 { vec![1, 2] } else { vec![0] };
            let mut card = lanes::LaneBundle::from_prepared(matched, lanes::SymbolLanes {
                callers: vec![calls[0].1.clone()], callees: indices.iter().map(|index|
                    bundle.get(target).unwrap().callees[*index].clone()).collect(), ..Default::default()
            }, "function".into(), None);
            card.focus(&["callees".into(), "callers".into()]);
            caller_paths.push(path); mixed.push(card);
        }
        let positions = ["1/3", "2/3", "3/3"];
        let cards = targets.iter().zip(&mixed).zip(positions).map(|((matched, card), position)|
            (*matched, card, position.to_string())).collect::<Vec<_>>();
        let original_keys = targets.iter().map(|matched| lanes::target_key(matched)).collect::<Vec<_>>();
        let original_groups = cards.iter().map(|(matched, card, _)| card.group_keys(matched)).collect::<Vec<_>>();
        let (mut text, mut rows, mut receipt, mut syntax) = (String::new(), Vec::new(),
            continuation::Progress::default(), scope::RenderScopeCache::default());
        for (matched, card, position) in &cards {
            text.push_str(&format!("\n\nconnections for {} — {}:{position}", result_name(matched), rel(&matched.path, &result.scope)));
            append_ranked_lane_pass(&mut text, &mut rows, &result, matched, card, None, 4000,
                None, &mut receipt, true, &mut None, &mut Vec::new(), &mut syntax, true);
        }
        let representative_text = text.clone();
        let representative_rows = rows.len();
        for (_index, matched) in targets.iter().enumerate() {
            assert!(receipt.required.contains_key(&continuation::GroupKey::Lane(lanes::target_key(matched), "callees", 0)));
            assert!(receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(matched), "callers", 0)));
        }
        let heading = format!("\n\nconnections for Later — {}:2/3\n", rel(&targets[1].path, &result.scope));
        let candidate = &mixed[1].get(targets[1]).unwrap().callees[1];
        let winner_key = continuation::GroupKey::Lane(original_keys[1].clone(), "callees", 1);
        let required = callee_context_obligations(std::slice::from_ref(candidate), Vec::new(), &result, &mut syntax, true);
        let prefix = format!("{heading}\n{}", callee_definition_heading(&mixed[1], "callees"));
        let priced = propose_callee_candidate(&text, &rows, &receipt, &winner_key, 0, 1, candidate, None,
            &prefix, &required, &result, true, true, false, 4000, 0, None, &mut syntax).unwrap();
        assert!(priced.text.starts_with(&heading));
        let actual_cost = priced.text.len();
        append_callee_contexts(&mut text, &mut rows, &mut receipt, &result, &cards, true,
            &mut Some(2), 4000, 0, None, &mut syntax, true);
        assert_eq!(text, format!("{representative_text}{}", priced.text), "only the later cheapest coherent form commits, with its actual heading");
        assert_eq!(text.len() - representative_text.len(), actual_cost);
        assert!(receipt.complete.contains(&winner_key));
        for (_index, matched) in targets.iter().enumerate() {
            assert!(receipt.required.contains_key(&continuation::GroupKey::Lane(lanes::target_key(matched), "callees", 0)));
            assert!(!receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(matched), "callees", 0)));
            assert!(receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(matched), "callers", 0)));
        }
        assert!(rows[representative_rows..].iter().all(|row| row.path == sources[2].0));
        let mut unique = HashSet::new();
        for row in &rows {
            assert!(unique.insert((&row.path, row.line)), "duplicate physical source row");
            assert_eq!(result.sources.retained_text(&row.path).unwrap().lines().nth(row.line as usize - 1), Some(row.text.as_str()));
        }
        for path in &caller_paths { for line in 1..=3 { assert!(rows.iter().any(|row| &row.path == path && row.line == line)); } }
        assert_eq!(targets.iter().map(|matched| lanes::target_key(matched)).collect::<Vec<_>>(), original_keys);
        assert_eq!(cards.iter().map(|(matched, card, _)| card.group_keys(matched)).collect::<Vec<_>>(), original_groups);
        assert_eq!(cards.iter().map(|(_, _, position)| position.as_str()).collect::<Vec<_>>(), positions);
        let (mut composed, mut composed_rows, mut composed_receipt) = (String::new(), Vec::new(), continuation::Progress::default());
        append_ranked_lane_cards(&mut composed, &mut composed_rows, &result, &cards, true, None, 4000, None,
            &mut composed_receipt, &mut scope::RenderScopeCache::default());
        assert!(composed.find("candidate 1/1 — CheapA;").unwrap()
            < composed.find("value += 0; // retained operation step").unwrap(),
            "full composer must nominate the cheap operation before later rich expansions: {composed}");
        assert!(composed.contains(&format!("{heading}\ncallees")));
        for (index, matched) in targets.iter().enumerate() {
            for facet in ["callers", "callees"] { assert!(composed_receipt.required.contains_key(
                &continuation::GroupKey::Lane(original_keys[index].clone(), facet, 0)), "missing {facet} for {}", result_name(matched)); }
        }
    }

    #[test]
    fn focused_callee_allocation_preserves_records_and_advances_context() {
        for small_count in [9, 32] {
        for prepared in [false, true] {
        // Definitions have less framing than live calls; exercise real pressure
        // at a refit allowance without pretending an affordable full page is bad.
        let allowance = if prepared { 1400 } else { 2000 };
        for large_is_representative in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let target_path = root.join("target.ts");
            let mut names = vec!["Large".to_string()];
            names.extend((0..small_count).map(|index| format!("Small{index}")));
            if !large_is_representative { names.swap(0, 1); }
            let target_source = format!("export function Target(value: number) {{\n{}}}\n",
                names.iter().map(|name| format!("  {name}(value);\n")).collect::<String>());
            std::fs::write(&target_path, &target_source).unwrap();
            let sources = names.iter().enumerate().map(|(index, name)| {
                let mut source = format!("/** Negative input has no contribution. */\nexport function {name}(value: number) {{\n  if (value < 0) return 0;\n");
                if name == "Large" {
                    for stage in 0..100 { writeln!(source, "  value = ((value + {stage}) ^ 17) >>> 0;").unwrap(); }
                }
                source.push_str("  return value;\n}\n");
                // Prepared definitions retain file order; live fixtures keep
                // the original discriminator's paths byte-for-byte.
                let path = root.join(if prepared { format!("{index:02}-{name}.ts") } else { format!("{name}.ts") });
                std::fs::write(&path, &source).unwrap();
                (path, source)
            }).collect::<Vec<_>>();
            let result = symbol::search("Target", &target_path, None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            let calls = callers::find_callers_treesitter_batch(&target_path,
                &names.iter().cloned().collect(), &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
                &target_source, crate::types::Lang::TypeScript);
            let mut evidence = lanes::SymbolLanes::default();
            for (name, (path, source)) in names.iter().zip(&sources) {
                result.sources.read_text(path).unwrap();
                let caller = &calls.iter().find(|(called, _)| called == name).unwrap().1;
                let candidate = callees::DeclarationCandidate { file: path.clone(), name: name.clone(),
                    start_line: 2, end_line: source.lines().count() as u32, signature: None, declaration: None };
                if prepared { evidence.callees.push(candidate); } else {
                    evidence.connections.push(callees::CallConnection {
                        path: target_path.clone(), site: caller.site.clone().unwrap(), origin: "direct origin",
                        basis: "declaration candidate; binding unverified", candidates: vec![candidate],
                    });
                }
            }
            let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
            bundle.focus(&["callees".into()]);
            let key = |index| continuation::GroupKey::Lane(lanes::target_key(target), if prepared { "callees" } else { "connections" }, index);
            let page = |prior: &continuation::Progress| {
                let (mut text, mut rows, mut receipt) = (String::new(), Vec::new(), continuation::Progress::default());
                let mut syntax = scope::RenderScopeCache::default();
                LANE_COMPOSITIONS.with(|count| count.set(0));
                let (expansions, omitted) = append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle,
                    None, allowance, Some(prior), &mut receipt, &mut syntax);
                assert!(LANE_COMPOSITIONS.with(|count| count.get()) <= 2,
                    "whole-page compositions must not grow with focused groups: {}", LANE_COMPOSITIONS.with(|count| count.get()));
                expand_reserved_callers(&mut text, &mut rows, expansions, allowance, 0, &mut syntax);
                receipt.finish(&rows, Some(prior));
                let unseen = (0..names.len()).filter(|index| !prior.required.contains_key(&key(*index))
                    && !receipt.required.contains_key(&key(*index))).count();
                assert_eq!(omitted, unseen, "deferred expansion must not leave a stale omission count");
                (text, rows, receipt)
            };
            let visible = |text: &str, rows: &[RenderedSourceRow], name: &str| if prepared {
                text.contains(&format!("function {name}("))
            } else {
                text.contains(&format!("call \"{name}(value)\"")) ||
                    (text.contains(&format!("call \"{name}\" at ")) && rows.iter().any(|row|
                        row.path == target_path && row.text.contains(&format!("{name}(value);"))))
            };
            let mut progress = continuation::Progress::default();
            let mut delivered = BTreeSet::new();
            let large = names.iter().position(|name| name == "Large").unwrap();
            for turn in 0..names.len() {
                let (text, rows, receipt) = page(&progress);
                assert!(estimate_tokens(text.len() as u64) <= allowance, "{text}");
                assert!(receipt.complete.iter().any(|key| !progress.complete.contains(key)),
                    "represented minima must advance to coherent context: {text}");
                if turn == 0 {
                    let session = Session::new();
                    let (mut committed, mut committed_rows, mut committed_receipt) = (String::new(), Vec::new(), continuation::Progress::default());
                    LANE_COMPOSITIONS.with(|count| count.set(0));
                    append_ranked_lanes(&mut committed, &mut committed_rows, &result, target, &bundle,
                        Some(&session), allowance, Some(&progress), &mut committed_receipt, &mut scope::RenderScopeCache::default());
                    assert!(LANE_COMPOSITIONS.with(|count| count.get()) <= 3, "session materialization is one extra composition, not one per group");
                    assert_eq!(committed, text);
                    assert_eq!(committed_receipt, receipt);
                }
                if turn == 0 && small_count == 9 {
                    assert!(text.contains("header-only form"),
                        "prepared={prepared} small_count={small_count} large_is_representative={large_is_representative}: {text}\nreceipt={receipt:?}");
                    assert!(!text.contains("undisplayed source remains pending"), "same-page expanded contexts must not carry a pending claim");
                    for name in &names { assert!(visible(&text, &rows, name), "missing {name}: {text}"); }
                    for name in &names {
                        assert_eq!(text.matches(&format!("candidate 1/1 — {name};")).count(), 1,
                            "each frozen candidate must be qualified once on this page");
                    }
                    if prepared {
                        assert_eq!(text.matches("callees — prepared candidate definitions:").count(), names.len(),
                            "same-page deferred context cannot repeat prepared qualification");
                    }
                    assert_eq!(receipt.complete.len(), 9, "all nine affordable small contexts must survive with the ten records; prepared={prepared} representative_large={large_is_representative}: {text}\nreceipt={receipt:?}");
                    assert!(!receipt.complete.contains(&key(large)), "a minimum cannot complete the large operation");
                    assert!(rows.iter().any(|row| row.path == sources[large].0 && row.line == 2));
                    assert!(!rows.iter().any(|row| row.path == sources[large].0 && row.line == 4));
                }
                assert!(text.contains(if prepared { "prepared candidate definitions" } else { "binding unverified" }));
                let mut unique = HashSet::new();
                for row in &rows {
                    assert!(unique.insert((&row.path, row.line)), "duplicate source row");
                    assert_eq!(result.sources.retained_text(&row.path).unwrap().lines().nth(row.line as usize - 1), Some(row.text.as_str()));
                    delivered.insert((row.path.clone(), row.line));
                }
                for index in 0..names.len() {
                    if receipt.complete.contains(&key(index)) {
                        // The fixture, not renderer-selected windows, defines
                        // comment/guard/operation/result obligations.
                        for line in 1..=sources[index].1.lines().count() as u32 {
                            assert!(delivered.contains(&(sources[index].0.clone(), line)), "false context completion");
                        }
                    }
                }
                progress.merge(&receipt);
                eprintln!("production allocation prepared={prepared} count={} representative={large_is_representative} page={turn}: {} tokens; completed={}",
                    names.len(), estimate_tokens(text.len() as u64), progress.complete.len());
                if progress.complete.len() == names.len() { break; }
            }
            assert_eq!(progress.complete.len(), names.len(), "every affordable retained unit must eventually complete");
            if small_count == 9 {
                // Shared composition also owns exact/fuzzy and allowance refits.
                for exact in [true, false] {
                    let formatted = if exact {
                        format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, Some(&bundle), allowance)
                    } else { format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, allowance) }.unwrap();
                    for name in &names { assert!(visible(&formatted.text, &formatted.source_rows, name), "{exact}: {}", formatted.text); }
                    if (0..names.len()).any(|index| !formatted.receipt.complete.contains(&key(index))) {
                        let next = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), Some(&formatted.receipt), FUZZY_CARD_HARD_TOKENS).unwrap();
                        assert!(next.receipt.complete.iter().any(|key| !formatted.receipt.complete.contains(key)));
                    }
                }
            }
        }
        }
        }
    }

    #[test]
    fn caller_expansion_reserves_other_connections_before_spending_spare_budget() {
        use crate::dispatch::ReadFormat;
        use crate::dispatch::{NativeSession, OperationContext};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("defs.ts"), "function helper(value: number) { return value; }\nfunction Target(value: number) { return helper(value); }\n").unwrap();
        let mut large = String::from("function Large() {\n");
        for index in 0..60 {
            writeln!(large, "  const padding{index} = '{}';", "x".repeat(60)).unwrap();
            if index == 30 {
                large.push_str("  const result = Target(padding30.length);\n");
            }
        }
        large.push_str("  return result;\n}\n");
        std::fs::write(root.join("a.ts"), &large).unwrap();
        std::fs::write(
            root.join("z.ts"),
            "function Small() {\n  return Target(1);\n}\n",
        )
        .unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let bundle = lanes::collect(
            &[target],
            &result,
            &bloom,
            crate::walk::Visibility::Project,
            &[],
            &context,
        )
        .unwrap();
        for budget in [500, 2500] {
            let mut text = String::new();
            let mut rows = Vec::new();
            let mut syntax = scope::RenderScopeCache::default();
            let (expansions, _) =
                append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle, None, budget, None, &mut continuation::Progress::default(), &mut syntax);
            expand_reserved_callers(&mut text, &mut rows, expansions, budget, 0, &mut syntax);
            assert!(text.contains("function Small()"), "{text}");
            assert!(text.contains("function helper(value"), "{text}");
            assert!(
                text.contains("const result = Target(padding30.length)"),
                "{text}"
            );
            assert!(!text.contains("const padding0 ="), "spare space must not restore arbitrary body prefixes: {text}");
            if budget == 2500 { assert!(text.contains("const padding30 ="), "retain the call's nearby input context: {text}"); }
            assert!(estimate_tokens(text.len() as u64) <= budget);
            let mut identities = HashSet::new();
            for row in rows {
                assert!(
                    identities.insert((row.path.clone(), row.line)),
                    "duplicate source row"
                );
                let source = std::fs::read_to_string(row.path).unwrap();
                assert_eq!(
                    source.lines().nth(row.line as usize - 1),
                    Some(row.text.as_str())
                );
            }
        }
    }
    #[test]
    fn attached_caller_rationale_survives_with_real_immediate_operation() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("pi-nav-native.ts");
        let source = include_str!("../../../../src/core/pi-nav-native.ts");
        std::fs::write(&path, source).unwrap();
        // Derive positions from the live source so edits to pi-nav-native.ts do not stale the pins.
        let call_line = source.lines().position(|line| line == "  await validateMatchesCorpus(output, callNative, options);")
            .map(|index| index as u32 + 1).expect("validateRankedCorpus call");
        let start = call_line - 1;
        let rationale = call_line - 2;
        let end = source.lines().enumerate().skip(start as usize)
            .find(|(_, line)| *line == "}")
            .map(|(index, _)| index as u32 + 1)
            .expect("validateRankedCorpus closing brace");
        let result = symbol::search("validateMatchesCorpus", &path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        let caller = bundle.get(target).unwrap().callers.iter().find(|caller|
            caller.path == path && caller.line == call_line).expect("parser-owned real caller");
        assert_eq!(caller.caller_range, Some((start, end)));
        let mut syntax = scope::RenderScopeCache::default();
        assert_eq!(syntax.leading_declaration_prefix_start(&path, source, start, end), Some(rationale));
        for prepared in [false, true] {
            let mut evidence = lanes::SymbolLanes::default();
            evidence.callers = bundle.get(target).unwrap().callers.clone();
            let mut carrier = if prepared { lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None) }
                else { bundle.clone() };
            for focus in [false, true] {
                if focus { carrier.focus(&["callers".into()]); }
                let card = format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, Some(&carrier), 5000).unwrap();
                assert!(card.text.contains("callers — name/alias candidates; target binding unverified") || prepared,
                    "live caller qualification was lost: {}", card.text);
                assert!(card.text.contains("callers — prepared static candidates; not runtime-dispatch proof") || !prepared,
                    "prepared caller qualification was lost: {}", card.text);
                assert!(card.text.contains(&format!("{call_line}:   await validateMatchesCorpus(output, callNative, options);")),
                    "call source absent: {}", card.text);
                let immediate_end = if end - start <= 12 { end } else { (call_line + 3).min(end) };
                for line in start..=immediate_end {
                    assert!(card.source_rows.iter().any(|row| row.path == path && row.line == line),
                        "caller operation {line} missing: {}", card.text);
                    let row = card.source_rows.iter().find(|row| row.path == path && row.line == line).unwrap();
                    assert_eq!(row.text, source.lines().nth(line as usize - 1).unwrap());
                }
                assert!(card.text.contains("caller declaration context —"),
                    "comment must retain its caller role: {}", card.text);
                assert!(card.text.contains(&format!("{rationale}: /** Re-admit before certification/fallback; this never opens a graph or prepares data. */")),
                    "useful attached rationale missing: {}", card.text);
                assert!(card.source_rows.iter().any(|row| row.path == path && row.line == rationale
                    && row.text == "/** Re-admit before certification/fallback; this never opens a graph or prepares data. */"));
                assert!(estimate_tokens(card.text.len() as u64) <= 5000);
            }
        }
    }

    #[test]
    fn caller_prefix_is_optional_page_local_and_never_borrows_another_owner() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        for (source, comment_line) in [
            ("/** belongs to Other */\nfunction Other() {}\nfunction Caller() { Target(); }\n".to_string(), 1),
            ("/** detached */\n\nfunction Caller() { Target(); }\n".to_string(), 1),
            (format!("/** {} */\nfunction Caller() {{ Target(); }}\n", "x".repeat(RANKED_SOURCE_LINE_BYTES)), 1),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            std::fs::write(root.join("target.ts"), "function Target() {}\n").unwrap();
            let caller_path = root.join("caller.ts");
            std::fs::write(&caller_path, &source).unwrap();
            let result = symbol::search("Target", &root, None, None, false).unwrap();
            let target = exact_primary_definition(&result).unwrap();
            let native = NativeSession::new(&root, false).unwrap();
            let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
            let mut bundle = lanes::collect(&[target], &result, &native.bloom,
                crate::walk::Visibility::Project, &[], &context).unwrap();
            bundle.focus(&["callers".into()]);
            let card = format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, Some(&bundle), 4000).unwrap();
            let caller = &bundle.get(target).unwrap().callers[0];
            assert!(card.source_rows.iter().any(|row| row.path == caller_path && row.line == caller.line), "{}", card.text);
            assert!(!card.source_rows.iter().any(|row| row.path == caller_path && row.line == comment_line),
                "unowned or unrenderable comment was credited: {}", card.text);
            assert!(card.receipt.complete.contains(&continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0)),
                "optional comment must not force a body-only cursor");
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("target.ts"), "function Target() {}\n").unwrap();
        let caller_path = root.join("caller.ts");
        let source = "/** caller rationale */\nfunction Caller() {\n  Target();\n}\n";
        std::fs::write(&caller_path, source).unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let mut text = String::new();
        let mut rows = Vec::new();
        let mut receipt = continuation::Progress::default();
        let mut syntax = scope::RenderScopeCache::default();
        let (expansions, _) = append_ranked_lanes(&mut text, &mut rows, &result, target, &bundle,
            None, 1000, None, &mut receipt, &mut syntax);
        expand_reserved_callers(&mut text, &mut rows, expansions, 1000, 0, &mut syntax);
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0);
        assert!(receipt.complete.contains(&key) && rows.iter().any(|row| row.path == caller_path && row.line == 3), "{text}");
        let base = (text.clone(), rows.clone(), receipt.clone());
        let cards = [(target, &bundle)];
        let baseline_allowance = estimate_tokens(text.len() as u64);
        offer_caller_declaration_prefixes(&mut text, &mut rows, &mut receipt, &cards, None,
            base.1.len(), &root, baseline_allowance, &mut syntax);
        assert_eq!(text, base.0, "unaffordable comment displaced caller text");
        assert_eq!(rows.len(), base.1.len(), "unaffordable comment displaced caller source");
        assert_eq!(receipt, base.2, "unaffordable comment changed completion");
        offer_caller_declaration_prefixes(&mut text, &mut rows, &mut receipt, &cards, None,
            base.1.len(), &root, 4000, &mut syntax);
        assert!(text.contains("1: /** caller rationale */") && rows.iter().any(|row|
            row.path == caller_path && row.line == 1 && row.text == "/** caller rationale */"));
        assert!(receipt.required.get(&key).unwrap().contains(&continuation::Obligation::Source((caller_path.clone(), 1))));
        let delivered = (text.clone(), rows.clone());
        offer_caller_declaration_prefixes(&mut text, &mut rows, &mut receipt, &cards, None, delivered.1.len(), &root, 4000, &mut syntax);
        assert_eq!(text, delivered.0, "same-page comment text duplicated");
        assert_eq!(rows.len(), delivered.1.len(), "same-page source duplicated");
        let prior = receipt.clone();
        let (mut next_text, mut next_rows, mut next_receipt) = base.clone();
        let next_protected_len = next_rows.len();
        offer_caller_declaration_prefixes(&mut next_text, &mut next_rows, &mut next_receipt,
            &cards, Some(&prior), next_protected_len, &root, 4000, &mut syntax);
        assert!(!next_text.contains("caller rationale"), "previous-page comment was repeated");
        assert!(!next_rows.iter().any(|row| row.path == caller_path && row.line == 1));
        let (mut shared_text, mut shared_rows, mut shared_receipt) = base;
        push_ranked_source_line(&mut shared_text, &mut shared_rows, &caller_path, 1,
            "/** caller rationale */", None);
        let before_shared = (shared_text.clone(), shared_rows.len());
        let protected_len = shared_rows.len();
        offer_caller_declaration_prefixes(&mut shared_text, &mut shared_rows, &mut shared_receipt,
            &cards, None, protected_len, &root, 4000, &mut syntax);
        assert_eq!((shared_text, shared_rows.len()), before_shared, "already-visible prefix must not be duplicated");
        assert!(shared_receipt.required.get(&key).unwrap().contains(&continuation::Obligation::Source((caller_path.clone(), 1)))
            && shared_receipt.contains(&key, &caller_path, 1), "the admitted role must credit shared source");
    }

    #[test]
    fn caller_prefix_credits_only_its_new_source_across_admitted_groups() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("mutual.ts");
        let source = "/** Caller rationale. */\nfunction Caller() { Target(); }\nfunction Target() { Caller(); }\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into(), "callees".into()]);
        let lanes = bundle.get(target).unwrap();
        let caller = lanes.callers.iter().find(|caller| caller.line == 2).unwrap();
        let connection_index = lanes.connections.iter().position(|connection|
            connection.candidates.iter().any(|candidate| candidate.name == "Caller")).unwrap();
        let connection = &lanes.connections[connection_index];
        let candidate = connection.candidates.iter().find(|candidate| candidate.name == "Caller").unwrap();
        let mut syntax = scope::RenderScopeCache::default();
        let callee_required = callee_requirements_cached(candidate, &result, &mut syntax, true);
        assert!(callee_required.contains(&(path.clone(), 1)) && callee_required.contains(&(path.clone(), 2)));
        let caller_key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0);
        let callee_key = continuation::GroupKey::Lane(lanes::target_key(target), "connections", connection_index);
        let target_key = continuation::GroupKey::Target(lanes::target_key(target));
        let (mut text, mut rows) = caller_lane_block_cached(&[caller], None, false, &[], &mut syntax);
        assert!(rows.iter().any(|row| row.path == path && row.line == 2) && !rows.iter().any(|row| row.line == 1));
        let mut receipt = continuation::Progress::default();
        receipt.record(caller_key.clone(), &select_caller_context(caller, false, &mut syntax).required, &rows, None);
        receipt.record(callee_key.clone(), &callee_required, &rows, None);
        receipt.record(target_key.clone(), &[(path.clone(), 3)], &[], None);
        assert!(!receipt.complete.contains(&callee_key) && !receipt.complete.contains(&target_key));
        let (mut tail_text, mut tail_rows, mut tail_receipt) = (text.clone(), rows.clone(), receipt.clone());
        let protected_len = tail_rows.len();
        push_ranked_source_line(&mut tail_text, &mut tail_rows, &path, 1, source.lines().next().unwrap(), None);
        offer_caller_declaration_prefixes(&mut tail_text, &mut tail_rows, &mut tail_receipt,
            &[(target, &bundle)], None, protected_len, &root, 4000, &mut syntax);
        assert_eq!(tail_receipt, receipt, "a tail-only prefix cannot complete either admitted role");
        assert_eq!(tail_rows.len(), protected_len + 1, "tail-only source must not be duplicated");
        // Tail locators have exact source but no admitted relationship credit.
        let protected_len = rows.len();
        rows.push(RenderedSourceRow { path: path.clone(), line: 3, text: source.lines().nth(2).unwrap().into() });
        offer_caller_declaration_prefixes(&mut text, &mut rows, &mut receipt, &[(target, &bundle)],
            None, protected_len, &root, 4000, &mut syntax);
        assert!(rows.iter().any(|row| row.path == path && row.line == 1), "{text}");
        assert!(receipt.complete.contains(&callee_key), "newly admitted prefix completes an already-admitted callee role");
        assert!(!receipt.complete.contains(&target_key), "tail-only source cannot complete another group");
        // A continuation can admit a callee role before its source. The caller
        // offer then publishes both its prefix and the needed current anchor.
        let (_, prior_rows) = caller_lane_block_cached(&[caller], None, false, &[], &mut syntax);
        let mut prior = continuation::Progress::default();
        prior.record(caller_key, &select_caller_context(caller, false, &mut syntax).required, &prior_rows, None);
        let mut next_receipt = continuation::Progress::default();
        next_receipt.record(callee_key.clone(), &callee_required, &[], None);
        next_receipt.record(target_key.clone(), &[(path.clone(), 3)], &[], None);
        let mut next_text = String::new();
        let mut next_rows = vec![RenderedSourceRow {
            path: path.clone(), line: 3, text: source.lines().nth(2).unwrap().into(),
        }];
        offer_caller_declaration_prefixes(&mut next_text, &mut next_rows, &mut next_receipt,
            &[(target, &bundle)], Some(&prior), 0, &root, 4000, &mut syntax);
        assert!(next_rows.iter().any(|row| row.line == 1) && next_rows.iter().any(|row| row.line == 2), "{next_text}");
        assert!(next_receipt.complete.contains(&callee_key), "newly admitted anchor and prefix must both earn source credit");
        assert!(!next_receipt.complete.contains(&target_key), "new anchor credit must not admit a tail-only row");
    }

    #[test]
    fn focused_caller_optional_operation_uses_actual_composer_and_keeps_records() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("write.ts");
        let source = include_str!("../../../../src/tools/write.ts");
        std::fs::write(&path, source).unwrap();
        std::fs::write(root.join("write-core.ts"),
            "export async function executeWrite(options: any) { return { content: options.content }; }\n").unwrap();
        let result = symbol::search("executeWrite", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let exec_start = source.lines().position(|line| line.trim_start().starts_with("async execute(")).map(|i| i as u32 + 1).expect("execute start");
        let exec_end = source.lines().enumerate().skip(exec_start as usize).find(|(_, line)| *line == "    }").map(|(i, _)| i as u32 + 1).expect("execute end");
        let call_line_no = source.lines().position(|line| line.contains("await executeWrite(")).map(|i| i as u32 + 1).expect("executeWrite call");
        let return_line_no = source.lines().position(|line| line.contains("structuredWriteResult(result)")).map(|i| i as u32 + 1).expect("return line");
        let caller = &bundle.get(target).unwrap().callers.iter().find(|caller| caller.path == path && caller.line == call_line_no).unwrap();
        assert_eq!(caller.caller_range, Some((exec_start, exec_end)));
        let call_line = source.lines().nth(call_line_no as usize - 1).unwrap();
        let call_column = call_line.find("executeWrite(").unwrap() + 1;
        let call_caption = format!("execute [{exec_start}..{exec_end}]: call \"executeWrite\" at {call_line_no}:{call_column} — source shown");
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers",
            bundle.get(target).unwrap().callers.iter().position(|candidate| std::ptr::eq(candidate, *caller)).unwrap());
        // A previously delivered window-start row retains its range gutter;
        // optional full-owner context adds only uncovered rows.
        let printed_row = |output: &str, line: u32, expected: &str| output.lines().any(|display| {
            let Some((gutter, actual)) = display.trim_start().split_once(": ") else { return false; };
            let start = if let Some(range) = gutter.strip_prefix('[').and_then(|range| range.strip_suffix(']')) {
                let Some((start, end)) = range.split_once("..") else { return false; };
                let Ok(start) = start.parse::<u32>() else { return false; };
                end.parse::<u32>().ok().filter(|end| *end >= start).map(|_| start)
            } else { gutter.parse::<u32>().ok() };
            start == Some(line) && actual == expected
        });
        assert!(printed_row("    33: source", 33, "source"));
        assert!(printed_row("    [33..35]: source", 33, "source"));
        assert!(!printed_row("[32..35]: source", 33, "source"));
        assert!(!printed_row("[33..35]:", 33, "source"));
        assert!(!printed_row("[33..35]: source extra", 33, "source"));
        let card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 4000).unwrap();
        assert!(card.text.contains("caller operation — name/alias candidate; target binding unverified"), "{}", card.text);
        let digest = format!("{:X}", Sha256::digest(source.as_bytes()));
        let source_heading = format!("write.ts #{}:", &digest[..8]);
        assert!(card.text.contains(&source_heading), "missing caller source identity: {}", card.text);
        assert!(card.text.contains("result = await executeWrite")
            && card.text.contains("      try { if (result.details.refreshPaths.length) scheduleQmdDocsRefresh"), "{}", card.text);
        assert!(card.text.contains(&call_caption), "{}", card.text);
        assert!(!card.text.contains(&format!("execute [{exec_start}..{exec_end}]: call \"executeWrite({{")), "duplicated complete expression: {}", card.text);
        let caller_signature = source.lines().nth(exec_start as usize - 1).unwrap();
        assert!(printed_row(&card.text, exec_start, caller_signature), "missing caller signature: {}", card.text);
        assert!(card.source_rows.iter().any(|row| row.path == path && row.line == call_line_no
            && row.text.contains("executeWrite({ cwd: effectiveCwd, path: params.path, content: params.content, overwrite: params.overwrite, signal })")));
        for line in exec_start..=exec_end {
            let expected = source.lines().nth(line as usize - 1).unwrap();
            assert!(card.source_rows.iter().any(|row| row.path == path && row.line == line && row.text == expected), "line {line}: {}", card.text);
            assert!(printed_row(&card.text, line, expected), "unprinted caller row {line}: {}", card.text);
        }
        assert!(card.text.contains("      catch (error) { warning =")
            && card.text.contains("      if (warning) {")
            && card.text.contains("        result.text = appendMutationWarning(result.text, warning, \"qmd_refresh\");")
            && card.text.contains("        for (const file of result.details.files) file.confirmation.refresh = \"unconfirmed\";")
            && printed_row(&card.text, return_line_no, "      return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };"), "{}", card.text);
        assert!(!card.text.contains("caller write.ts [") && estimate_tokens(card.text.len() as u64) <= 4000);
        assert!(card.receipt.complete.contains(&key));
        let required = card.receipt.source_requirements(&key).cloned().collect::<BTreeSet<_>>();
        for line in exec_start..=exec_end { assert!(required.contains(&(path.clone(), line)), "missing admitted caller requirement {line}"); }
        for row in card.source_rows.iter().filter(|row| row.path == path) {
            assert_eq!(source.lines().nth(row.line as usize - 1), Some(row.text.as_str()));
        }
        let mut evidence = lanes::SymbolLanes::default();
        evidence.callers = bundle.get(target).unwrap().callers.clone();
        let mut prepared = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        prepared.focus(&["callers".into()]);
        let prepared_card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&prepared), None, 4000).unwrap();
        assert!(prepared_card.text.contains("caller operation — prepared static candidate; not runtime-dispatch proof"), "{}", prepared_card.text);
        assert!(prepared_card.text.contains(&call_caption), "{}", prepared_card.text);
        assert!(prepared_card.text.contains(&source_heading), "missing prepared caller source identity: {}", prepared_card.text);
        assert!(printed_row(&prepared_card.text, exec_start, caller_signature), "missing prepared caller signature: {}", prepared_card.text);
        for line in exec_start..=exec_end {
            let expected = source.lines().nth(line as usize - 1).unwrap();
            assert!(prepared_card.source_rows.iter().any(|row| row.path == path && row.line == line && row.text == expected), "prepared {line}: {}", prepared_card.text);
            assert!(printed_row(&prepared_card.text, line, expected), "unprinted prepared caller row {line}: {}", prepared_card.text);
        }
        assert!(printed_row(&prepared_card.text, return_line_no, "      return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };"), "{}", prepared_card.text);
        assert!(prepared_card.receipt.complete.contains(&key));
        let prepared_required = prepared_card.receipt.source_requirements(&key).cloned().collect::<BTreeSet<_>>();
        for line in exec_start..=exec_end { assert!(prepared_required.contains(&(path.clone(), line)), "missing prepared caller requirement {line}"); }
        assert!(estimate_tokens(prepared_card.text.len() as u64) <= 4000);
    }

    #[test]
    fn ranked_connection_caption_compacts_only_with_composed_same_page_source() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("source.ts");
        std::fs::write(&path, "function helper(value: number) { return value; }\nfunction Target(value: number) { return helper(value); }\n").unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut live = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        live.focus(&["callees".into()]);
        let live_card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&live), None, 3000).unwrap();
        let caption = "call \"helper\" at 2:41 — source shown";
        assert!(live_card.text.contains(caption), "{}", live_card.text);
        assert!(live_card.source_rows.iter().any(|row| row.path == path && row.line == 2
            && row.text.contains("return helper(value);")));
        assert!(live_card.text.contains("source-container candidates; binding unverified"), "{}", live_card.text);
        assert!(live_card.receipt.complete.contains(&continuation::GroupKey::Lane(
            lanes::target_key(target), "connections", 0)));
        // Reuse one certified site with a different connection provenance:
        // shortening its caption must not erase or relabel that evidence.
        let mut evidence = live.get(target).unwrap().clone();
        evidence.connections[0].basis = "prepared graph candidate; binding unverified";
        let mut prepared = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        prepared.focus(&["callees".into()]);
        let prepared_card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&prepared), None, 3000).unwrap();
        assert!(prepared_card.text.contains(caption), "{}", prepared_card.text);
        assert!(prepared_card.text.contains("prepared graph candidate; binding unverified"), "{}", prepared_card.text);
        assert!(!prepared_card.text.contains("source-container candidates; binding unverified"));
        assert!(prepared_card.receipt.complete.contains(&continuation::GroupKey::Lane(
            lanes::target_key(target), "connections", 0)));
    }

    #[test]
    fn ranked_call_caption_requires_every_exact_current_page_expression_row() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sites.ts");
        let source = "function inspect(value: number) {\n  const combined = Needle(\n    value,\n    value + 1\n  );\n  const pair = Needle(1) + Needle(2);\n  const created = new Widget(value);\n  const π = Needle(3);\n}\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(&HashSet::from(["Needle".into(), "Widget".into()]),
            &path, &crate::index::bloom::BloomFilterCache::new(), None, 100).unwrap();
        let sites = matches.iter().map(|(_, caller)| caller.site.as_ref().unwrap()).collect::<Vec<_>>();
        let multi = sites.iter().find(|site| source[site.expression.clone()].contains("Needle(\n")).unwrap();
        let mut output = String::new();
        let mut rows = Vec::new();
        for (index, text) in source.lines().enumerate() {
            push_ranked_source_line(&mut output, &mut rows, &path, index as u32 + 1, text, None);
        }
        let full = ranked_call_caption(multi, &path, source, &rows);
        assert!(full.contains("inspect [1..9]: call \"Needle\" at 2:") && full.ends_with(" — source shown"), "{full}");
        assert!(output.contains("3:     value,") && output.contains("4:     value + 1"));
        assert!(!full.contains("value + 1"), "expression should come from certified source: {full}");
        let partial = rows.iter().filter(|row| row.line != 4).cloned().collect::<Vec<_>>();
        assert_eq!(ranked_call_caption(multi, &path, source, &partial), multi.caption(source));
        let mut wrong_path = rows.clone();
        wrong_path.iter_mut().find(|row| row.line == 4).unwrap().path = dir.path().join("other.ts");
        assert_eq!(ranked_call_caption(multi, &path, source, &wrong_path), multi.caption(source));
        let mut wrong_text = rows.clone();
        wrong_text.iter_mut().find(|row| row.line == 4).unwrap().text.push('!');
        assert_eq!(ranked_call_caption(multi, &path, source, &wrong_text), multi.caption(source));
        assert_eq!(ranked_call_caption(multi, &path, source, &[]), multi.caption(source), "previous-page rows confer no credit");
        let same_line = sites.iter().filter(|site| site.line == 6 && site.name == "Needle")
            .map(|site| ranked_call_caption(site, &path, source, &rows)).collect::<Vec<_>>();
        assert_eq!(same_line.len(), 2);
        assert_ne!(same_line[0], same_line[1], "same-line sites need distinct coordinates");
        assert!(same_line.iter().all(|caption| caption.contains("call \"Needle\" at 6:") && caption.ends_with(" — source shown")));
        // The caller finder owns invocations; a captured construction site
        // exercises the same caption owner without claiming it is a caller.
        let mut constructor = (**multi).clone();
        let at = source.find("new Widget(value)").unwrap();
        constructor.expression = at..at + "new Widget(value)".len();
        constructor.name = "Widget".into();
        constructor.construction = true;
        constructor.line = 7;
        assert!(ranked_call_caption(&constructor, &path, source, &rows).contains("construction \"Widget\" at 7:"));
        let unicode = sites.iter().find(|site| site.line == 8).unwrap();
        let unicode_line = source.lines().nth(7).unwrap();
        let column = unicode_line[..unicode_line.find("Needle(3)").unwrap()].chars().count() + 1;
        assert!(ranked_call_caption(unicode, &path, source, &rows).contains(&format!("at 8:{column} — source shown")));

        let long_path = dir.path().join("clipped.ts");
        let long_source = format!("function inspect() {{ const value = Needle(\"{}\"); }}\n", "x".repeat(1200));
        std::fs::write(&long_path, &long_source).unwrap();
        let long = callers::find_callers_batch(&HashSet::from(["Needle".into()]), &long_path,
            &crate::index::bloom::BloomFilterCache::new(), None, 100).unwrap();
        let long_site = long[0].1.site.as_ref().unwrap();
        let mut clipped_text = String::new();
        let mut clipped_rows = Vec::new();
        push_ranked_source_line(&mut clipped_text, &mut clipped_rows, &long_path, 1, &long_source, None);
        assert!(clipped_rows.is_empty() && clipped_text.contains("line clipped"));
        assert_eq!(ranked_call_caption(long_site, &long_path, &long_source, &clipped_rows), long_site.caption(&long_source));
    }

    #[test]
    fn attached_caller_prefix_can_follow_completed_caller_on_existing_continuation() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let caller_path = root.join("caller.ts");
        let caller_source = "/** The caller re-admits the project before certification; never prepare a graph here. */\nexport function Caller() {\n  const result = Target();\n  return result;\n}\n";
        std::fs::write(&caller_path, caller_source).unwrap();
        let mut target_source = String::from("export function Target() {\n");
        for index in 0..300 { writeln!(target_source, "  const stage{index} = {index};").unwrap(); }
        target_source.push_str("  return 1;\n}\n");
        std::fs::write(root.join("target.ts"), target_source).unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0);
        let target_key = continuation::GroupKey::Target(lanes::target_key(target));
        let cache = OutlineCache::new();
        let first = (300..=1000).step_by(10).find_map(|allowance| {
            let page = format_ranked_with_allowance(&result, &cache, Some(&bundle), None, allowance)?;
            (page.receipt.complete.contains(&key) && !page.receipt.complete.contains(&target_key)
                && page.source_rows.iter().any(|row| row.path == caller_path && row.line == 4)
                && !page.source_rows.iter().any(|row| row.path == caller_path && row.line == 1)).then_some(page)
        }).expect("charged support can complete the caller before its optional rationale");
        assert!(first.receipt.complete.contains(&key) && !first.receipt.complete.contains(&target_key)
            && first.source_rows.iter().any(|row| row.path == caller_path && row.line == 4)
            && !first.source_rows.iter().any(|row| row.path == caller_path && row.line == 1),
            "complete caller, pending target and unshown optional comment must coexist: {}", first.text);
        let next = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&first.receipt), 3000).unwrap();
        assert!(next.text.contains("caller declaration context — name/alias candidate; target binding unverified"), "{}", next.text);
        assert!(next.source_rows.iter().any(|row| row.path == caller_path && row.line == 1
            && row.text == caller_source.lines().next().unwrap()), "{}", next.text);
        assert!(next.source_rows.iter().any(|row| row.path == caller_path && row.line == 2)
            && next.source_rows.iter().any(|row| row.path == caller_path && row.line == 3),
            "comment needs current declaration and call source: {}", next.text);
        assert!(!next.source_rows.iter().any(|row| row.path == caller_path && row.line == 4),
            "the already-delivered caller body should not be replayed: {}", next.text);
        assert!(next.receipt.required.get(&key).unwrap().contains(&continuation::Obligation::Source((caller_path.clone(), 1))));
        let after = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&next.receipt), 3000).unwrap();
        assert!(!after.text.contains("caller declaration context —") && !after.text.contains("caller operation —"),
            "a delivered prefix/body must not repeat: {}", after.text);
        let mut evidence = lanes::SymbolLanes::default();
        evidence.callers = bundle.get(target).unwrap().callers.clone();
        let mut prepared = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        prepared.focus(&["callers".into()]);
        let prepared_first = (300..=1000).step_by(10).find_map(|allowance| {
            let page = format_ranked_with_allowance(&result, &cache, Some(&prepared), None, allowance)?;
            (page.receipt.complete.contains(&key) && !page.receipt.complete.contains(&target_key)
                && page.source_rows.iter().any(|row| row.path == caller_path && row.line == 4)
                && !page.source_rows.iter().any(|row| row.path == caller_path && row.line == 1)).then_some(page)
        }).expect("prepared caller completed while its comment and target remain pending");
        let prepared_next = format_ranked_with_allowance(&result, &cache, Some(&prepared), Some(&prepared_first.receipt), 3000).unwrap();
        assert!(prepared_next.text.contains("caller declaration context — prepared static candidate; not runtime-dispatch proof"),
            "{}", prepared_next.text);
        for line in [1, 2, 3] {
            assert!(prepared_next.source_rows.iter().any(|row| row.path == caller_path && row.line == line),
                "prepared continuation {line}: {}", prepared_next.text);
        }
        assert!(!prepared_next.source_rows.iter().any(|row| row.path == caller_path && row.line == 4),
            "prepared already-delivered body repeated: {}", prepared_next.text);
    }

    #[test]
    fn focused_caller_optional_offer_on_existing_target_continuation() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("write.ts");
        let write_source = include_str!("../../../../src/tools/write.ts");
        std::fs::write(&path, write_source).unwrap();
        let exec_start = write_source.lines().position(|line| line.trim_start().starts_with("async execute(")).map(|i| i as u32 + 1).expect("execute start");
        let qmd_line = write_source.lines().position(|line| line.contains("scheduleQmdDocsRefresh")).map(|i| i as u32 + 1).expect("qmd line");
        let warn_line = write_source.lines().position(|line| line.contains("appendMutationWarning(result.text, warning")).map(|i| i as u32 + 1).expect("warn line");
        let return_line = write_source.lines().position(|line| line.contains("structuredWriteResult(result)")).map(|i| i as u32 + 1).expect("return line");
        let mut target_source = String::from("export async function executeWrite(options: any) {\n");
        for index in 0..300 { writeln!(target_source, "  options.value = options.value + {index};").unwrap(); }
        target_source.push_str("  return options.value;\n}\n");
        std::fs::write(root.join("write-core.ts"), target_source).unwrap();
        let result = symbol::search("executeWrite", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0);
        let target_key = continuation::GroupKey::Target(lanes::target_key(target));
        let cache = OutlineCache::new();
        let first = (400..=2000).step_by(20).find_map(|allowance| {
            let page = format_ranked_with_allowance(&result, &cache, Some(&bundle), None, allowance)?;
            (page.receipt.complete.contains(&key) && !page.receipt.complete.contains(&target_key)
                && !page.source_rows.iter().any(|row| row.path == path && row.line == qmd_line)).then_some(page)
        }).expect("protected caller window fits before its optional operation");
        assert!(first.receipt.complete.contains(&key) && !first.receipt.complete.contains(&target_key),
            "caller window and pending target must coexist: {}", first.text);
        assert!(!first.source_rows.iter().any(|row| row.path == path && row.line == qmd_line));
        assert!(first.receipt.required.get(&key).is_some_and(|rows| !rows.contains(&continuation::Obligation::Source((path.clone(), qmd_line)))));
        let second = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&first.receipt), 4000).unwrap();
        assert!(second.text.contains("caller operation — name/alias candidate"), "{}", second.text);
        for line in exec_start..=return_line { assert!(second.source_rows.iter().any(|row| row.path == path && row.line == line), "{line}: {}", second.text); }
        assert!(second.receipt.complete.contains(&key));
        assert!(second.receipt.required.get(&key).unwrap().contains(&continuation::Obligation::Source((path.clone(), warn_line))));
        assert!(!second.text.contains("omitted for page allowance"), "{}", second.text);
        assert!(!second.receipt.complete.contains(&target_key), "second page must still have a pending target");
        let third = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&second.receipt), 4000).unwrap();
        assert!(!third.text.contains("caller operation —"), "already delivered operation repeated: {}", third.text);
        println!("focused caller continuation first allowance=1000; second operation delivered; third not repeated with target pending");
    }

    #[test]
    fn combined_focus_real_write_sources_disclose_result_transfer_under_component_pressure() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        // Real direct source modules, not synthetic bodies or pressure ballast.
        let modules = [
            ("src/tools/write.ts", include_str!("../../../../src/tools/write.ts")),
            ("src/core/write-core.ts", include_str!("../../../../src/core/write-core.ts")),
            ("src/core/mutation-queue.ts", include_str!("../../../../src/core/mutation-queue.ts")),
            ("src/core/path-resolve.ts", include_str!("../../../../src/core/path-resolve.ts")),
            ("src/core/read-renderer.ts", include_str!("../../../../src/core/read-renderer.ts")),
            ("src/core/snapshot-store.ts", include_str!("../../../../src/core/snapshot-store.ts")),
            ("src/core/text-normalize.ts", include_str!("../../../../src/core/text-normalize.ts")),
            ("src/core/syntax-validation.ts", include_str!("../../../../src/core/syntax-validation.ts")),
            ("src/core/harness-result.ts", include_str!("../../../../src/core/harness-result.ts")),
            ("src/core/mutation-result.ts", include_str!("../../../../src/core/mutation-result.ts")),
        ];
        for (relative, source) in modules {
            let path = root.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, source).unwrap();
            eprintln!("component source {relative} SHA-256: {:x}", Sha256::digest(source.as_bytes()));
        }
        let target_path = root.join("src/core/write-core.ts");
        let consumer_path = root.join("src/tools/write.ts");
        let mutation_path = root.join("src/core/mutation-result.ts");
        let target_source = modules.iter().find(|(path, _)| *path == "src/core/write-core.ts").unwrap().1;
        let mutation_source = modules.iter().find(|(path, _)| *path == "src/core/mutation-result.ts").unwrap().1;
        let line_of = |source: &str, needle: &str| source.lines().position(|line| line.contains(needle)).unwrap() as u32 + 1;
        let reference_line = line_of(target_source, "const file: MutationFile =");
        let mutation_start = line_of(mutation_source, "export interface MutationFile");
        let mutation_end = mutation_start + mutation_source.lines().skip(mutation_start as usize).position(|line| line == "}").unwrap() as u32 + 1;
        let transfer_line = line_of(modules[0].1, "return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };");
        let syntax_line = line_of(target_source, "Syntax: threw after landing");
        let result = symbol::search("executeWrite", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        let evidence = bundle.get(target).unwrap();
        let consumer = evidence.callers.iter().find(|caller| caller.path == consumer_path).unwrap().clone();
        assert!(consumer.caller_range.is_some_and(|(start, end)| start <= transfer_line && transfer_line <= end));
        assert!(!evidence.connections.is_empty());

        // Sampled recorded reference visible in retained CONTINUATION-1-TEXT.
        // This does not recreate its omitted prepared arrays or their coverage.
        // Borrow only the parser-owned enclosing carrier, never its call role.
        let calls = callers::find_callers_treesitter_batch(&target_path, &HashSet::from(["mutationConfirmation".into()]),
            &tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), target_source, crate::types::Lang::TypeScript);
        let mut reference_source = calls.into_iter().find(|(_, caller)| caller.line == reference_line).unwrap().1;
        reference_source.site = None;
        reference_source.call_text = target_source.lines().nth(reference_line as usize - 1).unwrap().into();
        let mut captured = lanes::SymbolLanes::default();
        captured.stored_connections.push(lanes::StoredConnection {
            kind: "reference".into(), heading: "references — not function calls",
            note: format!("reference: executeWrite -> MutationFile (src/core/mutation-result.ts:{mutation_start}, interface); src/core/write-core.ts:{reference_line}; sampled saved recorded reference; not an invocation"),
            source: Some(reference_source),
            definition: Some(callees::DeclarationCandidate { file: mutation_path, name: "MutationFile".into(),
                start_line: mutation_start, end_line: mutation_end, signature: None, declaration: None }),
        });
        bundle.enrich(lanes::LaneBundle::from_prepared(target, captured, "function".into(), None));
        bundle.focus(&["callers".into(), "callees".into(), "documentation".into()]);
        let cache = OutlineCache::new();
        let mut progress = continuation::Progress::default();
        let mut returned = false;
        let mut callee_qualified = false;
        let mut reference_qualified = false;
        let mut component_stop = None;
        let mut terminal_omission = false;
        let mut terminal_with_caller_cost = 0;
        let mut syntax = scope::RenderScopeCache::default();
        let digest = format!("{:X}", Sha256::digest(consumer.content.as_bytes()));
        let (isolated_source, isolated_rows, unavailable) = caller_lane_block_progress(&[&consumer], None, true, &[], false, &mut syntax);
        assert!(!unavailable);
        assert!(isolated_rows.iter().any(|row| row.path == consumer_path && row.line == transfer_line
            && row.text.trim() == "return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };"));
        let isolated_block = format!("\ncaller operation — name/alias candidate; target binding unverified:\n  {} #{}:\n{}\n",
            rel(&consumer_path, &root), &digest[..8], isolated_source.lines().map(|line| format!("    {line}")).collect::<Vec<_>>().join("\n"));
        let isolated_cost = estimate_tokens(isolated_block.len() as u64);
        assert!(isolated_cost <= 4_000, "the actual caller operation must be individually affordable in this native component");
        eprintln!("component isolated caller operation: native cost={isolated_cost}; actual returned fields validated; this does not select caller-first allocation");
        // A finite guard is not a terminal page. Failure here is explicitly
        // inconclusive; real cursor/no-progress policy is outside this module.
        for page_number in 1..=32 {
            let page = format_ranked_with_allowance(&result, &cache, Some(&bundle),
                if page_number == 1 { None } else { Some(&progress) }, 4_000).unwrap();
            let mut delivered = BTreeMap::<String, Vec<u32>>::new();
            for row in &page.source_rows {
                let source = result.sources.retained_text(&row.path).unwrap();
                assert_eq!(source.lines().nth(row.line as usize - 1), Some(row.text.as_str()), "non-verbatim delivery");
                delivered.entry(rel(&row.path, &root)).or_default().push(row.line);
            }
            let transfer = page.source_rows.iter().find(|row| row.path == consumer_path && row.line == transfer_line);
            if let Some(row) = transfer {
                assert_eq!(row.text.trim(), "return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };");
            }
            let attributable_omission = page.text.lines().filter(|line| line.starts_with("caller src/tools/write.ts ["))
                .filter_map(|line| line.split_once('[')?.1.split_once(": omitted for ").map(|(ranges, _)| ranges))
                .flat_map(|ranges| ranges.split(','))
                .filter_map(|range| { let (start, end) = range.split_once("..")?; Some((start.parse::<u32>().ok()?, end.parse::<u32>().ok()?)) })
                .any(|(start, end)| start <= transfer_line && end >= transfer_line);
            let pending = bundle.group_keys(target).iter().filter(|key| !page.receipt.complete.contains(*key)
                && !progress.complete.contains(*key)).count();
            eprintln!("component page {page_number}; native allowance=4000 (not final reference-token proof); returned_now={}; previously_returned={returned}; attributable_omission={attributable_omission}; pending_groups={pending}; actual delivered rows={}",
                transfer.is_some(), serde_json::to_string(&delivered).unwrap());
            eprintln!("component page {page_number} text:\n{}", page.text);
            if page_number == 1 {
                assert!(pending > 0, "the real source slice did not establish component pressure");
                assert!(page.source_rows.iter().any(|row| row.path == target_path && row.line == syntax_line
                    && row.text.contains("Syntax: threw after landing")), "the independent syntax-failure answer must survive");
            }
            callee_qualified |= page.text.contains("same/imported-name candidates; binding unverified")
                || page.text.contains("source-container candidates; binding unverified");
            reference_qualified |= page.text.contains("sampled saved recorded reference; not an invocation");
            let chargeable_bytes = matching_chargeable_bytes(&page.text, &page.matching_source);
            let (extra_source, extra_rows, extra_unavailable) = caller_lane_block_progress(&[&consumer], None, true,
                &page.source_rows.iter().collect::<Vec<_>>(), false, &mut syntax);
            assert!(!extra_unavailable);
            let extra_block = format!("\ncaller operation — name/alias candidate; target binding unverified:\n  {} #{}:\n{}\n",
                rel(&consumer_path, &root), &digest[..8], extra_source.lines().map(|line| format!("    {line}")).collect::<Vec<_>>().join("\n"));
            terminal_with_caller_cost = estimate_tokens(chargeable_bytes.saturating_add(extra_block.len()) as u64);
            eprintln!("component allocation page {page_number}: native chargeable={} tokens; append-caller total={terminal_with_caller_cost}; additional caller rows={}; competing source rows are recorded above",
                estimate_tokens(chargeable_bytes as u64), serde_json::to_string(&extra_rows.iter().map(|row| row.line).collect::<Vec<_>>()).unwrap());
            returned |= transfer.is_some();
            let previous = progress.clone();
            progress.merge(&page.receipt);
            let required_complete = progress.complete.contains(&continuation::GroupKey::Target(lanes::target_key(target)))
                && bundle.group_keys(target).iter().all(|key| progress.complete.contains(key));
            if required_complete || progress == previous {
                component_stop = Some(if required_complete { "completed retained component groups" } else { "unchanged component progress" });
                terminal_omission = attributable_omission;
                eprintln!("component stopping condition at page {page_number}: {}; NOT the real cursor gate", component_stop.unwrap());
                break;
            }
        }
        assert!(callee_qualified && reference_qualified, "competing callee/reference meanings must survive");
        assert!(component_stop.is_some(), "INCONCLUSIVE: 32-page safety guard reached while component progress continued; no terminal limit established");
        eprintln!("component disposition: returned result.text/details delivered={returned}; stop={}; sampled reference only; no complete prepared replay, cursor-gate execution, documentation attachment, or final wrapper/token proof", component_stop.unwrap());
        if !returned {
            assert!(terminal_omission, "undelivered returned fields need an attributable limit at the component stopping condition");
            assert!(terminal_with_caller_cost > 4_000,
                "caller expansion fits beside the actual terminal allocation; omission is not an established competing-allocation limit");
        }
    }

    #[test]
    fn focused_caller_continuation_with_completed_target_source_and_pending_relationship() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("write.ts");
        let current_write_source = include_str!("../../../../src/tools/write.ts");
        eprintln!("current write.ts source SHA-256: {:x}", <sha2::Sha256 as sha2::Digest>::digest(current_write_source.as_bytes()));
        std::fs::write(&path, current_write_source).unwrap();
        let exec_start = current_write_source.lines().position(|line| line.trim_start().starts_with("async execute(")).map(|i| i as u32 + 1).expect("execute start");
        let exec_end = current_write_source.lines().enumerate().skip(exec_start as usize).find(|(_, line)| *line == "    }").map(|(i, _)| i as u32 + 1).expect("execute end");
        let qmd_line = current_write_source.lines().position(|line| line.contains("scheduleQmdDocsRefresh")).map(|i| i as u32 + 1).expect("qmd line");
        let warn_line = current_write_source.lines().position(|line| line.contains("appendMutationWarning(result.text, warning")).map(|i| i as u32 + 1).expect("warn line");
        let return_line = current_write_source.lines().position(|line| line.contains("structuredWriteResult(result)")).map(|i| i as u32 + 1).expect("return line");
        std::fs::write(root.join("write-core.ts"),
            "export async function executeWrite(options: any) { return options.content; }\n").unwrap();
        let test_path = root.join("recovery.ts");
        let test_source = format!("export function flush() {{\n  try {{\n{}  }} finally {{\n    executeWrite(1);\n  }}\n}}\n",
            (0..200).map(|index| format!("    const step{index} = '{}';\n", "x".repeat(70))).collect::<String>());
        std::fs::write(&test_path, test_source).unwrap();
        let result = symbol::search("executeWrite", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let carriers = &bundle.get(target).unwrap().callers;
        let index = |path: &Path| carriers.iter().position(|caller| caller.path == path).unwrap();
        let key = |index| continuation::GroupKey::Lane(lanes::target_key(target), "callers", index);
        let target_key = continuation::GroupKey::Target(lanes::target_key(target));
        let cache = OutlineCache::new();
        let first = format_ranked_with_allowance(&result, &cache, Some(&bundle), None, 1100).unwrap();
        assert!(first.receipt.complete.contains(&target_key), "target source should fit: {}", first.text);
        assert!(first.receipt.complete.contains(&key(index(&path))), "ordinary caller window must be represented: {}", first.text);
        assert!(!first.receipt.complete.contains(&key(index(&test_path))), "recovery relationship must remain pending");
        assert!(!first.source_rows.iter().any(|row| row.path == path && row.line == qmd_line));
        let next = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&first.receipt), 4000).unwrap();
        assert!(next.text.contains("caller operation — name/alias candidate"), "{}", next.text);
        for line in exec_start..=exec_end {
            assert!(next.source_rows.iter().any(|row| row.path == path && row.line == line), "{line}: {}", next.text);
        }
        assert!(next.receipt.required.get(&key(index(&path))).unwrap().contains(&continuation::Obligation::Source((path.clone(), warn_line))));
        let transferred = next.source_rows.iter().find(|row| row.path == path && row.line == return_line).unwrap();
        assert_eq!(transferred.text.trim(), "return { content: [{ type: \"text\", text: result.text }], details: result.details, structuredContent: structuredWriteResult(result), isError: result.details.status === \"error\" };",
            "the caller must transfer the landed result's text and details, not merely display an earlier warning row");
        assert!(next.source_rows.iter().any(|row| row.path == path && row.line == warn_line
            && row.text.contains("appendMutationWarning(result.text, warning, \"qmd_refresh\")")),
            "the consumer warning is QMD refresh handling, not syntax-validation failure");
        assert!(next.receipt.required.get(&key(index(&path))).unwrap().contains(&continuation::Obligation::Source((path.clone(), return_line))),
            "displayed result transfer must belong to the caller-operation receipt");
        let again = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&next.receipt), 4000).unwrap();
        assert!(!again.text.contains("caller operation —"), "already delivered while recovery remains pending: {}", again.text);
    }

    #[test]
    fn focused_caller_does_not_revive_a_fully_completed_target() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("write.ts");
        let write_source = include_str!("../../../../src/tools/write.ts");
        std::fs::write(&path, write_source).unwrap();
        let qmd_line = write_source.lines().position(|line| line.contains("scheduleQmdDocsRefresh")).map(|i| i as u32 + 1).expect("qmd line");
        std::fs::write(root.join("write-core.ts"), "export function executeWrite(value: any) { return value; }\n").unwrap();
        let result = symbol::search("executeWrite", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let target_key = continuation::GroupKey::Target(lanes::target_key(target));
        let cache = OutlineCache::new();
        let complete = format_ranked_with_allowance(&result, &cache, Some(&bundle), None, 1000).unwrap();
        assert!(complete.receipt.complete.contains(&target_key)
            && bundle.group_keys(target).iter().all(|key| complete.receipt.complete.contains(key)),
            "target and relationships must all be complete: {}", complete.text);
        assert!(!complete.source_rows.iter().any(|row| row.path == path && row.line == qmd_line));
        let next = format_ranked_with_allowance(&result, &cache, Some(&bundle), Some(&complete.receipt), 4000).unwrap();
        assert!(!next.text.contains("caller operation —"), "complete answer revived: {}", next.text);
        assert!(!next.receipt.required.values().any(|lines| lines.contains(&continuation::Obligation::Source((path.clone(), qmd_line)))));
    }

    #[test]
    fn focused_caller_shared_target_source_credits_the_admitted_role() {
        use crate::dispatch::{NativeSession, OperationContext, ReadFormat};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("recursive.ts");
        let source = format!("export function Target(value: number) {{\n  if (value <= 0) return 0;\n  const result = Target(value - 1);\n{}  return result;\n}}\n",
            (0..20).map(|index| format!("  const step{index} = value + {index};\n")).collect::<String>());
        std::fs::write(&path, &source).unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let native = NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, ReadFormat::Plain, true);
        let mut bundle = lanes::collect(&[target], &result, &native.bloom,
            crate::walk::Visibility::Project, &[], &context).unwrap();
        bundle.focus(&["callers".into()]);
        let caller = &bundle.get(target).unwrap().callers;
        let index = caller.iter().position(|caller| caller.path == path && caller.line == 3).unwrap();
        let key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", index);
        let last = source.lines().count() as u32;
        assert!(!caller_requirements(&caller[index]).contains(&(path.clone(), last - 1)),
            "ordinary window alone must not already require the shared return row");
        let card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 3000).unwrap();
        assert!(card.source_rows.iter().any(|row| row.path == path && row.line == last - 1), "{}", card.text);
        assert!(card.receipt.complete.contains(&key));
        assert!(card.receipt.required.get(&key).unwrap().contains(&continuation::Obligation::Source((path.clone(), last - 1))),
            "shared return row should be credited to caller after relationship admission");
        assert!(!card.text.contains("caller operation —"), "shared full source should not be repeated: {}", card.text);
    }

    #[test]
    fn focused_caller_unaffordable_offer_marks_source_without_forcing_pagination_or_widening_callback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target_path = root.join("target.ts");
        std::fs::write(&target_path, "function Target(value: number) { return value; }\n").unwrap();
        let large_path = root.join("large.ts");
        let large = format!("function large() {{\n  const result = Target(1);\n{}  return result;\n}}\n",
            (0..100).map(|index| format!("  const step{index} = '{}';\n", "x".repeat(70))).collect::<String>());
        std::fs::write(&large_path, &large).unwrap();
        let callback_path = root.join("callback.ts");
        std::fs::write(&callback_path,
            "function outer(items: number[]) {\n  return items.map(item => {\n    const result = Target(item);\n    return result;\n  });\n}\n").unwrap();
        let result = symbol::search("Target", &root, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let calls = [large_path.clone(), callback_path.clone()].into_iter().map(|path| {
            callers::find_callers_batch(&HashSet::from(["Target".into()]), &path,
                &crate::index::bloom::BloomFilterCache::new(), None, 100).unwrap()[0].1.clone()
        }).collect::<Vec<_>>();
        assert_eq!(calls[1].calling_function, "<anonymous>");
        let mut evidence = lanes::SymbolLanes::default();
        evidence.callers = calls;
        let mut bundle = lanes::LaneBundle::from_prepared(target, evidence, "function".into(), None);
        bundle.focus(&["callers".into()]);
        let card = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 1500).unwrap();
        assert!(card.text.contains("const result = Target(1)") && card.text.contains("const result = Target(item)"), "{}", card.text);
        assert!(card.text.contains("omitted for page allowance") && card.text.contains("Exact source: read({path:"), "{}", card.text);
        assert!(!card.source_rows.iter().any(|row| row.path == large_path && row.text.contains("return result;")));
        assert!(!card.text.contains("caller operation —"), "neither unaffordable body nor enclosing callback is an offer: {}", card.text);
        let large_key = continuation::GroupKey::Lane(lanes::target_key(target), "callers", 0);
        assert!(card.receipt.complete.contains(&large_key), "optional source cannot force another page");
        assert!(!card.receipt.required.get(&large_key).unwrap().contains(&continuation::Obligation::Source((large_path.clone(), 103))));
        assert!(estimate_tokens(card.text.len() as u64) <= 1500);
        bundle.focus(&[]);
        let ordinary = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 1500).unwrap();
        assert!(!ordinary.text.contains("caller operation —") && !ordinary.text.contains("optional operation context"));
    }

    #[test]
    fn ranked_rust_type_preserves_outer_attributes_and_associated_comment() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("lanes.rs");
        let source = "#![allow(dead_code)]\n\n/// Lane selection state.\n#[derive(\n    Debug,\n    Default,\n    Clone,\n)]\n#[cfg_attr(test, derive(PartialEq, Eq))]\nstruct LaneBundle {\n    prepared_kind: Option<String>,\n}\n\nimpl LaneBundle {\n    fn prepared(&self) -> bool {\n        self.prepared_kind.is_some()\n    }\n}\n";
        std::fs::write(&path, source).unwrap();
        let result = symbol::search("LaneBundle", root.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let prepared = lanes::LaneBundle::from_prepared(
            matched,
            lanes::SymbolLanes::default(),
            "struct".into(),
            Some(10),
        );
        for (mode, card) in [
            ("live exact", format_exact_ranked_card(&result, &OutlineCache::new(), None, None)),
            ("live ranked", format_ranked_with_allowance(&result, &OutlineCache::new(), None, None, 4_000)),
            ("prepared exact", format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&prepared))),
            ("prepared ranked", format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&prepared), None, 4_000)),
        ] {
            let card = card.unwrap();
            let lines = card.source_rows.iter().filter(|row| row.path == path)
                .map(|row| row.line).collect::<HashSet<_>>();
            assert!((3..=12).all(|line| lines.contains(&line)), "{mode}: {}", card.text);
            assert!(!lines.contains(&1), "inner module attributes do not belong to the type: {mode}: {}", card.text);
            assert!(lines.contains(&14) && card.text.contains("impl LaneBundle {"), "{mode}: {}", card.text);
        }
    }

    #[test]
    fn ranked_rust_outer_attributes_survive_blank_lines_and_intervening_comments() {
        for (name, source, declaration_line) in [
            (
                "BlankSeparated",
                "#[derive(Debug, Default, Clone)]\n\nstruct BlankSeparated;\n",
                3,
            ),
            (
                "CommentSeparated",
                "#[derive(Debug, Default, Clone)]\n// A regular comment does not detach the attribute.\n\nstruct CommentSeparated;\n",
                4,
            ),
        ] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("attributes.rs");
            std::fs::write(&path, source).unwrap();
            let result = symbol::search(name, root.path(), None, None, false).unwrap();
            let matched = exact_primary_definition(&result).unwrap();
            let prepared = lanes::LaneBundle::from_prepared(
                matched,
                lanes::SymbolLanes::default(),
                "struct".into(),
                Some(declaration_line),
            );
            for (mode, card) in [
                ("live exact", format_exact_ranked_card(&result, &OutlineCache::new(), None, None)),
                ("live ranked", format_ranked_with_allowance(&result, &OutlineCache::new(), None, None, 4_000)),
                ("prepared exact", format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&prepared))),
                ("prepared ranked", format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&prepared), None, 4_000)),
            ] {
                let card = card.unwrap();
                let lines = card.source_rows.iter().filter(|row| row.path == path)
                    .map(|row| row.line).collect::<HashSet<_>>();
                assert!(lines.contains(&1), "{name}/{mode}: {}", card.text);
                assert!(lines.contains(&declaration_line), "{name}/{mode}: {}", card.text);
            }
        }
    }

    #[test]
    fn oversized_rust_attributes_remain_pending_and_advance_without_signature_exemption() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("large.rs");
        let mut source = String::from("/// Large declaration prefix.\n");
        for index in 0..160 {
            let _ = writeln!(source, "#[doc = \"attribute {index}\"]");
        }
        source.push_str("struct Large {\n    value: i32,\n}\n\nimpl Large {\n    fn value(&self) -> i32 {\n        self.value\n    }\n}\n");
        std::fs::write(&path, &source).unwrap();
        let result = symbol::search("Large", root.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let key = continuation::GroupKey::Target(lanes::target_key(matched));
        let first = format_ranked_with_allowance(
            &result,
            &OutlineCache::new(),
            None,
            None,
            4_000,
        ).unwrap();
        assert!(!first.receipt.complete.contains(&key), "withheld attributes are required source: {}", first.text);
        assert!(first.source_rows.iter().filter(|row| row.line <= 161).count() <= RANKED_TARGET_NONBLANK_CAP,
            "attributes do not inherit the declaration signature exception: {}", first.text);

        let prepared = lanes::LaneBundle::from_prepared(
            matched,
            lanes::SymbolLanes::default(),
            "struct".into(),
            Some(162),
        );
        let prepared_first = format_exact_ranked_card_with_allowance(
            &result,
            &OutlineCache::new(),
            None,
            Some(&prepared),
            4_000,
        ).unwrap();
        assert!(!prepared_first.receipt.complete.contains(&key),
            "prepared trimming cannot mark an omitted source prefix complete: {}", prepared_first.text);
        let prepared_refit = format_ranked_with_allowance(
            &result,
            &OutlineCache::new(),
            Some(&prepared),
            Some(&prepared_first.receipt),
            4_000,
        ).unwrap();
        assert!(prepared_refit.source_rows.iter().any(|row| row.line < 162),
            "a prepared refit must advance into its structurally recovered prefix: {}", prepared_refit.text);
        assert!(prepared_refit.source_rows.iter().filter(|row| row.line <= 161).count() <= RANKED_TARGET_NONBLANK_CAP,
            "prepared refits retain the existing target-row safeguard: {}", prepared_refit.text);

        let second = format_ranked_with_allowance(
            &result,
            &OutlineCache::new(),
            None,
            Some(&first.receipt),
            4_000,
        ).unwrap();
        assert!(second.source_rows.iter().any(|row| row.line < 162), "continuation must advance into the prefix: {}", second.text);
        assert!(second.source_rows.iter().filter(|row| row.line <= 161).count() <= RANKED_TARGET_NONBLANK_CAP,
            "continuation retains the existing target-row safeguard: {}", second.text);
        let third = format_ranked_with_allowance(
            &result,
            &OutlineCache::new(),
            None,
            Some(&second.receipt),
            4_000,
        ).unwrap();
        assert!(third.receipt.complete.contains(&key), "bounded continuation must finish without a stuck cursor: {}", third.text);
        assert!(third.source_rows.iter().any(|row| row.line == 1), "the associated comment remains required: {}", third.text);
    }

    #[test]
    fn oversized_single_multiline_rust_attribute_pages_without_false_completion() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("multiline.rs");
        let mut source = String::from("#[cfg_attr(any(),\n");
        for index in 0..160 {
            let _ = writeln!(source, "    doc = \"attribute {index}\",");
        }
        source.push_str(")]\nstruct MultilineAttribute;\n");
        std::fs::write(&path, &source).unwrap();
        let result = symbol::search("MultilineAttribute", root.path(), None, None, false).unwrap();
        let matched = exact_primary_definition(&result).unwrap();
        let key = continuation::GroupKey::Target(lanes::target_key(matched));
        let declaration_line = 163;
        let mut prior = None;
        let mut seen = HashSet::new();
        let mut completed = false;
        for page in 0..4 {
            let card = format_ranked_with_allowance(
                &result,
                &OutlineCache::new(),
                None,
                prior.as_ref(),
                4_000,
            ).unwrap();
            let page_lines = card.source_rows.iter().filter(|row| row.path == path)
                .map(|row| row.line).collect::<HashSet<_>>();
            assert!(page_lines.iter().filter(|line| **line < declaration_line).count()
                <= RANKED_TARGET_NONBLANK_CAP,
                "a multiline attribute does not inherit the signature exception: {}", card.text);
            let prior_count = seen.len();
            seen.extend(page_lines);
            let advanced = seen.len() > prior_count;
            if page == 0 {
                assert!(!card.receipt.complete.contains(&key),
                    "an omitted part of one multiline attribute remains required: {}", card.text);
            }
            if card.receipt.complete.contains(&key) {
                completed = true;
                break;
            }
            assert!(advanced, "an incomplete multiline-attribute cursor must advance: {}", card.text);
            prior = Some(card.receipt);
        }
        assert!(completed, "bounded continuation must finish the multiline attribute");
        let missing = (1..=declaration_line).filter(|line| !seen.contains(line)).collect::<Vec<_>>();
        assert!(missing.is_empty(),
            "completion cannot omit source inside the declaration-owned attribute: {missing:?}");
    }

    #[test]
    fn exact_ranked_rust_type_unions_inherent_and_trait_impl_regions() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("widget.rs"),
            "struct Widget {\n    value: i32,\n}\n\nimpl Widget {\n    fn new() -> Self {\n        Self { value: 1 }\n    }\n}\n\nimpl std::fmt::Display for Widget {\n    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {\n        write!(output, \"{}\", self.value)\n    }\n}\n\nfn build() {\n    let _ = Widget::new();\n}\n",
        )
        .unwrap();
        let output = search_symbol_expanded(
            "Widget",
            root.path(),
            &OutlineCache::new(),
            &Session::new(),
            &crate::index::bloom::BloomFilterCache::new(),
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(output.contains("kind: struct + impl blocks"));
        assert!(output.contains("[1..3]: struct Widget {"));
        assert!(output.contains("[5..9]: impl Widget {"));
        assert!(output.contains("[11..15]: impl std::fmt::Display for Widget {"));
        assert!(output.contains("[17..19]: fn build() {"));
        assert!(!output.contains("17: fn build() {"));
        assert!(output.contains("18:     let _ = Widget::new();"));
    }

    #[test]
    fn exact_ranked_large_function_keeps_signature_and_names_remainder() {
        let root = tempfile::tempdir().unwrap();
        let mut source = String::from(
            "export function enormous(\n  first: number,\n  second: number,\n): number {\n",
        );
        for index in 0..160 {
            let _ = writeln!(source, "  const value{index} = first + second + {index};");
        }
        source.push_str("  return value159;\n}\n");
        std::fs::write(root.path().join("large.ts"), source).unwrap();
        let output = search_symbol_expanded(
            "enormous",
            root.path(),
            &OutlineCache::new(),
            &Session::new(),
            &crate::index::bloom::BloomFilterCache::new(),
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(output.contains("[1..166]: export function enormous("));
        assert!(output.contains("2:   first: number,"));
        assert!(output.contains("3:   second: number,"));
        assert!(output.contains("4: ): number {"));
        assert!(output.contains("remaining target"));
        assert!(!output.contains("160:   const value155"));
    }

    #[test]
    fn exact_ranked_seen_region_collapses_interior_and_edit_invalidates() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("seen.ts");
        let source = "class Seen {\n  one = 1;\n  two = 2;\n  three = 3;\n  four = 4;\n  five = 5;\n  six = 6;\n  seven = 7;\n  eight = 8;\n  nine = 9;\n  ten = 10;\n}\n";
        std::fs::write(&path, source).unwrap();
        let cache = OutlineCache::new();
        let session = Session::new();
        let bloom = crate::index::bloom::BloomFilterCache::new();
        let first = search_symbol_expanded(
            "Seen",
            root.path(),
            &cache,
            &session,
            &bloom,
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(first.contains("2:   one = 1;"));
        let second = search_symbol_expanded(
            "Seen",
            root.path(),
            &cache,
            &session,
            &bloom,
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(second.contains("[1..12]: class Seen {"));
        assert!(second.contains("[2..11: omitted already read this session]"));
        assert!(second.contains("12: }"));

        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        let changed = source.replace("  one = 1;", "  one = 99;");
        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(5));
            std::fs::write(&path, &changed).unwrap();
            if std::fs::metadata(&path).unwrap().modified().unwrap() != before {
                break;
            }
        }
        assert_ne!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            before
        );
        let third = search_symbol_expanded(
            "Seen",
            root.path(),
            &cache,
            &session,
            &bloom,
            2,
            None,
            None,
            false,
            Some(4_000),
        )
        .unwrap();
        assert!(third.contains("2:   one = 99;"));
        assert!(!third.contains("omitted already read this session"));
    }

    #[test]
    fn primary_signatures_without_source_carrier_keep_only_proven_headers() {
        let dir = tempfile::tempdir().unwrap();
        for (extension, keyword, typ) in [("rs", "fn", "u32"), ("ts", "function", "number")] {
            let path = dir.path().join(format!("primary.{extension}"));
            for cap in [150, 50] {
                let mut source = format!("{keyword} CompletePrimary(\n");
                for parameter in 0..cap + 1 {
                    source.push_str(&format!("    p{parameter}: {typ},\n"));
                }
                source.push_str(") {\n    let body = 0;\n}\n");
                std::fs::write(&path, &source).unwrap();
                let mut matched = symbol::search("CompletePrimary", &path, None, None, true)
                    .unwrap()
                    .matches
                    .into_iter()
                    .find(|matched| matched.is_definition)
                    .unwrap();
                // Prepared targets use this same rendering path without a source carrier.
                matched.declaration = None;
                let (start, end) = matched.def_range.unwrap();
                let session = Session::new();
                for seen in [false, true] {
                    if seen {
                        session.record_expand(
                            &path,
                            start,
                            std::fs::metadata(&path).unwrap().modified().unwrap(),
                        );
                    }
                    let (mut text, mut rows) = (String::new(), Vec::new());
                    render_ranked_regions(
                        &mut text,
                        &mut rows,
                        &matched,
                        &source,
                        &[RankedRegion { start, end }],
                        Some(&session),
                        cap,
                    );
                    assert_eq!(rows.len(), cap + 3, "{extension}, seen={seen}: {text}");
                    assert!(
                        !rows.iter().any(|row| row.text.contains("let body")),
                        "{text}"
                    );
                    for parameter in 0..cap + 1 {
                        assert!(
                            rows.iter()
                                .any(|row| row.text == format!("    p{parameter}: {typ},")),
                            "{text}"
                        );
                    }
                }
            }
        }
        let path = dir.path().join("guard.rs");
        for (name, source) in [
            (
                "Unshowable",
                format!(
                    "fn Unshowable({}: u8) {{\n    let body = 0;\n}}\n",
                    "parameter".repeat(140)
                ),
            ),
            (
                "BULK",
                format!("static BULK: [u8; 170] = [\n{}];\n", "    0,\n".repeat(170)),
            ),
        ] {
            std::fs::write(&path, &source).unwrap();
            let matched = symbol::search(name, &path, None, None, true)
                .unwrap()
                .matches
                .into_iter()
                .find(|matched| matched.is_definition)
                .unwrap();
            let (start, end) = matched.def_range.unwrap();
            let (mut text, mut rows) = (String::new(), Vec::new());
            render_ranked_regions(
                &mut text,
                &mut rows,
                &matched,
                &source,
                &[RankedRegion { start, end }],
                None,
                150,
            );
            if name == "BULK" {
                assert_eq!(
                    scope::declaration_end_line(&path, &source, start, end),
                    Some(end)
                );
                assert_eq!(
                    rows.len(),
                    150,
                    "unknown-shape fallback exempted an initializer: {text}"
                );
                assert!(!text.contains("Signature-only exception"));
            } else {
                assert!(text.contains("signature undisplayable"), "{text}");
                assert!(!text.contains("line clipped"));
                assert!(rows.is_empty());
            }
        }
    }

    #[test]
    fn caller_whole_context_retains_nested_callback_header() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("callback.ts");
        let source = "function Needle(item: number) { return item; }\nfunction outer(items: number[]) {\n  return items.map((\n    item: number,\n    index: number,\n  ) => {\n    const value = Needle(item);\n    return value;\n  });\n}\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(
            &HashSet::from(["Needle".into()]),
            &path,
            &crate::index::bloom::BloomFilterCache::new(),
            None,
            100,
        )
        .unwrap();
        let caller = &matches[0].1;
        assert_eq!(caller.caller_range, Some((3, 9)));
        let session = Session::new();
        for seen in [false, true] {
            if seen {
                session.record_expand(
                    &path,
                    2,
                    std::fs::metadata(&path).unwrap().modified().unwrap(),
                );
            }
            let (text, rows) = caller_lane_block(&[caller], Some(&session), true, &[]);
            assert!(text.contains("[2..10]: function outer"), "{text}");
            assert!(text.contains("[3..9]:   return items.map(("), "{text}");
            for line in 3..=7 {
                assert_eq!(
                    rows.iter().filter(|row| row.line == line).count(),
                    1,
                    "{text}"
                );
            }
            assert_eq!(
                rows.iter()
                    .map(|row| row.line)
                    .collect::<HashSet<_>>()
                    .len(),
                rows.len()
            );
        }
        // An expression-bodied callback can finish on its signature's last
        // physical row; redisplay must not drop the parameters in between.
        let source = "function Needle(item: number) { return item; }\nfunction outer(items: number[]) {\n  return items.map((\n    item: number,\n    index: number,\n  ) => Needle(item));\n}\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(
            &HashSet::from(["Needle".into()]),
            &path,
            &crate::index::bloom::BloomFilterCache::new(),
            None,
            100,
        )
        .unwrap();
        session.record_expand(
            &path,
            2,
            std::fs::metadata(&path).unwrap().modified().unwrap(),
        );
        let (text, rows) = caller_lane_block(&[&matches[0].1], Some(&session), true, &[]);
        assert!(text.contains("[3..6]:   return items.map(("), "{text}");
        for line in 3..=6 {
            assert_eq!(
                rows.iter().filter(|row| row.line == line).count(),
                1,
                "{text}"
            );
        }
        let source = "function Needle(item: number) { return item; }\nfunction outer() { return [1].map(item => Needle(item)); }\n";
        std::fs::write(&path, source).unwrap();
        let matches = callers::find_callers_batch(
            &HashSet::from(["Needle".into()]),
            &path,
            &crate::index::bloom::BloomFilterCache::new(),
            None,
            100,
        )
        .unwrap();
        let (text, rows) = caller_lane_block(&[&matches[0].1], None, true, &[]);
        assert!(text.contains("<anonymous> [2]"), "{text}");
        assert_eq!(rows.iter().filter(|row| row.line == 2).count(), 1);
    }

    #[test]
    fn prepared_cards_reserve_live_mentions_and_keep_shared_source_roles() {
        for multiple in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path();
            let contract = root.join("contract.go");
            let use_path = root.join("use.go");
            std::fs::write(
                &contract,
                "package one\ntype RoundTripper interface {\n RoundTrip()\n}\n",
            )
            .unwrap();
            let uses = "package one\nfunc use(rt RoundTripper) { rt.RoundTrip() }\nfunc keep(\n rt RoundTripper,\n) RoundTripper {\n return rt\n}\n";
            std::fs::write(&use_path, uses).unwrap();
            if multiple {
                std::fs::create_dir(root.join("two")).unwrap();
                std::fs::write(
                    root.join("two/contract.go"),
                    "package two\ntype RoundTripper interface {\n RoundTrip()\n}\n",
                )
                .unwrap();
            }
            let mut result =
                content::search("RoundTripper", root, false, None, None, false).unwrap();
            for matched in &mut result.matches {
                matched.is_definition = false;
            }
            let mut targets = result
                .matches
                .iter()
                .filter(|matched| matched.path.file_name().unwrap() == "contract.go")
                .cloned()
                .collect::<Vec<_>>();
            targets.sort_by_key(|matched| matched.path.clone());
            let mut bundles = Vec::new();
            for target in &mut targets {
                target.is_definition = true;
                target.exact = true;
                target.def_name = Some("RoundTripper".into());
                target.def_range = Some((2, 4));
                target.def_weight = 100;
                let mut support = lanes::SymbolLanes::default();
                if target.path == contract {
                    support.callers.push(callers::CallerMatch {
                        path: use_path.clone(),
                        line: 2,
                        calling_function: "use".into(),
                        call_text: uses.lines().nth(1).unwrap().into(),
                        caller_range: Some((2, 2)),
                        content: result.sources.read_text(&use_path).unwrap(),
                        site: None,
                    });
                    support.connection_notes = (0..100)
                        .map(|index| {
                            format!("optional {index}: {}", "recorded uncertainty ".repeat(30))
                        })
                        .collect();
                }
                bundles.push(lanes::LaneBundle::from_prepared(
                    target,
                    support,
                    "interface".into(),
                    None,
                ));
            }
            result.definitions = targets.len();
            result.usages = result.matches.len();
            result.total_found = result.definitions + result.usages;
            result.facet_totals.definitions = result.definitions;
            targets.append(&mut result.matches);
            result.matches = targets;
            let bundle = if multiple {
                lanes::LaneBundle::from_prepared_cards(bundles)
            } else {
                bundles.pop().unwrap()
            };
            let cache = OutlineCache::new();
            let card = if multiple {
                format_fuzzy_result_typed(&result, &cache, None, Some(&bundle)).unwrap()
            } else {
                format_exact_ranked_card(&result, &cache, None, Some(&bundle)).unwrap()
            };
            // keep has no graph carrier: its exact live mentions and complete
            // multiline signature must survive both card shapes and dense notes.
            for line in 2..=5 {
                let source = uses.lines().nth(line as usize - 1).unwrap();
                assert_eq!(
                    card.source_rows
                        .iter()
                        .filter(|row| row.path == use_path
                            && row.line == line
                            && row.text == source)
                        .count(),
                    1,
                    "{}",
                    card.text
                );
                assert_eq!(
                    card.text
                        .lines()
                        .filter(|row| row.trim_end().ends_with(source))
                        .count(),
                    1,
                    "{}",
                    card.text
                );
            }
            assert!(
                card.text.contains("2: func use(rt RoundTripper)"),
                "{}",
                card.text
            );
            assert!(!card.text.contains("[2..2]:"), "{}", card.text);
            assert!(card.text.contains("use [2]: source above"), "{}", card.text);
            assert!(
                card.text.contains("not runtime-dispatch proof"),
                "{}",
                card.text
            );
            assert!(card.text.find("func keep(").unwrap() < card.text.find("optional 0:").unwrap());
            assert!(card.omitted_relationship_evidence > 0);
            assert!(!card
                .text
                .contains("additional exact captured identities omitted"));
            assert_eq!(
                card.source_rows
                    .iter()
                    .map(|row| (&row.path, row.line, &row.text))
                    .collect::<HashSet<_>>()
                    .len(),
                card.source_rows.len()
            );
        }
    }

    #[test]
    fn ranked_reference_blocks_use_emitted_rows_and_fit_complete_declarations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("target.rs");
        let source = format!(
            "fn Wanted() {{\n{}    Wanted();\n}}\n",
            "    let filler = 1;\n".repeat(170)
        );
        std::fs::write(&path, &source).unwrap();
        let mut result = content::search("Wanted", &path, false, None, None, false).unwrap();
        let mut target = result
            .matches
            .iter()
            .find(|matched| matched.line == 1)
            .unwrap()
            .clone();
        target.is_definition = true;
        target.exact = true;
        target.def_name = Some("Wanted".into());
        target.def_range = Some((1, 173));
        target.def_weight = 100;
        for matched in &mut result.matches {
            matched.is_definition = false;
        }
        result.matches.insert(0, target.clone());
        result.definitions = 1;
        result.facet_totals.definitions = 1;
        let bundle =
            lanes::LaneBundle::from_prepared(&target, Default::default(), "function".into(), None);
        let card =
            format_exact_ranked_card(&result, &OutlineCache::new(), None, Some(&bundle)).unwrap();
        assert!(
            card.source_rows
                .iter()
                .any(|row| row.line == 172 && row.text == "    Wanted();"),
            "{}",
            card.text
        );
        assert!(
            !card
                .source_rows
                .iter()
                .any(|row| (151..172).contains(&row.line)),
            "a reference cannot mint body allowance"
        );
        assert_eq!(
            card.source_rows.iter().filter(|row| row.line == 1).count(),
            1
        );

        let path = directory.path().join("support.rs");
        let mut source = "fn wide(\n".to_string();
        for index in 0..40 {
            let _ = writeln!(source, "    parameter_{index}: usize,");
        }
        source.push_str(") {\n    Wanted();\n    Wanted();\n}\nfn small() { Wanted(); }\n");
        std::fs::write(&path, &source).unwrap();
        let result = content::search("Wanted", &path, false, None, None, false).unwrap();
        let mut output = String::new();
        let mut rows = Vec::new();
        let omitted = append_ranked_references(
            &mut output,
            &mut rows,
            &result,
            None,
            &OutlineCache::new(),
            100,
        );
        assert_eq!(omitted, 2, "{output}");
        assert!(output.contains("fn small() { Wanted(); }"), "{output}");
        assert!(
            !output.contains("fn wide(") && !output.contains("parameter_"),
            "a rejected signature must stay whole: {output}"
        );
        assert_eq!(
            rows.len(),
            1,
            "rejected blocks cannot seed emitted-row coverage"
        );
        let mut refused = String::new();
        assert_eq!(
            append_ranked_references(
                &mut refused,
                &mut Vec::new(),
                &result,
                None,
                &OutlineCache::new(),
                0,
            ),
            3
        );
        assert!(!refused.contains("fn small()"));
    }

    #[test]
    fn matching_accounting_rejects_prepared_role_laundering_and_mixed_physical_rows() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("constant.rs");
        std::fs::write(&path, "pub const Owned: i32 = 1;\n").unwrap();
        let result = symbol::search("Owned", &path, None, None, false).unwrap();
        let target = exact_primary_definition(&result).unwrap();
        let bundle = lanes::LaneBundle::from_prepared(target, lanes::SymbolLanes::default(), "function".into(), None);
        let card = format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, Some(&bundle), 4000).unwrap();
        assert!(card.matching_source.is_empty(), "a prepared function label cannot turn constant source into matching callable code");
        for (name, source) in [("mixed.ts", "function Owned() { return 1; } function Neighbor() { return 2; }\n"),
            ("mixed.ts", "class Parent { Owned() { return 1; } }\n"),
            ("mixed.rs", "fn Owned() -> i32 { 1 } fn Neighbor() -> i32 { 2 }\n"),
            ("mixed.rs", "impl Parent { fn Owned() -> i32 { 1 } }\n")] {
            let path = directory.path().join(name);
            std::fs::write(&path, source).unwrap();
            let result = symbol::search("Owned", &path, None, None, false).unwrap();
            let card = format_exact_ranked_card_with_allowance(&result, &OutlineCache::new(), None, None, 4000).unwrap();
            assert!(!card.source_rows.is_empty(), "complete mixed rows remain certified source");
            assert!(card.matching_source.is_empty(), "supporting sibling/parent code sharing the physical row stays charged: {}", card.text);
        }
    }

    #[test]
    fn matching_accounting_discretionary_depth_cannot_replace_a_transport_safe_connected_baseline() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.ts");
        let mut source = String::new();
        for owner in 0..4 {
            source.push_str(&format!("export function quasarOperation{owner}() {{\n"));
            for row in 0..90 { source.push_str(&format!("  const field{row} = '{}';\n", "x".repeat(850))); }
            source.push_str("  return helper();\n}\n");
        }
        source.push_str("function helper() { return 1; }\n");
        std::fs::write(&path, &source).unwrap();
        let mut result = symbol::search("quasarOperation0", &path, None, None, false).unwrap();
        result.matches.retain(|matched| matched.is_definition);
        for owner in 1..4 {
            result.matches.extend(symbol::search(&format!("quasarOperation{owner}"), &path, None, None, false).unwrap().matches.into_iter().filter(|matched| matched.is_definition));
        }
        result.query = "quasar operation".into();
        result.total_found = result.matches.len();
        result.definitions = result.matches.len();
        let targets = fuzzy::rich_targets(&result);
        assert_eq!(targets.len(), 4);
        let native = crate::dispatch::NativeSession::new(directory.path(), false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let bundle = lanes::collect(&targets, &result, &native.bloom, crate::walk::Visibility::Project, &[], &context).unwrap();
        let formatted = format_ranked_with_allowance(&result, &OutlineCache::new(), Some(&bundle), None, 4000).unwrap();
        assert!(formatted.text.len() > 16_000 && formatted.text.len() < 128 * 1024,
            "free source must retain the safe baseline rather than compel >128-KiB discretionary bodies: {} bytes", formatted.text.len());
        assert!(formatted.text.contains("helper") && formatted.text.contains("connections"), "protected connections survive the rejected depth offer");
        assert!(estimate_tokens(matching_chargeable_bytes(&formatted.text, &formatted.matching_source) as u64) < 4000);
        assert!(formatted.receipt.complete.len() < formatted.receipt.required.len(), "withheld matching bodies remain pending, never credited");
    }
}
