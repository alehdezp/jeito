//! Current-source TypeScript/JavaScript alias and re-export binding tracer.
//!
//! Given one canonical owner (path + symbol) and a scope root, resolves direct
//! import aliases, chained named re-exports, and tsconfig `baseUrl`/`paths`
//! aliases, then scans resolved local names using the current pi-nav grammars.
//! Returns carrier path, 1-based line, enclosing owner/range, call text, and
//! shared current content. Cycles and known-module missing exports fail closed.
//! Deterministic order. No prepared store or second parser stack.
//!
//! Donors: RepoSkein deterministic resolver ladder (alias → re-export chase with
//! cycle/visited + hard-stop on missing export) and CRG `tsconfig_resolver.py`
//! `baseUrl`/`paths` wildcard semantics. Clean pi-nav implementation using
//! existing tree-sitter grammars, `callee_query`, `outline_language`, `walker`,
//! and `scope::walk_to_enclosing_callable`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::lang::outline::outline_language;
use crate::read::imports::normalize_path;
use crate::types::Lang;

// ---------- tsconfig ----------

#[derive(Debug, Clone, Default)]
struct TsconfigPaths {
    base_url: Option<PathBuf>,
    map: Vec<(String, Vec<String>)>,
    dir: PathBuf,
}

fn strip_jsonc_comments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut in_str = false;
    let mut esc = false;
    while i < bytes.len() {
        let c = bytes[i] as char;
        if in_str {
            out.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_str = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < bytes.len() {
            let n = bytes[i + 1] as char;
            if n == '/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if n == '*' {
                i += 2;
                while i + 1 < bytes.len() {
                    if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    // trailing commas before } or ]
    let chars: Vec<char> = out.chars().collect();
    let mut cleaned = String::with_capacity(chars.len());
    for idx in 0..chars.len() {
        let ch = chars[idx];
        if ch == ',' {
            let mut j = idx + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && (chars[j] == '}' || chars[j] == ']') {
                continue;
            }
        }
        cleaned.push(ch);
    }
    cleaned
}

fn load_tsconfig_for_file(file_path: &Path, sources: &super::OperationSources) -> Option<TsconfigPaths> {
    let mut dir = file_path.parent()?;
    loop {
        let cand = dir.join("tsconfig.json");
        if sources.input_exists(&cand) {
            if let Ok(text) = sources.read_input_text(&cand) {
                let stripped = strip_jsonc_comments(&text);
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&stripped) {
                    let co = v.get("compilerOptions");
                    let base_url = co
                        .and_then(|c| c.get("baseUrl"))
                        .and_then(|b| b.as_str())
                        .map(|s| normalize_path(&dir.join(s)));
                    let mut map = Vec::new();
                    if let Some(paths) = co.and_then(|c| c.get("paths")).and_then(|p| p.as_object())
                    {
                        for (k, vv) in paths {
                            if let Some(arr) = vv.as_array() {
                                let targets: Vec<String> = arr
                                    .iter()
                                    .filter_map(|e| e.as_str().map(|s| s.to_string()))
                                    .collect();
                                if !targets.is_empty() {
                                    map.push((k.clone(), targets));
                                }
                            }
                        }
                    }
                    return Some(TsconfigPaths {
                        base_url,
                        map,
                        dir: dir.to_path_buf(),
                    });
                }
            }
            return None;
        }
        dir = dir.parent()?;
    }
}

fn match_pattern(pattern: &str, import_str: &str) -> Option<String> {
    if let Some(star) = pattern.find('*') {
        let prefix = &pattern[..star];
        let suffix = &pattern[star + 1..];
        if !import_str.starts_with(prefix) {
            return None;
        }
        if !suffix.is_empty() && !import_str.ends_with(suffix) {
            return None;
        }
        let end = import_str.len() - suffix.len();
        Some(import_str[prefix.len()..end].to_string())
    } else if pattern == import_str {
        Some(String::new())
    } else {
        None
    }
}

fn probe_ts_path(base: &Path, sources: &super::OperationSources) -> Option<PathBuf> {
    for ext in &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] {
        let cand = PathBuf::from(format!("{}{ext}", base.display()));
        if sources.input_exists(&cand) && sources.input_is_file(&cand) {
            return Some(cand);
        }
    }
    if sources.input_exists(base) && sources.input_is_file(base) {
        return Some(base.to_path_buf());
    }
    for name in &[
        "index.ts",
        "index.tsx",
        "index.js",
        "index.jsx",
        "index.mjs",
        "index.cjs",
    ] {
        let cand = base.join(name);
        if sources.input_exists(&cand) {
            return Some(cand);
        }
    }
    None
}

fn resolve_tsconfig_alias(import_str: &str, file_path: &Path, sources: &super::OperationSources) -> Option<PathBuf> {
    let cfg = load_tsconfig_for_file(file_path, sources)?;
    if cfg.map.is_empty() {
        return None;
    }
    let base = cfg.base_url.clone().unwrap_or_else(|| cfg.dir.clone());
    for (pattern, targets) in &cfg.map {
        let Some(captured) = match_pattern(pattern, import_str) else {
            continue;
        };
        for target in targets {
            let expanded = if let Some(star) = target.find('*') {
                format!("{}{}{}", &target[..star], captured, &target[star + 1..])
            } else {
                target.clone()
            };
            let joined = normalize_path(&base.join(&expanded));
            if let Some(probed) = probe_ts_path(&joined, sources) {
                return Some(probed);
            }
            if sources.input_exists(&joined) && sources.input_is_file(&joined) {
                return Some(joined);
            }
        }
    }
    None
}

// ---------- import / re-export extraction ----------

#[derive(Debug, Clone)]
struct Binding {
    local: String,
    original: String,
    specifier: String,
    is_reexport: bool,
}

/// Parsed TS/JS module statement only; no resolution, admission, call, or test claim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImportStatementFact {
    /// Half-open UTF-8 byte offsets into the original parsed source.
    pub(crate) byte_range: std::ops::Range<usize>,
    /// Inclusive, 1-based source lines (including a multiline statement's last line).
    pub(crate) line_range: (usize, usize),
    pub(crate) specifier: String,
    pub(crate) is_reexport: bool,
    /// (local, original) pairs; empty for a side-effect-only import.
    pub(crate) bindings: Vec<(String, String)>,
}

/// Existing parsed import/alias evidence, not a claim about a call's binding.
pub(crate) fn import_targets(
    root: tree_sitter::Node,
    content: &str,
    path: &Path,
    sources: &super::OperationSources,
) -> Vec<(String, String, PathBuf)> {
    collect_import_bindings(root, content.as_bytes())
        .into_iter()
        .inspect(|binding| {
            if sources.corpus_root().is_none() && !binding.is_reexport && [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]
                .iter().any(|suffix| binding.specifier.ends_with(suffix)) {
                // The protected legacy import reader probes e.g. helper.js.ts
                // before helper.js; this binder strips the suffix instead.
                // Equal returned paths do not establish equal negative probes.
                sources.capture_unavailable("legacy explicit-extension import probes are not retained".into());
            }
        })
        .filter(|binding| !binding.is_reexport && binding.original != "*")
        .filter_map(|binding| {
            let target = resolve_specifier_to_path(path.parent()?, &binding.specifier, path, sources)?;
            Some((binding.local, binding.original, target))
        })
        .collect()
}

fn node_text(node: tree_sitter::Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or("").to_string()
}

fn collect_import_bindings(root: tree_sitter::Node, src: &[u8]) -> Vec<Binding> {
    collect_import_statement_facts(root, src)
        .into_iter()
        .flat_map(|fact| {
            fact.bindings.into_iter().map(move |(local, original)| Binding {
                local,
                original,
                specifier: fact.specifier.clone(),
                is_reexport: fact.is_reexport,
            })
        })
        .collect()
}

/// Project statement positions from the same AST extraction used by the alias binder.
/// A side-effect import is a real statement even though it has no local bindings.
pub(crate) fn collect_import_statement_facts(root: tree_sitter::Node, src: &[u8]) -> Vec<ImportStatementFact> {
    let mut out = Vec::new();
    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        let is_reexport = match child.kind() {
            "import_statement" => false,
            "export_statement" => true,
            _ => continue,
        };
        let Some(src_node) = child.child_by_field_name("source") else {
            continue;
        };
        let specifier = src_node
            .named_child(0)
            .map(|n| node_text(n, src))
            .unwrap_or_default();
        let bindings = if !is_reexport {
            child
                .named_children(&mut child.walk())
                .find(|n| n.kind() == "import_clause")
                .map(|clause| clause_symbols(clause, src))
                .unwrap_or_default()
        } else {
            let mut bindings = Vec::new();
            let mut emitted = false;
            let mut cc = child.walk();
            for n in child.named_children(&mut cc) {
                if n.kind() == "export_clause" {
                    bindings.extend(export_clause_symbols(n, src));
                    emitted = true;
                } else if n.kind() == "namespace_export" {
                    bindings.push((String::new(), "*".to_string()));
                    emitted = true;
                }
            }
            if !emitted {
                let has_star = (0..child.child_count()).any(|i| {
                    child
                        .child(i as u32)
                        .map(|c| !c.is_named() && node_text(c, src) == "*")
                        .unwrap_or(false)
                });
                if has_star {
                    bindings.push((String::new(), "*".to_string()));
                }
            }
            bindings
        };
        let start = child.start_position();
        let end = child.end_position();
        // Tree-sitter ends are exclusive; column zero belongs to the preceding line.
        out.push(ImportStatementFact {
            byte_range: child.start_byte()..child.end_byte(),
            line_range: (start.row + 1, end.row + usize::from(end.column != 0)),
            specifier,
            is_reexport,
            bindings,
        });
    }
    out
}

fn clause_symbols(clause: tree_sitter::Node, src: &[u8]) -> Vec<(String, String)> {
    let mut v = Vec::new();
    let mut c = clause.walk();
    for child in clause.named_children(&mut c) {
        match child.kind() {
            "identifier" => {
                let s = node_text(child, src);
                v.push((s.clone(), s));
            }
            "named_imports" => {
                let mut nc = child.walk();
                for spec in child.named_children(&mut nc) {
                    if spec.kind() == "import_specifier" {
                        if let Some(name) = spec.child_by_field_name("name") {
                            let original = node_text(name, src);
                            let local = spec
                                .child_by_field_name("alias")
                                .map(|a| node_text(a, src))
                                .unwrap_or_else(|| original.clone());
                            v.push((local, original));
                        }
                    }
                }
            }
            "namespace_import" => {
                let mut nc = child.walk();
                for n in child.named_children(&mut nc) {
                    if n.kind() == "identifier" {
                        let s = node_text(n, src);
                        v.push((s.clone(), s));
                    }
                }
            }
            _ => {}
        }
    }
    v
}

fn export_clause_symbols(clause: tree_sitter::Node, src: &[u8]) -> Vec<(String, String)> {
    let mut v = Vec::new();
    let mut c = clause.walk();
    for spec in clause.named_children(&mut c) {
        if spec.kind() == "export_specifier" {
            if let Some(name) = spec.child_by_field_name("name") {
                let original = node_text(name, src);
                let local = spec
                    .child_by_field_name("alias")
                    .map(|a| node_text(a, src))
                    .unwrap_or_else(|| original.clone());
                v.push((local, original));
            }
        }
    }
    v
}

pub(crate) fn resolve_specifier_to_path(dir: &Path, specifier: &str, importer_path: &Path, sources: &super::OperationSources) -> Option<PathBuf> {
    let is_relative =
        specifier.starts_with("./") || specifier.starts_with("../") || specifier.starts_with('/');
    if !is_relative {
        if let Some(p) = resolve_tsconfig_alias(specifier, importer_path, sources) {
            return Some(normalize_path(&p));
        }
        if specifier.starts_with('@') {
            return None;
        }
        if !specifier.contains('/') && !specifier.starts_with('.') {
            return None;
        }
    }
    // Admission keys are normalized project paths, not unresolved ../ spellings.
    // Normalize before the tracked probes, rather than only their returned path.
    let base = normalize_path(&dir.join(specifier));
    let stripped = {
        let s = base.display().to_string();
        let mut out = s;
        for ext in &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] {
            if let Some(st) = out.strip_suffix(ext) {
                out = st.to_string();
                break;
            }
        }
        PathBuf::from(out)
    };
    for ext in &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] {
        let cand = PathBuf::from(format!("{}{ext}", stripped.display()));
        if sources.input_exists(&cand) && sources.input_is_file(&cand) {
            return Some(normalize_path(&cand));
        }
    }
    if sources.input_exists(&stripped) && sources.input_is_file(&stripped) {
        return Some(normalize_path(&stripped));
    }
    for name in &[
        "index.ts",
        "index.tsx",
        "index.js",
        "index.jsx",
        "index.mjs",
        "index.cjs",
    ] {
        let cand = stripped.join(name);
        if sources.input_exists(&cand) {
            return Some(normalize_path(&cand));
        }
    }
    None
}

// ---------- carrier scan ----------

pub type AliasCaller = super::callers::CallerMatch;

fn find_callers_for_target(
    path: &Path,
    targets: &HashSet<String>,
    content: &str,
    lang: Lang,
) -> Vec<(String, AliasCaller)> {
    let Some(language) = outline_language(lang) else {
        return Vec::new();
    };
    super::callers::find_callers_treesitter_batch(path, targets, &language, content, lang)
}

// ---------- cache + chase ----------

const BINDING_CACHE_SUB_DEADLINE: std::time::Duration = std::time::Duration::from_millis(600);

fn build_binding_cache(
    scope: &Path,
    sources: &super::OperationSources,
    context: Option<&crate::dispatch::OperationContext>,
) -> HashMap<PathBuf, Vec<Binding>> {
    let mut cache: HashMap<PathBuf, Vec<Binding>> = HashMap::new();
    if context.is_some_and(|ctx| ctx.check().is_err()) {
        return cache;
    }
    let sub_deadline = {
        let local = std::time::Instant::now() + BINDING_CACHE_SUB_DEADLINE;
        match context.and_then(|ctx| ctx.deadline) {
            Some(outer) if outer < local => outer,
            _ => local,
        }
    };
    let m = Mutex::new(&mut cache);
    let _ = sources.for_each_file_with_state(
        scope,
        None,
        || -> [Option<tree_sitter::Parser>; 3] { [None, None, None] },
        |parsers, entry_path| {
            if std::time::Instant::now() >= sub_deadline
                || context.is_some_and(|ctx| ctx.check().is_err())
            {
                return ignore::WalkState::Quit;
            }
            let path = entry_path.to_path_buf();
            if crate::search::SKIP_DIRS
                .iter()
                .any(|d| path.components().any(|c| c.as_os_str() == *d))
            {
                return ignore::WalkState::Continue;
            }
            let ft = crate::lang::detect_file_type(&path);
            let crate::types::FileType::Code(lang) = ft else {
                return ignore::WalkState::Continue;
            };
            let slot = match lang {
                Lang::TypeScript => 0,
                Lang::Tsx => 1,
                Lang::JavaScript => 2,
                _ => return ignore::WalkState::Continue,
            };
            if sources
                .input_file_size(&path)
                .is_some_and(|size| size > crate::cache::MAX_PARSED_FILE_BYTES as u64)
            {
                return ignore::WalkState::Continue;
            }
            let Ok(content) = sources.read_input_text(&path) else {
                return ignore::WalkState::Continue;
            };
            if !content.contains("import") && !content.contains("export") {
                return ignore::WalkState::Continue;
            }
            let parser = match &mut parsers[slot] {
                Some(existing) => existing,
                None => {
                    let Some(ts_lang) = outline_language(lang) else {
                        return ignore::WalkState::Continue;
                    };
                    let mut p = tree_sitter::Parser::new();
                    if p.set_language(&ts_lang).is_err() {
                        return ignore::WalkState::Continue;
                    }
                    parsers[slot].insert(p)
                }
            };
            let Some(tree) = parser.parse(content.as_str(), None) else {
                return ignore::WalkState::Continue;
            };
            let bindings = collect_import_bindings(tree.root_node(), content.as_bytes());
            if !bindings.is_empty() {
                let mut g = m.lock().unwrap();
                // Canonical cache keys: tempdirs and symlinked roots (e.g.
                // macOS `/var` → `/private/var`) otherwise split the same file
                // between walked importer paths and the caller's target path,
                // making the alias chase miss real carriers.
                g.insert(
                    normalize_path(&sources.input_canonicalize(&path).unwrap_or_else(|_| path.clone())),
                    bindings,
                );
            }
            ignore::WalkState::Continue
        },
    );
    cache
}

fn chase_to_target(
    cur_path: &Path,
    cur_sym: &str,
    target_path: &Path,
    target_sym: &str,
    cache: &HashMap<PathBuf, Vec<Binding>>,
    visited: &mut HashSet<(PathBuf, String)>,
    depth: usize,
    sources: &super::OperationSources,
) -> bool {
    const MAX: usize = 8;
    if depth > MAX {
        return false;
    }
    let norm_cur = normalize_path(cur_path);
    if norm_cur == normalize_path(target_path) && cur_sym == target_sym {
        return true;
    }
    let Some(bindings) = cache.get(&norm_cur) else {
        return false;
    };
    for b in bindings
        .iter()
        .filter(|b| b.is_reexport && b.local == cur_sym)
    {
        let key = (norm_cur.clone(), b.original.clone());
        if !visited.insert(key.clone()) {
            continue;
        }
        let Some(next_path) = resolve_specifier_to_path(
            cur_path.parent().unwrap_or(Path::new(".")),
            &b.specifier,
            cur_path,
            sources,
        ) else {
            continue;
        };
        if chase_to_target(
            &next_path,
            &b.original,
            target_path,
            target_sym,
            cache,
            visited,
            depth + 1,
            sources,
        ) {
            return true;
        }
    }
    false
}

fn alias_map(
    target_path: &Path,
    target_sym: &str,
    _scope: &Path,
    cache: &HashMap<PathBuf, Vec<Binding>>,
    sources: &super::OperationSources,
) -> HashMap<PathBuf, Vec<String>> {
    let mut map: HashMap<PathBuf, Vec<String>> = HashMap::new();
    let target_norm = normalize_path(target_path);
    for (file, bindings) in cache {
        for b in bindings.iter().filter(|b| !b.is_reexport) {
            let dir = file.parent().unwrap_or(Path::new("."));
            let Some(resolved) = resolve_specifier_to_path(dir, &b.specifier, file, sources) else {
                continue;
            };
            let mut visited = HashSet::new();
            visited.insert((normalize_path(&resolved), b.original.clone()));
            if chase_to_target(
                &resolved,
                &b.original,
                &target_norm,
                target_sym,
                cache,
                &mut visited,
                0,
                sources,
            ) {
                map.entry(file.clone()).or_default().push(b.local.clone());
            }
        }
    }
    map
}

/// Resolve alias callers for one target symbol. Thin wrapper over the
/// batched entry; see `find_alias_callers_batch`.
/// Kept as the focused single-symbol entry exercised by the binder tests;
/// production callers use the batched form.
#[cfg_attr(not(test), allow(dead_code))]
pub fn find_alias_callers(
    target_path: &Path,
    target_symbol: &str,
    scope: &Path,
) -> Vec<(String, AliasCaller)> {
    find_alias_callers_batch(target_path, std::slice::from_ref(&target_symbol), scope)
}

/// Resolve alias callers for several exported symbols of one target file.
///
/// Builds the import-binding cache once for the scope, then for each symbol
/// computes the alias map (direct imports + chained named re-exports +
/// tsconfig `baseUrl`/`paths`) and scans the resolved local names as call
/// carriers in the importing files. Carriers preserve current path, 1-based
/// line, enclosing owner/range, call text, and shared content. Output is
/// deterministic and deduplicated by the exact `(path, line, carrier)`
/// identity — never fuzzy. Unsupported forms (export-star, namespace/default,
/// CommonJS, package-self) produce no bindings and no inferred rows.
///
/// Returns empty when the target file is not TypeScript/TSX/JavaScript —
/// alias binding only speaks the TS/JS module system.
pub fn find_alias_callers_batch<S: AsRef<str>>(
    target_path: &Path,
    symbols: &[S],
    scope: &Path,
) -> Vec<(String, AliasCaller)> {
    find_alias_callers_batch_with_sources(target_path, symbols, scope, &super::OperationSources::default())
}

#[derive(Default)]
pub(crate) struct AliasEvidence {
    pub(crate) callers: Vec<(String, AliasCaller)>,
    pub(crate) references: Vec<super::lanes::FunctionReference>,
    pub(crate) imports: Vec<super::lanes::StoredConnection>,
}


fn contains_name(node: tree_sitter::Node, content: &str, name: &str) -> bool {
    if matches!(node.kind(), "identifier" | "type_identifier" | "shorthand_property_identifier_pattern")
        && node.utf8_text(content.as_bytes()).ok() == Some(name) {
        return true;
    }
    node.named_children(&mut node.walk()).any(|child| contains_name(child, content, name))
}

/// File-wide rejection is intentional: this import map does not own lexical
/// scope resolution. Even an unrelated same-name binding withholds association.
fn competing_value_binding(root: tree_sitter::Node, content: &str, name: &str) -> bool {
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        let binding = match node.kind() {
            "formal_parameters" | "with_statement" => Some(node),
            "variable_declarator" | "function_declaration" | "function_expression"
            | "generator_function_declaration" | "generator_function"
            | "class_declaration" | "class" | "enum_declaration" | "internal_module" => node.child_by_field_name("name"),
            "arrow_function" | "catch_clause" => node.child_by_field_name("parameter"),
            "assignment_expression" | "augmented_assignment_expression" | "for_in_statement" => node.child_by_field_name("left"),
            "update_expression" => node.child_by_field_name("argument"),
            _ => None,
        };
        if node.kind() == "with_statement" || binding.is_some_and(|binding| contains_name(binding, content, name)) {
            return true;
        }
        pending.extend(node.named_children(&mut node.walk()));
    }
    false
}

fn unsupported_value_import(node: tree_sitter::Node) -> bool {
    matches!(node.kind(), "type" | "namespace_import")
        || (node.kind() == "import_clause" && node.named_children(&mut node.walk()).any(|child| child.kind() == "identifier"))
        || node.children(&mut node.walk()).any(unsupported_value_import)
}

/// Capture supported non-call values once from the parsed source. Prepared
/// points must join this table at the value's exact byte offset; neither a row
/// nor a name on that row establishes occurrence identity.
pub(crate) fn capture_function_values(
    root: tree_sitter::Node, content: std::sync::Arc<String>, path: &Path,
) -> Vec<super::lanes::FunctionReference> {
    use super::lanes::{FunctionReference, ReferenceOccurrence};
    if root.has_error() { return Vec::new(); }
    let imports = collect_import_statement_facts(root, content.as_bytes());
    let locals = imports.iter().filter(|fact| !fact.is_reexport)
        .flat_map(|fact| fact.bindings.iter().map(|(local, _)| local.as_str())).collect::<HashSet<_>>();
    let supported_imports = locals.into_iter().filter_map(|local| {
        let facts = imports.iter().filter(|fact| !fact.is_reexport
            && fact.bindings.iter().any(|(name, _)| name == local)).collect::<Vec<_>>();
        if facts.len() != 1 || competing_value_binding(root, &content, local) { return None; }
        let fact = facts[0];
        if fact.bindings.iter().filter(|(name, _)| name == local).count() != 1
            || root.named_descendant_for_byte_range(fact.byte_range.start, fact.byte_range.end)
                .is_none_or(unsupported_value_import)
            || fact.bindings.iter().any(|(name, original)| name == local && original == "*") {
            return None;
        }
        Some((local, fact))
    }).collect::<HashMap<_, _>>();
    let lines = content.lines().collect::<Vec<_>>();
    let mut out = Vec::new();
    let mut pending = vec![root];
    while let Some(value) = pending.pop() {
        pending.extend(value.named_children(&mut value.walk()));
        if value.kind() != "identifier" { continue; }
        let Some(parent) = value.parent() else { continue; };
        // This grammar can accept `return new\nCtor(...)` as a returned
        // identifier plus a sibling call. Its constructor context is unknown;
        // withhold the table rather than certify the apparent call alone.
        if parent.kind() == "return_statement" && value.utf8_text(content.as_bytes()).ok() == Some("new") { return Vec::new(); }
        let property = parent.kind() == "pair"
            && parent.child_by_field_name("key").is_some_and(|key| key.kind() == "property_identifier")
            && parent.child_by_field_name("value").is_some_and(|node| node.id() == value.id());
        let plain_value = matches!(parent.kind(), "arguments" | "return_statement" | "array")
            || matches!(parent.kind(), "variable_declarator" | "assignment_expression")
                && parent.child_by_field_name("value").or_else(|| parent.child_by_field_name("right"))
                    .is_some_and(|node| node.id() == value.id());
        if !property && !plain_value { continue; }
        let Some(import) = supported_imports.get(value.utf8_text(content.as_bytes()).unwrap_or("")) else { continue; };
        let owner = crate::tsjs_source::reference_owner(value, &content);
        let descriptor = owner.and_then(|owner| crate::tsjs_source::describe(owner, &content));
        // A top-level value remains top-level. Unsupported/recovered owners
        // cannot acquire a manufactured callable scope or compact context.
        if descriptor.as_ref().is_some_and(|owner| owner.recovered || owner.body.is_none()) { continue; }
        let owner_scope = owner.map(|owner| super::scope::source_scope(owner, &content, true));
        let mut regions = vec![(import.line_range.0 as u32, import.line_range.1 as u32)];
        let mut ancestor = Some(parent);
        let mut within_owner = true;
        let mut whole_control = false;
        while let Some(node) = ancestor {
            if owner.is_some_and(|owner| owner.id() == node.id()) { within_owner = false; }
            if let Some(header) = crate::tsjs_source::describe(node, &content).filter(|header|
                matches!(header.kind, crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method
                    | crate::tsjs_source::Kind::Field | crate::tsjs_source::Kind::Class | crate::tsjs_source::Kind::Namespace)
                && !header.recovered && header.body.is_some()) {
                regions.push(super::declarations::lines_for(&content, &header.signature));
            }
            if within_owner {
                if matches!(node.kind(), "call_expression" | "new_expression") {
                    if let Some(target) = node.child_by_field_name("function").or_else(|| node.child_by_field_name("constructor")) {
                        let end = node.child_by_field_name("arguments").map_or(target.end_byte(), |arguments| arguments.start_byte() + 1);
                        regions.push(super::declarations::lines_for(&content, &(node.start_byte()..end)));
                    }
                }
                // Keep controls whole, rather than guessing a branch's effects
                // from its nearest call header. Large controls remain an honest
                // read handoff and cannot earn compact-context completion.
                if matches!(node.kind(), "if_statement" | "for_statement" | "for_in_statement"
                    | "while_statement" | "do_statement" | "switch_statement" | "try_statement"
                    | "with_statement" | "labeled_statement" | "ternary_expression" | "binary_expression"
                    | "await_expression" | "yield_expression") {
                    regions.push(super::declarations::lines_for(&content, &node.byte_range()));
                    whole_control = true;
                }
            }
            ancestor = node.parent();
        }
        let reference = if property { parent.byte_range() } else { value.byte_range() };
        regions.push(super::declarations::lines_for(&content, &reference));
        regions.sort_unstable();
        regions.dedup();
        let line = value.start_position().row as u32 + 1;
        out.push(FunctionReference {
            source: AliasCaller {
                path: path.to_path_buf(), line,
                calling_function: owner_scope.as_ref().map_or_else(|| "<top-level>".into(), |owner| owner.name.clone()),
                caller_range: owner_scope.map(|owner| (owner.start, owner.end)),
                call_text: lines[line as usize - 1].to_string(), content: content.clone(), site: None,
            },
            position: Some(value.start_byte()),
            occurrence: Some(ReferenceOccurrence {
                value: value.byte_range(), owner: owner.map(crate::tsjs_source::identity), regions, property, whole_control,
                import: AliasCaller {
                    path: path.to_path_buf(), line: import.line_range.0 as u32,
                    calling_function: "<top-level>".into(),
                    caller_range: Some((import.line_range.0 as u32, import.line_range.1 as u32)),
                    call_text: content[import.byte_range.clone()].to_string(), content: content.clone(), site: None,
                },
            }),
        });
    }
    out.sort_by_key(|reference| reference.position);
    out
}

fn value_references(path: &Path, content: &str, locals: Option<&HashSet<String>>) -> Vec<super::lanes::FunctionReference> {
    let crate::types::FileType::Code(lang) = crate::lang::detect_file_type(path) else { return Vec::new(); };
    if !matches!(lang, Lang::TypeScript | Lang::Tsx | Lang::JavaScript) { return Vec::new(); }
    let Some(language) = outline_language(lang) else { return Vec::new(); };
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&language).is_err() { return Vec::new(); }
    let Some(tree) = parser.parse(content, None) else { return Vec::new(); };
    capture_function_values(tree.root_node(), std::sync::Arc::new(content.into()), path).into_iter()
        .filter(|reference| reference.occurrence.as_ref().is_some_and(|occurrence| occurrence.property
            && locals.is_none_or(|locals| locals.contains(&content[occurrence.value.clone()])))).collect()
}

pub(crate) fn supporting_value_import(reference: &super::lanes::FunctionReference) -> Option<super::lanes::StoredConnection> {
    let occurrence = reference.occurrence.as_ref()?;
    Some(super::lanes::StoredConnection {
        kind: "imports".into(), heading: "supporting imports — association only, not target-binding proof",
        note: if occurrence.property { "named import supporting a property-value reference; target binding unverified" }
            else { "named import supporting a function-value reference; target binding unverified" }.into(),
        source: Some(occurrence.import.clone()), definition: None,
    })
}

pub(crate) fn find_alias_relationships_batch_with_sources<S: AsRef<str>>(
    target_path: &Path, symbols: &[S], scope: &Path, sources: &super::OperationSources,
) -> AliasEvidence {
    find_alias_evidence(target_path, symbols, scope, sources, true, None)
}

pub(crate) fn find_alias_callers_batch_with_sources<S: AsRef<str>>(
    target_path: &Path,
    symbols: &[S],
    scope: &Path,
    sources: &super::OperationSources,
) -> Vec<(String, AliasCaller)> {
    find_alias_evidence(target_path, symbols, scope, sources, false, None).callers
}

pub(crate) fn find_alias_callers_batch_with_context<S: AsRef<str>>(
    target_path: &Path,
    symbols: &[S],
    scope: &Path,
    sources: &super::OperationSources,
    context: Option<&crate::dispatch::OperationContext>,
) -> Vec<(String, AliasCaller)> {
    find_alias_evidence(target_path, symbols, scope, sources, false, context).callers
}

fn find_alias_evidence<S: AsRef<str>>(
    target_path: &Path, symbols: &[S], scope: &Path,
    sources: &super::OperationSources, include_references: bool,
    context: Option<&crate::dispatch::OperationContext>,
) -> AliasEvidence {
    if context.is_some_and(|ctx| ctx.check().is_err()) {
        return AliasEvidence::default();
    }
    let ft = crate::lang::detect_file_type(target_path);
    let crate::types::FileType::Code(lang) = ft else { return AliasEvidence::default(); };
    if !matches!(lang, Lang::TypeScript | Lang::Tsx | Lang::JavaScript) || symbols.is_empty() {
        return AliasEvidence::default();
    }
    let cache = build_binding_cache(scope, sources, context);
    if context.is_some_and(|ctx| ctx.check().is_err()) {
        return AliasEvidence::default();
    }
    // Canonical target: cache keys are canonical (see build_binding_cache), so
    // the chase compares equal paths even under symlinked roots (macOS `/var`
    // → `/private/var`) where the caller's target and walked importer paths
    // would otherwise spell the same file differently.
    let target = sources.input_canonicalize(target_path)
        .unwrap_or_else(|_| target_path.to_path_buf());
    // Read each importing file once even when target symbols share an importer;
    // invocation and property-value syntax remain separate evidence scans.
    let mut locals_by_file: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    for symbol in symbols {
        if context.is_some_and(|ctx| ctx.check().is_err()) {
            return AliasEvidence::default();
        }
        let amap = alias_map(&target, symbol.as_ref(), scope, &cache, sources);
        for (file, locals) in amap {
            locals_by_file.entry(file).or_default().extend(locals);
        }
    }
    let mut out = AliasEvidence::default();
    for (file, locals) in locals_by_file {
        if context.is_some_and(|ctx| ctx.check().is_err()) {
            break;
        }
        let Ok(content) = sources.read_input_text(&file) else {
            continue;
        };
        let ft = crate::lang::detect_file_type(&file);
        let crate::types::FileType::Code(lang) = ft else {
            continue;
        };
        out.callers.extend(find_callers_for_target(&file, &locals, &content, lang));
        if include_references {
            for reference in value_references(&file, &content, Some(&locals)) {
                if let Some(import) = supporting_value_import(&reference) { out.imports.push(import); }
                out.references.push(reference);
            }
        }
    }
    out.callers = super::callers::merge_caller_rows(out.callers, Vec::new());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn write(p: &Path, content: &str) {
        if let Some(dir) = p.parent() {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(p, content).unwrap();
    }

    #[test]
    fn callback_reference_aliases_are_value_uses_not_keys_strings_or_local_calls() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("owner.ts");
        write(&target, "export function renderEditResult(result) { return result; }\n");
        write(&root.join("other.ts"), "export function other() {}\n");
        write(&root.join("consumer.ts"), concat!(
            "import { renderEditResult as callback } from './owner';\n",
            "import { other as misleading } from './other';\n",
            "function renderEditResult() { return 0; }\n",
            "function register(pi) {\n",
            "  renderEditResult();\n",
            "  pi.registerTool({\n",
            "    callback: 'callback',\n",
            "    text: `callback renderEditResult`,\n",
            "    local: renderEditResult,\n",
            "    misleading: misleading,\n",
            "    renderResult: callback, afterRender: callback,\n",
            "  });\n",
            "}\n",
        ));
        let evidence = find_alias_relationships_batch_with_sources(&target, &["renderEditResult"], &root, &super::super::OperationSources::default());
        assert_eq!(evidence.references.len(), 2);
        let reference = &evidence.references[0];
        assert_eq!(reference.source.line, 11);
        assert_eq!(reference.source.calling_function, "register");
        assert!(reference.source.site.is_none());
        assert_ne!(evidence.references[0].position, evidence.references[1].position, "different properties on one row are distinct occurrences");
        assert!(evidence.callers.is_empty(), "same-name local invocation is not an alias invocation");
        assert_eq!(reference.occurrence.as_ref().unwrap().regions, [(1, 1), (4, 4), (6, 6), (11, 11)]);
        assert_eq!(evidence.imports.len(), 2);
        assert!(evidence.imports[0].note.contains("target binding unverified"));
        let result = super::super::symbol::search("renderEditResult", &root, None, None, false).unwrap();
        let matched = result.matches.iter().find(|matched| matched.is_definition && matched.path == target).unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let mut bundle = super::super::lanes::collect(&[matched], &result, &native.bloom, crate::walk::Visibility::Project, &[], &context).unwrap();
        let before = bundle.get(matched).unwrap().clone();
        assert_eq!(before.function_references.len(), 2);
        assert_eq!(before.stored_connections.len(), 1, "the two references share one supporting import");
        bundle.enrich(super::super::lanes::LaneBundle::from_prepared(matched, before, "function".into(), None));
        assert_eq!(bundle.get(matched).unwrap().function_references.len(), 2, "enrichment deduplicates copies, not neighboring properties");
    }

    #[test]
    fn callback_reference_withholds_unsupported_or_competing_bindings() {
        for (label, source) in [
            ("parameter", "function register(callback) { sink({ renderResult: callback }); }"),
            ("arrow parameter", "const register = callback => sink({ renderResult: callback });"),
            ("destructured parameter", "function register({ a: callback }) { sink({ renderResult: callback }); }"),
            ("catch", "function register() { try {} catch (callback) { sink({ renderResult: callback }); } }"),
            ("object binding", "function register() { const { a: callback } = value; sink({ renderResult: callback }); }"),
            ("array binding", "function register() { const [callback] = value; sink({ renderResult: callback }); }"),
            ("same-name function", "function register() { function callback() {} sink({ renderResult: callback }); }"),
            ("generator binding", "function register() { function* callback() {} sink({ renderResult: callback }); }"),
            ("loop binding", "function register() { for (const callback of values) { sink({ renderResult: callback }); } }"),
            ("enum binding", "enum callback { A } function register() { sink({ renderResult: callback }); }"),
            ("unrelated shadow", "function unrelated(callback) {} function register() { sink({ renderResult: callback }); }"),
            ("assignment", "callback = other; function register() { sink({ renderResult: callback }); }"),
            ("computed key", "function register() { sink({ [key]: callback }); }"),
            ("shorthand", "function register() { sink({ callback }); }"),
            ("member", "function register() { sink({ renderResult: callback.bind(null) }); }"),
            ("parse recovery", "function register( { sink({ renderResult: callback }); }"),
        ] {
            let text = format!("import {{ renderEditResult as callback }} from './owner';\n{source}\n");
            assert!(value_references(Path::new("consumer.ts"), &text, Some(&HashSet::from(["callback".into()]))).is_empty(), "{label}");
        }
        for import in [
            "import type{ renderEditResult as callback } from './owner';",
            "import { type renderEditResult as callback } from './owner';",
            "import * as callback from './owner';",
            "import callback from './owner';",
            "import { renderEditResult as callback, other as callback } from './owner';",
            "import { renderEditResult as callback } from './owner'; import { other as callback } from './other';",
        ] {
            let text = format!("{import}\nfunction register() {{ sink({{ renderResult: callback }}); }}\n");
            assert!(value_references(Path::new("consumer.ts"), &text, Some(&HashSet::from(["callback".into()]))).is_empty(), "{import}");
        }
    }

    #[test]
    fn callback_reference_identical_same_row_properties_have_distinct_syntax_identity() {
        let text = "import { renderEditResult as callback } from './owner';\nfunction register() { sink({ renderResult: callback, renderResult: callback }); }\n";
        let references = value_references(Path::new("consumer.ts"), text, None);
        assert_eq!(references.len(), 2);
        assert_ne!(references[0].position, references[1].position);
        assert_eq!(references[0].source.call_text, references[1].source.call_text);
        assert!(references.iter().all(|reference| reference.source.site.is_none()));
        assert_eq!(references[0].occurrence.as_ref().unwrap().owner, references[1].occurrence.as_ref().unwrap().owner);
    }

    #[test]
    fn statement_facts_keep_exact_source_slices_bytes_lines_and_bindings() {
        let statements: [(&str, (usize, usize), &str, bool, &[(&str, &str)]); 7] = [
            (
                "import {\n  sourceName as chosen,\n  other\n} from './multiline';",
                (2, 5), "./multiline", false, &[("chosen", "sourceName"), ("other", "other")],
            ),
            ("import DefaultChoice from './default';", (6, 6), "./default", false, &[("DefaultChoice", "DefaultChoice")]),
            ("import * as Space from './space';", (7, 7), "./space", false, &[("Space", "Space")]),
            ("import './side-effects';", (8, 8), "./side-effects", false, &[]),
            (
                "export { sourceName as renamed } from './multiline';",
                (9, 9), "./multiline", true, &[("renamed", "sourceName")],
            ),
            ("export * from './barrel';", (10, 10), "./barrel", true, &[("", "*")]),
            ("export * as pieces from './namespace';", (11, 11), "./namespace", true, &[("", "*")]),
        ];
        let mut content = String::from("// café\n");
        for (statement, _, _, _, _) in statements {
            content.push_str(statement);
            content.push('\n');
        }
        // Both grammars must project source offsets; the non-ASCII prefix makes
        // a character-offset implementation fail the byte-position assertions.
        for lang in [Lang::TypeScript, Lang::JavaScript] {
            let mut parser = tree_sitter::Parser::new();
            parser.set_language(&outline_language(lang).unwrap()).unwrap();
            let tree = parser.parse(&content, None).unwrap();
            assert!(!tree.root_node().has_error(), "{lang:?}");
            let facts = collect_import_statement_facts(tree.root_node(), content.as_bytes());
            assert_eq!(facts.len(), statements.len(), "{lang:?}");
            let mut byte_start = 9; // "// café\n" occupies nine UTF-8 bytes.
            for (fact, (text, lines, specifier, is_reexport, pairs)) in facts.iter().zip(statements) {
                assert_eq!(fact.byte_range, byte_start..byte_start + text.len());
                assert_eq!(&content[fact.byte_range.clone()], text);
                assert_eq!(fact.line_range, lines);
                assert_eq!(fact.specifier, specifier);
                assert_eq!(fact.is_reexport, is_reexport);
                assert_eq!(
                    fact.bindings,
                    pairs.iter().map(|(local, original)| (local.to_string(), original.to_string())).collect::<Vec<_>>()
                );
                byte_start += text.len() + 1;
            }
            assert_eq!(byte_start, content.len());
            let flattened = collect_import_bindings(tree.root_node(), content.as_bytes());
            assert_eq!(flattened.len(), 7, "a side-effect statement must not become an alias");
            assert!(!flattened.iter().any(|binding| binding.specifier == "./side-effects"));
        }
    }

    #[test]
    fn side_effect_and_reexport_facts_do_not_add_import_target_probes() {
        let temp = tempfile::tempdir().unwrap();
        let importer = temp.path().join("consumer.ts");
        write(&temp.path().join("target.ts"), "export const real = 1;\n");
        let sources = super::super::OperationSources::default();
        let parse = |content: &str| {
            let mut parser = tree_sitter::Parser::new();
            parser.set_language(&outline_language(Lang::TypeScript).unwrap()).unwrap();
            parser.parse(content, None).unwrap()
        };
        let direct = "import { real as local } from './target';\n";
        let base = parse(direct);
        assert_eq!(import_targets(base.root_node(), direct, &importer, &sources).len(), 1);
        let before = sources.inputs.lock().unwrap().probes.clone();
        assert!(!before.is_empty());
        let combined = concat!(
            "import { real as local } from './target';\n",
            "import './effects';\n",
            "export { real as exposed } from './missing-barrel';\n",
            "export * from './missing-star';\n",
        );
        let tree = parse(combined);
        let targets = import_targets(tree.root_node(), combined, &importer, &sources);
        assert_eq!(
            targets,
            vec![("local".to_string(), "real".to_string(), temp.path().join("target.ts"))]
        );
        assert_eq!(sources.inputs.lock().unwrap().probes, before);
        assert!(sources.files.lock().unwrap().is_empty());
    }

    #[test]
    fn p1_three_alias_routes_resolve() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        write(
            &src.join("manifest.ts"),
            "export function loadManifest(raw: string) {\n  return JSON.parse(raw);\n}\n",
        );
        write(
            &src.join("direct.ts"),
            "import { loadManifest as localLoad } from './manifest';\nexport function directCaller(raw: string) {\n  return localLoad(raw);\n}\n",
        );
        write(
            &src.join("barrel-a.ts"),
            "export { loadManifest as parseManifest } from './manifest';\n",
        );
        write(
            &src.join("barrel-b.ts"),
            "export { parseManifest as readManifest } from './barrel-a';\n",
        );
        write(
            &src.join("reexport.ts"),
            "import { readManifest } from './barrel-b';\nexport function reexportCaller(raw: string) {\n  return readManifest(raw);\n}\n",
        );
        write(
            &src.join("path-alias.ts"),
            "import { loadManifest as configLoad } from '@/manifest';\nexport function pathAliasCaller(raw: string) {\n  return configLoad(raw);\n}\n",
        );
        write(
            &dir.path().join("tsconfig.json"),
            r#"{"compilerOptions":{"baseUrl":"./src","paths":{"@/*":["*"]}}}"#,
        );
        let target = src.join("manifest.ts");
        let hits = find_alias_callers(&target, "loadManifest", dir.path());
        let mut by_file: HashMap<String, Vec<AliasCaller>> = HashMap::new();
        // `ac.path` is canonicalized (see `build_binding_cache`) while
        // tempdir paths on macOS spell /var as /private/var; strip against the
        // canonicalized root so both spellings compare equal.
        let root = dir
            .path()
            .canonicalize()
            .unwrap_or_else(|_| dir.path().to_path_buf());
        for (_, ac) in hits {
            let key = ac
                .path
                .strip_prefix(&root)
                .unwrap_or(&ac.path)
                .display()
                .to_string();
            by_file.entry(key).or_default().push(ac);
        }
        assert!(
            by_file.contains_key("src/direct.ts"),
            "direct.ts missing: {:?}",
            by_file.keys().collect::<Vec<_>>()
        );
        assert!(
            by_file.contains_key("src/reexport.ts"),
            "reexport.ts missing: {:?}",
            by_file.keys().collect::<Vec<_>>()
        );
        assert!(
            by_file.contains_key("src/path-alias.ts"),
            "path-alias.ts missing: {:?}",
            by_file.keys().collect::<Vec<_>>()
        );
        let direct = &by_file["src/direct.ts"][0];
        assert_eq!(direct.calling_function, "directCaller");
        assert!(direct.line >= 2 && direct.line <= 4, "line {}", direct.line);
        assert!(
            direct.call_text.contains("localLoad"),
            "{}",
            direct.call_text
        );
        let re = &by_file["src/reexport.ts"][0];
        assert_eq!(re.calling_function, "reexportCaller");
        assert!(re.call_text.contains("readManifest"));
        let pa = &by_file["src/path-alias.ts"][0];
        assert_eq!(pa.calling_function, "pathAliasCaller");
        assert!(pa.call_text.contains("configLoad"));
    }

    #[test]
    fn reexport_cycle_terminates_and_chain_still_resolves() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        write(
            &src.join("manifest.ts"),
            "export function loadManifest(raw: string){return raw;}\n",
        );
        write(
            &src.join("barrel-a.ts"),
            "export { loadManifest as parseManifest } from './manifest';\nexport { cycleSym as parseManifest2 } from './barrel-b';\n",
        );
        write(
            &src.join("barrel-b.ts"),
            "export { parseManifest as cycleSym } from './barrel-a';\nexport { parseManifest as readManifest } from './barrel-a';\n",
        );
        write(
            &src.join("reexport.ts"),
            "import { readManifest } from './barrel-b';\nexport function reexportCaller(raw: string){ return readManifest(raw);}\n",
        );
        let target = src.join("manifest.ts");
        let hits = find_alias_callers(&target, "loadManifest", dir.path());
        assert!(!hits.is_empty(), "chain must still resolve despite cycle");
        assert!(hits.iter().any(|(_, ac)| ac.path.ends_with("reexport.ts")));
    }

    #[test]
    fn known_module_missing_export_does_not_fall_through_to_same_name() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        write(
            &src.join("manifest.ts"),
            "export function loadManifest(raw: string){return raw;}\n",
        );
        write(
            &src.join("other.ts"),
            "export function loadManifest(raw: string){return raw;}\n",
        );
        write(&src.join("barrel.ts"), "export const x = 1;\n");
        write(
            &src.join("consumer.ts"),
            "import { loadManifest } from './barrel';\nfunction loadManifest(raw: string){return raw;}\nexport function caller(raw: string){ return loadManifest(raw); }\n",
        );
        write(
            &src.join("good.ts"),
            "import { loadManifest as ok } from './manifest';\nexport function goodCaller(raw: string){ return ok(raw); }\n",
        );
        let target = src.join("manifest.ts");
        let hits = find_alias_callers(&target, "loadManifest", dir.path());
        assert!(
            !hits.iter().any(|(_, ac)| ac.path.ends_with("consumer.ts")),
            "must not fall through on missing export: {:?}",
            hits.iter()
                .map(|(_, ac)| ac.path.display().to_string())
                .collect::<Vec<_>>()
        );
        assert!(hits.iter().any(|(_, ac)| ac.path.ends_with("good.ts")));
    }

    #[test]
    fn carrier_fidelity_line_and_enclosing_owner_and_source_text() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        write(
            &src.join("manifest.ts"),
            "export function loadManifest(raw: string){return raw;}\n",
        );
        write(
            &src.join("direct.ts"),
            "import { loadManifest as localLoad } from './manifest';\nexport function directCaller(raw: string) {\n  return localLoad(raw);\n}\n",
        );
        let target = src.join("manifest.ts");
        let hits = find_alias_callers(&target, "loadManifest", dir.path());
        let (_, ac) = hits
            .iter()
            .find(|(_, ac)| ac.path.ends_with("direct.ts"))
            .expect("direct hit");
        assert_eq!(ac.calling_function, "directCaller");
        assert!(ac.caller_range.is_some());
        let (s, e) = ac.caller_range.unwrap();
        assert!(
            s <= ac.line && ac.line <= e,
            "range {s}-{e} line {}",
            ac.line
        );
        assert!(ac.content.contains("localLoad"));
        assert!(ac.call_text.contains("localLoad"));
    }

    #[test]
    fn mjs_cjs_detection_and_alias_call() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        write(
            &src.join("manifest.ts"),
            "export function loadManifest(raw: string){return raw;}\n",
        );
        write(
            &src.join("use-mjs.mjs"),
            "import { loadManifest as mjsLoad } from './manifest.js';\nexport function mjsCaller(raw){ return mjsLoad(raw); }\n",
        );
        let target = src.join("manifest.ts");
        let hits = find_alias_callers(&target, "loadManifest", dir.path());
        let has_mjs = hits
            .iter()
            .any(|(_, ac)| ac.path.extension().and_then(|e| e.to_str()) == Some("mjs"));
        assert!(
            has_mjs,
            "mjs alias call must be found; hits: {:?}",
            hits.iter()
                .map(|(_, ac)| ac.path.display().to_string())
                .collect::<Vec<_>>()
        );
        assert!(matches!(
            crate::lang::detect_file_type(Path::new("a.mjs")),
            crate::types::FileType::Code(Lang::JavaScript)
        ));
        assert!(matches!(
            crate::lang::detect_file_type(Path::new("a.cjs")),
            crate::types::FileType::Code(Lang::JavaScript)
        ));
    }
}
