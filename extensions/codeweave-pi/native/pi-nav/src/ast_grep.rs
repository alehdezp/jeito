//! 17-language native Tree-sitter (`0.26`) Structural AST Pattern Matcher & Call/JSX Shape Analyzer.
//!
//! Supports:
//! - `$IDENT`   — single named AST node capture (enforces equal trimmed text when repeated!)
//! - `$$$IDENT` — variadic sequence capture (`0..N` named siblings in arg/param/stmt/JSX lists)
//! - `$_`       — anonymous single-node wildcard
//! - Exact byte-span captures (`start_byte`, `end_byte`, `start_line`, `end_line`, `text`)
//! - Native AST Call/JSX Shape Classification (`Shape A`, `Shape B`, `Residue`)

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use globset::{Glob, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use serde::Serialize;
use serde_json::{json, Value};

use crate::dispatch::OperationContext;
use crate::lang::detection::{is_binary, is_generated_by_name, is_minified_by_name};
use crate::lang::outline::outline_language;
use crate::lang::detect_file_type;
use crate::types::{FileType, Lang};
use crate::walk::{self, EntryKind, Visibility, WalkOptions};

const MAX_AST_FILE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
enum MetavarKind {
    Single(String),
    Multi(String),
    Wildcard,
}

#[derive(Debug, Clone)]
struct MetavarPlan {
    rewritten: String,
    tokens: HashMap<String, MetavarKind>,
    literal_anchors: Vec<String>,
    has_repeated_metavars: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AstCapture {
    pub text: String,
    pub start_byte: usize,
    pub end_byte: usize,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(skip_serializing_if = "is_false")]
    pub is_multi: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AstMatch {
    pub file: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start_byte: usize,
    pub end_byte: usize,
    pub kind: String,
    pub text: String,
    pub captures: BTreeMap<String, AstCapture>,
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Rewrite `$VAR`, `$$$ARGS`, and `$_` metavariables into valid identifier placeholders
/// outside quoted string literals, while extracting longest literal anchors for SIMD prefiltering.
fn build_metavar_plan(pattern: &str) -> MetavarPlan {
    let bytes = pattern.as_bytes();
    let len = bytes.len();
    let mut rewritten = String::with_capacity(len + 32);
    let mut tokens: HashMap<String, MetavarKind> = HashMap::new();
    let mut seen_mv_names: HashSet<String> = HashSet::new();
    let mut has_repeated_metavars = false;
    let mut idx = 0usize;
    let mut mv_counter = 0usize;
    let mut quote: Option<u8> = None;

    // Also collect non-metavar identifier/literal tokens as fast SIMD prefilter anchors.
    let mut literal_anchors: Vec<String> = Vec::new();
    let mut cur_anchor = String::new();
    let flush_anchor = |cur: &mut String, anchors: &mut Vec<String>| {
        if cur.len() >= 2 {
            anchors.push(std::mem::take(cur));
        } else {
            cur.clear();
        }
    };

    while idx < len {
        let b = bytes[idx];
        if let Some(q) = quote {
            if b == b'\\' && idx + 1 < len {
                rewritten.push('\\');
                idx += 1;
                let escaped = pattern[idx..].chars().next().unwrap();
                rewritten.push(escaped);
                idx += escaped.len_utf8();
                continue;
            }
            let ch = pattern[idx..].chars().next().unwrap();
            rewritten.push(ch);
            if b == q {
                quote = None;
            }
            idx += ch.len_utf8();
            continue;
        }

        // Escape literal `\$`
        if b == b'\\' && idx + 1 < len && bytes[idx + 1] == b'$' {
            flush_anchor(&mut cur_anchor, &mut literal_anchors);
            rewritten.push('$');
            idx += 2;
            continue;
        }

        if b == b'"' || b == b'\'' || b == b'`' {
            flush_anchor(&mut cur_anchor, &mut literal_anchors);
            quote = Some(b);
            rewritten.push(b as char);
            idx += 1;
            continue;
        }

        let prev_is_ident = idx > 0 && is_ident_cont(bytes[idx - 1]);
        if b == b'$' && !prev_is_ident {
            // Check `$$$NAME` or bare `$$$`
            if idx + 2 < len && bytes[idx + 1] == b'$' && bytes[idx + 2] == b'$' {
                flush_anchor(&mut cur_anchor, &mut literal_anchors);
                let mut end = idx + 3;
                if end < len && is_ident_start(bytes[end]) {
                    end += 1;
                    while end < len && is_ident_cont(bytes[end]) {
                        end += 1;
                    }
                }
                let name = pattern[idx + 3..end].to_string();
                if !name.is_empty() && !seen_mv_names.insert(name.clone()) {
                    has_repeated_metavars = true;
                }
                let placeholder = format!("__PI_MV_M_{mv_counter}__");
                mv_counter += 1;
                tokens.insert(placeholder.clone(), MetavarKind::Multi(name));
                rewritten.push_str(&placeholder);
                idx = end;
                continue;
            }
            // Check `$_` wildcard
            if idx + 1 < len
                && bytes[idx + 1] == b'_'
                && (idx + 2 >= len || !is_ident_cont(bytes[idx + 2]))
            {
                flush_anchor(&mut cur_anchor, &mut literal_anchors);
                let placeholder = format!("__PI_MV_W_{mv_counter}__");
                mv_counter += 1;
                tokens.insert(placeholder.clone(), MetavarKind::Wildcard);
                rewritten.push_str(&placeholder);
                idx += 2;
                continue;
            }
            // Check `$NAME`
            if idx + 1 < len && is_ident_start(bytes[idx + 1]) {
                flush_anchor(&mut cur_anchor, &mut literal_anchors);
                let mut end = idx + 2;
                while end < len && is_ident_cont(bytes[end]) {
                    end += 1;
                }
                let name = pattern[idx + 1..end].to_string();
                if !name.is_empty() && !seen_mv_names.insert(name.clone()) {
                    has_repeated_metavars = true;
                }
                let placeholder = format!("__PI_MV_S_{mv_counter}__");
                mv_counter += 1;
                tokens.insert(placeholder.clone(), MetavarKind::Single(name));
                rewritten.push_str(&placeholder);
                idx = end;
                continue;
            }
        }

        if is_ident_cont(b) {
            cur_anchor.push(b as char);
        } else {
            flush_anchor(&mut cur_anchor, &mut literal_anchors);
        }
        // Handle multi-byte UTF-8 safely
        let ch = pattern[idx..].chars().next().unwrap();
        rewritten.push(ch);
        idx += ch.len_utf8();
    }
    flush_anchor(&mut cur_anchor, &mut literal_anchors);

    // Filter out tiny generic keywords from SIMD prefilter anchors to stay high-signal.
    const SKIP_ANCHORS: &[&str] = &[
        "if", "in", "as", "fn", "do", "of", "or", "is", "to", "by", "on", "let", "var", "const",
        "for", "def", "pub", "use", "new", "try", "not", "and", "end", "mut", "ref", "val", "fun",
    ];
    literal_anchors.retain(|a| !SKIP_ANCHORS.contains(&a.as_str()));
    literal_anchors.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    literal_anchors.dedup();
    literal_anchors.truncate(3);

    MetavarPlan {
        rewritten,
        tokens,
        literal_anchors,
        has_repeated_metavars,
    }
}

fn lang_from_name(raw: &str) -> Option<Lang> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "rs" | "rust" => Some(Lang::Rust),
        "ts" | "typescript" => Some(Lang::TypeScript),
        "tsx" => Some(Lang::Tsx),
        "js" | "jsx" | "mjs" | "cjs" | "javascript" => Some(Lang::JavaScript),
        "py" | "pyi" | "python" => Some(Lang::Python),
        "go" | "golang" => Some(Lang::Go),
        "java" => Some(Lang::Java),
        "scala" | "sc" => Some(Lang::Scala),
        "c" | "h" => Some(Lang::C),
        "cpp" | "cxx" | "cc" | "hpp" | "c++" => Some(Lang::Cpp),
        "rb" | "ruby" => Some(Lang::Ruby),
        "php" => Some(Lang::Php),
        "cs" | "csharp" | "c#" => Some(Lang::CSharp),
        "swift" => Some(Lang::Swift),
        "kt" | "kts" | "kotlin" => Some(Lang::Kotlin),
        "ex" | "exs" | "elixir" => Some(Lang::Elixir),
        "sh" | "bash" | "shell" => Some(Lang::Bash),
        _ => None,
    }
}

struct ParsedPattern {
    source: String,
    tree: tree_sitter::Tree,
    root_byte_start: usize,
    root_byte_end: usize,
    root_kind: String,
}

fn wrapper_templates(lang: Lang, pat: &str) -> Vec<(String, usize, usize)> {
    let mut out = Vec::new();
    let trimmed = pat.trim();
    // 1. Direct parse
    out.push((trimmed.to_string(), 0, trimmed.len()));

    let push_wrap = |out: &mut Vec<(String, usize, usize)>, prefix: &str, suffix: &str| {
        let mut s = String::with_capacity(prefix.len() + trimmed.len() + suffix.len());
        s.push_str(prefix);
        let start = s.len();
        s.push_str(trimmed);
        let end = s.len();
        s.push_str(suffix);
        out.push((s, start, end));
    };

    match lang {
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
            push_wrap(&mut out, "(", ")");
            push_wrap(&mut out, "function __pi_w__() {\n", ";\n}");
            push_wrap(&mut out, "class __PiW__ {\n", "\n}");
        }
        Lang::Rust => {
            push_wrap(&mut out, "fn __pi_w__() {\n", ";\n}");
            push_wrap(&mut out, "fn __pi_w__() {\n", "\n}");
            push_wrap(&mut out, "struct __PiW__ {\n", "\n}");
        }
        Lang::Python => {
            push_wrap(&mut out, "def __pi_w__():\n    ", "\n");
        }
        Lang::Go => {
            push_wrap(&mut out, "package p\nfunc __pi_w__() {\n", "\n}");
            push_wrap(&mut out, "package p\n", "\n");
        }
        Lang::Java => {
            push_wrap(&mut out, "class __PiW__ { void m() {\n", ";\n} }");
            push_wrap(&mut out, "class __PiW__ {\n", "\n}");
        }
        Lang::C | Lang::Cpp => {
            push_wrap(&mut out, "void __pi_w__() {\n", ";\n}");
        }
        Lang::CSharp => {
            push_wrap(&mut out, "class __PiW__ { void M() {\n", ";\n} }");
        }
        Lang::Scala => {
            push_wrap(&mut out, "object __PiW__ { def m() = {\n", "\n} }");
        }
        Lang::Kotlin => {
            push_wrap(&mut out, "fun __pi_w__() {\n", "\n}");
        }
        Lang::Swift => {
            push_wrap(&mut out, "func __pi_w__() {\n", "\n}");
        }
        Lang::Ruby => {
            push_wrap(&mut out, "def __pi_w__\n  ", "\nend");
        }
        Lang::Php => {
            push_wrap(&mut out, "<?php\n", ";\n");
            push_wrap(&mut out, "<?php\n", "\n");
        }
        Lang::Elixir => {
            push_wrap(&mut out, "defmodule PiW do\n  def m do\n    ", "\n  end\nend");
        }
        Lang::Bash | Lang::Dockerfile | Lang::Make => {}
    }
    out
}

fn is_trivial_root_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "program"
            | "module"
            | "source_file"
            | "translation_unit"
            | "compilation_unit"
            | "expression_statement"
            | "statement_block"
            | "block"
    )
}

fn extract_inner_pattern_node<'a>(
    root: tree_sitter::Node<'a>,
    pat_start: usize,
    pat_end: usize,
    wrapped_parens: bool,
) -> Option<tree_sitter::Node<'a>> {
    // Descend to the tightest named node that fully covers `[pat_start..pat_end]`.
    let mut cur = root;
    loop {
        let mut next_child = None;
        let mut cursor = cur.walk();
        for ch in cur.named_children(&mut cursor) {
            if ch.start_byte() <= pat_start && ch.end_byte() >= pat_end {
                next_child = Some(ch);
                break;
            }
        }
        if let Some(ch) = next_child {
            cur = ch;
        } else {
            break;
        }
    }

    // Unwrap trivial single-child containers down to the actual pattern expression/statement.
    loop {
        let unwrap_parens = wrapped_parens
            && matches!(cur.kind(), "parenthesized_expression")
            && cur.start_byte() < pat_start;
        let unwrap_stmt = matches!(cur.kind(), "expression_statement") && cur.named_child_count() == 1;
        let unwrap_root = is_trivial_root_wrapper(cur.kind()) && cur.named_child_count() == 1;
        if (unwrap_parens || unwrap_stmt || unwrap_root) && cur.named_child_count() == 1 {
            if let Some(only) = cur.named_child(0) {
                cur = only;
                continue;
            }
        }
        break;
    }

    if cur.has_error() || cur.is_error() || cur.is_missing() {
        return None;
    }
    Some(cur)
}

fn parse_pattern_for_lang(lang: Lang, plan: &MetavarPlan) -> Option<ParsedPattern> {
    let grammar = outline_language(lang)?;
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).ok()?;

    let candidates = wrapper_templates(lang, &plan.rewritten);
    for (idx, (wrapped, start, end)) in candidates.into_iter().enumerate() {
        let Some(tree) = parser.parse(&wrapped, None) else {
            continue;
        };
        let wrapped_parens = idx == 1 && matches!(lang, Lang::TypeScript | Lang::Tsx | Lang::JavaScript);
        if let Some(node) = extract_inner_pattern_node(tree.root_node(), start, end, wrapped_parens) {
            let root_byte_start = node.start_byte();
            let root_byte_end = node.end_byte();
            let root_kind = node.kind().to_string();
            return Some(ParsedPattern {
                source: wrapped,
                tree,
                root_byte_start,
                root_byte_end,
                root_kind,
            });
        }
    }
    None
}

fn locate_pattern_root<'a>(parsed: &'a ParsedPattern) -> Option<tree_sitter::Node<'a>> {
    let mut cur = parsed.tree.root_node();
    loop {
        if cur.start_byte() == parsed.root_byte_start
            && cur.end_byte() == parsed.root_byte_end
            && cur.kind() == parsed.root_kind
        {
            return Some(cur);
        }
        let mut found = None;
        let mut c = cur.walk();
        for ch in cur.named_children(&mut c) {
            if ch.start_byte() <= parsed.root_byte_start && ch.end_byte() >= parsed.root_byte_end {
                found = Some(ch);
                break;
            }
        }
        cur = found?;
    }
}

fn is_comment_kind(kind: &str) -> bool {
    matches!(
        kind,
        "comment" | "line_comment" | "block_comment" | "html_comment"
    )
}

fn is_ident_like_kind(kind: &str) -> bool {
    matches!(
        kind,
        "identifier"
            | "property_identifier"
            | "shorthand_property_identifier"
            | "shorthand_property_identifier_pattern"
            | "field_identifier"
            | "type_identifier"
            | "simple_identifier"
            | "word"
            | "constant"
    )
}

fn kinds_compatible(pat_kind: &str, tgt_kind: &str) -> bool {
    if pat_kind == tgt_kind {
        return true;
    }
    if is_ident_like_kind(pat_kind) && is_ident_like_kind(tgt_kind) {
        return true;
    }
    false
}

fn metavar_of_pattern_node<'a>(
    node: tree_sitter::Node<'_>,
    pat_bytes: &[u8],
    tokens: &'a HashMap<String, MetavarKind>,
) -> Option<&'a MetavarKind> {
    if node.named_child_count() == 0 {
        let txt = node.utf8_text(pat_bytes).unwrap_or("").trim();
        return tokens.get(txt);
    }
    // Single-child wrappers for variadic/wildcard placeholders in JSX attributes or statements:
    // e.g. `<Comp $$$PROPS />` -> `jsx_attribute(property_identifier("__PI_MV_M_0__"))`
    // or `{ $$$BODY }` -> `expression_statement(identifier("__PI_MV_M_0__"))`
    if node.named_child_count() == 1
        && matches!(
            node.kind(),
            "jsx_attribute" | "expression_statement" | "jsx_expression" | "shorthand_property_identifier"
        )
    {
        if let Some(child) = node.named_child(0) {
            let txt = child.utf8_text(pat_bytes).unwrap_or("").trim();
            if let Some(mv) = tokens.get(txt) {
                if node.kind() != "jsx_expression" || !matches!(mv, MetavarKind::Multi(_)) {
                    // For `jsx_attribute`, only unwrap when it has no `=` value (boolean attr placeholder)
                    if node.kind() == "jsx_attribute" && node.child_count() > 1 {
                        return None;
                    }
                    // For `jsx_expression` (`prop={$a}`), only match `jsx_expression` against `jsx_expression`
                    if node.kind() == "jsx_expression" {
                        return None;
                    }
                    return Some(mv);
                }
            }
        }
    }
    None
}

fn significant_unnamed_tokens<'a>(node: tree_sitter::Node<'_>, bytes: &'a [u8]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut c = node.walk();
    for ch in node.children(&mut c) {
        if ch.is_named() {
            continue;
        }
        let txt = ch.utf8_text(bytes).unwrap_or("").trim();
        if txt.is_empty() {
            continue;
        }
        // Ignore pure punctuation delimiters so variadic lists and trailing commas match cleanly.
        if matches!(
            txt,
            "," | ";" | "(" | ")" | "{" | "}" | "[" | "]" | "\"" | "'" | "`"
        ) {
            continue;
        }
        out.push(txt);
    }
    out
}

fn make_capture(
    src_bytes: &[u8],
    start_byte: usize,
    end_byte: usize,
    start_line: u32,
    end_line: u32,
    is_multi: bool,
) -> AstCapture {
    let text = std::str::from_utf8(&src_bytes[start_byte..end_byte])
        .unwrap_or("")
        .to_string();
    AstCapture {
        text,
        start_byte,
        end_byte,
        start_line,
        end_line,
        is_multi,
    }
}

fn bind_capture(
    env: &mut BTreeMap<String, AstCapture>,
    name: &str,
    cap: AstCapture,
) -> bool {
    if name.is_empty() {
        return true;
    }
    if let Some(existing) = env.get(name) {
        return existing.text.trim() == cap.text.trim();
    }
    env.insert(name.to_string(), cap);
    true
}

fn named_children_no_comments<'a>(node: tree_sitter::Node<'a>) -> Vec<tree_sitter::Node<'a>> {
    let mut out = Vec::new();
    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        if !is_comment_kind(ch.kind()) {
            out.push(ch);
        }
    }
    out
}

fn match_child_seq(
    p_kids: &[tree_sitter::Node<'_>],
    pi: usize,
    t_kids: &[tree_sitter::Node<'_>],
    ti: usize,
    parent_tgt: tree_sitter::Node<'_>,
    pat_bytes: &[u8],
    src_bytes: &[u8],
    tokens: &HashMap<String, MetavarKind>,
    env: &mut BTreeMap<String, AstCapture>,
    mctx: &mut MatchContext<'_>,
    mut failed_memo: Option<&mut HashSet<(usize, usize)>>,
) -> bool {
    if !mctx.tick() {
        return false;
    }
    if pi == p_kids.len() && ti == t_kids.len() {
        return true;
    }
    if pi == p_kids.len() {
        return false;
    }
    if !mctx.has_repeated_metavars {
        if let Some(memo) = failed_memo.as_deref() {
            if memo.contains(&(pi, ti)) {
                return false;
            }
        }
    }

    let p_cur = p_kids[pi];
    if let Some(MetavarKind::Multi(name)) = metavar_of_pattern_node(p_cur, pat_bytes, tokens) {
        let remaining = t_kids.len().saturating_sub(ti);
        // Fast path: trailing `$$$REST` consumes all remaining children directly in O(1).
        if pi + 1 == p_kids.len() {
            let cap = if remaining == 0 {
                let anchor_byte = if ti > 0 {
                    t_kids[ti - 1].end_byte()
                } else {
                    parent_tgt.start_byte()
                };
                let anchor_line = if ti > 0 {
                    t_kids[ti - 1].end_position().row as u32 + 1
                } else {
                    parent_tgt.start_position().row as u32 + 1
                };
                AstCapture {
                    text: String::new(),
                    start_byte: anchor_byte,
                    end_byte: anchor_byte,
                    start_line: anchor_line,
                    end_line: anchor_line,
                    is_multi: true,
                }
            } else {
                let first = t_kids[ti];
                let last = t_kids[ti + remaining - 1];
                make_capture(
                    src_bytes,
                    first.start_byte(),
                    last.end_byte(),
                    first.start_position().row as u32 + 1,
                    last.end_position().row as u32 + 1,
                    true,
                )
            };
            let saved = env.clone();
            if bind_capture(env, name, cap) {
                return true;
            }
            *env = saved;
            return false;
        }

        // General backtracking: try consuming `0..=remaining` sibling nodes.
        for k in 0..=remaining {
            if !mctx.tick() {
                return false;
            }
            if !mctx.has_repeated_metavars {
                // Defer String capture allocation & BTreeMap clone until the suffix succeeds!
                if match_child_seq(
                    p_kids,
                    pi + 1,
                    t_kids,
                    ti + k,
                    parent_tgt,
                    pat_bytes,
                    src_bytes,
                    tokens,
                    env,
                    mctx,
                    failed_memo.as_deref_mut(),
                ) {
                    let cap = if k == 0 {
                        let anchor_byte = if ti > 0 {
                            t_kids[ti - 1].end_byte()
                        } else {
                            parent_tgt.start_byte()
                        };
                        let anchor_line = if ti > 0 {
                            t_kids[ti - 1].end_position().row as u32 + 1
                        } else {
                            parent_tgt.start_position().row as u32 + 1
                        };
                        AstCapture {
                            text: String::new(),
                            start_byte: anchor_byte,
                            end_byte: anchor_byte,
                            start_line: anchor_line,
                            end_line: anchor_line,
                            is_multi: true,
                        }
                    } else {
                        let first = t_kids[ti];
                        let last = t_kids[ti + k - 1];
                        make_capture(
                            src_bytes,
                            first.start_byte(),
                            last.end_byte(),
                            first.start_position().row as u32 + 1,
                            last.end_position().row as u32 + 1,
                            true,
                        )
                    };
                    bind_capture(env, name, cap);
                    return true;
                }
                continue;
            }
            let saved = env.clone();
            let cap = if k == 0 {
                let anchor_byte = if ti > 0 {
                    t_kids[ti - 1].end_byte()
                } else {
                    parent_tgt.start_byte()
                };
                let anchor_line = if ti > 0 {
                    t_kids[ti - 1].end_position().row as u32 + 1
                } else {
                    parent_tgt.start_position().row as u32 + 1
                };
                AstCapture {
                    text: String::new(),
                    start_byte: anchor_byte,
                    end_byte: anchor_byte,
                    start_line: anchor_line,
                    end_line: anchor_line,
                    is_multi: true,
                }
            } else {
                let first = t_kids[ti];
                let last = t_kids[ti + k - 1];
                make_capture(
                    src_bytes,
                    first.start_byte(),
                    last.end_byte(),
                    first.start_position().row as u32 + 1,
                    last.end_position().row as u32 + 1,
                    true,
                )
            };
            if bind_capture(env, name, cap)
                && match_child_seq(
                    p_kids,
                    pi + 1,
                    t_kids,
                    ti + k,
                    parent_tgt,
                    pat_bytes,
                    src_bytes,
                    tokens,
                    env,
                    mctx,
                    failed_memo.as_deref_mut(),
                )
            {
                return true;
            }
            *env = saved;
        }
        if !mctx.has_repeated_metavars {
            if let Some(memo) = failed_memo {
                memo.insert((pi, ti));
            }
        }
        return false;
    }

    if ti >= t_kids.len() {
        if !mctx.has_repeated_metavars {
            if let Some(memo) = failed_memo {
                memo.insert((pi, ti));
            }
        }
        return false;
    }

    let saved = env.clone();
    if match_ast_node(p_cur, t_kids[ti], pat_bytes, src_bytes, tokens, env, mctx)
        && match_child_seq(
            p_kids,
            pi + 1,
            t_kids,
            ti + 1,
            parent_tgt,
            pat_bytes,
            src_bytes,
            tokens,
            env,
            mctx,
            failed_memo.as_deref_mut(),
        )
    {
        return true;
    }
    *env = saved;
    if !mctx.has_repeated_metavars {
        if let Some(memo) = failed_memo {
            memo.insert((pi, ti));
        }
    }
    false
}

struct MatchContext<'a> {
    op: Option<&'a OperationContext>,
    steps: usize,
    aborted: bool,
    has_repeated_metavars: bool,
}

impl<'a> MatchContext<'a> {
    fn new(op: Option<&'a OperationContext>, has_repeated_metavars: bool) -> Self {
        Self {
            op,
            steps: 0,
            aborted: false,
            has_repeated_metavars,
        }
    }

    #[inline]
    fn tick(&mut self) -> bool {
        if self.aborted {
            return false;
        }
        self.steps = self.steps.wrapping_add(1);
        if (self.steps & 0xFF) == 0 {
            if let Some(ctx) = self.op {
                if ctx.check().is_err() {
                    self.aborted = true;
                    return false;
                }
            }
        }
        true
    }
}

fn match_ast_node(
    pat: tree_sitter::Node<'_>,
    tgt: tree_sitter::Node<'_>,
    pat_bytes: &[u8],
    src_bytes: &[u8],
    tokens: &HashMap<String, MetavarKind>,
    env: &mut BTreeMap<String, AstCapture>,
    mctx: &mut MatchContext<'_>,
) -> bool {
    if !mctx.tick() {
        return false;
    }
    if let Some(mv) = metavar_of_pattern_node(pat, pat_bytes, tokens) {
        match mv {
            MetavarKind::Wildcard => return true,
            MetavarKind::Single(name) => {
                // Single `$VAR` represents one value expression/argument, NEVER a spread/splat
                // (`...args`, `*args`, `**kwargs`, `{...props}`). Spreads match `...$VAR` or `$$$ARGS`.
                if matches!(
                    tgt.kind(),
                    "spread_element" | "list_splat" | "dictionary_splat" | "jsx_spread_attribute" | "variadic_argument" | "splat"
                ) {
                    return false;
                }
                let cap = make_capture(
                    src_bytes,
                    tgt.start_byte(),
                    tgt.end_byte(),
                    tgt.start_position().row as u32 + 1,
                    tgt.end_position().row as u32 + 1,
                    false,
                );
                return bind_capture(env, name, cap);
            }
            MetavarKind::Multi(name) => {
                let cap = make_capture(
                    src_bytes,
                    tgt.start_byte(),
                    tgt.end_byte(),
                    tgt.start_position().row as u32 + 1,
                    tgt.end_position().row as u32 + 1,
                    true,
                );
                return bind_capture(env, name, cap);
            }
        }
    }

    if !kinds_compatible(pat.kind(), tgt.kind()) {
        return false;
    }

    let p_kids = named_children_no_comments(pat);
    let t_kids = named_children_no_comments(tgt);

    if p_kids.is_empty() {
        if !t_kids.is_empty() {
            return false;
        }
        let p_txt = pat.utf8_text(pat_bytes).unwrap_or("").trim();
        let t_txt = tgt.utf8_text(src_bytes).unwrap_or("").trim();
        return p_txt == t_txt;
    }

    // Verify significant unnamed operator/keyword tokens (e.g. `+` vs `-`, `===` vs `!==`, `await`).
    let has_multi_kid = p_kids.iter().any(|k| {
        matches!(
            metavar_of_pattern_node(*k, pat_bytes, tokens),
            Some(MetavarKind::Multi(_))
        )
    });
    if !has_multi_kid {
        let p_ops = significant_unnamed_tokens(pat, pat_bytes);
        let t_ops = significant_unnamed_tokens(tgt, src_bytes);
        if p_ops != t_ops {
            return false;
        }
    }

    if has_multi_kid && !mctx.has_repeated_metavars {
        let mut failed_memo: HashSet<(usize, usize)> = HashSet::new();
        match_child_seq(
            &p_kids,
            0,
            &t_kids,
            0,
            tgt,
            pat_bytes,
            src_bytes,
            tokens,
            env,
            mctx,
            Some(&mut failed_memo),
        )
    } else {
        match_child_seq(
            &p_kids, 0, &t_kids, 0, tgt, pat_bytes, src_bytes, tokens, env, mctx, None,
        )
    }
}

/// Match a structural AST pattern against one in-memory source file.
fn match_file_source(
    file_display: &str,
    lang: Lang,
    source: &str,
    plan: &MetavarPlan,
    parsed_pat: &ParsedPattern,
    op_ctx: Option<&OperationContext>,
) -> Vec<AstMatch> {
    let mut mctx = MatchContext::new(op_ctx, plan.has_repeated_metavars);
    if !mctx.tick() {
        return Vec::new();
    }
    // SIMD literal anchor prefilter — skips non-matching files in microseconds!
    let src_bytes = source.as_bytes();
    for anchor in &plan.literal_anchors {
        if memchr::memmem::find(src_bytes, anchor.as_bytes()).is_none() {
            return Vec::new();
        }
    }

    let Some(grammar) = outline_language(lang) else {
        return Vec::new();
    };
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source, None) else {
        return Vec::new();
    };
    let Some(pat_root) = locate_pattern_root(parsed_pat) else {
        return Vec::new();
    };
    let pat_bytes = parsed_pat.source.as_bytes();
    let pat_is_mv = metavar_of_pattern_node(pat_root, pat_bytes, &plan.tokens).is_some();

    let mut matches = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(cur) = stack.pop() {
        if !mctx.tick() {
            break;
        }
        if !is_comment_kind(cur.kind())
            && (pat_is_mv || kinds_compatible(pat_root.kind(), cur.kind()))
        {
            let mut env = BTreeMap::new();
            if match_ast_node(pat_root, cur, pat_bytes, src_bytes, &plan.tokens, &mut env, &mut mctx) {
                let text = cur.utf8_text(src_bytes).unwrap_or("").to_string();
                matches.push(AstMatch {
                    file: file_display.to_string(),
                    start_line: cur.start_position().row as u32 + 1,
                    end_line: cur.end_position().row as u32 + 1,
                    start_byte: cur.start_byte(),
                    end_byte: cur.end_byte(),
                    kind: cur.kind().to_string(),
                    text,
                    captures: env,
                });
            }
        }
        // Push children in reverse order so DFS visits top-to-bottom in source order.
        let count = cur.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = cur.named_child(i as u32) {
                stack.push(ch);
            }
        }
    }
    matches
}

struct GlobFilter {
    includes: Option<GlobSet>,
    excludes: Option<GlobSet>,
}

impl GlobFilter {
    fn from_value(val: Option<&Value>) -> Result<Self, String> {
        let mut inc_pats = Vec::new();
        let mut exc_pats = Vec::new();
        let mut push_pat = |raw: &str| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return;
            }
            if let Some(neg) = trimmed.strip_prefix('!') {
                exc_pats.push(neg.trim().to_string());
            } else {
                inc_pats.push(trimmed.to_string());
            }
        };
        if let Some(v) = val {
            if let Some(s) = v.as_str() {
                push_pat(s);
            } else if let Some(arr) = v.as_array() {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        push_pat(s);
                    }
                }
            }
        }
        let build = |pats: &[String]| -> Result<Option<GlobSet>, String> {
            if pats.is_empty() {
                return Ok(None);
            }
            let mut builder = GlobSetBuilder::new();
            for p in pats {
                let g = Glob::new(p).map_err(|e| format!("invalid glob '{p}': {e}"))?;
                builder.add(g);
                if !p.contains('/') {
                    let deep = format!("**/{p}");
                    if let Ok(g2) = Glob::new(&deep) {
                        builder.add(g2);
                    }
                }
            }
            builder
                .build()
                .map(Some)
                .map_err(|e| format!("globset build failed: {e}"))
        };
        Ok(Self {
            includes: build(&inc_pats)?,
            excludes: build(&exc_pats)?,
        })
    }

    fn matches(&self, rel_path: &str) -> bool {
        let norm = rel_path.replace('\\', "/");
        if let Some(ref exc) = self.excludes {
            if exc.is_match(&norm) {
                return false;
            }
        }
        if let Some(ref inc) = self.includes {
            return inc.is_match(&norm);
        }
        true
    }
}

/// Run structural AST pattern search across workspace files or `suppliedFiles`.
pub(crate) fn run_ast_grep(
    args: &Value,
    context: &OperationContext,
) -> Result<Value, String> {
    context.check().map_err(|e| e.to_string())?;
    let pattern = args
        .get("pattern")
        .or_else(|| args.get("ast"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "pi_nav_ast_grep requires a non-empty 'pattern'".to_string())?;

    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .clamp(1, 2_000) as usize;

    let forced_lang = args
        .get("lang")
        .and_then(Value::as_str)
        .and_then(lang_from_name);

    let plan = build_metavar_plan(pattern);

    // Mode 1: In-memory `suppliedFiles: [{ path, text, lang? }]` (zero disk I/O; used by `edit` & unit tests)
    if let Some(supplied) = args.get("suppliedFiles").and_then(Value::as_array) {
        let mut parsed_cache: HashMap<Lang, Option<ParsedPattern>> = HashMap::new();
        let mut all_matches = Vec::new();
        let mut files_scanned = 0usize;
        for entry in supplied {
            let Some(path_str) = entry.get("path").and_then(Value::as_str) else {
                continue;
            };
            let Some(text) = entry.get("text").and_then(Value::as_str) else {
                continue;
            };
            let lang = entry
                .get("lang")
                .and_then(Value::as_str)
                .and_then(lang_from_name)
                .or(forced_lang)
                .or_else(|| match detect_file_type(Path::new(path_str)) {
                    FileType::Code(l) => Some(l),
                    _ => None,
                });
            let Some(lang) = lang else { continue };
            let pat_opt = parsed_cache
                .entry(lang)
                .or_insert_with(|| parse_pattern_for_lang(lang, &plan));
            let Some(parsed_pat) = pat_opt.as_ref() else {
                continue;
            };
            files_scanned += 1;
            let file_matches = match_file_source(path_str, lang, text, &plan, parsed_pat, Some(context));
            all_matches.extend(file_matches);
            if all_matches.len() >= limit {
                break;
            }
        }
        let truncated = all_matches.len() > limit;
        all_matches.truncate(limit);
        return Ok(json!({
            "ok": true,
            "pattern": pattern,
            "matches": all_matches,
            "totalMatches": all_matches.len(),
            "filesScanned": files_scanned,
            "complete": !truncated,
            "truncated": truncated,
        }));
    }

    // Mode 2: Workspace file scan
    let glob_filter = GlobFilter::from_value(args.get("glob"))?;
    let canonical_root = context
        .root
        .canonicalize()
        .unwrap_or_else(|_| context.root.clone());

    let mut candidate_files: Vec<(PathBuf, String, Lang)> = Vec::new();
    let mut push_file = |abs: PathBuf| {
        let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if is_generated_by_name(name) || is_minified_by_name(name) {
            return;
        }
        let lang = forced_lang.or_else(|| match detect_file_type(&abs) {
            FileType::Code(l) => Some(l),
            _ => None,
        });
        let Some(lang) = lang else { return };
        if outline_language(lang).is_none() {
            return;
        }
        let rel = abs
            .strip_prefix(&canonical_root)
            .unwrap_or(&abs)
            .to_string_lossy()
            .replace('\\', "/");
        if !glob_filter.matches(&rel) {
            return;
        }
        candidate_files.push((abs, rel, lang));
    };

    let explicit_roots: Vec<PathBuf> = if let Some(arr) = args.get("paths").and_then(Value::as_array)
    {
        arr.iter()
            .filter_map(Value::as_str)
            .map(PathBuf::from)
            .collect()
    } else if let Some(s) = args.get("paths").and_then(Value::as_str) {
        vec![PathBuf::from(s)]
    } else if let Some(s) = args.get("scope").and_then(Value::as_str) {
        vec![PathBuf::from(s)]
    } else {
        vec![canonical_root.clone()]
    };

    let mut seen_paths = HashSet::new();
    for target in explicit_roots {
        context.check().map_err(|e| e.to_string())?;
        let abs = if target.is_absolute() {
            target
        } else {
            canonical_root.join(target)
        };
        if abs.is_file() {
            let canon = abs.canonicalize().unwrap_or(abs);
            if seen_paths.insert(canon.clone()) {
                push_file(canon);
            }
        } else if abs.is_dir() {
            let opts = WalkOptions {
                visibility: Visibility::Project,
                policy_root: Some(canonical_root.clone()),
                min_depth: 1,
                max_depth: None,
                patterns: Vec::new(),
                deadline: context.deadline,
                cancelled: Some(std::sync::Arc::clone(&context.cancelled)),
                candidate_cap: None,
            };
            if let Ok(report) = walk::walk_with_extra_ignored(&abs, &opts, &[]) {
                for ent in report.entries {
                    if !matches!(ent.kind, EntryKind::File) {
                        continue;
                    }
                    if ent.size > MAX_AST_FILE_BYTES {
                        continue;
                    }
                    let full = if ent.path.is_absolute() {
                        ent.path
                    } else {
                        abs.join(&ent.path)
                    };
                    let canon = full.canonicalize().unwrap_or(full);
                    if seen_paths.insert(canon.clone()) {
                        push_file(canon);
                    }
                }
            }
        }
    }

    candidate_files.sort_by(|a, b| a.1.cmp(&b.1));

    // Group languages present in candidates and pre-parse the pattern once per language.
    let mut langs_present: HashSet<Lang> = HashSet::new();
    for (_, _, lang) in &candidate_files {
        langs_present.insert(*lang);
    }
    let mut valid_langs: HashSet<Lang> = HashSet::new();
    for &lang in &langs_present {
        if parse_pattern_for_lang(lang, &plan).is_some() {
            valid_langs.insert(lang);
        }
    }

    let files_scanned = candidate_files.len();
    let per_file_hits: Vec<Vec<AstMatch>> = candidate_files
        .par_iter()
        .filter(|(_, _, lang)| valid_langs.contains(lang))
        .map(|(abs, rel, lang)| {
            if context.check().is_err() {
                return Vec::new();
            }
            let Ok(bytes) = fs::read(abs) else {
                return Vec::new();
            };
            if bytes.len() as u64 > MAX_AST_FILE_BYTES || is_binary(&bytes) {
                return Vec::new();
            }
            let Ok(source) = std::str::from_utf8(&bytes) else {
                return Vec::new();
            };
            let Some(parsed_pat) = parse_pattern_for_lang(*lang, &plan) else {
                return Vec::new();
            };
            match_file_source(rel, *lang, source, &plan, &parsed_pat, Some(context))
        })
        .collect();

    let mut all_matches = Vec::new();
    for hits in per_file_hits {
        all_matches.extend(hits);
    }
    let total_found = all_matches.len();
    let truncated = total_found > limit;
    all_matches.truncate(limit);

    Ok(json!({
        "ok": true,
        "pattern": pattern,
        "matches": all_matches,
        "totalMatches": total_found,
        "returnedMatches": all_matches.len(),
        "filesScanned": files_scanned,
        "complete": !truncated,
        "truncated": truncated,
    }))
}

// ---------------------------------------------------------------------------
// Native AST Call & JSX Shape Analyzer (`pi_nav_ast_shapes`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShapeArgInfo {
    pub text: String,
    pub start_byte: usize,
    pub end_byte: usize,
    pub is_spread: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub is_object_literal: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kwarg: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClassifiedSite {
    pub path: String,
    pub line: u32,
    pub end_line: u32,
    pub start_byte: usize,
    pub end_byte: usize,
    pub kind: String, // "call" | "jsx" | "callback" | "reference"
    pub shape: String,
    pub args: Vec<ShapeArgInfo>,
    pub has_spread: bool,
    pub is_callback: bool,
    pub is_residue: bool,
    pub call_text: String,
}

fn is_call_like_kind(kind: &str) -> bool {
    matches!(
        kind,
        "call_expression"
            | "new_expression"
            | "call"
            | "method_invocation"
            | "invocation_expression"
            | "macro_invocation"
    )
}

fn is_declaration_name_parent(parent_kind: &str, node: tree_sitter::Node<'_>, parent: tree_sitter::Node<'_>) -> bool {
    if matches!(
        parent_kind,
        "import_specifier"
            | "import_clause"
            | "named_imports"
            | "import_statement"
            | "import_from_statement"
            | "export_specifier"
            | "use_declaration"
            | "scoped_use_list"
            | "use_as_clause"
            | "aliased_import"
            | "dotted_name"
    ) {
        return true;
    }
    if matches!(
        parent_kind,
        "function_declaration"
            | "function_definition"
            | "function_item"
            | "method_definition"
            | "method_declaration"
            | "class_declaration"
            | "class_definition"
            | "interface_declaration"
            | "type_alias_declaration"
            | "struct_item"
            | "enum_item"
            | "trait_item"
    ) {
        if let Some(name) = parent.child_by_field_name("name") {
            if name.id() == node.id() {
                return true;
            }
        }
    }
    if matches!(parent_kind, "variable_declarator") {
        if let Some(name) = parent.child_by_field_name("name") {
            if name.id() == node.id() {
                return true;
            }
        }
    }
    false
}

/// Skip CommonJS destructuring import bindings (`const { fn: alias } = require(...)` or
/// `const { fn } = require(...)`), including multi-line destructuring, so they never report
/// false-positive callback-pass sites.
fn is_cjs_require_destructuring_node(node: tree_sitter::Node<'_>, src_bytes: &[u8]) -> bool {
    let Some(mut cur) = node.parent() else {
        return false;
    };
    let mut saw_pattern = false;
    loop {
        match cur.kind() {
            "pair_pattern"
            | "shorthand_property_identifier_pattern"
            | "object_pattern"
            | "array_pattern"
            | "rest_pattern"
            | "assignment_pattern"
            | "object_assignment_pattern" => {
                saw_pattern = true;
                let Some(next) = cur.parent() else {
                    return false;
                };
                cur = next;
            }
            "variable_declarator" => {
                if !saw_pattern {
                    return false;
                }
                let in_name = cur
                    .child_by_field_name("name")
                    .is_some_and(|n| n.start_byte() <= node.start_byte() && node.end_byte() <= n.end_byte());
                if !in_name {
                    return false;
                }
                let Some(val) = cur.child_by_field_name("value") else {
                    return false;
                };
                if val.kind() != "call_expression" {
                    return false;
                }
                let Some(func) = val.child_by_field_name("function") else {
                    return false;
                };
                let func_text = func.utf8_text(src_bytes).unwrap_or("").trim();
                return func_text == "require" || func_text.ends_with(".require");
            }
            _ => return false,
        }
    }
}

fn extract_object_keys(node: tree_sitter::Node<'_>, bytes: &[u8]) -> Vec<String> {
    let mut keys = Vec::new();
    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        match ch.kind() {
            "pair" => {
                if let Some(k) = ch.child_by_field_name("key") {
                    let s = k.utf8_text(bytes).unwrap_or("").trim().trim_matches(|c| c == '"' || c == '\'');
                    if !s.is_empty() {
                        keys.push(s.to_string());
                    }
                }
            }
            "shorthand_property_identifier" => {
                let s = ch.utf8_text(bytes).unwrap_or("").trim();
                if !s.is_empty() {
                    keys.push(s.to_string());
                }
            }
            "spread_element" => {
                keys.push("...spread".to_string());
            }
            _ => {}
        }
    }
    keys
}

fn classify_call_node(
    call_node: tree_sitter::Node<'_>,
    symbol_label: &str,
    path_display: &str,
    src_bytes: &[u8],
) -> ClassifiedSite {
    let args_node = call_node
        .child_by_field_name("arguments")
        .or_else(|| {
            let mut c = call_node.walk();
            let found = call_node
                .named_children(&mut c)
                .find(|ch| matches!(ch.kind(), "arguments" | "argument_list" | "token_tree"));
            found
        });

    let mut args = Vec::new();
    let mut shape_parts = Vec::new();
    let mut has_spread = false;
    let mut pos_idx = 0usize;

    if let Some(an) = args_node {
        for arg in named_children_no_comments(an) {
            let txt = arg.utf8_text(src_bytes).unwrap_or("").trim().to_string();
            let is_spread = matches!(
                arg.kind(),
                "spread_element" | "list_splat" | "dictionary_splat" | "variadic_argument" | "splat"
            ) || txt.starts_with("...")
                || txt.starts_with('*');
            if is_spread {
                has_spread = true;
                args.push(ShapeArgInfo {
                    text: txt,
                    start_byte: arg.start_byte(),
                    end_byte: arg.end_byte(),
                    is_spread: true,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: None,
                });
                shape_parts.push("...spread".to_string());
                continue;
            }
            if matches!(
                arg.kind(),
                "object" | "dictionary" | "struct_expression" | "composite_literal"
            ) {
                let keys = extract_object_keys(arg, src_bytes);
                let obj_has_spread = keys.iter().any(|k| k == "...spread");
                if obj_has_spread {
                    has_spread = true;
                }
                // Cluster primary call shapes by arity & structural argument kind (`{...}` vs `{}`),
                // never baking arbitrary object-literal keys into the bucket key (which shattered
                // 30 option-bag callers into 23 separate shapes). Extracted keys stay in `args[].keys`
                // so `run_ast_shapes` can still summarize common shared keys per cluster.
                let shape_piece = if keys.is_empty() {
                    "{}".to_string()
                } else {
                    "{...}".to_string()
                };
                shape_parts.push(shape_piece);
                args.push(ShapeArgInfo {
                    text: txt,
                    start_byte: arg.start_byte(),
                    end_byte: arg.end_byte(),
                    is_spread: obj_has_spread,
                    is_object_literal: true,
                    keys,
                    kwarg: None,
                });
                continue;
            }
            if matches!(arg.kind(), "array" | "list") {
                shape_parts.push("[...]".to_string());
                args.push(ShapeArgInfo {
                    text: txt,
                    start_byte: arg.start_byte(),
                    end_byte: arg.end_byte(),
                    is_spread: false,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: None,
                });
                continue;
            }
            if matches!(
                arg.kind(),
                "arrow_function"
                    | "function_expression"
                    | "function"
                    | "lambda"
                    | "closure_expression"
                    | "func_literal"
            ) {
                shape_parts.push("fn".to_string());
                args.push(ShapeArgInfo {
                    text: txt,
                    start_byte: arg.start_byte(),
                    end_byte: arg.end_byte(),
                    is_spread: false,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: None,
                });
                continue;
            }
            if arg.kind() == "keyword_argument" {
                let kw = arg
                    .child_by_field_name("name")
                    .map(|n| n.utf8_text(src_bytes).unwrap_or("").trim().to_string());
                if let Some(ref k) = kw {
                    shape_parts.push(format!("{k}=${pos_idx}"));
                } else {
                    shape_parts.push(format!("${pos_idx}"));
                }
                pos_idx += 1;
                args.push(ShapeArgInfo {
                    text: txt,
                    start_byte: arg.start_byte(),
                    end_byte: arg.end_byte(),
                    is_spread: false,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: kw,
                });
                continue;
            }
            shape_parts.push(format!("${pos_idx}"));
            pos_idx += 1;
            args.push(ShapeArgInfo {
                text: txt,
                start_byte: arg.start_byte(),
                end_byte: arg.end_byte(),
                is_spread: false,
                is_object_literal: false,
                keys: Vec::new(),
                kwarg: None,
            });
        }
    }

    let shape = if has_spread {
        format!("{symbol_label}(...spread)")
    } else {
        format!("{symbol_label}({})", shape_parts.join(", "))
    };
    let call_text = call_node
        .utf8_text(src_bytes)
        .unwrap_or("")
        .trim()
        .to_string();

    ClassifiedSite {
        path: path_display.to_string(),
        line: call_node.start_position().row as u32 + 1,
        end_line: call_node.end_position().row as u32 + 1,
        start_byte: call_node.start_byte(),
        end_byte: call_node.end_byte(),
        kind: "call".to_string(),
        shape,
        args,
        has_spread,
        is_callback: false,
        is_residue: has_spread,
        call_text,
    }
}

fn classify_jsx_node(
    jsx_node: tree_sitter::Node<'_>,
    symbol_label: &str,
    path_display: &str,
    src_bytes: &[u8],
) -> ClassifiedSite {
    let mut prop_names = Vec::new();
    let mut args = Vec::new();
    let mut has_spread = false;
    let mut c = jsx_node.walk();
    for ch in jsx_node.named_children(&mut c) {
        match ch.kind() {
            "jsx_spread_attribute" => {
                has_spread = true;
                args.push(ShapeArgInfo {
                    text: ch.utf8_text(src_bytes).unwrap_or("").trim().to_string(),
                    start_byte: ch.start_byte(),
                    end_byte: ch.end_byte(),
                    is_spread: true,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: None,
                });
            }
            "jsx_attribute" => {
                let attr_name = ch
                    .named_child(0)
                    .map(|n| n.utf8_text(src_bytes).unwrap_or("").trim().to_string())
                    .unwrap_or_default();
                if !attr_name.is_empty() {
                    prop_names.push(attr_name.clone());
                }
                args.push(ShapeArgInfo {
                    text: ch.utf8_text(src_bytes).unwrap_or("").trim().to_string(),
                    start_byte: ch.start_byte(),
                    end_byte: ch.end_byte(),
                    is_spread: false,
                    is_object_literal: false,
                    keys: Vec::new(),
                    kwarg: (!attr_name.is_empty()).then_some(attr_name),
                });
            }
            _ => {}
        }
    }
    prop_names.sort();
    let shape = if has_spread {
        format!("<{symbol_label} ...spread />")
    } else if prop_names.is_empty() {
        format!("<{symbol_label} />")
    } else {
        let mut shown = prop_names.iter().take(5).cloned().collect::<Vec<_>>().join(" ");
        if prop_names.len() > 5 {
            shown.push_str(" ...");
        }
        format!("<{symbol_label} {shown} />")
    };
    let call_text = jsx_node
        .utf8_text(src_bytes)
        .unwrap_or("")
        .trim()
        .to_string();

    ClassifiedSite {
        path: path_display.to_string(),
        line: jsx_node.start_position().row as u32 + 1,
        end_line: jsx_node.end_position().row as u32 + 1,
        start_byte: jsx_node.start_byte(),
        end_byte: jsx_node.end_byte(),
        kind: "jsx".to_string(),
        shape,
        args,
        has_spread,
        is_callback: false,
        is_residue: has_spread,
        call_text,
    }
}

/// Analyze all call / JSX / callback sites of `symbol` (or `local_names`) inside one file.
pub(crate) fn classify_symbol_sites_in_source(
    path_display: &str,
    lang: Lang,
    source: &str,
    symbol_label: &str,
    match_names: &HashSet<String>,
    filter_lines: Option<&HashSet<u32>>,
) -> Vec<ClassifiedSite> {
    let Some(grammar) = outline_language(lang) else {
        return Vec::new();
    };
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source, None) else {
        return Vec::new();
    };
    let src_bytes = source.as_bytes();
    let mut sites = Vec::new();
    let mut seen_span: HashSet<(usize, usize)> = HashSet::new();

    let mut stack = vec![tree.root_node()];
    while let Some(cur) = stack.pop() {
        if is_comment_kind(cur.kind()) {
            continue;
        }
        if is_ident_like_kind(cur.kind()) {
            let txt = cur.utf8_text(src_bytes).unwrap_or("").trim();
            if match_names.contains(txt) {
                let line = cur.start_position().row as u32 + 1;
                let line_ok = filter_lines.is_none_or(|ls| {
                    ls.contains(&line)
                        || ls.contains(&line.saturating_sub(1))
                        || ls.contains(&(line + 1))
                });
                if line_ok {
                    if let Some(parent) = cur.parent() {
                        if is_declaration_name_parent(parent.kind(), cur, parent)
                            || is_cjs_require_destructuring_node(cur, src_bytes)
                        {
                            continue;
                        }
                        // Check if this identifier is the callee of a call (direct or member `obj.sym(...)`)
                        let mut callee_holder = cur;
                        let mut call_ancestor: Option<tree_sitter::Node<'_>> = None;
                        if matches!(
                            parent.kind(),
                            "member_expression" | "attribute" | "field_expression" | "scoped_identifier" | "selector_expression"
                        ) {
                            // Only treat as callee when cur is the trailing property/name of the member access.
                            if cur.end_byte() == parent.end_byte() {
                                callee_holder = parent;
                            }
                        }
                        if let Some(maybe_call) = callee_holder.parent() {
                            if is_call_like_kind(maybe_call.kind()) {
                                let func_child = maybe_call
                                    .child_by_field_name("function")
                                    .or_else(|| maybe_call.child_by_field_name("constructor"))
                                    .or_else(|| maybe_call.child_by_field_name("macro"))
                                    .or_else(|| maybe_call.named_child(0));
                                if func_child.is_some_and(|fc| fc.id() == callee_holder.id()) {
                                    call_ancestor = Some(maybe_call);
                                }
                            }
                        }
                        if let Some(call_node) = call_ancestor {
                            if seen_span.insert((call_node.start_byte(), call_node.end_byte())) {
                                sites.push(classify_call_node(
                                    call_node,
                                    symbol_label,
                                    path_display,
                                    src_bytes,
                                ));
                            }
                            continue;
                        }

                        // Check JSX opening / self-closing element
                        if matches!(
                            parent.kind(),
                            "jsx_opening_element" | "jsx_self_closing_element"
                        ) {
                            if parent
                                .child_by_field_name("name")
                                .is_some_and(|n| n.id() == cur.id())
                            {
                                if seen_span.insert((parent.start_byte(), parent.end_byte())) {
                                    sites.push(classify_jsx_node(
                                        parent,
                                        symbol_label,
                                        path_display,
                                        src_bytes,
                                    ));
                                }
                                continue;
                            }
                        }
                        // Ignore JSX closing tag `</Comp>` (already counted on opening tag)
                        if parent.kind() == "jsx_closing_element" {
                            continue;
                        }
                        // Ignore pure type annotations (`: Foo`, `typeof Foo`)
                        if matches!(
                            parent.kind(),
                            "type_annotation" | "generic_type" | "type_arguments" | "type_query"
                        ) {
                            continue;
                        }

                        // Otherwise it's a callback pass / bare value reference (e.g. `items.map(fn)` or `const h = fn`)
                        if seen_span.insert((cur.start_byte(), cur.end_byte())) {
                            // Grab enclosing call or line text for clear residue context.
                            let context_node = cur
                                .parent()
                                .and_then(|p| {
                                    if matches!(p.kind(), "arguments" | "argument_list") {
                                        p.parent()
                                    } else {
                                        Some(p)
                                    }
                                })
                                .unwrap_or(cur);
                            let call_text = context_node
                                .utf8_text(src_bytes)
                                .unwrap_or(txt)
                                .trim()
                                .to_string();
                            let is_value_alias = matches!(
                                parent.kind(),
                                "variable_declarator"
                                    | "assignment_expression"
                                    | "pair"
                                    | "shorthand_property_identifier"
                                    | "array"
                                    | "as_expression"
                                    | "satisfies_expression"
                                    | "type_assertion"
                                    | "return_statement"
                            );
                            sites.push(ClassifiedSite {
                                path: path_display.to_string(),
                                line,
                                end_line: cur.end_position().row as u32 + 1,
                                start_byte: cur.start_byte(),
                                end_byte: cur.end_byte(),
                                kind: "callback".to_string(),
                                shape: if is_value_alias {
                                    "value alias".to_string()
                                } else {
                                    "callback pass".to_string()
                                },
                                args: Vec::new(),
                                has_spread: false,
                                is_callback: true,
                                is_residue: true,
                                call_text,
                            });
                        }
                    }
                }
            }
        }
        let count = cur.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = cur.named_child(i as u32) {
                stack.push(ch);
            }
        }
    }
    sites
}

pub(crate) fn run_ast_shapes(
    args: &Value,
    context: &OperationContext,
) -> Result<Value, String> {
    context.check().map_err(|e| e.to_string())?;
    let symbol = args
        .get("symbol")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "pi_nav_ast_shapes requires a non-empty 'symbol'".to_string())?;

    let canonical_root = context
        .root
        .canonicalize()
        .unwrap_or_else(|_| context.root.clone());

    let mut match_names = HashSet::new();
    match_names.insert(symbol.to_string());
    if let Some(arr) = args.get("localNames").and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                match_names.insert(s.to_string());
            }
        }
    }

    let mut all_sites: Vec<ClassifiedSite> = Vec::new();
    if let Some(files) = args.get("files").and_then(Value::as_array) {
        for item in files {
            let Some(raw_path) = item.get("path").and_then(Value::as_str) else {
                continue;
            };
            let abs = if Path::new(raw_path).is_absolute() {
                PathBuf::from(raw_path)
            } else {
                canonical_root.join(raw_path)
            };
            let display = item
                .get("display")
                .and_then(Value::as_str)
                .unwrap_or(raw_path);
            let source_owned;
            let source: &str = if let Some(txt) = item.get("text").and_then(Value::as_str) {
                txt
            } else {
                let Ok(s) = fs::read_to_string(&abs) else {
                    continue;
                };
                source_owned = s;
                &source_owned
            };
            let FileType::Code(lang) = detect_file_type(&abs) else {
                continue;
            };
            let mut local_set = match_names.clone();
            if let Some(arr) = item.get("localNames").and_then(Value::as_array) {
                for v in arr {
                    if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        local_set.insert(s.to_string());
                    }
                }
            }
            let filter_lines: Option<HashSet<u32>> =
                item.get("lines").and_then(Value::as_array).map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_u64)
                        .map(|n| n as u32)
                        .collect()
                });
            let found = classify_symbol_sites_in_source(
                display,
                lang,
                source,
                symbol,
                &local_set,
                filter_lines.as_ref().filter(|s| !s.is_empty()),
            );
            all_sites.extend(found);
        }
    }

    // Cluster into Shape A, Shape B, ..., Residue
    let mut normal_counts: HashMap<String, Vec<usize>> = HashMap::new();
    let mut residue_indices: Vec<usize> = Vec::new();
    for (idx, site) in all_sites.iter().enumerate() {
        if site.is_residue {
            residue_indices.push(idx);
        } else {
            normal_counts.entry(site.shape.clone()).or_default().push(idx);
        }
    }

    let mut normal_groups: Vec<(String, Vec<usize>)> = normal_counts.into_iter().collect();
    normal_groups.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    let mut shapes_json: Vec<Value> = Vec::new();
    for (gi, (sig, idxs)) in normal_groups.into_iter().enumerate() {
        let letter = char::from_u32(b'A' as u32 + (gi as u32 % 26)).unwrap_or('Z');
        let label = if gi < 26 {
            format!("Shape {letter}")
        } else {
            format!("Shape {}", gi + 1)
        };
        let samples: Vec<String> = idxs
            .iter()
            .take(5)
            .map(|&i| format!("{}:{}", all_sites[i].path, all_sites[i].line))
            .collect();
        // Summarize common shared object-literal keys inside this cluster without splitting buckets.
        let mut obj_site_count = 0usize;
        let mut key_counts: HashMap<String, usize> = HashMap::new();
        for &i in &idxs {
            let mut seen_in_site: HashSet<String> = HashSet::new();
            let mut has_obj = false;
            for a in &all_sites[i].args {
                if a.is_object_literal && !a.keys.is_empty() {
                    has_obj = true;
                    for k in &a.keys {
                        if k != "...spread" {
                            seen_in_site.insert(k.clone());
                        }
                    }
                }
            }
            if has_obj {
                obj_site_count += 1;
                for k in seen_in_site {
                    *key_counts.entry(k).or_insert(0) += 1;
                }
            }
        }
        let mut common_keys: Vec<String> = Vec::new();
        if obj_site_count > 0 {
            let min_freq = if obj_site_count == 1 { 1 } else { obj_site_count.div_ceil(2) };
            let mut pairs: Vec<(String, usize)> = key_counts
                .into_iter()
                .filter(|(_, c)| *c >= min_freq)
                .collect();
            pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            common_keys = pairs.into_iter().take(4).map(|(k, _)| k).collect();
        }
        let mut entry = json!({
            "id": label,
            "signature": sig,
            "count": idxs.len(),
            "isResidue": false,
            "sampleLocations": samples,
        });
        if !common_keys.is_empty() {
            entry["commonKeys"] = json!(common_keys);
        }
        shapes_json.push(entry);
    }

    if !residue_indices.is_empty() {
        let mut sub_shapes: Vec<String> = Vec::new();
        for &i in &residue_indices {
            if !sub_shapes.contains(&all_sites[i].shape) {
                sub_shapes.push(all_sites[i].shape.clone());
            }
        }
        let samples: Vec<String> = residue_indices
            .iter()
            .take(5)
            .map(|&i| format!("{}:{}", all_sites[i].path, all_sites[i].line))
            .collect();
        shapes_json.push(json!({
            "id": "Residue",
            "signature": sub_shapes.join(" | "),
            "count": residue_indices.len(),
            "isResidue": true,
            "sampleLocations": samples,
        }));
    }

    Ok(json!({
        "ok": true,
        "symbol": symbol,
        "sites": all_sites,
        "shapes": shapes_json,
        "totalSites": all_sites.len(),
        "residueCount": residue_indices.len(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ast_grep_matches_ts_tsx_python_rust_with_repeated_metavars_and_variadics() {
        // 1. TypeScript: repeated `$X` equality + `$$$ARGS` variadic + inline comment preservation
        let ts_src = r#"
const a = clamp(val, val);
const b = clamp(val, other);
const c = applyDiscount(/* cents */ 1000, 250, "USD");
const d = applyDiscount(500);
"#;
        let plan_eq = build_metavar_plan("clamp($X, $X)");
        let pat_eq = parse_pattern_for_lang(Lang::TypeScript, &plan_eq).unwrap();
        let hits_eq = match_file_source("a.ts", Lang::TypeScript, ts_src, &plan_eq, &pat_eq, None);
        assert_eq!(hits_eq.len(), 1, "repeated $X must enforce equal text: {hits_eq:?}");
        assert_eq!(hits_eq[0].captures["X"].text, "val");

        let plan_var = build_metavar_plan("applyDiscount($A, $$$REST)");
        let pat_var = parse_pattern_for_lang(Lang::TypeScript, &plan_var).unwrap();
        let hits_var = match_file_source("a.ts", Lang::TypeScript, ts_src, &plan_var, &pat_var, None);
        assert_eq!(hits_var.len(), 2, "variadic matches both 3-arg and 1-arg: {hits_var:?}");
        assert_eq!(hits_var[0].captures["A"].text, "1000");
        assert_eq!(hits_var[0].captures["REST"].text, "250, \"USD\"");
        assert_eq!(hits_var[1].captures["A"].text, "500");
        assert_eq!(hits_var[1].captures["REST"].text, "");

        // 2. TSX: JSX attributes + variadic `$$$PROPS`
        let tsx_src = r#"
export const View = () => <PriceTag amount={total} currency="USD" bold />;
"#;
        let plan_jsx = build_metavar_plan("<PriceTag amount={$AMT} $$$PROPS />");
        let pat_jsx = parse_pattern_for_lang(Lang::Tsx, &plan_jsx).unwrap();
        let hits_jsx = match_file_source("v.tsx", Lang::Tsx, tsx_src, &plan_jsx, &pat_jsx, None);
        assert_eq!(hits_jsx.len(), 1, "TSX match: {hits_jsx:?}");
        assert_eq!(hits_jsx[0].captures["AMT"].text, "total");
        assert!(hits_jsx[0].captures["PROPS"].text.contains("currency=\"USD\""));

        // 3. Python: call with `$A, $$$ARGS` and operator distinction (`+` vs `-`)
        let py_src = r#"
def calc(x, y):
    r1 = compute(x, y, mode="fast")
    r2 = x + y
    r3 = x - y
    return r1, r2, r3
"#;
        let plan_py = build_metavar_plan("compute($A, $$$ARGS)");
        let pat_py = parse_pattern_for_lang(Lang::Python, &plan_py).unwrap();
        let hits_py = match_file_source("c.py", Lang::Python, py_src, &plan_py, &pat_py, None);
        assert_eq!(hits_py.len(), 1, "Python match: {hits_py:?}");
        assert_eq!(hits_py[0].captures["A"].text, "x");
        assert_eq!(hits_py[0].captures["ARGS"].text, "y, mode=\"fast\"");

        let plan_plus = build_metavar_plan("$L + $R");
        let pat_plus = parse_pattern_for_lang(Lang::Python, &plan_plus).unwrap();
        let hits_plus = match_file_source("c.py", Lang::Python, py_src, &plan_plus, &pat_plus, None);
        assert_eq!(hits_plus.len(), 1, "$L + $R must not match $L - $R: {hits_plus:?}");

        // 4. Rust: `apply_discount($A, $$$REST)` & wildcard `$_`
        let rs_src = r#"
fn run() {
    let a = apply_discount(100, 15, true);
    let b = apply_discount(200, 10, false);
}
"#;
        let plan_rs = build_metavar_plan("apply_discount($AMT, $_, $FLAG)");
        let pat_rs = parse_pattern_for_lang(Lang::Rust, &plan_rs).unwrap();
        let hits_rs = match_file_source("lib.rs", Lang::Rust, rs_src, &plan_rs, &pat_rs, None);
        assert_eq!(hits_rs.len(), 2, "Rust match: {hits_rs:?}");
        assert_eq!(hits_rs[0].captures["AMT"].text, "100");
        assert_eq!(hits_rs[0].captures["FLAG"].text, "true");
        assert!(!hits_rs[0].captures.contains_key("_"));

        // 5. Spread safety: single `$A` must NOT swallow `...args` spread_element
        let spread_src = "applyDiscount(...args); applyDiscount(100);";
        let plan_single = build_metavar_plan("applyDiscount($A)");
        let pat_single = parse_pattern_for_lang(Lang::TypeScript, &plan_single).unwrap();
        let hits_single = match_file_source("s.ts", Lang::TypeScript, spread_src, &plan_single, &pat_single, None);
        assert_eq!(hits_single.len(), 1, "$A must not match ...args spread: {hits_single:?}");
        assert_eq!(hits_single[0].captures["A"].text, "100");
    }

    #[test]
    fn ast_shapes_classifies_positional_spread_jsx_and_callback_sites() {
        let src = r#"
import { applyDiscount } from "./pricing";
const a = applyDiscount(100, 10);
const b = applyDiscount(200, 20, "USD");
const c = applyDiscount(...args);
const d = items.map(applyDiscount);
"#;
        let names = HashSet::from(["applyDiscount".to_string()]);
        let sites = classify_symbol_sites_in_source(
            "src/checkout.ts",
            Lang::TypeScript,
            src,
            "applyDiscount",
            &names,
            None,
        );
        assert_eq!(sites.len(), 4, "sites: {sites:?}");
        assert_eq!(sites[0].shape, "applyDiscount($0, $1)");
        assert!(!sites[0].is_residue);
        assert_eq!(sites[1].shape, "applyDiscount($0, $1, $2)");
        assert!(!sites[1].is_residue);
        assert_eq!(sites[2].shape, "applyDiscount(...spread)");
        assert!(sites[2].has_spread && sites[2].is_residue);
        assert_eq!(sites[3].shape, "callback pass");
        assert!(sites[3].is_callback && sites[3].is_residue);
    }

    #[test]
    fn ast_grep_utf8_quoted_literal_and_variadic_memo_and_cjs_destructuring() {
        // 1. Multi-byte UTF-8 string literal inside AST pattern (`"€"`)
        let eur_src = "formatCurrency(100, \"€\"); formatCurrency(200, \"$\");\n";
        let plan_eur = build_metavar_plan("formatCurrency($AMT, \"€\")");
        let pat_eur = parse_pattern_for_lang(Lang::TypeScript, &plan_eur).unwrap();
        let hits_eur = match_file_source("eur.ts", Lang::TypeScript, eur_src, &plan_eur, &pat_eur, None);
        assert_eq!(hits_eur.len(), 1, "UTF-8 euro pattern must match: {hits_eur:?}");
        assert_eq!(hits_eur[0].captures["AMT"].text, "100");

        // 2. Exponential multi-variadic non-match finishes in milliseconds via (pi, ti) memoization
        let mut big = String::from("[");
        for _ in 0..300 {
            big.push_str("1,");
        }
        big.push_str("2]");
        let plan_exp = build_metavar_plan("[$$$A, $$$B, $$$C, 999999]");
        let pat_exp = parse_pattern_for_lang(Lang::TypeScript, &plan_exp).unwrap();
        let t0 = std::time::Instant::now();
        let hits_exp = match_file_source("exp.ts", Lang::TypeScript, &big, &plan_exp, &pat_exp, None);
        assert!(hits_exp.is_empty());
        assert!(
            t0.elapsed().as_millis() < 500,
            "memoized multi-variadic non-match must not hang: {:?}",
            t0.elapsed()
        );

        // 3. CJS destructuring `const { fn: alias } = require(...)` (single-line & multi-line)
        //    must NOT emit false callback-pass residue sites, while `const calc: any = fn;` MUST.
        let cjs_src = r#"
const {
    applyDiscount: disc,
    otherFn,
} = require("./pricing");
const { applyDiscount } = require("./pricing");
const aliasRef: any = disc;
disc(100, 10);
"#;
        let names = HashSet::from(["applyDiscount".to_string(), "disc".to_string()]);
        let sites = classify_symbol_sites_in_source(
            "src/cjs.ts",
            Lang::TypeScript,
            cjs_src,
            "applyDiscount",
            &names,
            None,
        );
        assert_eq!(sites.len(), 2, "expected only value alias + call, got: {sites:?}");
        assert_eq!(sites[0].shape, "value alias");
        assert!(sites[0].is_residue);
        assert_eq!(sites[1].shape, "applyDiscount($0, $1)");
        assert!(!sites[1].is_residue);
    }

    #[test]
    fn ast_shapes_clusters_varying_object_literal_keys_into_single_primary_shape() {
        let mut lines = vec!["import { recordAuditEvent } from \"./audit\";".to_string()];
        for i in 0..30 {
            lines.push(format!(
                "recordAuditEvent(ctx, {{ action: \"ev_{i}\", actorId: u{i}, extra_{i}: true }});"
            ));
        }
        lines.push("recordAuditEvent(ctx, [1, 2], () => ok());".to_string());
        let src = lines.join("\n");
        let tmp = tempfile::tempdir().unwrap();
        let file_path = tmp.path().join("routes.ts");
        fs::write(&file_path, &src).unwrap();
        let session = crate::dispatch::NativeSession::new(tmp.path(), false).unwrap();
        let ctx = crate::dispatch::OperationContext::for_session(
            &session,
            crate::dispatch::ReadFormat::Plain,
            true,
        );
        let res = run_ast_shapes(
            &json!({
                "symbol": "recordAuditEvent",
                "files": [{ "path": file_path.to_string_lossy(), "display": "routes.ts" }]
            }),
            &ctx,
        )
        .unwrap();
        let shapes = res["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 2, "expected 2 structural shapes (not 23+), got: {shapes:?}");
        assert_eq!(shapes[0]["signature"], "recordAuditEvent($0, {...})");
        assert_eq!(shapes[0]["count"], 30);
        let common: Vec<&str> = shapes[0]["commonKeys"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(common, vec!["action", "actorId"]);
        assert_eq!(shapes[1]["signature"], "recordAuditEvent($0, [...], fn)");
        assert_eq!(shapes[1]["count"], 1);
    }
}
