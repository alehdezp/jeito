//! Retained source statements for a private FILE-subject Grep collection.
//! These are module sites, never declaration matches, call bindings, or test assertions.
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::bindings::{collect_import_statement_facts, resolve_specifier_to_path};
use super::continuation::{GroupKey, Progress};
use super::{OperationSources, RenderedSourceRow};
use crate::dispatch::OperationContext;
use crate::types::{FileType, Lang};

#[derive(Debug, Clone)]
pub(crate) struct FileFact {
    pub path: PathBuf,
    pub start: u32,
    pub end: u32,
    pub byte_start: usize,
    pub statement: String,
    pub specifier: String,
    pub bindings: Vec<(String, String)>,
    pub reexport: bool,
    pub destination: Option<PathBuf>,
    pub status: &'static str,
    pub incoming: bool,
}

/// A source-validated indexed cross-file edge, never a live module statement.
#[derive(Debug, Clone)]
pub(crate) struct IndexedFileFact {
    pub id: i64,
    pub source_path: PathBuf,
    pub source_id: String,
    pub source_name: String,
    pub source_kind: String,
    pub source_range: (u32, u32),
    pub target_path: PathBuf,
    pub target_id: String,
    pub target_name: String,
    pub target_kind: String,
    pub target_range: (u32, u32),
    pub kind: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub provenance: Option<String>,
    pub resolution: Option<String>,
    pub confidence: Option<f64>,
    pub incoming: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct FileContext {
    pub subject: PathBuf,
    pub facts: Vec<FileFact>,
    pub coverage: String,
    pub indexed: Vec<IndexedFileFact>,
    pub indexed_omitted: usize,
    pub indexed_note: Option<String>,
}

impl FileContext {
    pub fn bytes(&self) -> usize {
        self.subject.as_os_str().len() + self.coverage.len() + self.facts.iter().map(|fact| {
            fact.path.as_os_str().len() + fact.statement.len() + fact.specifier.len()
                + fact.destination.as_ref().map_or(0, |path| path.as_os_str().len())
                + fact.bindings.iter().map(|(local, original)| local.len() + original.len()).sum::<usize>() + 128
        }).sum::<usize>() + self.indexed.iter().map(|edge| edge.source_path.as_os_str().len()
            + edge.target_path.as_os_str().len() + edge.source_id.len() + edge.target_id.len()
            + edge.source_name.len() + edge.target_name.len() + edge.source_kind.len()
            + edge.target_kind.len() + edge.kind.len() + edge.provenance.as_ref().map_or(0, String::len)
            + edge.resolution.as_ref().map_or(0, String::len) + 256).sum::<usize>()
    }
    pub fn remaining(&self, progress: &Progress) -> usize {
        self.facts.iter().filter(|fact| !progress.complete.contains(&GroupKey::File(fact.path.clone(), fact.byte_start, fact.incoming))).count()
            + self.indexed.iter().filter(|edge| !progress.complete.contains(&GroupKey::IndexedFileEdge(edge.id))).count()
    }
}

fn supported(path: &Path) -> Option<Lang> {
    match crate::lang::detect_file_type(path) {
        FileType::Code(lang @ (Lang::TypeScript | Lang::Tsx | Lang::JavaScript)) => Some(lang),
        _ => None,
    }
}

pub(crate) fn in_owner(path: &Path, root: &Path, sources: &OperationSources) -> bool {
    path.strip_prefix(root).ok().is_some_and(|relative| !relative.ancestors().skip(1)
        .filter(|parent| !parent.as_os_str().is_empty()).any(|parent| {
            let dir = root.join(parent);
            let git = dir.join(".git");
            let policy = dir.join(".pi-navigation.json");
            if sources.corpus_root().is_some() {
                // A malformed admission can include a child project. Reject its
                // rows and decline retention: these markers are not admitted probes.
                if git.exists() || policy.exists() {
                    sources.capture_unavailable("independent child marker outside retained admission inputs".into());
                    true
                } else { false }
            } else { sources.input_exists(&git) || sources.input_exists(&policy) }
        }))
}

fn statements(path: &Path, owner_root: &Path, sources: &OperationSources) -> Result<Vec<FileFact>, String> {
    let lang = supported(path).ok_or("FILE module statements unsupported for this language")?;
    let before = sources.input_file_size(path);
    let content = sources.read_text_bounded(path, 1_048_576).map_err(|error| error.to_string())?;
    if sources.input_file_size(path) != before {
        sources.capture_unavailable(format!("FILE source size changed during collection: {}", path.display()));
        return Err("FILE source changed during collection".into());
    }
    if !content.contains("import") && !content.contains("export") { return Ok(Vec::new()); }
    let language = crate::lang::outline::outline_language(lang).ok_or("FILE grammar unavailable")?;
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&language).map_err(|error| error.to_string())?;
    let tree = parser.parse(content.as_str(), None).ok_or("FILE parser unavailable")?;
    Ok(collect_import_statement_facts(tree.root_node(), content.as_bytes()).into_iter().map(|fact| {
        let candidate = path.parent().and_then(|dir| resolve_specifier_to_path(dir, &fact.specifier, path, sources));
        let outside = candidate.as_ref().is_some_and(|path| !in_owner(path, owner_root, sources));
        let destination = candidate.filter(|path| in_owner(path, owner_root, sources));
        let status = if destination.is_some() { "resolved" }
            else if outside { "outside-owning-project" }
            else if !fact.specifier.starts_with('.') && !fact.specifier.starts_with('/') { "external-or-unresolved" }
            else { "unresolved-or-excluded" };
        FileFact {
            path: path.to_path_buf(), start: fact.line_range.0 as u32, end: fact.line_range.1 as u32,
            byte_start: fact.byte_range.start, statement: content[fact.byte_range].to_string(), specifier: fact.specifier,
            bindings: fact.bindings, reexport: fact.is_reexport, destination,
            status, incoming: false,
        }
    }).collect())
}

pub(crate) fn admit(subject: &Path, context: &OperationContext, sources: &OperationSources) -> Result<(), String> {
    let options = crate::walk::WalkOptions { visibility: crate::walk::Visibility::Project,
        deadline: context.deadline, cancelled: Some(context.cancelled.clone()), ..Default::default() };
    let census = sources.scoped_files(&context.root, &options)?;
    if !in_owner(subject, &context.root, sources) || !census.paths.iter().any(|path| path == subject) {
        return Err("FILE subject is outside the admitted owning project or excluded by its census".into());
    }
    Ok(())
}

/// The subject is selected before retrieval, never from a ranked candidate list.
/// The owning census is the only source of possible incoming sites. An incomplete
/// census/scan is reported, not silently converted into an absence claim.
pub(crate) fn collect(
    subject: &Path,
    context: &OperationContext,
    bloom: &crate::index::bloom::BloomFilterCache,
    sources: &OperationSources,
) -> Result<FileContext, String> {
    let options = crate::walk::WalkOptions { visibility: crate::walk::Visibility::Project,
        deadline: context.deadline, cancelled: Some(context.cancelled.clone()), ..Default::default() };
    let census = sources.scoped_files(&context.root, &options)?;
    if !in_owner(subject, &context.root, sources) || !census.paths.iter().any(|path| path == subject) {
        return Err("FILE subject is outside the admitted owning project or excluded by its census".into());
    }
    let mut coverage = if census.complete { String::new() } else { "project census incomplete; incoming sites are partial".into() };
    if supported(subject).is_none() {
        if let FileType::Code(_) = crate::lang::detect_file_type(subject) {
            return collect_multilang(subject, context, bloom, sources, &census.paths, coverage);
        }
        return Ok(FileContext { subject: subject.to_path_buf(), facts: Vec::new(),
            coverage: "module statement parsing unsupported for this language; no live module dependency or test coverage inferred".into(),
            indexed: Vec::new(), indexed_omitted: 0, indexed_note: None });
    }
    let mut facts = statements(subject, &context.root, sources)?;
    let mut candidates: Vec<_> = census.paths.into_iter().filter(|path| path != subject && in_owner(path, &context.root, sources) && supported(path).is_some()).collect();
    candidates.sort();
    if candidates.len() > 512 {
        candidates.truncate(512);
        coverage = "incoming source scan capped at 512 TS/JS candidates; incoming sites are partial".into();
    }
    let mut input_bytes = 0u64;
    for path in candidates {
        context.check().map_err(|error| error.to_string())?;
        let size = sources.input_file_size(&path).unwrap_or(0);
        if size > 1_048_576 || input_bytes.saturating_add(size) > 16 * 1024 * 1024 {
            coverage = "incoming source scan reached its 16-MiB/1-MiB per-file bound; incoming sites are partial".into();
            continue;
        }
        input_bytes += size;
        match statements(&path, &context.root, sources) {
            Ok(found) => facts.extend(found.into_iter().filter(|fact| fact.destination.as_deref() == Some(subject)).map(|mut fact| {
                fact.incoming = true;
                fact
            })),
            Err(_) => coverage = "incoming source could not be parsed or read; incoming sites are partial".into(),
        }
    }
    if facts.len() > 4096 { facts.truncate(4096); coverage = "module statement sites capped at 4096; coverage partial".into(); }
    if coverage.is_empty() { coverage = "TS/JS static module statements only; dynamic/CommonJS and test assertions unsupported; reexports are individual sites, not proven symbol chains".into(); }
    Ok(FileContext { subject: subject.to_path_buf(), facts, coverage, indexed: Vec::new(), indexed_omitted: 0, indexed_note: None })
}

fn line_span_at(content: &str, one_based_line: u32) -> (u32, usize, String) {
    let mut offset = 0usize;
    let mut last_line = 1u32;
    let mut last_offset = 0usize;
    let mut last_text = String::new();
    for (idx, raw) in content.split_inclusive('\n').enumerate() {
        let line_no = (idx + 1) as u32;
        let text = raw.trim_end_matches(['\r', '\n']).to_string();
        if line_no == one_based_line {
            return (line_no, offset, text);
        }
        last_line = line_no;
        last_offset = offset;
        last_text = text;
        offset += raw.len();
    }
    (last_line, last_offset, last_text)
}

fn find_outgoing_site(content: &str, dep_path: &Path, symbols: &[String]) -> (u32, usize, String) {
    let stem = dep_path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let mut offset = 0usize;
    let mut fallback: Option<(u32, usize, String)> = None;
    for (idx, raw) in content.split_inclusive('\n').enumerate() {
        let line_no = (idx + 1) as u32;
        let line = raw.trim_end_matches(['\r', '\n']);
        let trimmed = line.trim_start();
        if !stem.is_empty()
            && (trimmed.starts_with("use ")
                || trimmed.starts_with("mod ")
                || trimmed.starts_with("import ")
                || trimmed.starts_with("from ")
                || trimmed.starts_with("#include")
                || trimmed.starts_with("require")
                || trimmed.starts_with("alias ")
                || trimmed.starts_with("source ")
                || trimmed.starts_with(". "))
            && line.contains(stem)
        {
            return (line_no, offset, line.to_string());
        }
        if fallback.is_none() && symbols.iter().any(|sym| !sym.is_empty() && line.contains(sym.as_str())) {
            fallback = Some((line_no, offset, line.to_string()));
        }
        offset += raw.len();
    }
    fallback.unwrap_or_else(|| line_span_at(content, 1))
}

fn collect_multilang(
    subject: &Path,
    context: &OperationContext,
    bloom: &crate::index::bloom::BloomFilterCache,
    sources: &OperationSources,
    admitted_paths: &[PathBuf],
    mut coverage: String,
) -> Result<FileContext, String> {
    let subject_text = sources
        .read_text_bounded(subject, 1_048_576)
        .map_err(|error| error.to_string())?;
    let deps = crate::search::deps::analyze_deps_scoped(
        subject,
        &context.root,
        bloom,
        Some(context),
        Some(sources),
    )?;
    let admitted: std::collections::HashSet<&Path> = admitted_paths.iter().map(PathBuf::as_path).collect();
    let mut facts = Vec::new();
    let mut used_keys: std::collections::HashSet<(PathBuf, usize, bool)> = std::collections::HashSet::new();

    for dep in deps.uses_local {
        context.check().map_err(|error| error.to_string())?;
        if !admitted.contains(dep.path.as_path()) || !in_owner(&dep.path, &context.root, sources) {
            continue;
        }
        let (start, mut byte_start, statement) = find_outgoing_site(&subject_text, &dep.path, &dep.symbols);
        while !used_keys.insert((subject.to_path_buf(), byte_start, false)) {
            byte_start = byte_start.saturating_add(1);
        }
        let specifier = super::rel(&dep.path, &context.root);
        let bindings = dep.symbols.into_iter().map(|sym| (sym.clone(), sym)).collect();
        facts.push(FileFact {
            path: subject.to_path_buf(),
            start,
            end: start,
            byte_start,
            statement,
            specifier,
            bindings,
            reexport: false,
            destination: Some(dep.path),
            status: "resolved",
            incoming: false,
        });
    }

    let subject_rel = super::rel(subject, &context.root);
    let used_by_len = deps.used_by.len();
    for dependent in deps.used_by {
        context.check().map_err(|error| error.to_string())?;
        if !admitted.contains(dependent.path.as_path()) || !in_owner(&dependent.path, &context.root, sources) {
            continue;
        }
        let Ok(dep_text) = sources.read_text_bounded(&dependent.path, 1_048_576) else {
            coverage = "incoming source could not be read; incoming sites are partial".into();
            continue;
        };
        // Group symbols per call-site line in the dependent file.
        let mut by_line: std::collections::BTreeMap<u32, Vec<(String, String)>> = std::collections::BTreeMap::new();
        for (caller_fn, sym, line) in dependent.symbols {
            by_line.entry(line.max(1)).or_default().push((caller_fn, sym));
        }
        for (line_no, mut bindings) in by_line {
            bindings.sort();
            bindings.dedup();
            let (start, mut byte_start, statement) = line_span_at(&dep_text, line_no);
            while !used_keys.insert((dependent.path.clone(), byte_start, true)) {
                byte_start = byte_start.saturating_add(1);
            }
            facts.push(FileFact {
                path: dependent.path.clone(),
                start,
                end: start,
                byte_start,
                statement,
                specifier: subject_rel.clone(),
                bindings,
                reexport: false,
                destination: Some(subject.to_path_buf()),
                status: "resolved",
                incoming: true,
            });
        }
    }

    if deps.partial || deps.total_dependents > used_by_len || deps.exported_count > deps.searched_count {
        coverage = "multi-language dependency scan reached its bounded time/symbol/dependent cap; coverage partial".into();
    }
    if facts.len() > 4096 {
        facts.truncate(4096);
        coverage = "module statement sites capped at 4096; coverage partial".into();
    }
    if coverage.is_empty() {
        coverage = "live AST/outline dependency candidates across local files (call binding unverified)".into();
    }
    Ok(FileContext {
        subject: subject.to_path_buf(),
        facts,
        coverage,
        indexed: Vec::new(),
        indexed_omitted: 0,
        indexed_note: None,
    })
}

/// File inspection reuses the existing declaration/outline grammars, independently
/// of which languages have module resolution. No lexical query is manufactured.
pub(crate) fn declarations(path: &Path, content: &str, context: &OperationContext) -> Result<Vec<crate::types::Match>, String> {
    let FileType::Code(lang) = crate::lang::detect_file_type(path) else { return Ok(Vec::new()); };
    let Some(language) = crate::lang::outline::outline_language(lang) else { return Ok(Vec::new()); };
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&language).map_err(|error| error.to_string())?;
    let tree = parser.parse(content, None).ok_or("FILE declaration parser unavailable")?;
    let lines = content.lines().collect::<Vec<_>>();
    let mtime = std::fs::metadata(path).and_then(|meta| meta.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    if super::declarations::supports(lang) {
        return Ok(super::declarations::collect(tree.root_node(), content).into_iter()
            .map(|declaration| declaration.to_match(path, content, lines.len() as u32, mtime)).collect());
    }
    let entries = crate::lang::outline::walk_top_level(tree.root_node(), &lines, lang);
    let mut pending = entries.iter().rev().collect::<Vec<_>>();
    let mut matches = Vec::new();
    while let Some(entry) = pending.pop() {
        context.check().map_err(|error| error.to_string())?;
        pending.extend(entry.children.iter().rev());
        if entry.kind == crate::types::OutlineKind::Import { continue; }
        matches.push(crate::types::Match { path: path.to_path_buf(), line: entry.start_line,
            text: lines.get(entry.start_line.saturating_sub(1) as usize).copied().unwrap_or_default().into(),
            is_definition: true, exact: false, file_lines: lines.len() as u32, mtime,
            def_range: Some((entry.start_line, entry.end_line)), def_name: Some(entry.name.clone()),
            def_weight: 60, source_association: None, declaration: None, impl_target: None });
    }
    Ok(matches)
}

pub(crate) struct RenderedFile {
    pub text: String,
    pub rows: Vec<RenderedSourceRow>,
    pub facts: Vec<Value>,
    pub indexed_facts: Vec<Value>,
    pub receipt: Progress,
    pub snapshots: Vec<crate::source_proof::SourceSnapshot>,
}

pub(crate) fn render(file: &FileContext, sources: &OperationSources, progress: &Progress, allowance: u64,
    already_shown: &[RenderedSourceRow]) -> RenderedFile {
    let mut text = String::new();
    let mut rows = Vec::new();
    let mut facts = Vec::new();
    let mut indexed_facts = Vec::new();
    let mut receipt = Progress::default();
    let mut paths = BTreeSet::new();
    // Leave space for the ordinary ranked card and JSON envelope. Every site is
    // indivisible: a multiline statement never receives a partial receipt.
    let limit = (allowance as usize * 4).saturating_sub(512).min(12_000);
    let mut visible: BTreeSet<_> = already_shown.iter().map(|row| (row.path.clone(), row.line)).collect();
    for fact in &file.facts {
        let key = GroupKey::File(fact.path.clone(), fact.byte_start, fact.incoming);
        if progress.complete.contains(&key) { continue; }
        let Some(content) = sources.retained_text(&fact.path) else { continue; };
        let source: Vec<_> = content.lines().skip(fact.start.saturating_sub(1) as usize)
            .take((fact.end - fact.start + 1) as usize).enumerate().map(|(offset, line)| RenderedSourceRow {
                path: fact.path.clone(), line: fact.start + offset as u32, text: line.to_string(),
            }).collect();
        let new_rows = source.iter().filter(|row| !visible.contains(&(row.path.clone(), row.line)))
            .cloned().collect::<Vec<_>>();
        let block = format!("\n{} {}:{}..{} → {} ({})\n{}", if fact.incoming { "importer" } else if fact.reexport { "reexport" } else { "import" },
            fact.path.display(), fact.start, fact.end, fact.destination.as_ref().map_or(fact.specifier.as_str(), |path| path.to_str().unwrap_or("<path>")),
            fact.status, if new_rows.is_empty() { "Source rows already shown in this reply.\n".into() }
                else { new_rows.iter().map(|row| format!("{}: {}\n", row.line, row.text)).collect::<String>() });
        if text.len() + block.len() > limit { continue; }
        text.push_str(&block);
        facts.push(json!({"path":fact.path, "startLine":fact.start, "endLine":fact.end, "startByte":fact.byte_start,
            "statement":fact.statement, "specifier":fact.specifier, "bindings":fact.bindings,
            "reexport":fact.reexport, "incoming":fact.incoming, "destination":fact.destination, "status":fact.status}));
        paths.insert(fact.path.clone());
        let required = source.iter().map(|row| (row.path.clone(), row.line)).collect::<Vec<_>>();
        // The complete source is in this same reply, either in the code card or
        // this site's rows. No history or cross-query credit is inferred here.
        receipt.record(key, &required, &source, None);
        visible.extend(new_rows.iter().map(|row| (row.path.clone(), row.line)));
        rows.extend(new_rows);
    }
    for edge in &file.indexed {
        let key = GroupKey::IndexedFileEdge(edge.id);
        if progress.complete.contains(&key) { continue; }
        let source = edge.line.and_then(|line| sources.retained_text(&edge.source_path).and_then(|content| {
            content.lines().nth(line.saturating_sub(1) as usize).map(|text| RenderedSourceRow {
                path:edge.source_path.clone(), line, text:text.to_string(),
            })
        }));
        let new_row = source.as_ref().filter(|row| !visible.contains(&(row.path.clone(), row.line))).cloned();
        let basis = format!("indexed basis: {}{}{}", edge.provenance.as_deref().unwrap_or("unavailable"),
            edge.resolution.as_ref().map_or_else(String::new, |value| format!("; resolution hint: {value}")),
            edge.confidence.map_or_else(String::new, |value| format!("; producer score: {value}")));
        let block = format!("\nindexed {}: {} → {} ({}, edge {}; destination candidate, binding unverified)\ndestination: {}:{}..{} ({})\n{}{}\n{}",
            if edge.incoming { "dependent" } else { "dependency" },
            edge.source_name, edge.target_name, edge.kind, edge.id,
            edge.target_path.display(), edge.target_range.0, edge.target_range.1, edge.target_kind, basis,
            edge.line.map_or_else(|| " · source position unavailable".into(), |line| format!(" · source {}:{line}{}", edge.source_path.display(),
                edge.column.map_or_else(String::new, |column| format!(" (col0 UTF-16={column})")))),
            new_row.as_ref().map_or_else(|| "Source row already shown or position unavailable.\n".into(), |row| format!("{}: {}\n", row.line, row.text)));
        if text.len() + block.len() > limit { continue; }
        text.push_str(&block);
        indexed_facts.push(json!({"edgeId":edge.id,"sourceNodeId":edge.source_id,"source":edge.source_name,
            "sourcePath":edge.source_path,"sourceKind":edge.source_kind,"sourceRange":edge.source_range,
            "targetNodeId":edge.target_id,"target":edge.target_name,"targetPath":edge.target_path,
            "targetKind":edge.target_kind,"targetRange":edge.target_range,"kind":edge.kind,"line":edge.line,"column":edge.column,
            "lineBase":1,"columnBase":0,"columnUnit":"utf16",
            "provenance":edge.provenance,"resolution":edge.resolution,"indexedConfidence":edge.confidence,
            "incoming":edge.incoming,"targetBinding":"unverified"}));
        if let Some(source) = source {
            paths.insert(source.path.clone());
            let required = [(source.path.clone(), source.line)];
            receipt.record(key, &required, std::slice::from_ref(&source), None);
            if let Some(row) = new_row { visible.insert((row.path.clone(), row.line)); rows.push(row); }
        } else { receipt.record(key, &[], &[], None); }
    }
    let mut snapshots = Vec::new();
    for path in paths {
        if let Some(content) = sources.retained_text(&path) {
            crate::source_proof::push_search_snapshot(&mut snapshots, &path, &content);
        }
    }
    RenderedFile { text, rows, facts, indexed_facts, receipt, snapshots }
}
