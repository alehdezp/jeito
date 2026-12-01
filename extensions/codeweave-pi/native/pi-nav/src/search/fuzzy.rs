//! Deterministic behavior discovery over shared source facts (TS/JS) and legacy outlines.
//!
//! Names, declarations, syntax-bounded source and project Markdown participate
//! in the existing BM25F retrieval before rich-card selection. Enclosed source
//! can include nested scopes; it is not proof of semantic operation ownership.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use crate::dispatch::OperationContext;
use crate::types::{FacetTotals, FileType, Match, OutlineEntry, OutlineKind, SearchResult};

use super::OperationSources;

const MAX_CANDIDATES: usize = 20_000;
/// D2: Hard cooperative wall-time cap for live unindexed fuzzy/ranked scans so
/// broad queries on large repos return bounded top candidates with complete=false
/// instead of stalling at 99% CPU.
const LIVE_FUZZY_DEADLINE: Duration = Duration::from_millis(2_500);
// Presentation only: the complete bounded collection remains available to selection.
pub(crate) const COMPACT_CANDIDATE_LIMIT: usize = 100;
/// Number of definition seeds that receive rich source and connected context.
pub(crate) const RICH_TARGET_LIMIT: usize = 5;
pub(crate) const LEXICAL_RICH_SLOT_NOTICE: &str = "Best real lexical candidate keeps the fifth rich slot after reciprocal-rank fusion; the former fifth fused candidate (not necessarily semantic) remains retained for continuation";
const K1: f64 = 1.2;
/// Robertson per-field BM25F parameters: `(weight, length_norm_b)`.
/// Fields: [0]=qualified_name, [1]=signature, [2]=doc, [3]=path, [4]=body.
const BM25F_FIELD_PARAMS: [(f64, f64); 5] = [
    (4.0, 0.30),  // name
    (2.0, 0.40),  // signature
    (1.5, 0.50),  // doc
    (0.75, 0.25), // path
    (1.0, 0.25),  // body (gentler length norm so core handlers aren't crushed by 15-line helpers)
];
const WAND_BLOCK_SIZE: usize = 128;
const WAND_TOP_K: usize = 256;
const PROXIMITY_TOP_N: usize = 100;
#[derive(Debug, Clone)]
pub(crate) struct FuzzySearch {
    pub(crate) result: SearchResult,
    pub(crate) focus: Option<serde_json::Value>,
    pub(crate) normalized_terms: Vec<String>,
    pub(crate) term_counts: Vec<(String, usize)>,
    pub(crate) nearest_fallback: bool,
    pub(crate) term_fallbacks: Vec<(String, String)>,
    pub(crate) complete: bool,
    /// Pre-fallback lexical ranks, aligned with definition matches until fusion.
    pub(crate) lexical_ranks: Vec<Option<usize>>,
    pub(crate) diagnostics: Vec<String>,
}

#[derive(Debug)]
struct Candidate {
    path: PathBuf,
    // Retrieval evidence is project-relative; host directory names cannot supply query terms.
    path_terms: Vec<String>,
    line: u32,
    end: u32,
    name: String,
    qualified_name: String,
    source_line: String,
    signature: String,
    doc: String,
    body: String,
    file_lines: u32,
    mtime: SystemTime,
    kind: Option<OutlineKind>,
    score: f64,
    fallback_terms: HashSet<String>,
    lexical_rank: Option<usize>,
    source_association: Option<crate::types::SourceAssociation>,
    declaration: Option<super::declarations::Declaration>,
    is_generated_file: bool,
}

impl Candidate {
    fn field_tokens(&self) -> [Vec<String>; 5] {
        [
            tokenize(&self.qualified_name),
            tokenize(&self.signature),
            tokenize(&self.doc),
            self.path_terms.clone(),
            tokenize(&self.body),
        ]
    }

    fn contains_term(&self, term: &str) -> bool {
        if self.fallback_terms.contains(term) {
            return true;
        }
        let term_stem = stem_token(term);
        self.field_tokens()
            .iter()
            .flatten()
            .any(|token| {
                token == term
                    || (term_stem.len() >= 4 && token.len() >= 4 && stem_token(token) == term_stem)
            })
    }
}

pub(crate) fn normalize_terms(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut terms: Vec<_> = tokenize(query)
        .into_iter()
        .filter(|token| seen.insert(token.clone()))
        .collect();
    // Bare identifiers and explicit pipe terms are vocabulary, even when named `find` or `show`.
    // Never turn a nonempty query into an error by deleting every word.
    if query.split_whitespace().count() > 1 && !query.contains('|') {
        let content: Vec<_> = terms
            .iter()
            .filter(|term| !is_scaffolding(term))
            .cloned()
            .collect();
        if !content.is_empty() {
            terms = content;
        }
    }
    terms
}

fn is_scaffolding(token: &str) -> bool {
    matches!(
        token,
        "a" | "an"
            | "the"
            | "and"
            | "or"
            | "where"
            | "when"
            | "what"
            | "which"
            | "why"
            | "is"
            | "are"
            | "was"
            | "were"
            | "be"
            | "been"
            | "being"
            | "do"
            | "does"
            | "did"
            | "how"
            | "find"
            | "show"
            | "handled"
            | "handling"
            | "of"
            | "to"
            | "in"
            | "for"
            | "with"
            | "by"
            | "from"
            | "that"
            | "this"
            | "these"
            | "those"
            | "during"
            | "into"
            | "onto"
            | "about"
            | "as"
            | "at"
            | "on"
            | "it"
            | "its"
            | "can"
            | "could"
            | "would"
            | "should"
            | "will"
            | "may"
            | "might"
            | "has"
            | "have"
            | "had"
            | "if"
            | "then"
            | "than"
            | "also"
            | "work"
            | "works"
            | "working"
    )
}

/// Ubiquitous programming/path stopwords downweighted (0.20x vs 1.0x for domain nouns)
/// on multi-word (`>=4` token) behavior queries so high-IDF domain nouns (e.g. `hook`,
/// `rerank`, `elide`) dominate over generic words like `internal`, `error`, `tool`, `call`.
fn is_generic_code_term(token: &str) -> bool {
    matches!(
        token,
        "internal"
            | "error"
            | "errors"
            | "err"
            | "data"
            | "value"
            | "values"
            | "result"
            | "results"
            | "context"
            | "config"
            | "new"
            | "get"
            | "set"
            | "run"
            | "handle"
            | "check"
            | "file"
            | "files"
            | "type"
            | "state"
            | "mode"
            | "info"
            | "item"
            | "list"
            | "code"
            | "src"
            | "pkg"
            | "lib"
            | "cmd"
            | "util"
            | "utils"
            | "common"
            | "helper"
            | "helpers"
            | "default"
            | "return"
            | "input"
            | "output"
            | "status"
            | "message"
            | "response"
            | "request"
    )
}

fn query_term_weights(terms: &[String]) -> Vec<f64> {
    if terms.len() < 4 || terms.iter().all(|t| is_generic_code_term(t)) {
        return vec![1.0; terms.len()];
    }
    terms
        .iter()
        .map(|t| if is_generic_code_term(t) { 0.20 } else { 1.0 })
        .collect()
}

fn token_matches_term(tok: &str, term: &str, term_stem: &str) -> bool {
    tok == term || (term_stem.len() >= 4 && tok.len() >= 4 && stem_token(tok) == term_stem)
}

/// Compute project-relative package/directory and file-stem ownership bonus for a candidate.
/// Strictly bounded (`<= 4.0`) so Block-Max WAND upper bounds remain sound.
fn package_ownership_bonus(
    path: &Path,
    path_terms: &[String],
    terms: &[String],
    term_stems: &[String],
    term_weights: &[f64],
) -> f64 {
    if terms.len() < 2 || path_terms.is_empty() {
        return 0.0;
    }
    let file_name_tokens = tokenize(&path.file_name().unwrap_or_default().to_string_lossy());
    let dir_tokens: &[String] = if !file_name_tokens.is_empty()
        && path_terms.len() > file_name_tokens.len()
        && path_terms[path_terms.len() - file_name_tokens.len()..] == file_name_tokens[..]
    {
        &path_terms[..path_terms.len() - file_name_tokens.len()]
    } else {
        &[]
    };
    let raw_imm_parent = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|os| tokenize(&os.to_string_lossy()))
        .unwrap_or_default();
    let (anc_tokens, imm_tokens): (&[String], &[String]) = if !raw_imm_parent.is_empty()
        && dir_tokens.len() >= raw_imm_parent.len()
        && dir_tokens[dir_tokens.len() - raw_imm_parent.len()..] == raw_imm_parent[..]
    {
        (
            &dir_tokens[..dir_tokens.len() - raw_imm_parent.len()],
            &dir_tokens[dir_tokens.len() - raw_imm_parent.len()..],
        )
    } else {
        (dir_tokens, &[])
    };
    let stem_tokens = tokenize(&path.file_stem().unwrap_or_default().to_string_lossy());

    let mut bonus = 0.0f64;
    for ((term, term_stem), &weight) in terms.iter().zip(term_stems.iter()).zip(term_weights.iter()) {
        if weight < 0.99 || is_generic_code_term(term) {
            continue;
        }
        let in_imm = imm_tokens
            .iter()
            .any(|tok| !is_generic_code_term(tok) && token_matches_term(tok, term, term_stem));
        if in_imm {
            bonus += 3.0;
            continue;
        }
        let in_stem = stem_tokens
            .iter()
            .any(|tok| !is_generic_code_term(tok) && token_matches_term(tok, term, term_stem));
        if in_stem {
            bonus += 1.4;
            continue;
        }
        let in_anc = anc_tokens
            .iter()
            .any(|tok| !is_generic_code_term(tok) && token_matches_term(tok, term, term_stem));
        if in_anc {
            bonus += 0.6;
        }
    }
    bonus.min(4.0)
}

/// Lightweight, language-general English/code morphological stemmer (min stem >= 4 chars).
pub(crate) fn stem_token(raw: &str) -> String {
    let s = raw.to_ascii_lowercase();
    if s.len() < 4 || !s.is_ascii() || !s.as_bytes().iter().all(u8::is_ascii_alphabetic) {
        return s;
    }
    let mut w = s;
    const LONG_SUFFIXES: &[(&str, &str)] = &[
        ("izations", ""),
        ("isations", ""),
        ("ization", ""),
        ("isation", ""),
        ("ication", ""),
        ("icated", ""),
        ("icator", ""),
        ("icates", ""),
        ("icate", ""),
        ("ational", ""),
        ("tional", ""),
        ("ations", ""),
        ("ation", ""),
        ("ators", ""),
        ("ator", ""),
        ("ments", ""),
        ("ment", ""),
        ("ities", ""),
        ("ness", ""),
        ("ings", ""),
        ("ized", ""),
        ("izes", ""),
        ("izing", ""),
        ("izers", ""),
        ("izer", ""),
        ("ised", ""),
        ("ises", ""),
        ("ising", ""),
        ("able", ""),
        ("ible", ""),
        ("ated", ""),
        ("ates", ""),
        ("ating", ""),
        ("ties", ""),
        ("ity", ""),
        ("ize", ""),
        ("ise", ""),
        ("ate", ""),
        ("ers", ""),
        ("ing", ""),
        ("ied", "y"),
        ("ies", "y"),
    ];
    let mut stripped = false;
    for &(suf, repl) in LONG_SUFFIXES {
        if let Some(base) = w.strip_suffix(suf) {
            if base.len() + repl.len() >= 4 {
                w = format!("{base}{repl}");
                stripped = true;
                break;
            }
        }
    }
    if !stripped {
        if let Some(base) = w.strip_suffix("sions").or_else(|| w.strip_suffix("sion")) {
            if base.len() >= 4 && (base.ends_with('u') || base.ends_with('i')) {
                w = format!("{base}d");
                stripped = true;
            }
        }
    }
    if !stripped {
        if let Some(base) = w.strip_suffix("ty") {
            if base.len() >= 4 {
                w = base.to_string();
                stripped = true;
            }
        }
    }
    if !stripped {
        if let Some(base) = w.strip_suffix("ed") {
            if base.len() >= 4 {
                w = base.to_string();
            }
        } else if let Some(base) = w.strip_suffix("er") {
            if base.len() >= 4 {
                w = base.to_string();
            }
        } else if let Some(base) = w.strip_suffix("es") {
            if base.len() >= 4
                && (base.ends_with("sh")
                    || base.ends_with("ch")
                    || base.ends_with('x')
                    || base.ends_with('z')
                    || base.ends_with('s'))
            {
                w = base.to_string();
            } else if w.len() > 4 {
                w.pop();
            }
        } else if w.ends_with('s') && !w.ends_with("ss") && w.len() > 4 {
            w.pop();
        } else if let Some(base) = w.strip_suffix("ic") {
            if base.len() >= 5 {
                w = base.to_string();
            }
        }
    }
    if w.len() >= 5 {
        let b = w.as_bytes();
        let last = b[b.len() - 1];
        if last == b[b.len() - 2]
            && matches!(last, b'b' | b'd' | b'f' | b'g' | b'm' | b'n' | b'p' | b'r' | b't')
        {
            w.pop();
        }
    }
    if w.len() >= 5 && w.ends_with('e') && !w.ends_with("ee") && !w.ends_with("ie") {
        w.pop();
    }
    w
}

fn is_generated_header(content: &str) -> bool {
    let head = content.get(..content.len().min(512)).unwrap_or(content);
    (head.contains("Code generated") && head.contains("DO NOT EDIT"))
        || head.contains("@generated")
        || head.contains("DO NOT EDIT.")
}

fn is_generated_or_mock_path(path_lower: &str, file_name: &str) -> bool {
    file_name.ends_with(".pb.go")
        || file_name.ends_with("_grpc.pb.go")
        || file_name.ends_with(".pb.ts")
        || file_name.ends_with(".pb.js")
        || file_name.ends_with(".pb.rs")
        || file_name.ends_with("_pb2.py")
        || file_name.contains(".gen.")
        || file_name.contains(".generated.")
        || file_name.starts_with("mock_")
        || file_name.contains("_mock.")
        || file_name.contains(".mock.")
        || path_lower.starts_with("mocks/")
        || path_lower.contains("/mocks/")
        || path_lower.starts_with("generated/")
        || path_lower.contains("/generated/")
}

fn is_changelog_path(file_name: &str) -> bool {
    file_name.starts_with("changelog") || file_name == "history.md"
}

fn is_meta_doc_path(path_lower: &str, file_name: &str) -> bool {
    matches!(
        file_name,
        "contributing.md" | "code_of_conduct.md" | "security.md"
    ) || (!path_lower.contains('/') && file_name.ends_with("_memo.md"))
}

fn is_test_fixture_example_path(path_lower: &str, file_name: &str) -> bool {
    file_name.contains("_test.")
        || file_name.contains(".test.")
        || file_name.contains(".spec.")
        || path_lower.starts_with("test/")
        || path_lower.contains("/test/")
        || path_lower.starts_with("tests/")
        || path_lower.contains("/tests/")
        || path_lower.starts_with("testdata/")
        || path_lower.contains("/testdata/")
        || path_lower.starts_with("fixtures/")
        || path_lower.contains("/fixtures/")
        || path_lower.starts_with("examples/")
        || path_lower.contains("/examples/")
}

fn wants_test_example(terms: &[String]) -> bool {
    terms.iter().any(|t| {
        matches!(
            t.as_str(),
            "test" | "tests" | "spec" | "specs" | "fixture" | "fixtures" | "example" | "examples"
        )
    })
}

fn scope_targets_tests(scope: &Path, root: &Path) -> bool {
    let rel = scope.strip_prefix(root).unwrap_or(scope);
    if crate::types::is_test_file(rel) || crate::types::is_test_file(scope) {
        return true;
    }
    rel.components().any(|comp| {
        comp.as_os_str().to_str().is_some_and(|s| {
            let lower = s.to_ascii_lowercase();
            matches!(
                lower.as_str(),
                "test" | "tests" | "spec" | "specs" | "__tests__"
            )
        })
    })
}

fn is_type_stub_path(file_name: &str) -> bool {
    file_name.ends_with(".d.ts") || file_name.ends_with(".pyi")
}

fn path_role_multiplier(path: &Path, is_generated_content: bool, terms: &[String]) -> f64 {
    let path_lower = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let wants_gen_mock = terms.iter().any(|t| {
        matches!(
            t.as_str(),
            "pb" | "proto" | "protobuf" | "mock" | "mocks" | "codegen" | "generated"
        )
    });
    if !wants_gen_mock && (is_generated_content || is_generated_or_mock_path(&path_lower, &file_name)) {
        return 0.08;
    }

    let wants_changelog = terms
        .iter()
        .any(|t| matches!(t.as_str(), "changelog" | "history" | "release" | "releases"));
    if !wants_changelog && is_changelog_path(&file_name) {
        return 0.15;
    }

    let wants_meta_doc = terms.iter().any(|t| {
        matches!(
            t.as_str(),
            "contributing" | "contribute" | "conduct" | "security" | "memo"
        )
    });
    if !wants_meta_doc && is_meta_doc_path(&path_lower, &file_name) {
        return 0.20;
    }

    if !wants_test_example(terms) && is_test_fixture_example_path(&path_lower, &file_name) {
        return 0.32;
    }

    if is_type_stub_path(&file_name) {
        return 0.75;
    }

    let wants_docs = terms.iter().any(|t| {
        matches!(
            t.as_str(),
            "doc" | "docs" | "readme" | "adr" | "architecture" | "guide" | "plan" | "memo" | "markdown"
        )
    });
    if !wants_docs && (file_name.ends_with(".md") || file_name.ends_with(".mdx")) {
        return 0.70;
    }

    1.0
}

fn candidate_role_multiplier(candidate: &Candidate, terms: &[String]) -> f64 {
    let gen_in_text = candidate.is_generated_file
        || (candidate.doc.contains("Code generated") && candidate.doc.contains("DO NOT EDIT"))
        || (candidate.body.contains("Code generated") && candidate.body.contains("DO NOT EDIT"));
    path_role_multiplier(&candidate.path, gen_in_text, terms)
}

fn tokenize(value: &str) -> Vec<String> {
    let chars: Vec<char> = value.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();
    for i in 0..chars.len() {
        let c = chars[i];
        if !c.is_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        if !current.is_empty() {
            let prev = chars[i - 1];
            let next = chars.get(i + 1).copied();
            let lower_to_upper = prev.is_lowercase() && c.is_uppercase();
            // Acronym-to-word boundary: `HTTPServer` splits before `S` (`P` upper, `S` upper, `e` lower).
            let acronym_to_word = prev.is_uppercase()
                && c.is_uppercase()
                && next.is_some_and(char::is_lowercase);
            let alpha_digit_boundary = (prev.is_alphabetic() && c.is_ascii_digit())
                || (prev.is_ascii_digit() && c.is_alphabetic());
            if lower_to_upper || acronym_to_word || alpha_digit_boundary {
                tokens.push(std::mem::take(&mut current));
            }
        }
        current.extend(c.to_lowercase());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

// Ancestors must not win merely by containing every descendant's implementation.
// Keep the current region's source, subtracting separately searchable declarations.
fn owned_text(
    content: &str,
    range: std::ops::Range<usize>,
    mut children: Vec<std::ops::Range<usize>>,
) -> String {
    children.retain(|child| range.start <= child.start && child.end <= range.end);
    children.sort_by_key(|child| child.start);
    let mut text = String::new();
    let mut start = range.start;
    for child in children {
        if child.start >= start {
            text.push_str(&content[start..child.start]);
            text.push(' ');
        }
        start = start.max(child.end);
    }
    text.push_str(&content[start..range.end]);
    text
}

fn collect_ts_candidates(path: &Path, content: &str, tree: &tree_sitter::Tree, mtime: SystemTime,
    path_terms: &[String], spans: Option<&[std::ops::Range<usize>]>) -> Vec<Candidate> {
    let lines = content.lines().collect::<Vec<_>>();
    let is_generated_file = is_generated_header(content);
    super::declarations::collect(tree.root_node(), content).into_iter()
        .filter(|declaration| spans.is_none_or(|spans| spans.contains(&declaration.region().id.bytes)))
        .map(|declaration| {
            let region = declaration.region();
            let (start, end) = super::declarations::lines_for(content, &region.declaration);
            let body = region.body.clone().map_or_else(String::new, |body| {
                let nested = declaration.facts().regions.iter()
                    .filter(|child| child.id != region.id && child.name.is_some())
                    .filter(|child| child.body.is_some() || matches!(child.kind,
                        crate::tsjs_source::Kind::Class | crate::tsjs_source::Kind::Interface | crate::tsjs_source::Kind::Namespace))
                    .map(|child| child.declaration.clone()).collect();
                owned_text(content, body, nested)
            });
            Candidate {
                path: path.to_path_buf(), path_terms: path_terms.to_vec(), line: start, end,
                name: region.name.clone().expect("named navigation candidate"), qualified_name: declaration.name_terms(),
                source_line: lines.get(start.saturating_sub(1) as usize).copied().unwrap_or_default().to_string(),
                signature: content[region.signature.clone()].to_string(),
                doc: region.comments.iter().map(|range| &content[range.clone()]).collect::<Vec<_>>().join("\n"),
                body, file_lines: lines.len() as u32, mtime, kind: Some(declaration.outline_kind()), score: 0.0,
                fallback_terms: HashSet::new(), lexical_rank: None, source_association: None, declaration: Some(declaration),
                is_generated_file,
            }
        }).collect()
}

pub(crate) fn definition_name(node: tree_sitter::Node, lines: &[&str], lang: crate::types::Lang) -> Option<String> {
    use crate::lang::treesitter::{extract_definition_name, extract_elixir_definition_name, is_elixir_definition, DEFINITION_KINDS};
    if DEFINITION_KINDS.contains(&node.kind()) {
        extract_definition_name(node, lines)
    } else if lang == crate::types::Lang::Elixir && is_elixir_definition(node, lines) {
        extract_elixir_definition_name(node, lines)
    } else { None }
}

/// Exact parser extent only. Names and display rows never repair an association.
pub(crate) fn syntax_identity_at(root: tree_sitter::Node, content: &str, lang: crate::types::Lang,
    range: std::ops::Range<usize>) -> Option<crate::tsjs_source::Identity> {
    if range.is_empty() { return None; }
    let lines = content.lines().collect::<Vec<_>>();
    let mut node = root.descendant_for_byte_range(range.start, range.end - 1)?;
    let mut found = None;
    loop {
        if node.byte_range() == range && !node.has_error() && definition_name(node, &lines, lang).is_some() {
            if found.is_some() { return None; }
            found = Some(crate::tsjs_source::identity(node));
        }
        let Some(parent) = node.parent().filter(|parent| parent.byte_range() == range) else { break; };
        node = parent;
    }
    found
}

// Outline rows are display coordinates, not ownership boundaries. Associate
// them with a unique existing parser declaration before using implementation
// text. Refuse ambiguous same-name/same-row associations instead of borrowing
// a neighbour's body; the original name/signature candidate remains available.
fn outline_node<'tree>(
    entry: &OutlineEntry,
    nodes: &[(String, tree_sitter::Node<'tree>)],
) -> Option<tree_sitter::Node<'tree>> {
    let mut found = nodes.iter().filter(|(name, node)| {
        !node.has_error() && name == &entry.name
            && node.start_position().row as u32 + 1 == entry.start_line
            && node.end_position().row as u32 + 1 == entry.end_line
    });
    let node = found.next()?.1;
    found.next().is_none().then_some(node)
}
fn test_scope(entry: &OutlineEntry, lines: &[&str], inside: bool) -> bool {
    inside || matches!(entry.kind, OutlineKind::TestSuite | OutlineKind::TestCase)
        || (entry.kind == OutlineKind::Module && entry.name == "tests" && {
            let start = entry.start_line.saturating_sub(1) as usize;
            lines[start.saturating_sub(3)..start.min(lines.len())].iter().any(|line| line.contains("cfg(test)"))
        })
}

pub(crate) fn excluded_test_spans(root: tree_sitter::Node, content: &str, lang: crate::types::Lang) -> Vec<std::ops::Range<usize>> {
    let lines = content.lines().collect::<Vec<_>>();
    let entries = crate::lang::outline::walk_top_level(root, &lines, lang);
    let mut nodes = Vec::new();
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        if let Some(name) = definition_name(node, &lines, lang) { nodes.push((name, node)); }
        let mut cursor = node.walk();
        pending.extend(node.named_children(&mut cursor));
    }
    fn visit(entries: &[OutlineEntry], nodes: &[(String, tree_sitter::Node)], lines: &[&str], inside: bool,
        excluded: &mut Vec<std::ops::Range<usize>>) {
        for entry in entries {
            let inside = test_scope(entry, lines, inside);
            if inside {
                if let Some(node) = outline_node(entry, nodes) { excluded.push(node.byte_range()); continue; }
            }
            visit(&entry.children, nodes, lines, inside, excluded);
        }
    }
    let mut excluded = Vec::new();
    visit(&entries, &nodes, &lines, false, &mut excluded);
    excluded
}

fn collect_outline(
    entries: &[OutlineEntry],
    parent: &str,
    path: &Path,
    lines: &[&str],
    content: &str,
    nodes: &[(String, tree_sitter::Node)],
    file_lines: u32,
    mtime: SystemTime,
    candidates: &mut Vec<Candidate>,
    inside_test_scope: bool,
    path_terms: &[String],
    missing_spans: &mut usize,
    selected_spans: Option<&[std::ops::Range<usize>]>,
    include_test_scopes: bool,
) {
    for entry in entries {
        let starts_test_scope = test_scope(entry, lines, inside_test_scope);
        let qualified_name = if parent.is_empty() {
            entry.name.clone()
        } else {
            format!("{parent}::{}", entry.name)
        };
        let selected = selected_spans.is_none_or(|spans| outline_node(entry, nodes).is_some_and(|node| spans.contains(&node.byte_range())));
        if selected && (include_test_scopes || !starts_test_scope) && entry.kind != OutlineKind::Import {
            let source_line = lines
                .get(entry.start_line.saturating_sub(1) as usize)
                .copied()
                .unwrap_or_default()
                .to_string();
            let node = outline_node(entry, nodes);
            let body = if let Some(node) = node {
                let children = entry
                    .children
                    .iter()
                    .filter_map(|child| outline_node(child, nodes))
                    .map(|child| child.byte_range())
                    .collect();
                let body = node.child_by_field_name("body").unwrap_or(node);
                owned_text(content, body.byte_range(), children)
            } else {
                *missing_spans += 1;
                String::new()
            };
            candidates.push(Candidate {
                path: path.to_path_buf(),
                path_terms: path_terms.to_vec(),
                line: entry.start_line,
                end: entry.end_line,
                name: entry.name.clone(),
                qualified_name: qualified_name.clone(),
                source_line,
                signature: entry.signature.clone().unwrap_or_default(),
                doc: entry.doc.clone().unwrap_or_default(),
                body,
                file_lines,
                mtime,
                kind: Some(entry.kind),
                score: 0.0,
                fallback_terms: HashSet::new(),
                lexical_rank: None,
                source_association: node.map(|node| crate::types::SourceAssociation {
                    syntax: Some(crate::tsjs_source::identity(node)), graph_node_id: None,
                }),
                declaration: None,
                is_generated_file: is_generated_header(content),
            });
        }
        collect_outline(
            &entry.children,
            &qualified_name,
            path,
            lines,
            content,
            nodes,
            file_lines,
            mtime,
            candidates,
            starts_test_scope,
            path_terms,
            missing_spans,
            selected_spans,
            include_test_scopes,
        );
    }
}

fn weighted_count(tokens: &[String], stems: &[String], term: &str, term_stem: &str) -> f64 {
    let mut total = 0.0f64;
    let allow_stem = term_stem.len() >= 4;
    for (tok, st) in tokens.iter().zip(stems.iter()) {
        if tok == term {
            total += 1.0;
        } else if allow_stem && tok.len() >= 4 && st == term_stem {
            total += 0.72;
        }
    }
    total
}

fn bounded_f64(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}

#[derive(Clone, Copy)]
struct Posting {
    doc_id: usize,
    score: f64,
}

struct PostingList {
    postings: Vec<Posting>,
    /// Max term score within each 128-doc block (`block_id = doc_id / WAND_BLOCK_SIZE`).
    block_max: Vec<f64>,
    list_max: f64,
}

struct WandCursor<'a> {
    list: &'a PostingList,
    pos: usize,
}

impl<'a> WandCursor<'a> {
    #[inline]
    fn doc_id(&self) -> usize {
        self.list
            .postings
            .get(self.pos)
            .map_or(usize::MAX, |p| p.doc_id)
    }

    #[inline]
    fn advance_to(&mut self, target_doc: usize) {
        if self.pos >= self.list.postings.len() || self.list.postings[self.pos].doc_id >= target_doc
        {
            return;
        }
        // Exponential (galloping) search into binary search for fast block skips.
        let slice = &self.list.postings[self.pos..];
        let mut bound = 1usize;
        while bound < slice.len() && slice[bound].doc_id < target_doc {
            bound <<= 1;
        }
        let lo = bound >> 1;
        let hi = bound.min(slice.len());
        let offset = slice[lo..hi].partition_point(|p| p.doc_id < target_doc);
        self.pos += lo + offset;
    }

    #[inline]
    fn block_max_for(&self, block_id: usize) -> f64 {
        self.list.block_max.get(block_id).copied().unwrap_or(0.0)
    }
}

/// Minimum token span covering distinct query terms within a single token slice.
fn min_proximity_span(tokens: &[String], stems: &[String], terms: &[String], term_stems: &[String]) -> Option<(usize, usize)> {
    if terms.len() < 2 || tokens.len() < 2 {
        return None;
    }
    let mut positions: Vec<(usize, usize)> = Vec::new();
    for (pos, (tok, st)) in tokens.iter().zip(stems.iter()).enumerate() {
        let matched = terms
            .iter()
            .enumerate()
            .position(|(idx, t)| {
                t == tok || (term_stems[idx].len() >= 4 && tok.len() >= 4 && st == &term_stems[idx])
            });
        if let Some(tid) = matched {
            positions.push((pos, tid));
        }
    }
    if positions.len() < 2 {
        return None;
    }
    let mut counts = vec![0usize; terms.len()];
    let mut distinct = 0usize;
    let mut best_distinct = 0usize;
    let mut best_span = usize::MAX;
    let mut left = 0usize;
    for right in 0..positions.len() {
        let (rpos, rtid) = positions[right];
        if counts[rtid] == 0 {
            distinct += 1;
        }
        counts[rtid] += 1;
        while left < right && counts[positions[left].1] > 1 {
            counts[positions[left].1] -= 1;
            left += 1;
        }
        if distinct >= 2 {
            let span = rpos - positions[left].0 + 1;
            if distinct > best_distinct || (distinct == best_distinct && span < best_span) {
                best_distinct = distinct;
                best_span = span;
            }
        }
    }
    (best_distinct >= 2 && best_span <= 16).then_some((best_distinct, best_span))
}

fn proximity_boost(
    fields: &[Vec<String>; 5],
    field_stems: &[Vec<String>; 5],
    terms: &[String],
    term_stems: &[String],
) -> f64 {
    if terms.len() < 2 {
        return 0.0;
    }
    let mut best = 0.0f64;
    for (field_idx, weight) in [(0usize, 1.5f64), (1, 1.0), (4, 0.6)] {
        if let Some((distinct, span)) =
            min_proximity_span(&fields[field_idx], &field_stems[field_idx], terms, term_stems)
        {
            let slack = span.saturating_sub(distinct) as f64;
            let boost = weight * (distinct as f64 / terms.len() as f64) / (1.0 + slack);
            if boost > best {
                best = boost;
            }
        }
    }
    best
}

fn score_candidates(candidates: &mut [Candidate], terms: &[String]) -> Vec<(String, usize)> {
    let doc_count = candidates.len();
    if doc_count == 0 {
        return terms.iter().map(|term| (term.clone(), 0)).collect();
    }
    let document_count = bounded_f64(doc_count);
    let token_sets: Vec<[Vec<String>; 5]> = candidates.iter().map(Candidate::field_tokens).collect();
    let stem_sets: Vec<[Vec<String>; 5]> = token_sets
        .iter()
        .map(|fields| {
            std::array::from_fn(|i| fields[i].iter().map(|t| stem_token(t)).collect())
        })
        .collect();
    let term_stems: Vec<String> = terms.iter().map(|t| stem_token(t)).collect();
    let term_weights = query_term_weights(terms);
    let total_term_weight: f64 = term_weights.iter().sum::<f64>().max(1e-9);
    let pkg_bonuses: Vec<f64> = candidates
        .iter()
        .map(|c| package_ownership_bonus(&c.path, &c.path_terms, terms, &term_stems, &term_weights))
        .collect();
    let average_lengths: [f64; 5] = std::array::from_fn(|index| {
        (bounded_f64(
            token_sets
                .iter()
                .map(|fields| fields[index].len())
                .sum::<usize>()
                .max(1),
        ) / document_count)
            .max(1e-9)
    });

    let num_blocks = doc_count.div_ceil(WAND_BLOCK_SIZE);
    let mut term_counts = Vec::with_capacity(terms.len());
    let mut posting_lists: Vec<PostingList> = Vec::with_capacity(terms.len());
    let mut matched_term_counts = vec![0usize; doc_count];
    let mut matched_term_weights = vec![0.0f64; doc_count];
    let mut matched_body_weights = vec![0.0f64; doc_count];

    for (term_idx, term) in terms.iter().enumerate() {
        let term_stem = &term_stems[term_idx];
        let term_w = term_weights[term_idx];
        let mut doc_tf: Vec<(usize, f64)> = Vec::new();
        let mut code_frequency = 0usize;
        for (doc_id, ((candidate, fields), stems)) in candidates
            .iter()
            .zip(&token_sets)
            .zip(&stem_sets)
            .enumerate()
        {
            let mut tf_tilde = 0.0f64;
            let mut any_match = false;
            let mut non_path_match = false;
            for (field_idx, (tokens, f_stems)) in fields.iter().zip(stems.iter()).enumerate() {
                let c = weighted_count(tokens, f_stems, term, term_stem);
                if c > 0.0 {
                    any_match = true;
                    if field_idx != 3 {
                        non_path_match = true;
                    }
                    let (w_f, b_f) = BM25F_FIELD_PARAMS[field_idx];
                    let denom =
                        1.0 - b_f + b_f * bounded_f64(tokens.len()) / average_lengths[field_idx];
                    tf_tilde += w_f * c / denom.max(1e-9);
                }
            }
            if any_match {
                matched_term_counts[doc_id] += 1;
                matched_term_weights[doc_id] += term_w;
                if non_path_match {
                    matched_body_weights[doc_id] += term_w;
                }
                if candidate.kind.is_some() {
                    code_frequency += 1;
                }
                doc_tf.push((doc_id, tf_tilde));
            }
        }
        let document_frequency = doc_tf.len();
        term_counts.push((term.clone(), code_frequency));
        let idf = (1.0
            + (document_count - bounded_f64(document_frequency) + 0.5)
                / (bounded_f64(document_frequency) + 0.5))
            .ln();
        let mut postings = Vec::with_capacity(document_frequency);
        let mut block_max = vec![0.0f64; num_blocks];
        let mut list_max = 0.0f64;
        for (doc_id, tf_tilde) in doc_tf {
            let score = term_w * idf * tf_tilde * (K1 + 1.0) / (tf_tilde + K1);
            if score > list_max {
                list_max = score;
            }
            let block = doc_id / WAND_BLOCK_SIZE;
            if score > block_max[block] {
                block_max[block] = score;
            }
            postings.push(Posting { doc_id, score });
        }
        posting_lists.push(PostingList {
            postings,
            block_max,
            list_max,
        });
    }

    let apply_bonuses = |candidate: &Candidate, doc_id: usize, base_score: f64| -> f64 {
        let mut score = base_score;
        if terms.len() == 1 && tokenize(&candidate.name) == terms {
            score += 12.0;
        }
        if !terms.is_empty() {
            let matched = matched_term_counts[doc_id];
            let weight_frac = (matched_term_weights[doc_id] / total_term_weight).min(1.0);
            if matched == terms.len() {
                score += 3.0;
            } else if terms.len() >= 3 && matched >= 2 {
                score += 2.2 * weight_frac * weight_frac;
            }
            let pkg_b = pkg_bonuses[doc_id];
            if pkg_b > 0.0 && matched_body_weights[doc_id] > 0.0 {
                // Scale package/directory ownership bonus by declaration's own query match fraction
                // so real domain owners inside `internal/hooks/` or `internal/search/rerank/` rise
                // cleanly without elevating unrelated helpers in the same package.
                let content_frac = (matched_body_weights[doc_id] / total_term_weight).min(1.0);
                score += pkg_b * (0.25 + 0.75 * content_frac);
            }
        }
        if score > 0.0
            && matches!(
                candidate.kind,
                Some(
                    OutlineKind::Function
                        | OutlineKind::Class
                        | OutlineKind::Struct
                        | OutlineKind::Interface
                        | OutlineKind::Enum
                )
            )
        {
            score += 0.25;
        }
        score * candidate_role_multiplier(candidate, terms)
    };

    let mut scored_doc_ids: Vec<usize> = Vec::new();

    if doc_count <= WAND_TOP_K || posting_lists.len() <= 1 {
        // Direct posting evaluation for small corpora or single-term queries.
        for list in &posting_lists {
            for p in &list.postings {
                if candidates[p.doc_id].score == 0.0 {
                    scored_doc_ids.push(p.doc_id);
                }
                candidates[p.doc_id].score += p.score;
            }
        }
        for &doc_id in &scored_doc_ids {
            candidates[doc_id].score = apply_bonuses(&candidates[doc_id], doc_id, candidates[doc_id].score);
        }
    } else {
        // 128-doc Block-Max WAND over inverted posting lists.
        use std::cmp::Reverse;
        use std::collections::BinaryHeap;

        let max_bonus = if terms.len() == 1 { 15.25 } else { 7.25 };
        let mut cursors: Vec<WandCursor<'_>> = posting_lists
            .iter()
            .filter(|l| !l.postings.is_empty())
            .map(|list| WandCursor { list, pos: 0 })
            .collect();
        let mut top_k: BinaryHeap<Reverse<(u64, usize)>> = BinaryHeap::with_capacity(WAND_TOP_K + 1);
        let mut threshold = 0.0f64;

        while !cursors.is_empty() {
            cursors.sort_unstable_by_key(WandCursor::doc_id);
            while cursors.last().is_some_and(|c| c.doc_id() == usize::MAX) {
                cursors.pop();
            }
            if cursors.is_empty() {
                break;
            }
            let mut upper = max_bonus;
            let mut pivot_idx = None;
            for (idx, cursor) in cursors.iter().enumerate() {
                upper += cursor.list.list_max;
                if upper > threshold || top_k.len() < WAND_TOP_K {
                    pivot_idx = Some(idx);
                    break;
                }
            }
            let Some(p_idx) = pivot_idx else {
                break;
            };
            let pivot_doc = cursors[p_idx].doc_id();
            if pivot_doc == usize::MAX {
                break;
            }
            // Block-Max shallow upper bound at `pivot_doc`'s 128-doc block.
            if top_k.len() >= WAND_TOP_K {
                let block_id = pivot_doc / WAND_BLOCK_SIZE;
                let mut block_upper = max_bonus;
                for cursor in &cursors {
                    if cursor.doc_id() <= pivot_doc {
                        block_upper += cursor.block_max_for(block_id);
                    }
                }
                if block_upper <= threshold {
                    let next_block_doc = (block_id + 1) * WAND_BLOCK_SIZE;
                    for cursor in &mut cursors {
                        if cursor.doc_id() <= pivot_doc {
                            cursor.advance_to(next_block_doc);
                        }
                    }
                    continue;
                }
            }
            if cursors[0].doc_id() == pivot_doc {
                let mut base_score = 0.0f64;
                for cursor in &mut cursors {
                    if cursor.doc_id() == pivot_doc {
                        base_score += cursor.list.postings[cursor.pos].score;
                        cursor.pos += 1;
                    } else {
                        break;
                    }
                }
                let total = apply_bonuses(&candidates[pivot_doc], pivot_doc, base_score);
                candidates[pivot_doc].score = total;
                scored_doc_ids.push(pivot_doc);
                let bits = total.to_bits();
                if top_k.len() < WAND_TOP_K {
                    top_k.push(Reverse((bits, pivot_doc)));
                    if top_k.len() == WAND_TOP_K {
                        threshold = f64::from_bits(top_k.peek().unwrap().0 .0);
                    }
                } else if total > threshold {
                    top_k.pop();
                    top_k.push(Reverse((bits, pivot_doc)));
                    threshold = f64::from_bits(top_k.peek().unwrap().0 .0);
                }
            } else {
                for cursor in cursors.iter_mut().take(p_idx) {
                    cursor.advance_to(pivot_doc);
                }
            }
        }
    }

    // Lazy top-100 multi-term proximity boost.
    if terms.len() >= 2 && !scored_doc_ids.is_empty() {
        scored_doc_ids.sort_unstable_by(|&a, &b| candidates[b].score.total_cmp(&candidates[a].score));
        for &doc_id in scored_doc_ids.iter().take(PROXIMITY_TOP_N) {
            let boost = proximity_boost(&token_sets[doc_id], &stem_sets[doc_id], terms, &term_stems);
            if boost > 0.0 {
                candidates[doc_id].score += boost * candidate_role_multiplier(&candidates[doc_id], terms);
            }
        }
    }

    term_counts
}

fn edit_distance(left: &str, right: &str) -> usize {
    let mut previous: Vec<usize> = (0..=right.chars().count()).collect();
    for (left_index, left_character) in left.chars().enumerate() {
        let mut current = vec![left_index + 1];
        for (right_index, right_character) in right.chars().enumerate() {
            current.push(
                (current[right_index] + 1)
                    .min(previous[right_index + 1] + 1)
                    .min(previous[right_index] + usize::from(left_character != right_character)),
            );
        }
        previous = current;
    }
    previous.last().copied().unwrap_or(0)
}

fn nearest_mechanism(needle: &str, name: &str) -> Option<(u8, usize, &'static str)> {
    let distance = edit_distance(needle, name);
    if name == needle {
        Some((0, distance, "normalized-name"))
    } else if name.starts_with(needle) {
        Some((1, distance, "prefix"))
    } else if distance <= 2 {
        Some((2, distance, "edit-distance"))
    } else if name.contains(needle) || needle.contains(name) {
        Some((3, distance, "superstring"))
    } else {
        None
    }
}

fn apply_term_nearest(candidates: &mut [Candidate], term: &str) -> Option<String> {
    let best = candidates
        .iter()
        .enumerate()
        .filter_map(|(index, candidate)| {
            if candidate.kind.is_none() {
                return None;
            }
            let name = tokenize(&candidate.name).join("");
            nearest_mechanism(term, &name).map(|(priority, distance, mechanism)| {
                (
                    priority,
                    distance,
                    candidate.path.clone(),
                    candidate.line,
                    index,
                    mechanism,
                )
            })
        })
        .min_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then(left.1.cmp(&right.1))
                .then(left.2.cmp(&right.2))
                .then(left.3.cmp(&right.3))
        });
    let (_, distance, _, _, index, mechanism) = best?;
    let candidate = &mut candidates[index];
    candidate.score = candidate.score.max(0.01 / bounded_f64(distance + 1));
    candidate.fallback_terms.insert(term.to_string());
    Some(mechanism.to_string())
}

fn apply_nearest_fallback(candidates: &mut [Candidate], terms: &[String]) -> bool {
    let needle = terms.join("");
    if needle.is_empty() {
        return false;
    }
    let mut found = false;
    for candidate in candidates {
        if candidate.kind.is_none() {
            continue;
        }
        let name = tokenize(&candidate.name).join("");
        if let Some((_, distance, _)) = nearest_mechanism(&needle, &name) {
            candidate.score = 1.0 / bounded_f64(distance + 1);
            candidate.fallback_terms.extend(terms.iter().cloned());
            found = true;
        }
    }
    found
}

fn candidate_key(candidate: &Candidate) -> (PathBuf, u32, String, Option<(usize, usize, String)>) {
    (
        candidate.path.clone(),
        candidate.line,
        candidate.name.clone(),
        candidate.declaration.as_ref().map(|d| {
            let (start, end, kind) = d.key();
            (start, end, kind.to_string())
        }),
    )
}

fn fair_order(
    mut candidates: Vec<Candidate>,
    terms: &[String],
    pipe_query: bool,
) -> Vec<Candidate> {
    candidates.sort_by(|left, right| {
        right
            .score
            .total_cmp(&left.score)
            .then(left.path.cmp(&right.path))
            .then(left.line.cmp(&right.line))
            .then(left.name.cmp(&right.name))
            .then_with(|| {
                left.declaration
                    .as_ref()
                    .map(|d| d.key())
                    .cmp(&right.declaration.as_ref().map(|d| d.key()))
            })
    });
    if !pipe_query || terms.len() < 2 {
        return candidates;
    }

    let mut selected = Vec::new();
    let mut selected_keys = HashSet::new();
    if !candidates.is_empty() {
        let first = candidates.remove(0);
        selected_keys.insert(candidate_key(&first));
        selected.push(first);
    }
    for term in terms {
        if selected.len() >= 5 {
            break;
        }
        if selected
            .iter()
            .any(|candidate| candidate.contains_term(term))
        {
            continue;
        }
        if let Some(index) = candidates.iter().position(|candidate| {
            candidate.contains_term(term) && !selected_keys.contains(&candidate_key(candidate))
        }) {
            let candidate = candidates.remove(index);
            selected_keys.insert(candidate_key(&candidate));
            selected.push(candidate);
        }
    }
    selected.extend(candidates);
    selected
}

/// Select existing rich slots, grouping only body-less bindings/properties local
/// to an already-discovered immediate callable parent. This is source grouping,
/// not a new relevance score, binding proof, or claim of delivered source.
pub(crate) fn rich_targets(result: &SearchResult) -> Vec<&Match> {
    let seeds = result.matches.iter()
        .filter(|matched| matched.is_definition)
        .take(RICH_TARGET_LIMIT)
        .collect::<Vec<_>>();
    if result.query.contains('|') || result.query.split_whitespace().take(2).count() < 2 {
        return seeds;
    }
    let mut selected_parents = HashSet::new();
    let targets = seeds.into_iter().map(|seed| {
        let parent = seed.declaration.as_ref()
            .filter(|declaration| {
                matches!(declaration.region().kind,
                    crate::tsjs_source::Kind::Binding | crate::tsjs_source::Kind::PropertySignature)
                    && declaration.region().body.is_none()
            })
            .and_then(|declaration| {
                let parent_id = declaration.region().parent.as_ref()?;
                result.matches.iter().find(|candidate| {
                    candidate.is_definition && candidate.path == seed.path
                        && candidate.declaration.as_ref().is_some_and(|parent| {
                            parent.region().id == *parent_id
                                && matches!(parent.region().kind,
                                    crate::tsjs_source::Kind::Function | crate::tsjs_source::Kind::Method)
                        })
                })
            });
        if let Some(parent) = parent {
            selected_parents.insert((
                parent.path.as_path(),
                parent.declaration.as_ref().expect("source parent checked above").key(),
            ));
            parent
        } else {
            seed
        }
    }).collect::<Vec<_>>();
    // Only collapse identities selected as parents; unrelated seeds stay intact.
    let mut seen_parents = HashSet::new();
    targets.into_iter().filter(|target| {
        let Some(declaration) = &target.declaration else { return true; };
        let key = (target.path.as_path(), declaration.key());
        !selected_parents.contains(&key) || seen_parents.insert(key)
    }).collect()
}

pub(crate) fn search(
    query: &str, scope: &Path, globs: &[String], visibility: crate::walk::Visibility,
    sources: Arc<OperationSources>, context: &OperationContext,
) -> Result<FuzzySearch, String> {
    search_with_focus_and_cache(query, scope, globs, visibility, sources, context, None, None)
}

pub(crate) fn search_with_focus_and_cache(
    query: &str,
    scope: &Path,
    globs: &[String],
    visibility: crate::walk::Visibility,
    sources: Arc<OperationSources>,
    context: &OperationContext,
    focus: Option<&super::focus::Focus>,
    cache: Option<&crate::cache::OutlineCache>,
) -> Result<FuzzySearch, String> {
    search_candidates(query, scope, globs, visibility, sources, context, focus, false, cache)
}

/// Explicit test-path discovery shares ranking but never changes ordinary Grep
/// exclusions or asserts that a path convention proves test coverage.
pub(crate) fn search_test_files(query: &str, scope: &Path, sources: Arc<OperationSources>,
    context: &OperationContext) -> Result<FuzzySearch, String> {
    search_candidates(query, scope, &[], crate::walk::Visibility::Project, sources, context, None, true, None)
}

fn search_candidates(query: &str, scope: &Path, globs: &[String], visibility: crate::walk::Visibility,
    sources: Arc<OperationSources>, context: &OperationContext, focus: Option<&super::focus::Focus>,
    test_files_only: bool, cache: Option<&crate::cache::OutlineCache>) -> Result<FuzzySearch, String> {
    let normalized_terms = normalize_terms(query);
    if normalized_terms.is_empty() {
        return Err("behavior query has no content terms after normalization".into());
    }
    // A targeted focus selects one exact owner; an emphasis-only focus keeps the
    // ordinary connected candidates and selects nothing.
    let targeted = focus.is_some_and(|focus| focus.has_target());
    let live_deadline = Instant::now() + LIVE_FUZZY_DEADLINE;
    let effective_deadline = context
        .deadline
        .map_or(live_deadline, |caller| caller.min(live_deadline));
    let deadline_exceeded = || {
        context.cancelled.load(Ordering::Relaxed) || Instant::now() >= effective_deadline
    };
    let walked = sources.scoped_files(
        scope,
        &crate::walk::WalkOptions {
            visibility,
            policy_root: None,
            min_depth: 0,
            max_depth: None,
            patterns: globs.to_vec(),
            deadline: Some(effective_deadline),
            cancelled: Some(context.cancelled.clone()),
            candidate_cap: None,
        },
    )?;
    let mut inventory_complete = walked.complete
        || focus.and_then(|focus| focus.path_restriction()).is_some_and(|path| walked.paths.iter().any(|candidate| candidate == path));
    // Missing implementation spans do not erase the names already inventoried.
    // Focus still requires a verified selected identity and a complete inventory.
    let mut implementation_complete = true;
    let mut diagnostics = walked.diagnostics;
    let mut candidates = Vec::new();

    let focus_leaf: Option<&str> = focus
        .filter(|focus| focus.has_target() && focus.path_restriction().is_none())
        .map(|focus| {
            let after_colon = focus.name.rsplit("::").next().unwrap_or(&focus.name);
            after_colon.rsplit('.').next().unwrap_or(after_colon)
        })
        .filter(|leaf| !leaf.is_empty());

    let ascii_terms: Option<Vec<(Vec<u8>, Option<Vec<u8>>)>> = if !targeted
        && !normalized_terms.is_empty()
        && normalized_terms.iter().all(|term| term.is_ascii())
    {
        Some(
            normalized_terms
                .iter()
                .map(|term| {
                    let stem = stem_token(term);
                    let stem_bytes = (stem.len() >= 4 && stem != *term).then(|| stem.into_bytes());
                    (term.as_bytes().to_vec(), stem_bytes)
                })
                .collect(),
        )
    } else {
        None
    };
    let mut deferred_for_nearest: Vec<PathBuf> = Vec::new();

    fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
        if needle_lower.is_empty() || needle_lower.len() > haystack.len() {
            return needle_lower.is_empty();
        }
        let first = needle_lower[0];
        let first_upper = first.to_ascii_uppercase();
        let limit = haystack.len() - needle_lower.len();
        let mut i = 0;
        while i <= limit {
            let b = haystack[i];
            if b == first || b == first_upper {
                if haystack[i..i + needle_lower.len()]
                    .iter()
                    .zip(needle_lower)
                    .all(|(h, n)| h.to_ascii_lowercase() == *n)
                {
                    return true;
                }
            }
            i += 1;
        }
        false
    }

    use rayon::prelude::*;

    let filtered_paths: Vec<PathBuf> = walked
        .paths
        .into_iter()
        .filter(|path| {
            focus
                .and_then(|focus| focus.path_restriction())
                .is_none_or(|restricted| *path == restricted)
        })
        .collect();

    // Parallel pre-filter: cheaply skip files > 2 MiB (e.g. generated `parser.c`),
    // unrelated test files, and files containing zero query terms (or lacking
    // the exact focus leaf), sorting multi-term hits by distinct term overlap.
    // Reads raw bytes directly without retaining non-matching files in
    // `OperationSources` (avoiding 4,000+ redundant policy hashes & 32-MiB
    // retained-source eviction); matched files are still read & verified through
    // `sources.read_text` in Pass 0 below.
    let include_test_files =
        wants_test_example(&normalized_terms) || scope_targets_tests(scope, &context.root);
    let prefilter_timed_out = AtomicBool::new(false);
    let pass0_paths: Vec<PathBuf> = if focus.and_then(|f| f.path_restriction()).is_some() {
        filtered_paths
    } else if let Some(leaf) = focus_leaf {
        let leaf_bytes = leaf.as_bytes();
        filtered_paths
            .par_iter()
            .filter_map(|path| {
                if deadline_exceeded() {
                    prefilter_timed_out.store(true, Ordering::Relaxed);
                    return None;
                }
                let file_type = crate::lang::detect_file_type(path);
                if !matches!(file_type, FileType::Code(_) | FileType::Markdown) {
                    return None;
                }
                let meta = std::fs::symlink_metadata(path).ok();
                if meta.as_ref().is_some_and(|m| m.is_file() && m.len() > crate::cache::MAX_PARSED_FILE_BYTES as u64) {
                    return None;
                }
                let Ok(raw) = std::fs::read(path) else {
                    return Some(path.clone());
                };
                raw.windows(leaf_bytes.len())
                    .any(|w| w == leaf_bytes)
                    .then(|| path.clone())
            })
            .collect()
    } else if filtered_paths.len() > 256 && ascii_terms.is_some() {
        let needles = ascii_terms.as_ref().unwrap();
        let prefilter_weights = query_term_weights(&normalized_terms);
        let prefilter_stems: Vec<String> = normalized_terms.iter().map(|t| stem_token(t)).collect();
        let scanned: Vec<(f64, PathBuf)> = filtered_paths
            .par_iter()
            .filter_map(|path| {
                if deadline_exceeded() {
                    prefilter_timed_out.store(true, Ordering::Relaxed);
                    return None;
                }
                let file_type = crate::lang::detect_file_type(path);
                if !matches!(file_type, FileType::Code(_) | FileType::Markdown) {
                    return None;
                }
                if test_files_only {
                    if !matches!(file_type, FileType::Code(_))
                        || !path.strip_prefix(&context.root).ok().is_some_and(crate::types::is_test_file)
                    {
                        return None;
                    }
                } else if !include_test_files && matches!(file_type, FileType::Code(_)) && crate::types::is_test_file(path) {
                    return None;
                }
                let meta = std::fs::symlink_metadata(path).ok();
                if meta.as_ref().is_some_and(|m| m.is_file() && m.len() > crate::cache::MAX_PARSED_FILE_BYTES as u64) {
                    return None;
                }
                let Ok(raw_bytes) = std::fs::read(path) else {
                    return Some((1.0, path.clone()));
                };
                let relative_path = path
                    .strip_prefix(&context.root)
                    .or_else(|_| path.strip_prefix(scope))
                    .ok()
                    .filter(|relative| !relative.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new(path.file_name().unwrap_or_default()));
                let rel_lossy = relative_path.to_string_lossy();
                let rel_bytes = rel_lossy.as_bytes();
                let mut weighted_hits = 0.0f64;
                let mut body_matched_weight = 0.0f64;
                for (idx, (needle, stem_opt)) in needles.iter().enumerate() {
                    let term_w = prefilter_weights[idx];
                    if contains_ascii_icase(&raw_bytes, needle) {
                        weighted_hits += term_w;
                        body_matched_weight += term_w;
                    } else if contains_ascii_icase(rel_bytes, needle) {
                        weighted_hits += term_w;
                    } else if let Some(stem_bytes) = stem_opt {
                        if contains_ascii_icase(&raw_bytes, stem_bytes) {
                            weighted_hits += 0.72 * term_w;
                            body_matched_weight += 0.72 * term_w;
                        } else if contains_ascii_icase(rel_bytes, stem_bytes) {
                            weighted_hits += 0.72 * term_w;
                        }
                    }
                }
                if weighted_hits > 0.0 && body_matched_weight > 0.0 {
                    let rel_tokens = tokenize(&rel_lossy);
                    let pkg_b = package_ownership_bonus(
                        relative_path,
                        &rel_tokens,
                        &normalized_terms,
                        &prefilter_stems,
                        &prefilter_weights,
                    );
                    if pkg_b > 0.0 {
                        weighted_hits += 0.65 * pkg_b;
                    }
                }
                let head = std::str::from_utf8(&raw_bytes[..raw_bytes.len().min(512)]).unwrap_or("");
                let role_mult = path_role_multiplier(relative_path, is_generated_header(head), &normalized_terms);
                Some((weighted_hits * role_mult, path.clone()))
            })
            .collect();
        let mut hits_files: Vec<(f64, PathBuf)> = Vec::new();
        for (hits, path) in scanned {
            if hits > 0.0 {
                hits_files.push((hits, path));
            } else {
                deferred_for_nearest.push(path);
            }
        }
        // Prioritize highest role-weighted distinct-term-overlap files first, and bound huge
        // multi-thousand-file repos to top 120 highest-hit files for sub-second latency.
        hits_files.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        const MAX_FUZZY_PARSED_FILES: usize = 120;
        if hits_files.len() > MAX_FUZZY_PARSED_FILES {
            hits_files.truncate(MAX_FUZZY_PARSED_FILES);
            inventory_complete = false;
        }
        hits_files.into_iter().map(|(_, p)| p).collect()
    } else {
        filtered_paths
    };
    if prefilter_timed_out.load(Ordering::Relaxed) {
        inventory_complete = false;
        diagnostics.push("behavior discovery pre-filter exceeded its 2500ms wall budget; returning bounded top candidates".into());
    }
    let mut pass0_paths = pass0_paths;

    // Two-pass traversal: Pass 0 parses pre-filtered matching files. Pass 1 only
    // runs if Pass 0 yields zero lexical matches so typo/nearest-name rescue works.
    for pass in 0..2 {
        let batch: Vec<PathBuf> = if pass == 0 {
            std::mem::take(&mut pass0_paths)
        } else {
            if targeted || deferred_for_nearest.is_empty()
                || candidates
                    .iter()
                    .any(|c: &Candidate| normalized_terms.iter().any(|t| c.contains_term(t)))
            {
                break;
            }
            deferred_for_nearest.truncate(256);
            std::mem::take(&mut deferred_for_nearest)
        };
        'files: for path in batch {
            if deadline_exceeded() {
                inventory_complete = false;
                diagnostics.push("behavior discovery cancelled or exceeded its 2500ms wall budget".into());
                break;
            }
            let file_type = crate::lang::detect_file_type(&path);
            if !matches!(file_type, FileType::Code(_) | FileType::Markdown) {
                continue;
            }
            if test_files_only {
                if !matches!(file_type, FileType::Code(_)) || !path.strip_prefix(&context.root).ok().is_some_and(crate::types::is_test_file) { continue; }
            } else if !targeted && !include_test_files && matches!(file_type, FileType::Code(_)) && crate::types::is_test_file(&path) {
                continue;
            }
            if focus.and_then(|f| f.path_restriction()).is_none()
                && sources
                    .input_file_size(&path)
                    .is_some_and(|size| size > crate::cache::MAX_PARSED_FILE_BYTES as u64)
            {
                continue;
            }
            let Ok(content) = sources.read_text(&path) else {
                diagnostics.push(format!("{}: unreadable", path.display()));
                inventory_complete = false;
                continue;
            };
            let relative_path = path
                .strip_prefix(&context.root)
                .or_else(|_| path.strip_prefix(scope))
                .ok()
                .filter(|relative| !relative.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(path.file_name().unwrap_or_default()));
            let lines: Vec<&str> = content.lines().collect();
            let mtime = std::fs::metadata(&path)
                .and_then(|metadata| metadata.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let path_terms = tokenize(&relative_path.to_string_lossy());
            if matches!(file_type, FileType::Markdown) {
                let Some(structure) = crate::read::outline::markdown::structure(&content) else {
                    inventory_complete = false;
                    diagnostics.push(format!(
                        "{}: Markdown structure unavailable",
                    path.display()
                ));
                continue;
            };
            // Headings partition sections, not the whole document. The prefix
            // (or entire headerless file) is an independent source candidate.
            let prefix_end = structure
                .sections
                .first()
                .map_or(content.len(), |section| section.heading_start_byte);
            let prefix = &content[..prefix_end];
            if !prefix.trim().is_empty() {
                candidates.push(Candidate {
                    path: path.clone(),
                    path_terms: path_terms.clone(),
                    line: 1,
                    end: prefix.lines().count() as u32,
                    name: path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    qualified_name: String::new(),
                    source_line: lines.first().copied().unwrap_or_default().to_string(),
                    signature: String::new(),
                    doc: String::new(),
                    body: prefix.to_string(),
                    file_lines: lines.len() as u32,
                    mtime,
                    kind: None,
                    score: 0.0,
                    fallback_terms: HashSet::new(),
                    lexical_rank: None,
                    source_association: None,
                    declaration: None,
                    is_generated_file: is_generated_header(&content),
                });
            }
            for section in &structure.sections {
                let mut titles = vec![section.title.clone()];
                let mut parent = section.parent.as_deref();
                while let Some(ancestor) = parent.and_then(|selector| {
                    crate::read::outline::markdown::section_by_selector(&structure, selector)
                }) {
                    titles.push(ancestor.title.clone());
                    parent = ancestor.parent.as_deref();
                }
                titles.reverse();
                candidates.push(Candidate {
                    path: path.clone(),
                    path_terms: path_terms.clone(),
                    line: section.heading_start_line,
                    end: section.own_end_line,
                    name: section.title.clone(),
                    qualified_name: titles.join(" > "),
                    source_line: lines
                        .get(section.heading_start_line.saturating_sub(1) as usize)
                        .copied()
                        .unwrap_or_default()
                        .to_string(),
                    signature: content[section.heading_start_byte..section.heading_end_byte]
                        .to_string(),
                    doc: String::new(),
                    body: content[section.heading_end_byte..section.own_end_byte].to_string(),
                    file_lines: lines.len() as u32,
                    mtime,
                    kind: None,
                    score: 0.0,
                    fallback_terms: HashSet::new(),
                    lexical_rank: None,
                    source_association: None,
                    declaration: None,
                    is_generated_file: is_generated_header(&content),
                });
            }
        } else if let FileType::Code(lang) = file_type {
            if super::declarations::supports(lang) {
                let tree = if let Some(outline_cache) = cache {
                    outline_cache
                        .get_or_parse_source(&path, mtime, Arc::clone(&content))
                        .map(|parsed| parsed.tree.clone())
                } else {
                    let mut parser = tree_sitter::Parser::new();
                    let grammar = crate::lang::outline::outline_language(lang).expect("TS/JS grammar");
                    parser
                        .set_language(&grammar)
                        .map_err(|error| error.to_string())?;
                    parser.parse(content.as_str(), None)
                };
                let Some(tree) = tree else {
                    diagnostics.push(format!("{}: parser unavailable", path.display()));
                    inventory_complete = false;
                    continue;
                };
                if tree.root_node().has_error() {
                    if targeted { inventory_complete = false; }
                    diagnostics.push(format!(
                        "{}: partial syntax; healthy source declarations retained",
                        path.display()
                    ));
                }
                candidates.extend(collect_ts_candidates(&path, &content, &tree, mtime, &path_terms, None));
            } else {
                // Keep languages without a declaration grammar outside this
                // collector's existing coverage; that is not a failed parse.
                let Some(grammar) = crate::lang::outline::outline_language(lang) else { continue; };
                let tree = if let Some(outline_cache) = cache {
                    outline_cache
                        .get_or_parse_source(&path, mtime, Arc::clone(&content))
                        .map(|parsed| parsed.tree.clone())
                } else {
                    let mut parser = tree_sitter::Parser::new();
                    parser
                        .set_language(&grammar)
                        .ok()
                        .and_then(|()| parser.parse(content.as_str(), None))
                };
                let Some(tree) = tree else {
                    inventory_complete = false;
                    diagnostics.push(format!("{}: parser unavailable", path.display()));
                    continue;
                };
                if tree.root_node().has_error() {
                    if targeted { inventory_complete = false; }
                    diagnostics.push(format!("{}: partial syntax; healthy source declarations retained", path.display()));
                }
                let entries = crate::lang::outline::walk_top_level(tree.root_node(), &lines, lang);
                let mut nodes = Vec::new();
                let mut pending = vec![tree.root_node()];
                while let Some(node) = pending.pop() {
                    if deadline_exceeded() {
                        inventory_complete = false;
                        diagnostics.push(
                            "behavior discovery cancelled or exceeded its 2500ms wall budget".into(),
                        );
                        break 'files;
                    }
                    let name = definition_name(node, &lines, lang);
                    if let Some(name) = name {
                        nodes.push((name, node));
                    }
                    let mut cursor = node.walk();
                    pending.extend(node.named_children(&mut cursor));
                }
                let mut missing_spans = 0;
                collect_outline(
                    &entries,
                    "",
                    &path,
                    &lines,
                    &content,
                    &nodes,
                    lines.len() as u32,
                    mtime,
                    &mut candidates,
                    false,
                    &path_terms,
                    &mut missing_spans,
                    None,
                    test_files_only,
                );
                if missing_spans > 0 {
                    implementation_complete = false;
                    diagnostics.push(format!("{}: implementation text unavailable for {missing_spans} outline declaration(s) without unique syntax spans; names and signatures retained", path.display()));
                }
            }
        }
        if let Some(focus) = focus.filter(|focus| focus.has_target()) {
            // Focus is an exact source filter, not post-cap rescue. Unrelated
            // files and declarations cannot consume its collection allowance.
            // A file-restricted plain declared name may identify one or several
            // owners in that file; preserve all alternatives rather than guessing
            // an enclosing container or using a nearest-name substitute.
            candidates.retain(|candidate| {
                let qualified = candidate.declaration.as_ref().and_then(super::focus::declaration_name)
                    .or_else(|| candidate.declaration.is_none().then(|| candidate.qualified_name.clone()));
                qualified.is_some_and(|qualified| super::focus::identity_matches(&focus.name, &qualified, &candidate.name))
            });
        }
        if candidates.len() >= MAX_CANDIDATES {
            candidates.truncate(MAX_CANDIDATES);
            inventory_complete = false;
            diagnostics.push(format!(
                "behavior discovery reached its {MAX_CANDIDATES}-candidate cap; total is unknown"
            ));
            break;
            }
        }
    }
    let term_counts = score_candidates(&mut candidates, &normalized_terms);
    let mut lexical_order = (0..candidates.len()).filter(|&index| candidates[index].score > 0.0).collect::<Vec<_>>();
    lexical_order.sort_by(|&a, &b| candidates[b].score.total_cmp(&candidates[a].score));
    for (rank, index) in lexical_order.into_iter().enumerate() { candidates[index].lexical_rank = Some(rank + 1); }
    let has_lexical_results = candidates.iter().any(|candidate| candidate.score > 0.0);
    let nearest_fallback = if has_lexical_results || targeted {
        false
    } else {
        apply_nearest_fallback(&mut candidates, &normalized_terms)
    };
    let mut term_fallbacks = Vec::new();
    for (term, count) in &term_counts {
        if targeted {
            term_fallbacks.push((term.clone(), "original-question context; exact focus selection".into()));
        } else if *count > 0 {
            term_fallbacks.push((term.clone(), "code-candidates".into()));
        } else if nearest_fallback {
            let mechanism =
                apply_term_nearest(&mut candidates, term).unwrap_or_else(|| "unclassified".into());
            term_fallbacks.push((term.clone(), format!("nearest-symbol:{mechanism}")));
        } else if let Some(mechanism) = apply_term_nearest(&mut candidates, term) {
            term_fallbacks.push((term.clone(), format!("nearest-symbol:{mechanism}")));
        } else {
            term_fallbacks.push((term.clone(), "no-declaration".into()));
        }
    }
    let mut focus_metadata = None;
    let ordered = if let Some(focus) = focus.filter(|focus| focus.has_target()) {
        // Select from the very same bounded, filtered source collection before
        // lexical scores discard declarations unrelated to the question words.
        let selected = candidates;
        let alternatives = selected.iter().map(|candidate| {
            let identity = candidate.declaration.as_ref().map(|declaration| declaration.key())
                .or_else(|| candidate.source_association.as_ref()?.syntax.as_ref()
                    .map(|syntax| (syntax.bytes.start, syntax.bytes.end, syntax.syntax_kind.as_str())))
                .map(|(start, end, kind)| serde_json::json!({"startByte":start,"endByte":end,"syntaxKind":kind}));
            serde_json::json!({"path":candidate.path,"name":candidate.name,
                "qualifiedName":candidate.qualified_name,"line":candidate.line,"endLine":candidate.end,
                "sourceIdentity":identity})
        }).collect::<Vec<_>>();
        let selected_identities_complete = selected.iter().zip(&alternatives).all(|(candidate, alternative)| {
            matches!(crate::lang::detect_file_type(&candidate.path), FileType::Markdown)
                || alternative["sourceIdentity"].is_object()
        });
        focus_metadata = Some(focus.metadata(alternatives, inventory_complete && selected_identities_complete));
        selected
    } else {
        if let Some(focus) = focus {
            // Emphasis-only: keep the ordinary connected candidates and select
            // no owner; lexical scoring still orders them.
            focus_metadata = Some(focus.emphasis_metadata(inventory_complete && implementation_complete));
        }
        let scored = candidates.into_iter().filter(|candidate| candidate.score > 0.0).collect();
        fair_order(scored, &normalized_terms, query.contains('|'))
    };
    let total_found = ordered.len();
    let lexical_ranks = ordered.iter().map(|candidate| candidate.lexical_rank).collect();
    let matches = ordered.into_iter()
        .map(|candidate| {
            let name_terms = tokenize(&candidate.name);
            let exact = targeted ||
                name_terms.len() == 1 && normalized_terms.iter().any(|term| term == &name_terms[0]);
            Match {
                path: candidate.path,
                line: candidate.line,
                text: candidate.source_line,
                is_definition: true,
                exact,
                file_lines: candidate.file_lines,
                mtime: candidate.mtime,
                def_range: Some((candidate.line, candidate.end)),
                def_name: Some(candidate.name),
                def_weight: (candidate.score * 100.0).clamp(1.0, f64::from(u16::MAX)) as u16,
                source_association: candidate.source_association,
                declaration: candidate.declaration,
                impl_target: None,
            }
        })
        .collect::<Vec<_>>();
    Ok(FuzzySearch {
        focus: focus_metadata,
        result: SearchResult {
            query: query.to_string(),
            scope: scope.to_path_buf(),
            matches,
            sources,
            total_found,
            definitions: total_found,
            usages: 0,
            facet_totals: FacetTotals {
                definitions: total_found,
                ..FacetTotals::default()
            },
        },
        normalized_terms,
        lexical_ranks,
        term_counts,
        nearest_fallback,
        term_fallbacks,
        complete: inventory_complete && implementation_complete,
        diagnostics,
    })
}

/// Evidence emphasis does not select an owner; only a named source target does.
pub(crate) fn focus_targeted(focus: Option<&serde_json::Value>) -> bool {
    focus.is_some_and(|focus| focus["target"].is_string())
}

/// Fuse independent rankings before rich-target selection. Semantic retrieval
/// covers the admitted graph, including owners with zero lexical score. It does
/// not change lexical term counts, nearest-name reasons, or occurrence records.
pub(crate) fn fuse_semantic(search: &mut FuzzySearch, mut semantic: Vec<Match>) {
    if semantic.is_empty() || focus_targeted(search.focus.as_ref()) || search.result.query.contains('|') { return; }
    let key = |matched: &Match| matched.syntax_key().map(|(start, end, kind)|
        (matched.path.clone(), start, end, kind.to_string()));
    let mut semantic_counts = std::collections::HashMap::new();
    for matched in &semantic { if let Some(key) = key(matched) { *semantic_counts.entry(key).or_insert(0usize) += 1; } }
    let mut ambiguous = 0;
    for matched in &mut semantic {
        if key(matched).is_some_and(|key| semantic_counts[&key] > 1) {
            if let Some(association) = &mut matched.source_association { association.syntax = None; }
            ambiguous += 1;
        }
    }
    // Capture the lowest real lexical rank before taking the collection. Tag the
    // actual candidate rather than looking it up by a possibly ambiguous span.
    let lexical_anchor = (!search.nearest_fallback).then(|| search.result.matches.iter().enumerate()
        .filter(|(_, matched)| matched.is_definition)
        .filter_map(|(index, _)| search.lexical_ranks.get(index).copied().flatten().map(|rank| (rank, index)))
        .min_by_key(|&(rank, index)| (rank, index)).map(|(_, index)| index)).flatten();
    let mut candidates = Vec::new();
    let mut positions = std::collections::HashMap::<_, Vec<usize>>::new();
    let mut mentions = Vec::new();
    for (index, matched) in std::mem::take(&mut search.result.matches).into_iter().enumerate() {
        if !matched.is_definition { mentions.push(matched); continue; }
        if let Some(key) = key(&matched) { positions.entry(key).or_default().push(candidates.len()); }
        let score = search.lexical_ranks.get(index).copied().flatten()
            .map_or(0.0, |rank| 1.0 / (60.0 + bounded_f64(rank)));
        candidates.push((score, matched, lexical_anchor == Some(index)));
    }
    for (rank, mut matched) in semantic.into_iter().enumerate() {
        let score = 1.0 / (60.0 + bounded_f64(rank + 1));
        let position = key(&matched).and_then(|key| positions.get(&key)).filter(|positions| positions.len() == 1)
            .map(|positions| positions[0]);
        if let Some(index) = position {
            candidates[index].0 += score;
            candidates[index].1.source_association = matched.source_association.take();
        } else {
            matched.exact = false;
            candidates.push((score, matched, false));
        }
    }
    // A word in a prose question does not select a symbol; its lexical vote
    // already participates in the fused rank alongside semantic evidence.
    candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
    if let Some(index) = candidates.iter().position(|candidate| candidate.2).filter(|index| *index >= RICH_TARGET_LIMIT) {
        let anchor = candidates.remove(index);
        candidates.insert(RICH_TARGET_LIMIT - 1, anchor);
        search.diagnostics.push(LEXICAL_RICH_SLOT_NOTICE.into());
    }
    if ambiguous > 0 {
        search.complete = false;
        search.diagnostics.push(format!("{ambiguous} semantic graph candidates share syntax extents; retained separately without a fusion association"));
    }
    if candidates.len() > MAX_CANDIDATES {
        let omitted = candidates.len() - MAX_CANDIDATES;
        candidates.truncate(MAX_CANDIDATES);
        search.complete = false;
        search.diagnostics.push(format!("fused candidate cap omitted {omitted} candidates; they are not retained for continuation"));
    }
    search.result.matches = candidates.into_iter().map(|(_, matched, _)| matched).chain(mentions).collect();
    search.lexical_ranks.clear();
    search.result.definitions = search.result.matches.iter().filter(|matched| matched.is_definition).count();
    search.result.total_found = search.result.matches.len();
    search.result.facet_totals.definitions = search.result.definitions;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fusion_search(result: SearchResult, lexical_ranks: Vec<Option<usize>>) -> FuzzySearch {
        FuzzySearch { result, lexical_ranks, focus:None, normalized_terms:vec![], term_counts:vec![("question".into(),0)],
            nearest_fallback:false, term_fallbacks:vec![], complete:true, diagnostics:vec![] }
    }

    fn semantic_match(mut matched: Match, id: &str) -> Match {
        let syntax = matched.syntax_key().map(|(start,end,kind)| crate::tsjs_source::Identity {
            bytes:start..end, syntax_kind:kind.into(),
        });
        matched.source_association = Some(crate::types::SourceAssociation { syntax, graph_node_id:Some(id.into()) });
        matched.exact = false;
        matched
    }

    #[test]
    fn semantic_fusion_uses_rust_syntax_not_graph_display_qualification() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        std::fs::write(root.join("main.rs"), "/*😀*/ fn persist() {} fn other() {}\n").unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let mut lexical = search("persist", &root, &[], crate::walk::Visibility::Project, Arc::default(), &context).unwrap();
        assert_eq!(lexical.result.matches.len(), 1);
        assert!(lexical.result.matches[0].declaration.is_none());
        assert!(lexical.result.matches[0].syntax_key().is_some());
        let mut semantic = semantic_match(lexical.result.matches[0].clone(), "graph-persist");
        semantic.def_name = Some("Owner::persist".into());
        let before = lexical.term_counts.clone();
        fuse_semantic(&mut lexical, vec![semantic]);
        assert_eq!(lexical.result.matches.len(), 1);
        assert_eq!(lexical.result.matches[0].def_name.as_deref(), Some("persist"));
        assert!(lexical.result.matches[0].exact, "fusion must preserve a real lexical exact fact");
        assert_eq!(lexical.result.matches[0].graph_node_id(), Some("graph-persist"));
        assert_eq!(lexical.term_counts, before);
    }

    #[test]
    fn semantic_fusion_retains_ambiguous_and_unassociated_candidates_separately() {
        let mut result = parsed_result("function persist() {}\n");
        result.query = "durable requests".into();
        let first = semantic_match(result.matches[0].clone(), "first");
        let second = semantic_match(result.matches[0].clone(), "second");
        let mut search = fusion_search(result.clone(), vec![Some(1)]);
        fuse_semantic(&mut search, vec![first,second]);
        assert_eq!(search.result.matches.len(), 3);
        assert!(!search.complete);
        assert_eq!(search.result.matches.iter().map(super::super::lanes::target_key).collect::<HashSet<_>>().len(), 3);
        let mut unassociated = semantic_match(result.matches[0].clone(), "unassociated");
        unassociated.source_association.as_mut().unwrap().syntax = None;
        let mut search = fusion_search(result, vec![Some(1)]);
        fuse_semantic(&mut search, vec![unassociated]);
        assert_eq!(search.result.matches.len(), 2, "matching names and line ranges are not a merge proof");
    }

    #[test]
    fn semantic_fusion_does_not_award_nearest_fallback_a_lexical_vote_or_change_pipe_focus() {
        let mut result = parsed_result("function nearby() {} function actual() {}\n");
        result.query = "zxqv blorf".into();
        let semantic = semantic_match(result.matches.pop().unwrap(), "actual");
        let mut search = fusion_search(result.clone(), vec![None]);
        search.nearest_fallback = true;
        fuse_semantic(&mut search, vec![semantic.clone()]);
        assert_eq!(search.result.matches[0].graph_node_id(), Some("actual"));
        assert!(search.nearest_fallback);
        assert_eq!(search.term_counts, vec![("question".into(),0)]);
        for focused in [false,true] {
            let mut search = fusion_search(result.clone(), vec![None]);
            if focused { search.focus = Some(serde_json::json!({"target":"input.ts::nearby","status":"ok"})); }
            else { search.result.query = "nearby|actual".into(); }
            fuse_semantic(&mut search, vec![semantic.clone()]);
            assert_eq!(search.result.matches.len(), 1);
            assert_eq!(search.result.matches[0].def_name.as_deref(), Some("nearby"));
        }
    }

    #[test]
    fn semantic_fusion_keeps_best_real_lexical_definition_in_fifth_rich_slot() {
        let mut result = parsed_result("function anchor() {} function vectorA() {} function vectorB() {} function vectorC() {} function vectorD() {} function vectorE() {}");
        result.query = "how does the selected operation work".into();
        let original = result.matches.iter().map(|matched| matched.def_name.clone().unwrap()).collect::<Vec<_>>();
        assert_eq!(original, ["anchor", "vectorA", "vectorB", "vectorC", "vectorD", "vectorE"]);
        let semantic = result.matches.iter().skip(1).enumerate()
            .map(|(index, matched)| semantic_match(matched.clone(), &format!("vector-{index}"))).collect::<Vec<_>>();
        let ranks = (1..=6).map(Some).collect();
        let mut fused = fusion_search(result.clone(), ranks);
        fuse_semantic(&mut fused, semantic.clone());
        let names = fused.result.matches.iter().map(|matched| matched.def_name.as_deref().unwrap()).collect::<Vec<_>>();
        assert_eq!(names, ["vectorA", "vectorB", "vectorC", "vectorD", "anchor", "vectorE"]);
        assert_eq!(rich_targets(&fused.result).last().unwrap().def_name.as_deref(), Some("anchor"));
        assert_eq!(fused.result.matches.len(), 6, "the former fifth candidate remains available for continuation");
        assert!(fused.complete, "moving a retained candidate does not make the collection incomplete");
        assert!(fused.diagnostics.iter().any(|message| message.contains("fifth rich slot") && message.contains("continuation")));

        let mut focused = fusion_search(result.clone(), (1..=6).map(Some).collect());
        focused.focus = Some(serde_json::json!({"evidence":["callers"],"status":"unavailable"}));
        fuse_semantic(&mut focused, semantic.clone());
        assert_eq!(focused.result.matches.iter().map(super::super::lanes::target_key).collect::<Vec<_>>(),
            fused.result.matches.iter().map(super::super::lanes::target_key).collect::<Vec<_>>(),
            "evidence emphasis cannot change fused candidate ordering");

        let mut targeted = fusion_search(result.clone(), (1..=6).map(Some).collect());
        targeted.focus = Some(serde_json::json!({"target":"input.ts::anchor","status":"ok"}));
        fuse_semantic(&mut targeted, semantic.clone());
        assert_eq!(targeted.result.matches.iter().map(|matched| matched.def_name.as_deref().unwrap()).collect::<Vec<_>>(),
            original.iter().map(String::as_str).collect::<Vec<_>>(), "an explicit source target must not fuse");

        let mut fallback = fusion_search(result.clone(), (1..=6).map(Some).collect());
        fallback.nearest_fallback = true;
        fuse_semantic(&mut fallback, semantic.clone());
        assert_eq!(fallback.result.matches[5].def_name.as_deref(), Some("anchor"),
            "nearest-name fallback explicitly skips reservation even when a synthetic candidate carries a stale lexical rank");
        assert!(!fallback.diagnostics.iter().any(|message| message.contains("fifth rich slot")));

        let mut already = fusion_search(result, (1..=6).map(Some).collect());
        let mut semantic_with_anchor = vec![semantic_match(already.result.matches[0].clone(), "anchor")];
        semantic_with_anchor.extend(semantic);
        fuse_semantic(&mut already, semantic_with_anchor);
        assert_eq!(already.result.matches[0].def_name.as_deref(), Some("anchor"));
        assert!(!already.diagnostics.iter().any(|message| message.contains("fifth rich slot")));
    }

    #[test]
    fn prose_fusion_uses_both_ranks_before_incidental_query_word_names() {
        let mut result = parsed_result("function fitReadText() { const retry = true; return retry; } function replaceRetryCapsule() { return true; }");
        let named = |name: &str| result.matches.iter()
            .find(|matched| matched.def_name.as_deref() == Some(name)).unwrap().clone();
        let target = named("replaceRetryCapsule");
        let mut retry = named("retry");
        let parent = named("fitReadText");
        retry.exact = true; // A genuine lexical name fact is still retained after fusion.
        result.matches = vec![target.clone(), retry.clone(), parent];
        let semantic = vec![semantic_match(target.clone(), "graph-storage"), semantic_match(retry.clone(), "graph-read-retry")];
        let fuse = |query: &str| {
            let mut search = fusion_search(result.clone(), vec![Some(1), Some(2), Some(3)]);
            search.result.query = query.into();
            fuse_semantic(&mut search, semantic.clone());
            search
        };
        // Lexical rank 1 + semantic rank 1 outranks lexical 2 + semantic 2.
        // The raw word `retry` in a prose question must not reverse that order.
        let fixed = fuse("Why can an edit leave no retry capsule?");
        assert_eq!(fixed.result.matches[0].def_name.as_deref(), Some("replaceRetryCapsule"));
        assert_eq!(fixed.result.matches[1].def_name.as_deref(), Some("retry"));
        assert!(fixed.result.matches[1].exact);
        assert_eq!(fixed.result.matches[0].graph_node_id(), Some("graph-storage"));
        assert_eq!(fixed.result.matches[1].graph_node_id(), Some("graph-read-retry"));
        assert_eq!(rich_targets(&fixed.result).iter().map(|matched| matched.def_name.as_deref()).collect::<Vec<_>>(),
            [Some("replaceRetryCapsule"), Some("fitReadText")], "the retry binding's rich carrier is not an independently ranked function");
        for question in ["Why would the edit retry", "Why would the edit retry?"] {
            let search = fuse(question);
            assert_eq!(search.result.matches[0].def_name.as_deref(), Some("replaceRetryCapsule"),
                "terminal question punctuation must not toggle absolute name priority: {question}");
            assert!(search.result.matches[1].exact);
        }
    }

    #[test]
    fn semantic_syntax_association_refuses_widened_and_same_row_ambiguous_outline_spans() {
        let content = "/*😀*/ fn same() {} fn same() {}";
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&tree_sitter_rust::LANGUAGE.into()).unwrap();
        let tree = parser.parse(content, None).unwrap();
        let first = content.find("fn same").unwrap();
        let end = first + "fn same() {}".len();
        assert!(syntax_identity_at(tree.root_node(), content, crate::types::Lang::Rust, first..end).is_some());
        assert!(syntax_identity_at(tree.root_node(), content, crate::types::Lang::Rust, 0..end).is_none());
        let entries = crate::lang::outline::walk_top_level(tree.root_node(), &[content], crate::types::Lang::Rust);
        let mut cursor = tree.root_node().walk();
        let nodes = tree.root_node().named_children(&mut cursor).filter_map(|node| definition_name(node, &[content], crate::types::Lang::Rust).map(|name| (name,node))).collect::<Vec<_>>();
        assert_eq!(entries.len(), 2);
        assert!(outline_node(&entries[0], &nodes).is_none());
    }

    fn parsed_result(source: &str) -> SearchResult {
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()).unwrap();
        let tree = parser.parse(source, None).unwrap();
        assert!(!tree.root_node().has_error());
        let matches = super::super::declarations::collect(tree.root_node(), source)
            .iter()
            .map(|declaration| declaration.to_match(
                Path::new("input.ts"), source, source.lines().count() as u32, SystemTime::UNIX_EPOCH,
            ))
            .collect::<Vec<_>>();
        SearchResult {
            query: "local value".into(),
            scope: PathBuf::from("."),
            total_found: matches.len(),
            definitions: matches.len(),
            usages: 0,
            facet_totals: FacetTotals { definitions: matches.len(), ..FacetTotals::default() },
            matches,
            sources: Arc::new(OperationSources::default()),
        }
    }

    #[test]
    fn rich_targets_group_existing_sixth_parent_without_backfill_or_match_mutation() {
        let mut result = parsed_result("function operation(input: { parameter: number }) { const first = 1; const second = 2; } function spareA() {} function spareB() {} function spareC() {} function filler() {}");
        let named = |name: &str| result.matches.iter()
            .find(|matched| matched.def_name.as_deref() == Some(name)).unwrap().clone();
        let ordered = ["first", "parameter", "spareA", "spareB", "spareC", "operation", "filler"]
            .map(named).to_vec();
        result.matches = ordered;
        // A real Markdown heading occupies an ordinary seed slot.
        let section = crate::read::outline::markdown::structure("# Guide\n").unwrap().sections.remove(0);
        result.matches[2].path = PathBuf::from("guide.md");
        result.matches[2].line = section.heading_start_line;
        result.matches[2].text = "# Guide".into();
        result.matches[2].def_name = Some(section.title);
        result.matches[2].def_range = Some((section.heading_start_line, section.own_end_line));
        result.matches[2].declaration = None;
        let before = result.matches.iter()
            .map(|matched| (matched.path.clone(), matched.def_name.clone(), matched.line)).collect::<Vec<_>>();
        let selected = rich_targets(&result);
        assert_eq!(selected.iter().map(|matched| matched.def_name.as_deref().unwrap()).collect::<Vec<_>>(),
            ["operation", "Guide", "spareB", "spareC"]);
        assert!(std::ptr::eq(selected[0], &result.matches[5]));
        assert_eq!(before, result.matches.iter()
            .map(|matched| (matched.path.clone(), matched.def_name.clone(), matched.line)).collect::<Vec<_>>());
        // Selecting the same parent directly as well must not repeat it.
        result.matches.swap(1, 5);
        assert_eq!(rich_targets(&result).len(), 4);
        // Usage rows do not consume any of the five definition slots.
        let mut usage = result.matches[0].clone();
        usage.is_definition = false;
        result.matches.insert(0, usage);
        assert_eq!(rich_targets(&result).iter().map(|matched| matched.def_name.as_deref().unwrap()).collect::<Vec<_>>(),
            ["operation", "Guide", "spareB", "spareC"]);
    }

    #[test]
    fn rich_targets_keep_same_name_same_line_bindings_in_distinct_methods() {
        let mut result = parsed_result("class Store { left() { const proof = 1; } right() { const proof = 2; } } function spareA() {} function spareB() {} function spareC() {}");
        let proofs = result.matches.iter()
            .filter(|matched| matched.def_name.as_deref() == Some("proof")).cloned().collect::<Vec<_>>();
        assert_eq!(proofs.len(), 2);
        assert_eq!(proofs[0].line, proofs[1].line);
        assert_ne!(proofs[0].declaration.as_ref().unwrap().region().parent,
            proofs[1].declaration.as_ref().unwrap().region().parent);
        let named = |name: &str| result.matches.iter()
            .find(|matched| matched.def_name.as_deref() == Some(name)).unwrap().clone();
        let mut ordered = proofs;
        ordered.extend(["spareA", "spareB", "spareC", "left", "right"].map(named));
        result.matches = ordered;
        assert_eq!(rich_targets(&result).iter().map(|matched| matched.def_name.as_deref().unwrap()).collect::<Vec<_>>(),
            ["left", "right", "spareA", "spareB", "spareC"]);
        // Identical parser spans in another file are not this binding's parent.
        result.matches[5].path = PathBuf::from("other.ts");
        assert!(std::ptr::eq(rich_targets(&result)[0], &result.matches[0]));
        result.matches[6].is_definition = false;
        assert!(std::ptr::eq(rich_targets(&result)[1], &result.matches[1]));
    }

    #[test]
    fn rich_targets_leave_nonlocal_unrepresented_and_non_phrase_seeds_alone() {
        let mut result = parsed_result("const moduleValue = 0; class Store { field = 0; method() { (() => { const hidden = 1; })(); } } function missing() { const absent = 1; } function host() { const container = { key: 1 }; }");
        let named = |name: &str| result.matches.iter()
            .find(|matched| matched.def_name.as_deref() == Some(name)).unwrap().clone();
        let ordered = ["moduleValue", "field", "hidden", "absent", "container", "Store", "method", "host"]
            .map(named).to_vec();
        result.matches = ordered;
        assert!(result.matches[4].declaration.as_ref().unwrap().region().body.is_some());
        let selected = rich_targets(&result);
        assert_eq!(selected.len(), 5);
        assert!(selected.iter().zip(&result.matches[..5])
            .all(|(actual, expected)| std::ptr::eq(*actual, expected)));
        let mut eligible = parsed_result("function operation() { const first = 1; const second = 2; }");
        eligible.matches.rotate_left(1);
        for query in ["first|second", "first | second", "first", " first "] {
            eligible.query = query.into();
            let selected = rich_targets(&eligible);
            assert_eq!(selected.len(), 3);
            assert!(selected.iter().zip(&eligible.matches)
                .all(|(actual, expected)| std::ptr::eq(*actual, expected)));
        }
        eligible.query = "first\tsecond".into();
        assert_eq!(rich_targets(&eligible).len(), 1);
    }

    #[test]
    fn normalization_removes_question_scaffolding_and_splits_identifiers() {
        assert_eq!(
            normalize_terms("where is token expiry handled"),
            vec!["token", "expiry"]
        );
        assert_eq!(
            normalize_terms("token|expiry|backoff"),
            vec!["token", "expiry", "backoff"]
        );
        assert_eq!(
            normalize_terms("scheduleTokenRenewal"),
            vec!["schedule", "token", "renewal"]
        );
        assert_eq!(normalize_terms("find"), ["find"]);
        assert_eq!(normalize_terms("findCache"), ["find", "cache"]);
        assert_eq!(normalize_terms("find|show"), ["find", "show"]);
        assert_eq!(normalize_terms("where is"), ["where", "is"]);
    }

    #[test]
    fn ranked_collection_retains_candidates_beyond_the_presentation_window() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let text = (0..137).map(|index| format!("function owner{index}() {{ return 'needle'; }}\n")).collect::<String>();
        std::fs::write(root.join("owners.ts"), &text).unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let result = search("needle", &root, &[], crate::walk::Visibility::Project,
            Arc::new(OperationSources::default()), &context).unwrap();
        assert_eq!(result.result.matches.len(), 137);
        assert_eq!(result.result.total_found, 137);
        let candidates = result.result.matches.iter().collect::<Vec<_>>();
        let identities = candidates.iter().map(|matched| matched.declaration.as_ref().unwrap().key()).collect::<HashSet<_>>();
        assert_eq!(identities.len(), 137);
        for matched in candidates {
            assert_eq!(matched.text, text.lines().nth(matched.line as usize - 1).unwrap());
        }
    }

    #[test]
    fn edit_distance_is_bounded_and_deterministic() {
        assert_eq!(edit_distance("procesbatchlarge", "processbatchlarge"), 1);
        assert_eq!(edit_distance("cache", "cache"), 0);
        assert_eq!(edit_distance("cache", "token"), 5);
    }

    #[test]
    fn tokenize_splits_camel_case_acronyms_and_digits() {
        assert_eq!(tokenize("HTTPServer2"), vec!["http", "server", "2"]);
        assert_eq!(tokenize("v2_api"), vec!["v", "2", "api"]);
        assert_eq!(tokenize("parseJSONResponse"), vec!["parse", "json", "response"]);
    }

    #[test]
    fn bm25f_wand_and_proximity_rank_exact_multi_term_candidate_first_over_large_corpus() {
        let mut candidates = Vec::new();
        for i in 0..600usize {
            candidates.push(Candidate {
                path: PathBuf::from(format!("src/mod_{i}.rs")),
                path_terms: vec!["src".into(), "mod".into(), i.to_string()],
                line: 1,
                end: 10,
                name: format!("helper_{i}"),
                qualified_name: format!("helper_{i}"),
                source_line: format!("fn helper_{i}() {{}}"),
                signature: format!("fn helper_{i}()"),
                doc: if i % 7 == 0 { "http handler".into() } else { "utility".into() },
                body: "let x = 1; ".repeat(20),
                file_lines: 20,
                mtime: SystemTime::UNIX_EPOCH,
                kind: Some(OutlineKind::Function),
                score: 0.0,
                fallback_terms: HashSet::new(),
                lexical_rank: None,
                source_association: None,
                declaration: None,
                is_generated_file: false,
            });
        }
        candidates[420].name = "HTTPServer2".into();
        candidates[420].qualified_name = "HTTPServer2".into();
        candidates[420].signature = "struct HTTPServer2".into();
        candidates[420].doc = "handles http server 2 connections".into();

        let terms = normalize_terms("http server 2");
        let counts = score_candidates(&mut candidates, &terms);
        assert!(counts.iter().any(|(t, c)| t == "server" && *c >= 1));
        let best_idx = candidates
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.score.total_cmp(&b.score))
            .unwrap()
            .0;
        assert_eq!(best_idx, 420, "WAND + BM25F must rank HTTPServer2 first");
    }
}

/// Single supplied file, using the same candidate fields as lexical discovery.
/// No walker/cache/metadata access: the path is only a language and input label.
#[cfg(feature = "napi-addon")]
pub(crate) fn project_semantic_inputs(path: &str, content: &str, owners: &[crate::semantic::InputOwner],
    context: &OperationContext) -> Result<Vec<serde_json::Value>, String> {
    use serde_json::json;
    let unavailable = |status: &str| owners.iter().map(|owner| json!({"id":owner.id,"status":status})).collect();
    let path_label = Path::new(path);
    let FileType::Code(lang) = crate::lang::detect_file_type(path_label) else { return Ok(unavailable("unsupported")); };
    let Some(grammar) = crate::lang::outline::outline_language(lang) else { return Ok(unavailable("unsupported")); };
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).map_err(|error| error.to_string())?;
    context.check().map_err(|error| error.to_string())?;
    let Some(tree) = parser.parse(content, None) else { return Ok(unavailable("unsupported")); };
    context.check().map_err(|error| error.to_string())?;
    let has_syntax_errors = tree.root_node().has_error();
    // TS/JS semantic publication requires a clean source-facts parse. Legacy
    // outlines can still describe exact healthy owners beside root-level errors.
    if has_syntax_errors && super::declarations::supports(lang) {
        return Ok(unavailable("invalid_syntax"));
    }
    let spans = owners.iter().filter_map(|owner| owner.span(content)).collect::<Vec<_>>();
    let mut ambiguous_spans = Vec::new();
    let candidates = if super::declarations::supports(lang) {
        collect_ts_candidates(path_label, content, &tree, SystemTime::UNIX_EPOCH, &[], Some(&spans))
    } else {
        let lines = content.lines().collect::<Vec<_>>();
        let entries = crate::lang::outline::walk_top_level(tree.root_node(), &lines, lang);
        let mut pending = vec![tree.root_node()];
        let mut nodes = Vec::new();
        while let Some(node) = pending.pop() {
            context.check().map_err(|error| error.to_string())?;
            if let Some(name) = definition_name(node, &lines, lang) { nodes.push((name, node)); }
            let mut cursor = node.walk();
            pending.extend(node.named_children(&mut cursor));
        }
        for span in &spans {
            if let Some((name, node)) = nodes.iter().find(|(_, node)| node.byte_range() == *span) {
                if nodes.iter().filter(|(other_name, other)| other_name == name
                    && other.start_position().row == node.start_position().row
                    && other.end_position().row == node.end_position().row).take(2).count() > 1 {
                    ambiguous_spans.push(span.clone());
                }
            }
        }
        let mut candidates = Vec::new();
        collect_outline(&entries, "", path_label, &lines, content, &nodes, lines.len() as u32,
            SystemTime::UNIX_EPOCH, &mut candidates, false, &[], &mut 0, Some(&spans), false);
        candidates
    };
    let mut results = Vec::with_capacity(owners.len());
    for owner in owners {
        context.check().map_err(|error| error.to_string())?;
        let mut result = json!({"id":owner.id,"status":if has_syntax_errors { "invalid_syntax" } else { "unsupported" }});
        let Some(span) = owner.span(content) else {
            result["status"] = json!("invalid_extent"); results.push(result); continue;
        };
        let identity = |candidate: &Candidate| candidate.declaration.as_ref().map(|d| d.region().id.clone())
            .or_else(|| candidate.source_association.as_ref().and_then(|a| a.syntax.clone()));
        let matching = candidates.iter().filter(|c| identity(c).is_some_and(|id| id.bytes == span)).collect::<Vec<_>>();
        if matching.len() > 1 || ambiguous_spans.contains(&span) { result["status"] = json!("ambiguous"); }
        else if let Some(candidate) = matching.first() {
            let syntax = identity(candidate).expect("selected exact syntax");
            if has_syntax_errors {
                let mut node = tree.root_node().descendant_for_byte_range(span.start, span.end - 1);
                while node.is_some_and(|node| node.byte_range() != span || node.kind() != syntax.syntax_kind) {
                    context.check().map_err(|error| error.to_string())?;
                    node = node.and_then(|node| node.parent());
                }
                let mut healthy = node.is_some();
                // Refuse recovery in the owner or any enclosing declaration/body.
                // Only the file root may have an unrelated erroneous sibling.
                while let Some(current) = node.filter(|node| node.parent().is_some()) {
                    context.check().map_err(|error| error.to_string())?;
                    if current.has_error() || current.is_error() || current.is_missing() {
                        healthy = false;
                        break;
                    }
                    node = current.parent();
                }
                if !healthy {
                    result["status"] = json!("invalid_syntax");
                    results.push(result);
                    continue;
                }
            }
            let kind = semantic_source_kind(candidate, &tree, content);
            if kind.is_none() { result["status"] = json!("unsupported"); }
            else if kind.is_some_and(|kind| kind.name() != owner.kind) { result["status"] = json!("kind_mismatch"); }
            else if let Some(kind) = kind {
                let kind = kind.name();
                let input = json!([crate::semantic::REPRESENTATION, path, candidate.qualified_name, kind,
                    candidate.signature, candidate.doc, candidate.body]).to_string();
                result["syntax"] = json!({"startByte":syntax.bytes.start,"endByte":syntax.bytes.end,"kind":syntax.syntax_kind});
                result["coverage"] = json!(if candidate.declaration.is_some() { "tsjs-source-owned" } else { "legacy-outline-owned" });
                if input.len() > crate::semantic::MAX_TEXT_BYTES { result["status"] = json!("oversized"); }
                else { result["status"] = json!("ok"); result["input"] = json!(input); }
            }
        }
        results.push(result);
    }
    Ok(results)
}

#[cfg(feature = "napi-addon")]
fn semantic_source_kind(candidate: &Candidate, tree: &tree_sitter::Tree, content: &str) -> Option<crate::semantic::OwnerKind> {
    use crate::semantic::OwnerKind;
    use crate::tsjs_source::Kind;
    if let Some(declaration) = &candidate.declaration {
        return match declaration.region().kind {
            Kind::Function => Some(OwnerKind::Function), Kind::Method | Kind::MethodSignature => Some(OwnerKind::Method),
            Kind::Class => Some(OwnerKind::Class), Kind::Interface => Some(OwnerKind::Interface), Kind::Enum => Some(OwnerKind::Enum),
            Kind::TypeAlias => Some(OwnerKind::TypeAlias), Kind::Namespace => Some(OwnerKind::Namespace),
            Kind::Field | Kind::PropertySignature => Some(OwnerKind::Property),
            Kind::Binding => {
                let identity = &declaration.region().id;
                let span = &identity.bytes;
                let mut node = tree.root_node().descendant_for_byte_range(span.start, span.end.saturating_sub(1));
                while node.is_some_and(|node| node.kind() != identity.syntax_kind || node.byte_range() != *span) {
                    node = node.and_then(|node| node.parent());
                }
                let constant = node.and_then(|node| node.parent()).and_then(|node| node.child(0))
                    .is_some_and(|token| token.utf8_text(content.as_bytes()).ok() == Some("const"));
                Some(if constant { OwnerKind::Constant } else { OwnerKind::Variable })
            }
            _ => None,
        };
    }
    // Legacy outlines share a callable display kind; semantic owners must retain
    // the grammar's explicit method distinction rather than accepting a function row.
    if candidate.source_association.as_ref().and_then(|association| association.syntax.as_ref())
        .is_some_and(|syntax| matches!(syntax.syntax_kind.as_str(), "method_declaration" | "method_definition")) {
        return Some(OwnerKind::Method);
    }
    match candidate.kind {
        Some(OutlineKind::Function) => Some(OwnerKind::Function), Some(OutlineKind::Class) => Some(OwnerKind::Class),
        Some(OutlineKind::Struct) => Some(OwnerKind::Struct), Some(OutlineKind::Interface) => Some(OwnerKind::Interface),
        Some(OutlineKind::TypeAlias) => Some(OwnerKind::TypeAlias), Some(OutlineKind::Enum) => Some(OwnerKind::Enum),
        Some(OutlineKind::Constant) => Some(OwnerKind::Constant), Some(OutlineKind::Variable | OutlineKind::ImmutableVariable) => Some(OwnerKind::Variable),
        Some(OutlineKind::Property) => Some(OwnerKind::Property), Some(OutlineKind::Module) => Some(OwnerKind::Module), _ => None,
    }
}
