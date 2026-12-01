use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::SystemTime;

use super::file_metadata;
use crate::lang::treesitter::{
    definition_weight, elixir_definition_weight, extract_definition_name,
    extract_elixir_definition_name, extract_impl_trait, extract_impl_type,
    extract_implemented_interfaces, is_elixir_definition, DEFINITION_KINDS,
};
use std::sync::Arc;

use crate::dispatch::OperationContext;
use crate::error::TilthError;
use crate::lang::detect_file_type;
use crate::lang::outline::{heading_text, outline_language, parse_markdown};
use crate::search::rank;
use crate::types::{FacetTotals, FileType, Match, SearchResult};
use grep_regex::RegexMatcher;
use grep_searcher::sinks::UTF8;
use grep_searcher::Searcher;

const MAX_MATCHES: usize = 10;
/// Stop walking once we have this many raw definition matches.
const EARLY_QUIT_THRESHOLD_DEFINITIONS: usize = 50;
/// Stop walking once we have this many raw usage matches.
const EARLY_QUIT_THRESHOLD_USAGES: usize = MAX_MATCHES * 3;

/// Match-count cap when `--full` is set. Generous but bounded so a `tilth
/// foo --full` on a huge repo can't blow up output.
const FULL_MAX_MATCHES: usize = 100;
/// Walker early-quit threshold when `--full` is set. Proportional to
/// `FULL_MAX_MATCHES` the same way the default thresholds are.
const FULL_EARLY_QUIT_USAGES: usize = FULL_MAX_MATCHES * 3;
const FULL_EARLY_QUIT_DEFINITIONS: usize = FULL_MAX_MATCHES * 3;

/// Display-side stratum: 0 = code def, 1 = doc-heading def, 2 = usage. Used
/// as a stable sort key after `rank::sort` so the `MAX_MATCHES` cap can't drop
/// real code defs in favor of markdown-heading defs of the same query.
fn stratum_for_display(m: &Match) -> u8 {
    if m.is_definition {
        u8::from(m.def_weight < 60)
    } else {
        2
    }
}

/// Symbol search: find definitions via tree-sitter, usages via ripgrep, concurrently.
/// Merge results, deduplicate, definitions first.
///
/// `full` controls the truncation cap and walker early-quit thresholds:
/// `false` (default) uses the tight defaults that keep agent token budgets
/// in check; `true` raises both caps so interactive `--full` callers see
/// every match instead of "... and N more matches."
pub fn search(
    query: &str,
    scope: &Path,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
) -> Result<SearchResult, TilthError> {
    search_with_sources(
        query,
        scope,
        context,
        glob,
        full,
        Arc::new(super::OperationSources::default()),
        None,
    )
}

pub(crate) fn search_with_sources(
    query: &str,
    scope: &Path,
    context: Option<&Path>,
    glob: Option<&str>,
    full: bool,
    sources: Arc<super::OperationSources>,
    operation_context: Option<&OperationContext>,
) -> Result<SearchResult, TilthError> {
    let (max_matches, def_threshold, usage_threshold) = if full {
        (
            FULL_MAX_MATCHES,
            FULL_EARLY_QUIT_DEFINITIONS,
            FULL_EARLY_QUIT_USAGES,
        )
    } else {
        (
            MAX_MATCHES,
            EARLY_QUIT_THRESHOLD_DEFINITIONS,
            EARLY_QUIT_THRESHOLD_USAGES,
        )
    };

    // Compile regex once, share across both arms
    let word_pattern = format!(r"\b{}\b", regex_syntax::escape(query));
    let matcher = RegexMatcher::new(&word_pattern).map_err(|e| TilthError::InvalidQuery {
        query: query.to_string(),
        reason: e.to_string(),
    })?;

    let definition_sources = sources.clone();
    let usage_sources = sources.clone();
    let (defs, usages) = rayon::join(
        || {
            find_definitions(
                query,
                scope,
                glob,
                def_threshold,
                &definition_sources,
                operation_context,
            )
        },
        || {
            find_usages(
                query,
                &matcher,
                scope,
                glob,
                usage_threshold,
                &usage_sources,
                operation_context,
            )
        },
    );

    let defs = defs?;
    let usages = usages?;

    // Deduplicate: remove usage matches that overlap with definition matches.
    // Linear scan — max ~30 defs from EARLY_QUIT_THRESHOLD, no allocation needed.
    let mut merged: Vec<Match> = defs;
    let def_count = merged.len();

    for m in usages {
        let dominated = merged[..def_count]
            .iter()
            .any(|d| d.path == m.path && d.line == m.line);
        if !dominated {
            merged.push(m);
        }
    }

    let total = merged.len();
    let usage_count = total - def_count;

    rank::sort(&mut merged, query, scope, context);

    // Stratify so the cap can't drop a real code definition in favor of a
    // markdown-heading "definition" of the same query. Stable within each
    // stratum, so the relevance ordering from rank::sort is preserved. Code
    // defs (def_weight >= 60) come first, doc-heading defs (def_weight 30)
    // second, usages last. Display-side only — pre-cap totals below and the
    // underlying ranking semantics for `--json` callers are unchanged.
    merged.sort_by_key(stratum_for_display);

    // Compute per-subfacet totals on the *pre-cap* set so the renderer can
    // print `displayed/total` headings + per-facet hidden-count lines.
    // `merged` is bounded by the early-quit thresholds (~80 entries), so the
    // clone is cheap. Faceting is pure / side-effect-free.
    let totals = {
        let snapshot = merged.clone();
        let f = super::facets::facet_matches(snapshot, scope);
        FacetTotals {
            definitions: f.definitions.len(),
            implementations: f.implementations.len(),
            tests: f.tests.len(),
            usages_local: f.usages_local.len(),
            usages_cross: f.usages_cross.len(),
        }
    };

    merged.truncate(max_matches);

    Ok(SearchResult {
        query: query.to_string(),
        scope: scope.to_path_buf(),
        matches: merged,
        sources,
        total_found: total,
        definitions: def_count,
        usages: usage_count,
        facet_totals: totals,
    })
}

/// Resolve `query` to its single current implementation owner (path +
/// canonical name) when exactly one code definition of that exact name
/// exists in scope. Returns `None` for ambiguity — two real same-named
/// implementations, overload signatures at distinct ranges, interface vs
/// implementation — and for absent definitions, so callers stay
/// lexical-only instead of guessing an owner. Markdown heading "definitions"
/// (weight 30) are not implementation owners and are excluded.
pub(crate) fn single_definition_owner(
    query: &str,
    scope: &Path,
) -> Result<Option<(PathBuf, String)>, TilthError> {
    let result = search_with_sources(
        query,
        scope,
        None,
        None,
        false,
        Arc::new(super::OperationSources::default()),
        None,
    )?;
    let mut owners: Vec<_> = result
        .matches
        .iter()
        .filter(|m| m.is_definition && m.def_weight >= 40 && m.def_name.as_deref() == Some(query))
        .map(|m| {
            (
                m.path.clone(),
                m.def_name.clone().unwrap_or_else(|| query.to_string()),
                m.def_range,
                m.declaration.as_ref().map(|d| {
                    let (start, end, kind) = d.key();
                    (start, end, kind.to_string())
                }),
            )
        })
        .collect();
    owners.sort();
    owners.dedup();
    if owners.len() == 1 {
        let (path, name, _, _) = owners.remove(0);
        Ok(Some((path, name)))
    } else {
        Ok(None)
    }
}

/// Find definitions using tree-sitter structural detection.
/// For each file containing the query string, parse with tree-sitter and walk
/// definition nodes to see if any declare the queried symbol.
/// Falls back to keyword heuristic for files without grammars.
///
/// Single-read design: reads each file once, checks for symbol via
/// `memchr::memmem` (SIMD), then reuses the buffer for tree-sitter parsing.
/// Early termination: quits the parallel walker once enough defs are found.
fn find_definitions(
    query: &str,
    scope: &Path,
    glob: Option<&str>,
    early_quit_threshold: usize,
    sources: &Arc<super::OperationSources>,
    operation_context: Option<&OperationContext>,
) -> Result<Vec<Match>, TilthError> {
    let matches: Mutex<Vec<Match>> = Mutex::new(Vec::new());
    // Relaxed is correct: walker.run() joins all threads before we read the final value.
    // Early-quit checks are approximate by design — one extra iteration is harmless.
    let found_count = AtomicUsize::new(0);
    let needle = query.as_bytes();
    let explicit_target = scope.is_file()
        || operation_context.is_some_and(|ctx| {
            let canon_scope = scope.canonicalize().unwrap_or_else(|_| scope.to_path_buf());
            let canon_root = ctx.root.canonicalize().unwrap_or_else(|_| ctx.root.clone());
            canon_scope != canon_root && canon_scope.starts_with(&canon_root)
        });
    let size_cap = if scope.is_file() { 2_000_000 } else { 500_000 };

    sources.for_each_file_with_state(scope, glob, || (), |_state, path| {
            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            // Early termination: enough definitions found
            if found_count.load(Ordering::Relaxed) >= early_quit_threshold {
                return ignore::WalkState::Quit;
            }
            // Skip files that look minified by filename — `.min.js`, `app-min.css` —
            // unless explicitly targeted by the caller.
            if !explicit_target
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(crate::lang::detection::is_minified_by_name)
            {
                return ignore::WalkState::Continue;
            }

            // Skip oversized files — avoid tree-sitter parsing multi-MB minified bundles
            let file_size = match std::fs::metadata(path) {
                Ok(meta) => {
                    if meta.len() > size_cap {
                        return ignore::WalkState::Continue;
                    }
                    meta.len()
                }
                Err(_) => 0,
            };

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            if sources.corpus_root().is_some() && !sources.admits_file(path) {
                return ignore::WalkState::Continue;
            }
            // Transient raw prefilter via SIMD memchr before `sources.read_text`:
            // avoids re-hashing corpus policy & retaining thousands of non-matching
            // files inside `OperationSources`.
            let Ok(probe) = std::fs::read(path) else {
                return ignore::WalkState::Continue;
            };
            if memchr::memmem::find(&probe, needle).is_none() {
                return ignore::WalkState::Continue;
            }
            let Ok(content) = sources.read_text(path) else {
                return ignore::WalkState::Continue;
            };

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            if memchr::memmem::find(content.as_bytes(), needle).is_none() {
                return ignore::WalkState::Continue;
            }
            // Catch unmarked minified bundles that slipped past the filename check unless explicitly targeted.
            if !explicit_target
                && file_size >= crate::lang::detection::MINIFIED_CHECK_THRESHOLD
                && crate::lang::detection::is_minified_by_content(content.as_bytes())
            {
                return ignore::WalkState::Continue;
            }
            // Get file metadata once per file
            let (file_lines, mtime) = file_metadata(path);

            // Try tree-sitter structural detection
            let file_type = detect_file_type(path);
            let lang = match file_type {
                FileType::Code(l) => Some(l),
                _ => None,
            };

            let ts_language = lang.and_then(outline_language);

            let mut file_defs = if let Some(ref ts_lang) = ts_language {
                find_defs_treesitter(path, query, ts_lang, lang, &content, file_lines, mtime)
            } else {
                Vec::new()
            };

            // Per-file-type fallback dispatch. The semantics of "definition"
            // differ by file kind, so handle them separately:
            //
            // * Code without a tree-sitter grammar: keyword heuristic (looks
            //   for lines starting with `function`/`const`/`class`/etc.).
            // * Markdown / RST: heading-as-definition. A heading whose text
            //   contains the query (`## parseCitations` in a doc) marks that
            //   section AS being about the symbol — that is the documentation
            //   analogue of a code definition. Quoted code blocks inside
            //   docs are NOT treated as definitions; they're usages, because
            //   the keyword heuristic would false-positive on every snippet
            //   that quotes the real source. Heading defs carry a lower
            //   `def_weight` (30) than code definitions (60-80) so the real
            //   source still ranks first.
            // * Structured data / tabular / log / other: no fallback.
            //   Mentions are config values, data, or noise — not definitions.
            //   (A future patch could treat top-level config keys matching
            //   the query as soft definitions, but that's ambiguous enough
            //   to skip for now.)
            if file_defs.is_empty() && ts_language.is_none() {
                file_defs = match file_type {
                    FileType::Code(_) => {
                        find_defs_heuristic_buf(path, query, &content, file_lines, mtime)
                    }
                    FileType::Markdown => {
                        find_defs_markdown_buf(path, query, &content, file_lines, mtime)
                    }
                    _ => Vec::new(),
                };
            }

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            if !file_defs.is_empty() {
                found_count.fetch_add(file_defs.len(), Ordering::Relaxed);
                let mut all = matches
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                all.extend(file_defs);
            }

            ignore::WalkState::Continue
    })?;
    Ok(matches
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner))
}

/// Tree-sitter structural definition detection.
/// Accepts pre-read content — no redundant file read.
fn find_defs_treesitter(
    path: &Path,
    query: &str,
    ts_lang: &tree_sitter::Language,
    lang: Option<crate::types::Lang>,
    content: &str,
    file_lines: u32,
    mtime: SystemTime,
) -> Vec<Match> {
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(ts_lang).is_err() {
        return Vec::new();
    }

    let Some(tree) = parser.parse(content, None) else {
        return Vec::new();
    };

    let lines: Vec<&str> = content.lines().collect();
    let root = tree.root_node();
    let mut defs = Vec::new();

    if lang.is_some_and(super::declarations::supports) {
        for declaration in super::declarations::collect(root, content) {
            if declaration.region().name.as_deref() == Some(query) {
                defs.push(declaration.to_match(path, content, file_lines, mtime));
            }
            // Keep the existing syntactic implements projection, selecting its
            // class from canonical facts rather than a second declaration walk.
            if declaration.region().kind == crate::tsjs_source::Kind::Class {
                let bytes = &declaration.region().id.bytes;
                if let Some(node) = root.descendant_for_byte_range(bytes.start, bytes.end) {
                    if extract_implemented_interfaces(node, &lines)
                        .iter()
                        .any(|name| name == query)
                    {
                        let mut matched = declaration.to_match(path, content, file_lines, mtime);
                        matched.def_name = Some(format!(
                            "{} implements {query}",
                            declaration.region().name.as_deref().unwrap()
                        ));
                        matched.impl_target = Some(query.to_string());
                        matched.def_weight = 80;
                        defs.push(matched);
                    }
                }
            }
        }
        return defs;
    }
    walk_for_definitions(
        root, query, path, &lines, file_lines, mtime, &mut defs, lang, 0,
    );

    dedup_export_wrappers(&mut defs);
    defs
}

/// Collapse `export_statement` wrapper rows into the same-name declaration
/// rows they contain. Identity-based, after collection: a wrapper row
/// (def_weight 30 — only `export_statement` maps to 30) is dropped only when
/// a higher-weight declaration row with the same `def_name` AND a range
/// inside the wrapper's range was actually collected from the same file.
/// That containment pair is the proof that the wrapper and the declaration
/// are one implementation. No kind/depth assumption: a wrapper whose nested
/// declaration was never collected (beyond the walk's depth reach, or a
/// parse shape that yields no declaration row) survives as its own row, and
/// re-export clauses (`export { foo }`) produce no extractable name and are
/// untouched. Sibling same-named declarations, overload signatures, and
/// interface-vs-function pairs have disjoint ranges and never collapse.
fn dedup_export_wrappers(defs: &mut Vec<Match>) {
    let keep: Vec<bool> = defs
        .iter()
        .enumerate()
        .map(|(wrapper_idx, wrapper)| {
            if wrapper.def_weight != 30 {
                return true;
            }
            let Some(wrapper_name) = wrapper.def_name.as_deref() else {
                return true;
            };
            !defs.iter().enumerate().any(|(other_idx, other)| {
                other_idx != wrapper_idx
                    && other.def_weight > wrapper.def_weight
                    && other.def_name.as_deref() == Some(wrapper_name)
                    && contained_in(other.def_range, wrapper.def_range)
            })
        })
        .collect();
    let mut idx = 0usize;
    defs.retain(|_| {
        let keep_row = keep[idx];
        idx += 1;
        keep_row
    });
}

fn contained_in(inner: Option<(u32, u32)>, outer: Option<(u32, u32)>) -> bool {
    match (inner, outer) {
        (Some((inner_start, inner_end)), Some((outer_start, outer_end))) => {
            inner_start >= outer_start && inner_end <= outer_end
        }
        _ => false,
    }
}

/// Recursively walk AST nodes looking for definitions of the queried symbol.
fn walk_for_definitions(
    node: tree_sitter::Node,
    query: &str,
    path: &Path,
    lines: &[&str],
    file_lines: u32,
    mtime: SystemTime,
    defs: &mut Vec<Match>,
    lang: Option<crate::types::Lang>,
    depth: usize,
) {
    if depth > 3 {
        return;
    }

    let kind = node.kind();

    if DEFINITION_KINDS.contains(&kind) {
        // Check if this node defines the queried symbol. Every matching node
        // is collected — including `export_statement` wrappers — and the
        // wrapper/declaration double-count is collapsed later by range
        // containment identity in `dedup_export_wrappers`, never by an
        // unconditional kind/depth assumption here.
        if let Some(name) = extract_definition_name(node, lines) {
            if name == query {
                let line_num = node.start_position().row as u32 + 1;
                let line_text = lines
                    .get(node.start_position().row)
                    .unwrap_or(&"")
                    .trim_end();
                defs.push(Match {
                    path: path.to_path_buf(),
                    line: line_num,
                    text: line_text.to_string(),
                    is_definition: true,
                    exact: true,
                    file_lines,
                    mtime,
                    def_range: Some((
                        node.start_position().row as u32 + 1,
                        node.end_position().row as u32 + 1,
                    )),
                    def_name: Some(query.to_string()),
                    def_weight: definition_weight(node.kind()),
                    source_association: None,
                    declaration: None,
                    impl_target: None,
                });
            }
        }

        // Impl/interface detection: surface `impl Trait for Type` and
        // `class X implements Interface` blocks when searching for the trait/interface.
        if kind == "impl_item" {
            if let Some(trait_name) = extract_impl_trait(node, lines) {
                if trait_name == query {
                    let impl_type =
                        extract_impl_type(node, lines).unwrap_or_else(|| "<unknown>".to_string());
                    let line_num = node.start_position().row as u32 + 1;
                    let line_text = lines
                        .get(node.start_position().row)
                        .unwrap_or(&"")
                        .trim_end();
                    defs.push(Match {
                        path: path.to_path_buf(),
                        line: line_num,
                        text: line_text.to_string(),
                        is_definition: true,
                        exact: true,
                        file_lines,
                        mtime,
                        def_range: Some((
                            node.start_position().row as u32 + 1,
                            node.end_position().row as u32 + 1,
                        )),
                        def_name: Some(format!("impl {query} for {impl_type}")),
                        def_weight: 80,
                        source_association: None,
                        declaration: None,
                        impl_target: Some(query.to_string()),
                    });
                }
            }
        } else if kind == "class_declaration" || kind == "class_definition" {
            let interfaces = extract_implemented_interfaces(node, lines);
            if interfaces.iter().any(|i| i == query) {
                let class_name = extract_definition_name(node, lines)
                    .unwrap_or_else(|| "<anonymous>".to_string());
                let line_num = node.start_position().row as u32 + 1;
                let line_text = lines
                    .get(node.start_position().row)
                    .unwrap_or(&"")
                    .trim_end();
                defs.push(Match {
                    path: path.to_path_buf(),
                    line: line_num,
                    text: line_text.to_string(),
                    is_definition: true,
                    exact: true,
                    file_lines,
                    mtime,
                    def_range: Some((
                        node.start_position().row as u32 + 1,
                        node.end_position().row as u32 + 1,
                    )),
                    def_name: Some(format!("{class_name} implements {query}")),
                    def_weight: 80,
                    source_association: None,
                    declaration: None,
                    impl_target: Some(query.to_string()),
                });
            }
        }
    } else if lang == Some(crate::types::Lang::Elixir) && is_elixir_definition(node, lines) {
        // Elixir: definitions are `call` nodes — check separately
        if let Some(name) = extract_elixir_definition_name(node, lines) {
            if name == query {
                let line_num = node.start_position().row as u32 + 1;
                let line_text = lines
                    .get(node.start_position().row)
                    .unwrap_or(&"")
                    .trim_end();
                defs.push(Match {
                    path: path.to_path_buf(),
                    line: line_num,
                    text: line_text.to_string(),
                    is_definition: true,
                    exact: true,
                    file_lines,
                    mtime,
                    def_range: Some((
                        node.start_position().row as u32 + 1,
                        node.end_position().row as u32 + 1,
                    )),
                    def_name: Some(query.to_string()),
                    def_weight: elixir_definition_weight(node, lines),
                    source_association: None,
                    declaration: None,
                    impl_target: None,
                });
            }
        }
    }

    // Recurse into children (for nested definitions, class bodies, impl blocks, etc.)
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_for_definitions(
            child,
            query,
            path,
            lines,
            file_lines,
            mtime,
            defs,
            lang,
            depth + 1,
        );
    }
}

/// Keyword heuristic fallback for files without tree-sitter grammars.
/// Operates on pre-read buffer — no redundant file read.
fn find_defs_heuristic_buf(
    path: &Path,
    query: &str,
    content: &str,
    file_lines: u32,
    mtime: SystemTime,
) -> Vec<Match> {
    let mut defs = Vec::new();

    for (i, line) in content.lines().enumerate() {
        if line.contains(query) && is_definition_line(line) {
            defs.push(Match {
                path: path.to_path_buf(),
                line: (i + 1) as u32,
                text: line.trim_end().to_string(),
                is_definition: true,
                exact: true,
                file_lines,
                mtime,
                def_range: None,
                def_name: Some(query.to_string()),
                def_weight: 60,
                source_association: None,
                declaration: None,
                impl_target: None,
            });
        }
    }

    defs
}

/// Find all usages via ripgrep (word-boundary matching).
/// Collects per-file, locks once per file (not per line).
/// Early termination once enough usages found.
fn find_usages(
    query: &str,
    matcher: &RegexMatcher,
    scope: &Path,
    glob: Option<&str>,
    early_quit_threshold: usize,
    sources: &Arc<super::OperationSources>,
    operation_context: Option<&OperationContext>,
) -> Result<Vec<Match>, TilthError> {
    let matches: Mutex<Vec<Match>> = Mutex::new(Vec::new());
    // Relaxed: same reasoning as find_definitions — approximate early-quit, joined before read
    let found_count = AtomicUsize::new(0);
    let explicit_target = scope.is_file()
        || operation_context.is_some_and(|ctx| {
            let canon_scope = scope.canonicalize().unwrap_or_else(|_| scope.to_path_buf());
            let canon_root = ctx.root.canonicalize().unwrap_or_else(|_| ctx.root.clone());
            canon_scope != canon_root && canon_scope.starts_with(&canon_root)
        });
    let size_cap = if scope.is_file() { 2_000_000 } else { 500_000 };

    sources.for_each_file_with_state(scope, glob, || (), |_state, path| {
            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            // Early termination: enough usages found
            if found_count.load(Ordering::Relaxed) >= early_quit_threshold {
                return ignore::WalkState::Quit;
            }
            // Skip files that look minified by filename — `.min.js`, `app-min.css` —
            // unless explicitly targeted by the caller.
            if !explicit_target
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(crate::lang::detection::is_minified_by_name)
            {
                return ignore::WalkState::Continue;
            }

            // Skip oversized files
            let file_size = match std::fs::metadata(path) {
                Ok(meta) => {
                    if meta.len() > size_cap {
                        return ignore::WalkState::Continue;
                    }
                    meta.len()
                }
                Err(_) => 0,
            };

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            if sources.corpus_root().is_some() && !sources.admits_file(path) {
                return ignore::WalkState::Continue;
            }
            // Transient raw prefilter via matcher before `sources.read_text`:
            // avoids re-hashing corpus policy & retaining thousands of non-matching
            // files inside `OperationSources`.
            let Ok(probe) = std::fs::read(path) else {
                return ignore::WalkState::Continue;
            };
            if !grep_matcher::Matcher::is_match(matcher, &probe).unwrap_or(false) {
                return ignore::WalkState::Continue;
            }
            let Ok(content) = sources.read_text(path) else {
                return ignore::WalkState::Continue;
            };

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }
            // Catch unmarked minified bundles between 100KB and 500KB unless explicitly targeted.
            if !explicit_target
                && file_size >= crate::lang::detection::MINIFIED_CHECK_THRESHOLD
                && crate::lang::detection::is_minified_by_content(content.as_bytes())
            {
                return ignore::WalkState::Continue;
            }
            let (file_lines, mtime) = file_metadata(path);

            let mut file_matches = Vec::new();
            let mut searcher = Searcher::new();

            let _ = searcher.search_slice(
                matcher,
                content.as_bytes(),
                UTF8(|line_num, line| {
                    if operation_context.is_some_and(|context| context.check().is_err()) {
                        return Ok(false);
                    }
                    file_matches.push(Match {
                        path: path.to_path_buf(),
                        line: line_num as u32,
                        text: line.trim_end().to_string(),
                        is_definition: false,
                        exact: line.contains(query),
                        file_lines,
                        mtime,
                        def_range: None,
                        def_name: None,
                        def_weight: 0,
                        source_association: None,
                        declaration: None,
                        impl_target: None,
                    });
                    Ok(true)
                }),
            );

            if operation_context.is_some_and(|context| context.check().is_err()) {
                return ignore::WalkState::Quit;
            }

            if !file_matches.is_empty() {
                found_count.fetch_add(file_matches.len(), Ordering::Relaxed);
                let mut all = matches
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                all.extend(file_matches);
            }

            ignore::WalkState::Continue
    })?;
    Ok(matches
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner))
}

/// Markdown heading definition detector.
///
/// An ATX heading (`^#{1,6}\s+<text>`) in a `.md`/`.mdx`/`.rst` file is
/// treated as a soft definition of the section about <query> when <query>
/// appears in <text> as a whole identifier (flanked by non-word chars).
/// Setext headings, indented code blocks, and lines inside fenced code
/// blocks are filtered out by the tree-sitter-md parser before we see them.
///
/// Section span (`def_range`) covers the heading line through the last
/// non-blank line before the next same-or-higher-level heading, and is
/// computed from the enclosing `section` node's end position. Sub-headings
/// nest as child sections of the parent and don't terminate the parent.
///
/// Whole-identifier match (not substring-anywhere) prevents false positives
/// like query `func` matching heading `## refactoring guidelines`.
fn find_defs_markdown_buf(
    path: &Path,
    query: &str,
    content: &str,
    file_lines: u32,
    mtime: SystemTime,
) -> Vec<Match> {
    let Some(tree) = parse_markdown(content) else {
        return Vec::new();
    };
    let lines: Vec<&str> = content.lines().collect();
    let mut defs = Vec::new();
    walk_md_sections(
        tree.root_node(),
        &lines,
        query,
        path,
        file_lines,
        mtime,
        &mut defs,
    );
    defs
}

#[allow(clippy::too_many_arguments)]
fn walk_md_sections(
    node: tree_sitter::Node,
    lines: &[&str],
    query: &str,
    path: &Path,
    file_lines: u32,
    mtime: SystemTime,
    defs: &mut Vec<Match>,
) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "section" => {
                emit_md_section_match(child, lines, query, path, file_lines, mtime, defs);
                walk_md_sections(child, lines, query, path, file_lines, mtime, defs);
            }
            // The parser owns these — no headings hide inside.
            "fenced_code_block" | "indented_code_block" | "html_block" => {}
            _ => walk_md_sections(child, lines, query, path, file_lines, mtime, defs),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_md_section_match(
    section: tree_sitter::Node,
    lines: &[&str],
    query: &str,
    path: &Path,
    file_lines: u32,
    mtime: SystemTime,
    defs: &mut Vec<Match>,
) {
    let mut cursor = section.walk();
    let Some(heading) = section
        .children(&mut cursor)
        .find(|c| c.kind() == "atx_heading")
    else {
        return;
    };
    let text = heading_text(heading, lines);
    if !contains_identifier(&text, query) {
        return;
    }
    let heading_line = (heading.start_position().row + 1) as u32;
    let raw_end = md_section_end_line(section);
    let section_end = trim_trailing_blank_lines(lines, heading_line, raw_end);
    let line_text = lines
        .get(heading.start_position().row)
        .copied()
        .unwrap_or("");
    defs.push(Match {
        path: path.to_path_buf(),
        line: heading_line,
        text: line_text.trim_end().to_string(),
        is_definition: true,
        exact: true,
        file_lines,
        mtime,
        // Populating def_range lets the renderer expand to the section
        // body — the markdown analogue of a code definition's body.
        def_range: Some((heading_line, section_end)),
        def_name: Some(query.to_string()),
        // Soft definition — code definitions are 60-80, usages 0. Sits
        // between them so docs headings outrank passing mentions but
        // never outrank the real source.
        def_weight: 30,
        source_association: None,
        declaration: None,
        impl_target: None,
    });
}

/// 1-indexed inclusive last line of a tree-sitter section node.
fn md_section_end_line(section: tree_sitter::Node) -> u32 {
    let end = section.end_position();
    if end.column == 0 {
        end.row as u32
    } else {
        (end.row + 1) as u32
    }
}

fn trim_trailing_blank_lines(lines: &[&str], start: u32, end: u32) -> u32 {
    let mut e = end;
    while e > start
        && lines
            .get((e - 1) as usize)
            .is_some_and(|l| l.trim().is_empty())
    {
        e -= 1;
    }
    e
}

/// True if `query` appears in `text` as a whole identifier — flanked by
/// non-word characters (anything outside `[A-Za-z0-9_]`) or string ends.
fn contains_identifier(text: &str, query: &str) -> bool {
    if query.is_empty() {
        return false;
    }
    text.match_indices(query).any(|(abs, _)| {
        let bytes = text.as_bytes();
        let before_ok = abs == 0 || !is_word_byte(bytes[abs - 1]);
        let end_pos = abs + query.len();
        let after_ok = end_pos == bytes.len() || !is_word_byte(bytes[end_pos]);
        before_ok && after_ok
    })
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Keyword heuristic fallback — only used when tree-sitter grammar unavailable.
fn is_definition_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.starts_with("fn ")
        || trimmed.starts_with("pub fn ")
        || trimmed.starts_with("pub(crate) fn ")
        || trimmed.starts_with("async fn ")
        || trimmed.starts_with("pub async fn ")
        || trimmed.starts_with("function ")
        || trimmed.starts_with("export function ")
        || trimmed.starts_with("export default function ")
        || trimmed.starts_with("export async function ")
        || trimmed.starts_with("async function ")
        || trimmed.starts_with("const ")
        || trimmed.starts_with("export const ")
        || trimmed.starts_with("let ")
        || trimmed.starts_with("export let ")
        || trimmed.starts_with("var ")
        || trimmed.starts_with("export var ")
        || trimmed.starts_with("class ")
        || trimmed.starts_with("export class ")
        || trimmed.starts_with("interface ")
        || trimmed.starts_with("export interface ")
        || trimmed.starts_with("type ")
        || trimmed.starts_with("export type ")
        || trimmed.starts_with("struct ")
        || trimmed.starts_with("pub struct ")
        || trimmed.starts_with("enum ")
        || trimmed.starts_with("pub enum ")
        || trimmed.starts_with("trait ")
        || trimmed.starts_with("pub trait ")
        || trimmed.starts_with("impl ")
        || trimmed.starts_with("def ")
        || trimmed.starts_with("async def ")
        || trimmed.starts_with("func ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::SystemTime;

    #[test]
    fn rust_definitions_detected() {
        let code = r#"pub fn hello(name: &str) -> String {
    format!("Hello, {}", name)
}

pub struct Foo {
    bar: i32,
}

pub(crate) fn dispatch_tool(tool: &str) -> Result<String, String> {
    match tool {
        "read" => Ok("read".to_string()),
        _ => Err("unknown".to_string()),
    }
}
"#;
        let ts_lang = crate::lang::outline::outline_language(crate::types::Lang::Rust).unwrap();

        let defs = find_defs_treesitter(
            std::path::Path::new("test.rs"),
            "hello",
            &ts_lang,
            Some(crate::types::Lang::Rust),
            code,
            15,
            SystemTime::now(),
        );
        assert!(!defs.is_empty(), "should find 'hello' definition");
        assert!(defs[0].is_definition);
        assert!(defs[0].def_range.is_some());

        let defs = find_defs_treesitter(
            std::path::Path::new("test.rs"),
            "Foo",
            &ts_lang,
            Some(crate::types::Lang::Rust),
            code,
            15,
            SystemTime::now(),
        );
        assert!(!defs.is_empty(), "should find 'Foo' definition");

        let defs = find_defs_treesitter(
            std::path::Path::new("test.rs"),
            "dispatch_tool",
            &ts_lang,
            Some(crate::types::Lang::Rust),
            code,
            15,
            SystemTime::now(),
        );
        assert!(!defs.is_empty(), "should find 'dispatch_tool' definition");
    }

    #[test]
    fn c_pointer_return_function_detected_as_definition() {
        // End-to-end through the exact-symbol path: the C declarator spine
        // must resolve to the identifier, or the definition is invisible
        // (previously 0 definitions for present C functions).
        let code = "void *ts_malloc_default(size_t size) {\n    return 0;\n}\n";
        let ts_lang = crate::lang::outline::outline_language(crate::types::Lang::C).unwrap();

        let defs = find_defs_treesitter(
            std::path::Path::new("alloc.c"),
            "ts_malloc_default",
            &ts_lang,
            Some(crate::types::Lang::C),
            code,
            15,
            SystemTime::now(),
        );
        assert!(!defs.is_empty(), "should find 'ts_malloc_default' definition");
        assert!(defs[0].is_definition);
    }

    #[test]
    fn typescript_export_const_detected_as_definition() {
        let code = r#"export const UNTAGGED_REQUESTS_SQL = `SELECT foo FROM bar`;

export const anotherConst = 42;

const unexported = "hello";
"#;
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;

        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "UNTAGGED_REQUESTS_SQL",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert!(
            !defs.is_empty(),
            "should find 'UNTAGGED_REQUESTS_SQL' definition"
        );
        assert!(defs[0].is_definition);
        assert!(defs[0].def_range.is_some());

        // Non-exported const also detected
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "unexported",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert!(!defs.is_empty(), "should find 'unexported' definition");
        assert!(defs[0].is_definition);
    }

    #[test]
    fn exported_typescript_function_counts_one_definition() {
        // An `export function` is one implementation: the parser sees an
        // export_statement wrapper AND a nested function_declaration. Both
        // currently emit a definition Match, so a single exported function
        // double-counts. One implementation must resolve to one definition
        // identity, and the surviving identity must be the declaration
        // (weight 100), not the wrapper (weight 30).
        let code = "export function loadManifest(raw: string) {\n  return raw;\n}\n";
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "loadManifest",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        let rows: Vec<_> = defs
            .iter()
            .map(|d| (d.line, d.def_range, d.def_weight))
            .collect();
        assert_eq!(
            defs.len(),
            1,
            "export wrapper + nested declaration must collapse to one definition: {rows:?}"
        );
        assert_eq!(defs[0].def_weight, 100);
    }

    #[test]
    fn exported_typescript_const_counts_one_definition() {
        let code = "export const UNTAGGED_REQUESTS_SQL = `SELECT foo`;\n";
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "UNTAGGED_REQUESTS_SQL",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert_eq!(defs.len(), 1, "export const must count one definition");
    }

    #[test]
    fn same_named_implementations_stay_distinct_and_ambiguous() {
        // Two real `function foo` declarations in one file are two owners:
        // the wrapper collapse only applies to a wrapper's own nested
        // declaration, never to sibling declarations.
        let code = "function foo() { return 1; }\nfunction foo() { return 2; }\n";
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "foo",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert_eq!(
            defs.len(),
            2,
            "two same-named implementations stay distinct"
        );
        let ranges: Vec<_> = defs.iter().map(|d| d.def_range).collect();
        let distinct: std::collections::HashSet<_> = ranges.iter().collect();
        assert_eq!(
            ranges.len(),
            distinct.len(),
            "distinct ranges never collapse"
        );
    }

    #[test]
    fn interface_and_implementation_stay_distinct() {
        let code = "interface loadManifest { (raw: string): string }\nfunction loadManifest(raw: string) { return raw; }\n";
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "loadManifest",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert_eq!(
            defs.len(),
            2,
            "interface declaration and function implementation are distinct owners"
        );
    }
    #[test]
    fn wrapper_without_collected_declaration_survives_dedup() {
        // Identity-based collapse proof at the dedup level: a wrapper row
        // (weight 30) survives unless a same-name higher-weight row with a
        // range inside the wrapper's range was actually collected. The
        // single-line `export function foo() {}` shape has identical wrapper
        // and declaration ranges, so containment is inclusive.
        let now = SystemTime::now();
        let wrapper = Match {
            path: std::path::PathBuf::from("test.ts"),
            line: 1,
            text: "export function foo() {}".to_string(),
            is_definition: true,
            exact: true,
            file_lines: 1,
            mtime: now,
            def_range: Some((1, 1)),
            def_name: Some("foo".to_string()),
            def_weight: 30,
            source_association: None,
            declaration: None,
            impl_target: None,
        };
        // Wrapper alone: no contained same-name declaration row exists (the
        // parse may not have reached it) — it must survive, not vanish.
        let mut alone = vec![wrapper.clone()];
        dedup_export_wrappers(&mut alone);
        assert_eq!(
            alone.len(),
            1,
            "wrapper without a collected declaration survives"
        );
        // Wrapper + its collected nested declaration: the declaration row
        // (weight 100) is the implementation owner; the wrapper collapses.
        let mut pair = vec![
            wrapper.clone(),
            Match {
                path: std::path::PathBuf::from("test.ts"),
                line: 1,
                text: "export function foo() {}".to_string(),
                is_definition: true,
                exact: true,
                file_lines: 1,
                mtime: now,
                def_range: Some((1, 1)),
                def_name: Some("foo".to_string()),
                def_weight: 100,
                source_association: None,
                declaration: None,
                impl_target: None,
            },
        ];
        dedup_export_wrappers(&mut pair);
        assert_eq!(
            pair.len(),
            1,
            "wrapper collapses into its collected declaration"
        );
        assert_eq!(
            pair[0].def_weight, 100,
            "the declaration row is the survivor"
        );
        // Sibling same-named declaration (disjoint range) is a real second
        // owner and never collapses with the wrapper.
        let mut siblings = vec![
            wrapper,
            Match {
                path: std::path::PathBuf::from("test.ts"),
                line: 3,
                text: "function foo() { return 2; }".to_string(),
                is_definition: true,
                exact: true,
                file_lines: 3,
                mtime: now,
                def_range: Some((3, 3)),
                def_name: Some("foo".to_string()),
                def_weight: 100,
                source_association: None,
                declaration: None,
                impl_target: None,
            },
        ];
        dedup_export_wrappers(&mut siblings);
        assert_eq!(
            siblings.len(),
            2,
            "disjoint same-name declarations stay distinct"
        );
    }

    #[test]
    fn reexport_clause_creates_no_phantom_definition_or_loss() {
        // `export { foo }` has no extractable declaration name: it must not
        // produce a phantom definition row, and it must not swallow the real
        // same-name declaration elsewhere in the file.
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let code = "export { foo } from './other';\nfunction foo() { return 1; }\n";
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "foo",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        assert_eq!(defs.len(), 1, "only the real declaration row survives");
        assert_eq!(defs[0].def_weight, 100);

        let bare = "export { foo };\n";
        let bare_defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "foo",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            bare,
            bare.lines().count() as u32,
            SystemTime::now(),
        );
        assert!(
            bare_defs.is_empty(),
            "a bare re-export clause is not an implementation owner"
        );
    }

    #[test]
    fn overload_signature_ranges_never_collapse() {
        // Overload signatures and the implementation body are sibling
        // declarations at distinct ranges. Whatever the parser classifies as
        // definitions must keep one row per distinct range — the wrapper
        // collapse must never merge sibling ranges.
        let code = "function foo(a: string): void;\nfunction foo(a: number): void;\nfunction foo(a: any) { return a; }\n";
        let ts_lang =
            crate::lang::outline::outline_language(crate::types::Lang::TypeScript).unwrap();
        let lines = code.lines().count() as u32;
        let defs = find_defs_treesitter(
            std::path::Path::new("test.ts"),
            "foo",
            &ts_lang,
            Some(crate::types::Lang::TypeScript),
            code,
            lines,
            SystemTime::now(),
        );
        let ranges: Vec<_> = defs.iter().map(|d| d.def_range).collect();
        let distinct: std::collections::HashSet<_> = ranges.iter().collect();
        assert_eq!(
            ranges.len(),
            distinct.len(),
            "overload declaration ranges must not collapse: {ranges:?}"
        );
    }

    #[test]
    fn single_definition_owner_resolves_one_exported_typescript_function() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(
            src.join("manifest.ts"),
            "export function loadManifest(raw: string) {\n  return raw;\n}\n",
        )
        .unwrap();
        let owner = single_definition_owner("loadManifest", dir.path()).unwrap();
        let (path, name) = owner.expect("one exported function owns the name");
        assert_eq!(name, "loadManifest");
        assert!(path.ends_with("src/manifest.ts"));
    }

    #[test]
    fn single_definition_owner_stays_ambiguous_for_two_implementations() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(
            src.join("a.ts"),
            "export function loadManifest(raw: string) { return raw; }\n",
        )
        .unwrap();
        std::fs::write(
            src.join("b.ts"),
            "export function loadManifest(raw: string) { return raw; }\n",
        )
        .unwrap();
        assert!(
            single_definition_owner("loadManifest", dir.path())
                .unwrap()
                .is_none(),
            "two real same-named implementations must stay ambiguous"
        );
    }

    /// Helper: search for an Elixir definition by name in a code snippet.
    fn elixir_find(code: &str, name: &str) -> Vec<Match> {
        let ts_lang = crate::lang::outline::outline_language(crate::types::Lang::Elixir).unwrap();
        let lines = code.lines().count() as u32;
        find_defs_treesitter(
            std::path::Path::new("test.ex"),
            name,
            &ts_lang,
            Some(crate::types::Lang::Elixir),
            code,
            lines,
            SystemTime::now(),
        )
    }

    #[test]
    fn elixir_definitions_detected() {
        let code = r#"defmodule MyApp.Greeter do
  @type t :: %{name: String.t()}

  def hello(name) do
    "Hello, #{name}!"
  end

  defp private_helper(x), do: x + 1

  defmacro my_macro(expr) do
    quote do: unquote(expr)
  end
end
"#;
        // Dotted module name
        let defs = elixir_find(code, "MyApp.Greeter");
        assert!(!defs.is_empty(), "should find 'MyApp.Greeter' module def");
        assert!(defs[0].is_definition);

        // Public function (block form with parens)
        assert!(
            !elixir_find(code, "hello").is_empty(),
            "should find 'hello'"
        );

        // Private function (keyword form: `, do:`)
        assert!(
            !elixir_find(code, "private_helper").is_empty(),
            "should find 'private_helper'"
        );

        // Macro
        assert!(
            !elixir_find(code, "my_macro").is_empty(),
            "should find 'my_macro'"
        );
    }

    #[test]
    fn elixir_guard_clause_definitions() {
        let code = r"defmodule Guards do
  def safe_div(a, b) when b != 0 do
    a / b
  end

  defp checked(x) when is_integer(x), do: x

  defguard is_positive(x) when x > 0
end
";
        // Guard clause with `when` — block form
        assert!(
            !elixir_find(code, "safe_div").is_empty(),
            "should find 'safe_div' with guard clause"
        );

        // Guard clause with `when` — keyword form
        assert!(
            !elixir_find(code, "checked").is_empty(),
            "should find 'checked' with guard clause"
        );

        // defguard
        assert!(
            !elixir_find(code, "is_positive").is_empty(),
            "should find 'is_positive' defguard"
        );
    }

    #[test]
    fn elixir_multi_clause_and_no_arg() {
        let code = r#"defmodule Dispatch do
  def handle(:ok), do: :success
  def handle(:error), do: :failure

  def version, do: "1.0"
end
"#;
        // Multi-clause: both clauses should be found
        let defs = elixir_find(code, "handle");
        assert!(
            defs.len() >= 2,
            "should find both 'handle' clauses, got {}: {defs:?}",
            defs.len()
        );

        // No-arg function (bare identifier, no parens)
        assert!(
            !elixir_find(code, "version").is_empty(),
            "should find no-arg 'version'"
        );
    }

    #[test]
    fn elixir_protocol_impl_exception() {
        let code = r"defprotocol Printable do
  @callback format(t) :: String.t()
  def to_string(data)
end

defimpl Printable, for: User do
  def to_string(user), do: user.name
end

defmodule MyError do
  defexception [:message, :code]
end
";
        // Protocol + defimpl: both indexed under the protocol name "Printable"
        let defs = elixir_find(code, "Printable");
        assert!(
            defs.len() >= 2,
            "should find both defprotocol and defimpl for 'Printable', got {}",
            defs.len()
        );

        // defexception
        assert!(
            !elixir_find(code, "defexception").is_empty(),
            "should find 'defexception'"
        );

        // Module containing exception
        assert!(
            !elixir_find(code, "MyError").is_empty(),
            "should find 'MyError' module"
        );
    }

    #[test]
    fn elixir_delegate_and_nested_modules() {
        let code = r"defmodule Outer do
  defdelegate count(list), to: Enum

  defmodule Inner do
    def nested_func, do: :ok
  end
end
";
        // defdelegate
        assert!(
            !elixir_find(code, "count").is_empty(),
            "should find 'count' defdelegate"
        );

        // Nested module
        assert!(
            !elixir_find(code, "Inner").is_empty(),
            "should find nested 'Inner' module"
        );
    }

    fn md_find(content: &str, query: &str) -> Vec<Match> {
        let lines = content.lines().count() as u32;
        find_defs_markdown_buf(
            std::path::Path::new("test.md"),
            query,
            content,
            lines,
            SystemTime::now(),
        )
    }

    #[test]
    fn markdown_heading_named_for_query_matches() {
        let content = "# Intro\n\n## parseCitations\n\nProse.\n";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 3);
        assert!(defs[0].is_definition);
        assert_eq!(defs[0].def_weight, 30);
    }

    #[test]
    fn markdown_heading_levels_one_through_six() {
        for level in 1..=6 {
            let hashes = "#".repeat(level);
            let content = format!("{hashes} parseCitations\n");
            assert_eq!(md_find(&content, "parseCitations").len(), 1, "h{level}");
        }
        // h7 is not a heading
        assert!(md_find("####### parseCitations\n", "parseCitations").is_empty());
    }

    #[test]
    fn markdown_heading_without_query_does_not_match() {
        let content = "## Other section\n\n## Another heading\n";
        assert!(md_find(content, "parseCitations").is_empty());
    }

    #[test]
    fn markdown_substring_inside_word_does_not_match() {
        // query "func" must not match "function" — that's the maintainer's
        // word-boundary concern. Same for "factor" inside "refactoring".
        assert!(md_find("## function pointers\n", "func").is_empty());
        assert!(md_find("## refactoring guidelines\n", "factor").is_empty());
        assert!(md_find("## getCitationsBatch\n", "Citations").is_empty());
    }

    #[test]
    fn markdown_whole_word_in_phrase_matches() {
        // Whole-word match anywhere in the heading text is a definition —
        // a heading like `## How parseCitations works` IS naming the symbol.
        let defs = md_find("## How parseCitations works\n", "parseCitations");
        assert_eq!(defs.len(), 1);
    }

    #[test]
    fn markdown_query_with_hyphen_matches() {
        // Tracking-doc identifiers like `GUM-1732` must match. The hyphen
        // is part of the query; word-boundary check applies only at the ends.
        let defs = md_find("## GUM-1732: Cost attribution\n", "GUM-1732");
        assert_eq!(defs.len(), 1);
    }

    #[test]
    fn markdown_code_block_lines_do_not_match() {
        // Fenced code block — line is not an ATX heading, even though
        // the text contains `function parseCitations`.
        let content = "## Real heading\n\n```ts\nfunction parseCitations() {}\n```\n";
        let defs = md_find(content, "parseCitations");
        assert!(defs.is_empty(), "fenced-code mention is not a definition");

        // Indented code block (4+ space indent) — a `## ...` line indented
        // 4 spaces is a code block per CommonMark, not a heading.
        let content = "Intro.\n\n    ## parseCitations\n";
        assert!(
            md_find(content, "parseCitations").is_empty(),
            "4-space-indented `## foo` is a code block, not a heading"
        );
    }

    #[test]
    fn markdown_heading_with_up_to_three_space_indent_matches() {
        // 0-3 space indents are valid ATX headings per CommonMark.
        for indent in 0..=3 {
            let content = format!("{}## parseCitations\n", " ".repeat(indent));
            assert_eq!(
                md_find(&content, "parseCitations").len(),
                1,
                "indent {indent} should be a heading"
            );
        }
    }

    #[test]
    fn markdown_heading_with_trailing_hashes_matches() {
        // ATX allows optional trailing `#`s — strip them before matching.
        assert_eq!(md_find("## parseCitations ##\n", "parseCitations").len(), 1);
        assert_eq!(
            md_find("### parseCitations ###\n", "parseCitations").len(),
            1
        );
    }

    #[test]
    fn markdown_hashes_without_space_are_not_headings() {
        // `##foo` (no space after `#`s) is not a heading.
        assert!(md_find("##parseCitations\n", "parseCitations").is_empty());
    }

    #[test]
    fn markdown_section_span_runs_to_next_same_level_heading() {
        // `## parseCitations` body ends at the next `## ...` (same level).
        // The blank line on line 4 (between body and next heading) is
        // trimmed, so the span ends at line 3.
        let content = "\
## parseCitations

Body line.

## Other section

Unrelated.
";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 1);
        assert_eq!(defs[0].def_range, Some((1, 3)));
    }

    #[test]
    fn markdown_section_span_runs_to_higher_level_heading() {
        // A `## ...` ends a sub-section under `### parseCitations` because
        // the outer heading is higher level (smaller hash count). The blank
        // line preceding `## Outer two` is trimmed.
        let content = "\
## Outer

### parseCitations

Body.

## Outer two
";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 3);
        assert_eq!(defs[0].def_range, Some((3, 5)));
    }

    #[test]
    fn markdown_section_span_skips_deeper_subheadings() {
        // A `### ...` does NOT end the enclosing `## parseCitations`
        // section — only same-or-higher-level headings do.
        let content = "\
## parseCitations

Lead-in.

### Detail

Subprose.

## Next
";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 1);
        assert_eq!(defs[0].def_range, Some((1, 7)));
    }

    #[test]
    fn markdown_section_span_runs_to_eof_when_no_following_heading() {
        let content = "\
## parseCitations

Body to end.
";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 1);
        // Three content lines; trailing newline does not produce a 4th.
        assert_eq!(defs[0].def_range, Some((1, 3)));
    }

    #[test]
    fn markdown_section_span_handles_heading_with_no_body() {
        // Adjacent headings: span is just the heading line itself.
        let content = "\
## parseCitations
## Other
";
        let defs = md_find(content, "parseCitations");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 1);
        assert_eq!(defs[0].def_range, Some((1, 1)));
    }

    #[test]
    fn stratify_for_display_keeps_code_defs_above_doc_defs() {
        // When the cap drops matches, real code defs must keep their slots
        // and doc-heading defs slide below them. Rank order within each
        // stratum is preserved by the stable sort.
        let mk = |line: u32, weight: u16, is_definition: bool| Match {
            path: PathBuf::from("test.rs"),
            line,
            text: String::new(),
            is_definition,
            exact: false,
            file_lines: 100,
            mtime: SystemTime::now(),
            def_range: None,
            def_name: None,
            def_weight: weight,
            source_association: None,
            declaration: None,
            impl_target: None,
        };

        // Pre-cap order (after rank::sort): doc def, code def, doc def, code def, usage.
        let mut matches = vec![
            mk(1, 30, true), // doc def — high relevance
            mk(2, 70, true), // code def
            mk(3, 30, true), // doc def
            mk(4, 70, true), // code def
            mk(5, 0, false), // usage
        ];
        matches.sort_by_key(stratum_for_display);

        // Code defs first (stable order: line 2 before line 4),
        // then doc defs (line 1 before line 3), then the usage.
        let lines: Vec<u32> = matches.iter().map(|m| m.line).collect();
        assert_eq!(lines, vec![2, 4, 1, 3, 5]);

        // Truncate-to-2 should keep both code defs, drop both doc defs.
        matches.truncate(2);
        assert!(
            matches.iter().all(|m| m.def_weight >= 60),
            "displayed slice after cap must be all code defs, got {:?}",
            matches.iter().map(|m| m.def_weight).collect::<Vec<_>>()
        );
    }

    #[test]
    fn full_flag_raises_match_cap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let scope = dir.path();

        // Create 15 Rust files each defining WidelyUsedThing.
        for i in 0..15 {
            let path = scope.join(format!("file_{i:02}.rs"));
            std::fs::write(&path, "pub fn WidelyUsedThing() {}\n").expect("write");
        }

        let result_default =
            search("WidelyUsedThing", scope, None, None, false).expect("search default");
        let result_full = search("WidelyUsedThing", scope, None, None, true).expect("search full");

        // Default cap is 10 — should not exceed it.
        assert!(
            result_default.matches.len() <= 10,
            "default: expected ≤10 matches, got {}",
            result_default.matches.len()
        );
        // Full cap is 100 — all 15 definitions should be visible.
        assert!(
            result_full.matches.len() > 10,
            "full: expected >10 matches, got {}",
            result_full.matches.len()
        );
        // total_found is measured pre-truncation and should be equal.
        assert_eq!(
            result_default.total_found, result_full.total_found,
            "total_found must be the same regardless of full flag"
        );
    }
}
