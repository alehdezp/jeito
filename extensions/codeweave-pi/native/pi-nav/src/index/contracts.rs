//! Single-pass implicit `@contract` edge extraction & `<2ms` SQLite contract queries.
//!
//! Stores cross-boundary string-keyed / context-keyed contracts inside `graph.sqlite`'s
//! existing `edges` table (`zero` new tables) using:
//! - `target_file = "@contract"`
//! - `target_id   = "@contract::<canonical_key>"`
//! - `target_symbol = "<canonical_key>"`
//! - `kind        = "contract_write" | "contract_read"`
//!
//! Supported canonical namespaces:
//! 1. `qp:<key>`      — `URLSearchParams`, `searchParams`, `useQueryState`, `useQueryStates`, `useSearchParams`
//! 2. `storage:<key>` — `localStorage`, `sessionStorage`
//! 3. `ctx:<Name>`    — `createContext` / `<Name.Provider>` / `<Name value={...}>` <-> `useContext(Name)` / `use(Name)` / `<Name.Consumer>`
//! 4. `env:<VAR>`     — `process.env`, `import.meta.env`, `Bun.env`, `Deno.env`, `os.environ`/`os.getenv`, `std::env::var`/`env!`, `os.Getenv`
//! 5. `http:<METHOD>:<normalized_route>` — cross-stack HTTP routes (`>=2` static segments) across JS/TS/Python/Go/Rust
//! 6. `sql:<table_name>`                 — SQL DDL/DML/SELECT table contracts across `.sql` files & query strings
//! 7. `sym:<global_symbol_key>`          — `Symbol.for("...")` cross-package runtime bridges

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};

use crate::types::Lang;

use super::graph::{
    file_node_id, node_display_symbol, read_line_preview, NodeRecord, RawRefRecord,
};

pub(crate) const CONTRACT_TARGET_FILE: &str = "@contract";

#[inline]
fn text_of<'a>(node: tree_sitter::Node, bytes: &'a [u8]) -> &'a str {
    node.utf8_text(bytes).unwrap_or("")
}

#[inline]
fn unquote(raw: &str) -> String {
    let trimmed = raw.trim();
    // Handle Python string prefixes (`r"..."`, `b"..."`, `u"..."`, `f"..."`) and Rust raw strings (`r#"..."#`).
    if let Some(rest) = trimmed.strip_prefix("r#\"") {
        if let Some(inner) = rest.strip_suffix("\"#") {
            return inner.to_string();
        }
    }
    let body = trimmed
        .strip_prefix(|c: char| matches!(c, 'r' | 'b' | 'u' | 'f' | 'R' | 'B' | 'U' | 'F'))
        .filter(|rest| rest.starts_with('"') || rest.starts_with('\''))
        .unwrap_or(trimmed);
    if body.len() >= 2 {
        let first = body.as_bytes()[0];
        let last = body.as_bytes()[body.len() - 1];
        if (first == b'"' && last == b'"')
            || (first == b'\'' && last == b'\'')
            || (first == b'`' && last == b'`')
        {
            let inner = &body[1..body.len() - 1];
            // Reject template strings containing dynamic `${...}` interpolation.
            if first == b'`' && inner.contains("${") {
                return String::new();
            }
            return inner.to_string();
        }
    }
    String::new()
}

fn is_valid_contract_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 192
        && !key.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Normalize an HTTP route path (`>=2` static path segments) converting dynamic segments
/// (`:id`, `{id}`, `<id>`, `<int:id>`, `${...}`, `*`, `[id]`) into `:param`.
pub(crate) fn normalize_http_route(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if s.len() >= 2 {
        let b = s.as_bytes();
        if (b[0] == b'"' && b[b.len() - 1] == b'"')
            || (b[0] == b'\'' && b[b.len() - 1] == b'\'')
            || (b[0] == b'`' && b[b.len() - 1] == b'`')
        {
            s = &s[1..s.len() - 1];
        }
    }
    if let Some(scheme_pos) = s.find("://") {
        let rest = &s[scheme_pos + 3..];
        let slash_pos = rest.find('/')?;
        s = &rest[slash_pos..];
    } else if s.starts_with("${") {
        let close = s.find('}')?;
        s = &s[close + 1..];
    }
    if let Some(q) = s.find('?') {
        s = &s[..q];
    }
    if let Some(h) = s.find('#') {
        s = &s[..h];
    }
    let s = s.trim();
    if !s.starts_with('/') {
        return None;
    }
    let mut out_segs: Vec<String> = Vec::new();
    let mut static_count = 0usize;
    for seg in s.split('/') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if seg.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return None;
        }
        let is_dynamic = seg.starts_with(':')
            || (seg.starts_with('{') && seg.ends_with('}'))
            || (seg.starts_with('<') && seg.ends_with('>'))
            || (seg.starts_with('[') && seg.ends_with(']'))
            || seg.contains("${")
            || seg == "*";
        if is_dynamic {
            out_segs.push(":param".to_string());
        } else {
            if seg.contains('.') && !seg.starts_with('v') {
                let ext = seg.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
                if matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "rs" | "go" | "css"
                        | "scss" | "html" | "svg" | "png" | "jpg" | "jpeg" | "gif" | "ico"
                        | "woff" | "woff2" | "map" | "md" | "txt" | "toml" | "yaml" | "yml"
                ) {
                    return None;
                }
            }
            static_count += 1;
            out_segs.push(seg.to_string());
        }
    }
    if static_count < 2 {
        return None;
    }
    Some(format!("/{}", out_segs.join("/")))
}

fn normalize_http_method(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "GET" => Some("GET"),
        "POST" => Some("POST"),
        "PUT" => Some("PUT"),
        "PATCH" => Some("PATCH"),
        "DELETE" | "DEL" => Some("DELETE"),
        "HEAD" => Some("HEAD"),
        "OPTIONS" => Some("OPTIONS"),
        "ALL" | "ANY" | "*" => Some("ANY"),
        _ => None,
    }
}

fn push_http_contract(
    raw_refs: &mut Vec<RawRefRecord>,
    rel_path: &str,
    nodes: &[NodeRecord],
    is_server_handler: bool,
    method: &str,
    raw_route: &str,
    line: u32,
    col: u32,
) {
    if let Some(after_excl) = method.strip_prefix("ANY!") {
        let mut excl: Vec<&'static str> = after_excl
            .split(',')
            .filter_map(normalize_http_method)
            .filter(|&m| m != "ANY")
            .collect();
        excl.sort_unstable();
        excl.dedup();
        let Some(route) = normalize_http_route(raw_route) else {
            return;
        };
        let key = if excl.is_empty() {
            format!("ANY:{route}")
        } else {
            format!("ANY!{}:{route}", excl.join(","))
        };
        push_contract(raw_refs, rel_path, nodes, is_server_handler, "http", &key, line, col);
        return;
    }
    let Some(m) = normalize_http_method(method) else {
        return;
    };
    let Some(route) = normalize_http_route(raw_route) else {
        return;
    };
    let key = format!("{m}:{route}");
    push_contract(raw_refs, rel_path, nodes, is_server_handler, "http", &key, line, col);
}

fn strip_outer_balanced_parens(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim();
        if !(trimmed.starts_with('(') && trimmed.ends_with(')')) {
            return trimmed;
        }
        let bytes = trimmed.as_bytes();
        let mut depth: i32 = 0;
        let mut in_quote: u8 = 0;
        let mut escaped = false;
        let mut closes_at_end = true;
        for (idx, &b) in bytes.iter().enumerate() {
            if in_quote != 0 {
                if escaped {
                    escaped = false;
                    continue;
                }
                if b == b'\\' {
                    escaped = true;
                    continue;
                }
                if b == in_quote {
                    in_quote = 0;
                }
                continue;
            }
            if b == b'\'' || b == b'"' || b == b'`' {
                in_quote = b;
                continue;
            }
            if b == b'(' {
                depth += 1;
            } else if b == b')' {
                depth -= 1;
                if depth == 0 && idx + 1 < bytes.len() {
                    closes_at_end = false;
                    break;
                }
            }
        }
        if closes_at_end && depth == 0 {
            s = &trimmed[1..trimmed.len() - 1];
        } else {
            return trimmed;
        }
    }
}

fn find_top_level_fallback_op(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut depth_paren: i32 = 0;
    let mut depth_bracket: i32 = 0;
    let mut depth_brace: i32 = 0;
    let mut in_quote: u8 = 0;
    let mut escaped = false;
    let mut i = 0;
    while i + 1 < bytes.len() {
        let b = bytes[i];
        if in_quote != 0 {
            if escaped {
                escaped = false;
                i += 1;
                continue;
            }
            if b == b'\\' {
                escaped = true;
                i += 1;
                continue;
            }
            if b == in_quote {
                in_quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' || b == b'`' {
            in_quote = b;
            i += 1;
            continue;
        }
        match b {
            b'(' => depth_paren += 1,
            b')' => depth_paren = (depth_paren - 1).max(0),
            b'[' => depth_bracket += 1,
            b']' => depth_bracket = (depth_bracket - 1).max(0),
            b'{' => depth_brace += 1,
            b'}' => depth_brace = (depth_brace - 1).max(0),
            b'?' if bytes[i + 1] == b'?' && depth_paren == 0 && depth_bracket == 0 && depth_brace == 0 => {
                return Some(i);
            }
            b'|' if bytes[i + 1] == b'|' && depth_paren == 0 && depth_bracket == 0 && depth_brace == 0 => {
                return Some(i);
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn unwrap_http_expr_text(raw: &str) -> &str {
    let mut s = raw.trim().trim_start_matches('&').trim();
    for _ in 0..6 {
        let prev = s;
        s = strip_outer_balanced_parens(s);
        s = s.trim().trim_end_matches('!').trim();
        if let Some(idx) = find_top_level_fallback_op(s) {
            s = s[..idx].trim();
        }
        if let Some(before_as) = s.strip_suffix(" as string").or_else(|| s.strip_suffix(" as any")) {
            s = before_as.trim();
        }
        if s == prev {
            break;
        }
    }
    s
}

fn is_http_method_expr_text(raw: &str) -> bool {
    let t = unwrap_http_expr_text(raw);
    if t.is_empty() || t.len() > 80 {
        return false;
    }
    // Unwrap `.toUpperCase()` / `.toLowerCase()` / `.upper()` on parenthesized/nullish receiver like `(req.method ?? "").toUpperCase()`
    let low = t.to_ascii_lowercase();
    for suffix in [".touppercase()", "?.touppercase()", ".tolowercase()", "?.tolowercase()", ".upper()", ".lower()"] {
        if let Some(recv_len) = low.len().checked_sub(suffix.len()) {
            if low.ends_with(suffix) {
                return is_http_method_expr_text(&t[..recv_len]);
            }
        }
    }
    if matches!(
        low.as_str(),
        "method" | "httpmethod" | "http_method" | "reqmethod" | "req_method"
    ) {
        return true;
    }
    low.ends_with(".method")
        || low.ends_with("?.method")
        || low.ends_with(".method()")
        || low.ends_with(".command")
        || low.ends_with(".method.touppercase()")
        || low.ends_with(".method?.touppercase()")
        || low.ends_with(".method.upper()")
}

fn is_http_path_expr_text(raw: &str) -> bool {
    let t = unwrap_http_expr_text(raw);
    if t.is_empty() || t.len() > 120 {
        return false;
    }
    // Unwrap trailing `.split(...)[0]` / `?.split(...)[0]` / `.trim()` on parenthesized or nullish receivers
    // e.g. `(req.url ?? "").split("?")[0]` or `(req.url || "/").split("?")[0]`
    for marker in ["?.split(", ".split("] {
        if let Some(pos) = t.rfind(marker) {
            let recv = t[..pos].trim();
            if !recv.is_empty() && is_http_path_expr_text(recv) {
                return true;
            }
        }
    }
    let low = t.to_ascii_lowercase();
    for suffix in [".trim()", "?.trim()", ".tolowercase()", "?.tolowercase()"] {
        if let Some(recv_len) = low.len().checked_sub(suffix.len()) {
            if low.ends_with(suffix) {
                return is_http_path_expr_text(&t[..recv_len]);
            }
        }
    }
    if matches!(
        low.as_str(),
        "url" | "pathname" | "path" | "reqpath" | "req_path" | "requrl" | "req_url" | "route" | "rawpath"
    ) {
        return true;
    }
    low.ends_with(".url")
        || low.ends_with("?.url")
        || low.ends_with(".pathname")
        || low.ends_with("?.pathname")
        || low.ends_with(".path")
        || low.ends_with("?.path")
        || low.ends_with(".originalurl")
        || low.ends_with(".rawurl")
        || low.ends_with(".path()")
        || low.ends_with(".url.path")
        || low.ends_with(".uri().path()")
        || low.contains(".url?.split(")
        || low.contains(".url.split(")
}

fn extract_http_method_from_expr(raw: &str) -> Option<&'static str> {
    let t = raw.trim().trim_start_matches('&').trim();
    if t.is_empty() {
        return None;
    }
    let unq = unquote(t);
    if unq != t {
        return normalize_http_method(&unq);
    }
    // Go: http.MethodPost / Rust: Method::POST / http::Method::POST
    if let Some(after) = t.strip_prefix("http.Method") {
        return normalize_http_method(after);
    }
    if let Some((_, tail)) = t.rsplit_once("::") {
        if t.contains("Method::") {
            return normalize_http_method(tail);
        }
    }
    None
}

fn extract_http_route_from_expr(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.len() < 4 {
        return None;
    }
    let unq = unquote(t);
    if unq == t {
        return None;
    }
    normalize_http_route(&unq)
}

fn collect_condition_http_parts(
    node: tree_sitter::Node,
    bytes: &[u8],
    methods: &mut Vec<&'static str>,
    excluded_methods: &mut Vec<&'static str>,
    routes: &mut Vec<(String, u32, u32)>,
) {
    let mut stack = vec![(node, false)];
    while let Some((cur, negated)) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "unary_expression" | "not_operator" => {
                let is_not = cur.kind() == "not_operator"
                    || cur
                        .child_by_field_name("operator")
                        .map(|n| text_of(n, bytes).trim() == "!")
                        .unwrap_or_else(|| text_of(cur, bytes).trim_start().starts_with('!'));
                let mut c = cur.walk();
                for ch in cur.named_children(&mut c) {
                    stack.push((ch, if is_not { !negated } else { negated }));
                }
                continue;
            }
            "binary_expression" | "comparison_operator" => {
                let left = cur.child_by_field_name("left").or_else(|| cur.named_child(0));
                let right = cur.child_by_field_name("right").or_else(|| cur.named_child(1));
                let mut op_owned = cur
                    .child_by_field_name("operator")
                    .map(|n| text_of(n, bytes).trim().to_string());
                if op_owned.is_none() && cur.kind() == "comparison_operator" {
                    // tree-sitter-python exposes comparison operators (`==`, `!=`, `in`, `not in`)
                    // as anonymous (non-named) children rather than a named `"operator"` field.
                    let mut c = cur.walk();
                    let mut parts: Vec<&str> = Vec::new();
                    for ch in cur.children(&mut c) {
                        if !ch.is_named() {
                            let t = text_of(ch, bytes).trim();
                            if !t.is_empty() {
                                parts.push(t);
                            }
                        }
                    }
                    if !parts.is_empty() {
                        op_owned = Some(parts.join(" "));
                    }
                }
                let op = op_owned.as_deref().unwrap_or("");
                if matches!(op, "&&" | "||" | "and" | "or") {
                    // Under negation `!(A && B)` becomes `!A || !B` (not a conjunctive exclusion);
                    // skip pushing inverted children when negated on `&&` / `and`.
                    if negated && matches!(op, "&&" | "and") {
                        continue;
                    }
                    if let Some(l) = left {
                        stack.push((l, negated));
                    }
                    if let Some(r) = right {
                        stack.push((r, negated));
                    }
                    continue;
                }
                let is_eq = matches!(op, "===" | "==");
                let is_neq = matches!(op, "!==" | "!=");
                if is_eq || is_neq {
                    let effective_positive = if is_eq { !negated } else { negated };
                    if let (Some(l), Some(r)) = (left, right) {
                        let lt = text_of(l, bytes).trim();
                        let rt = text_of(r, bytes).trim();
                        if is_http_method_expr_text(lt) {
                            if let Some(m) = extract_http_method_from_expr(rt) {
                                let dest = if effective_positive { &mut *methods } else { &mut *excluded_methods };
                                if !dest.contains(&m) {
                                    dest.push(m);
                                }
                            }
                        } else if is_http_method_expr_text(rt) {
                            if let Some(m) = extract_http_method_from_expr(lt) {
                                let dest = if effective_positive { &mut *methods } else { &mut *excluded_methods };
                                if !dest.contains(&m) {
                                    dest.push(m);
                                }
                            }
                        }
                        if effective_positive {
                            if is_http_path_expr_text(lt) {
                                if let Some(route) = extract_http_route_from_expr(rt) {
                                    routes.push((route, cur.start_position().row as u32 + 1, cur.start_position().column as u32));
                                }
                            } else if is_http_path_expr_text(rt) {
                                if let Some(route) = extract_http_route_from_expr(lt) {
                                    routes.push((route, cur.start_position().row as u32 + 1, cur.start_position().column as u32));
                                }
                            }
                        }
                        continue;
                    }
                }
            }
            "call_expression" | "call" => {
                if negated {
                    continue;
                }
                if let Some(func) = cur.child_by_field_name("function") {
                    let ftxt = text_of(func, bytes).trim();
                    let args_node = cur.child_by_field_name("arguments");
                    // JS/TS/Py/Rust: `req.url.startsWith("/api/...")` / `req.path.startswith("/api/...")` / `path.starts_with("/api/...")`
                    if let Some((recv, meth)) = ftxt.rsplit_once('.') {
                        let recv_clean = recv.trim_end_matches('?').trim();
                        if matches!(meth, "startsWith" | "startswith" | "starts_with")
                            && is_http_path_expr_text(recv_clean)
                        {
                            if let Some(arg0) = args_node.and_then(|a| a.named_child(0)) {
                                if let Some(route) = extract_http_route_from_expr(text_of(arg0, bytes)) {
                                    routes.push((route, cur.start_position().row as u32 + 1, cur.start_position().column as u32));
                                }
                            }
                            continue;
                        }
                    }
                    // Go: `strings.HasPrefix(r.URL.Path, "/api/...")`
                    if ftxt == "strings.HasPrefix" {
                        if let Some(args) = args_node {
                            if let (Some(a0), Some(a1)) = (args.named_child(0), args.named_child(1)) {
                                if is_http_path_expr_text(text_of(a0, bytes)) {
                                    if let Some(route) = extract_http_route_from_expr(text_of(a1, bytes)) {
                                        routes.push((route, cur.start_position().row as u32 + 1, cur.start_position().column as u32));
                                    }
                                }
                            }
                        }
                        continue;
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.named_children(&mut c) {
            stack.push((ch, negated));
        }
    }
}

fn condition_contains_logical_and(node: tree_sitter::Node, bytes: &[u8]) -> bool {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        match cur.kind() {
            "binary_expression" | "boolean_operator" => {
                let op = cur
                    .child_by_field_name("operator")
                    .map(|n| text_of(n, bytes).trim())
                    .unwrap_or("");
                if matches!(op, "&&" | "and") {
                    return true;
                }
                if cur.kind() == "boolean_operator" {
                    let mut c = cur.walk();
                    for ch in cur.children(&mut c) {
                        if !ch.is_named() && text_of(ch, bytes).trim() == "and" {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.named_children(&mut c) {
            stack.push(ch);
        }
    }
    false
}

fn find_enclosing_if_methods(node: tree_sitter::Node, bytes: &[u8]) -> (Vec<&'static str>, Vec<&'static str>) {
    let mut out_pos = Vec::new();
    let mut out_excl = Vec::new();
    let mut cur = node.parent();
    let mut hops = 0usize;
    while let Some(parent) = cur {
        hops += 1;
        if hops > 8 {
            break;
        }
        if matches!(parent.kind(), "if_statement" | "if_expression" | "elif_clause") {
            if let Some(cond) = parent.child_by_field_name("condition") {
                // Never inherit from our own condition subtree.
                let in_condition =
                    cond.start_byte() <= node.start_byte() && node.end_byte() <= cond.end_byte();
                if !in_condition {
                    let in_consequence = parent
                        .child_by_field_name("consequence")
                        .map(|cons| {
                            cons.start_byte() <= node.start_byte()
                                && node.end_byte() <= cons.end_byte()
                        })
                        .unwrap_or(false);
                    let mut pos = Vec::new();
                    let mut neg = Vec::new();
                    let mut dummy_routes = Vec::new();
                    collect_condition_http_parts(cond, bytes, &mut pos, &mut neg, &mut dummy_routes);
                    if in_consequence {
                        for m in pos {
                            if !out_pos.contains(&m) {
                                out_pos.push(m);
                            }
                        }
                        for m in neg {
                            if !out_excl.contains(&m) {
                                out_excl.push(m);
                            }
                        }
                    } else {
                        // Inside `alternative` (`else` / `else if` / `elif` branch):
                        // NEVER inherit positive `==` methods from the `if` condition!
                        // When the `if` condition wasn't conjoined with `&&` / `and`, invert polarity:
                        // `if (req.method === "POST") ... else { /* excludes POST */ }`
                        // `if (req.method !== "POST") ... else { /* implies POST */ }`
                        if dummy_routes.is_empty() && !condition_contains_logical_and(cond, bytes) {
                            for m in neg {
                                if !out_pos.contains(&m) {
                                    out_pos.push(m);
                                }
                            }
                            for m in pos {
                                if !out_excl.contains(&m) {
                                    out_excl.push(m);
                                }
                            }
                        }
                    }
                }
            }
        }
        cur = parent.parent();
    }
    (out_pos, out_excl)
}

fn emit_condition_http_routes(
    cond: tree_sitter::Node,
    owner_stmt: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
    emitted: &mut HashSet<(String, String, u32)>,
) {
    let mut methods = Vec::new();
    let mut excluded_methods = Vec::new();
    let mut routes = Vec::new();
    collect_condition_http_parts(cond, bytes, &mut methods, &mut excluded_methods, &mut routes);
    if routes.is_empty() {
        return;
    }
    let (enc_pos, enc_excl) = find_enclosing_if_methods(owner_stmt, bytes);
    if methods.is_empty() {
        methods = enc_pos;
    }
    for m in enc_excl {
        if !excluded_methods.contains(&m) {
            excluded_methods.push(m);
        }
    }
    let method_specs: Vec<String> = if !methods.is_empty() {
        methods.into_iter().map(str::to_string).collect()
    } else if !excluded_methods.is_empty() {
        excluded_methods.sort_unstable();
        excluded_methods.dedup();
        vec![format!("ANY!{}", excluded_methods.join(","))]
    } else {
        vec!["ANY".to_string()]
    };
    for (route, line, col) in routes {
        for m in &method_specs {
            if emitted.insert((m.clone(), route.clone(), line)) {
                push_http_contract(raw_refs, rel_path, nodes, true, m, &route, line, col);
            }
        }
    }
}

fn resolve_enclosing_http_method_specs(node: tree_sitter::Node, bytes: &[u8]) -> Vec<String> {
    let (pos, mut excl) = find_enclosing_if_methods(node, bytes);
    if !pos.is_empty() {
        return pos.into_iter().map(str::to_string).collect();
    }
    if !excl.is_empty() {
        excl.sort_unstable();
        excl.dedup();
        return vec![format!("ANY!{}", excl.join(","))];
    }
    vec!["ANY".to_string()]
}

fn strip_sql_comments_preserve_lines(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    while i < len {
        if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            }
            continue;
        }
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn clean_sql_table_ident(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_end_matches(|c: char| matches!(c, '(' | ')' | ',' | ';'));
    if trimmed.is_empty() {
        return None;
    }
    let table_part = trimmed.rsplit('.').next().unwrap_or(trimmed);
    let unquoted = table_part
        .trim_matches(|c: char| matches!(c, '"' | '`' | '\'' | '[' | ']'));
    if unquoted.len() < 2 || unquoted.len() > 64 {
        return None;
    }
    if !unquoted
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || !unquoted.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    let lower = unquoted.to_ascii_lowercase();
    const SQL_STOP: &[&str] = &[
        "select", "from", "where", "join", "inner", "left", "right", "outer", "cross", "into",
        "values", "set", "table", "if", "not", "exists", "only", "temp", "temporary", "unlogged",
        "as", "on", "and", "or", "null", "true", "false", "dual", "lateral", "unnest", "json_each",
        "generate_series", "new", "old", "excluded", "current_timestamp", "default", "order",
        "group", "limit", "offset", "having", "union", "with", "returning", "cascade", "restrict",
        "abort", "fail", "ignore", "replace", "rollback", "index", "view", "trigger", "database",
        "schema", "column", "constraint", "primary", "foreign", "references", "check", "unique",
    ];
    if SQL_STOP.contains(&lower.as_str()) {
        return None;
    }
    Some(lower)
}

pub(crate) fn extract_sql_contracts_from_text(
    sql: &str,
    base_line: u32,
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let upper = sql.to_ascii_uppercase();
    let has_sql_verb = upper.contains("SELECT ")
        || upper.contains("SELECT\n")
        || upper.contains("SELECT\t")
        || upper.contains("INSERT ")
        || upper.contains("INSERT\n")
        || upper.contains("UPDATE ")
        || upper.contains("UPDATE\n")
        || upper.contains("DELETE ")
        || upper.contains("DELETE\n")
        || upper.contains("CREATE ")
        || upper.contains("ALTER ")
        || upper.contains("DROP ")
        || upper.contains("REPLACE ")
        || upper.contains("TRUNCATE ");
    if !has_sql_verb {
        return;
    }

    let stripped = strip_sql_comments_preserve_lines(sql);
    let mut tokens: Vec<(String, u32)> = Vec::new();
    for (line_idx, line_str) in stripped.lines().enumerate() {
        for raw_tok in line_str.split_whitespace() {
            let tok = raw_tok.trim_start_matches('(');
            if tok.is_empty() {
                continue;
            }
            if let Some(paren_pos) = tok.find('(') {
                let head = &tok[..paren_pos];
                if !head.is_empty() {
                    tokens.push((head.to_string(), line_idx as u32));
                }
                let tail = tok[paren_pos + 1..].trim_end_matches(';');
                if !tail.is_empty() {
                    tokens.push((tail.to_string(), line_idx as u32));
                }
            } else {
                tokens.push((tok.to_string(), line_idx as u32));
            }
        }
    }
    let has_select = tokens
        .iter()
        .any(|(t, _)| t.eq_ignore_ascii_case("SELECT"));

    let mut i = 0usize;
    while i < tokens.len() {
        let kw = tokens[i].0.to_ascii_uppercase();
        let line = base_line + tokens[i].1;
        match kw.as_str() {
            "CREATE" => {
                let mut j = i + 1;
                while j < tokens.len()
                    && matches!(
                        tokens[j].0.to_ascii_uppercase().as_str(),
                        "TEMP" | "TEMPORARY" | "UNLOGGED" | "OR" | "REPLACE"
                    )
                {
                    j += 1;
                }
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("TABLE") {
                    j += 1;
                    if j + 2 < tokens.len()
                        && tokens[j].0.eq_ignore_ascii_case("IF")
                        && tokens[j + 1].0.eq_ignore_ascii_case("NOT")
                        && tokens[j + 2].0.eq_ignore_ascii_case("EXISTS")
                    {
                        j += 3;
                    }
                    if j < tokens.len() {
                        if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                            push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                        }
                    }
                }
            }
            "ALTER" | "DROP" => {
                let mut j = i + 1;
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("TABLE") {
                    j += 1;
                    if j + 1 < tokens.len()
                        && tokens[j].0.eq_ignore_ascii_case("IF")
                        && tokens[j + 1].0.eq_ignore_ascii_case("EXISTS")
                    {
                        j += 2;
                    }
                    if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("ONLY") {
                        j += 1;
                    }
                    if j < tokens.len() {
                        if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                            push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                        }
                    }
                }
            }
            "INSERT" | "REPLACE" => {
                let mut j = i + 1;
                if j + 1 < tokens.len() && tokens[j].0.eq_ignore_ascii_case("OR") {
                    j += 2;
                }
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("INTO") {
                    j += 1;
                }
                if j < tokens.len() {
                    if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                        push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                    }
                }
            }
            "UPDATE" => {
                let mut j = i + 1;
                if j + 1 < tokens.len() && tokens[j].0.eq_ignore_ascii_case("OR") {
                    j += 2;
                }
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("ONLY") {
                    j += 1;
                }
                let has_set_soon = tokens
                    .get(j + 1..tokens.len().min(j + 6))
                    .is_some_and(|sl| sl.iter().any(|(t, _)| t.eq_ignore_ascii_case("SET")));
                if has_set_soon && j < tokens.len() {
                    if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                        push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                    }
                }
            }
            "DELETE" => {
                let mut j = i + 1;
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("FROM") {
                    j += 1;
                    if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("ONLY") {
                        j += 1;
                    }
                    if j < tokens.len() {
                        if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                            push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                            i = j + 1;
                            continue;
                        }
                    }
                }
            }
            "TRUNCATE" => {
                let mut j = i + 1;
                if j < tokens.len() && tokens[j].0.eq_ignore_ascii_case("TABLE") {
                    j += 1;
                }
                if j < tokens.len() {
                    if let Some(tbl) = clean_sql_table_ident(&tokens[j].0) {
                        push_contract(raw_refs, rel_path, nodes, true, "sql", &tbl, line, 0);
                    }
                }
            }
            "FROM" | "JOIN" if has_select => {
                let prev_is_delete = i > 0 && tokens[i - 1].0.eq_ignore_ascii_case("DELETE");
                if !prev_is_delete && i + 1 < tokens.len() {
                    if let Some(tbl) = clean_sql_table_ident(&tokens[i + 1].0) {
                        push_contract(raw_refs, rel_path, nodes, false, "sql", &tbl, line, 0);
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
}

pub(crate) fn extract_sql_file_contracts(
    content: &str,
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    extract_sql_contracts_from_text(content, 1, rel_path, nodes, raw_refs);
}
/// Resolve the tightest enclosing non-file `NodeRecord` id for a 1-based line number.
fn enclosing_node_id(rel_path: &str, nodes: &[NodeRecord], line: u32) -> String {
    let mut best: Option<(&str, u32)> = None;
    for n in nodes {
        if n.kind == "file" {
            continue;
        }
        if n.start_line <= line && line <= n.end_line {
            let span = n.end_line.saturating_sub(n.start_line);
            if best.is_none_or(|(_, best_span)| span < best_span) {
                best = Some((n.id.as_str(), span));
            }
        }
    }
    best.map_or_else(|| file_node_id(rel_path), |(id, _)| id.to_string())
}

fn push_contract(
    raw_refs: &mut Vec<RawRefRecord>,
    rel_path: &str,
    nodes: &[NodeRecord],
    is_write: bool,
    namespace: &str,
    key: &str,
    line: u32,
    col: u32,
) {
    let clean = key.trim();
    if !is_valid_contract_key(clean) {
        return;
    }
    let canonical = format!("{namespace}:{clean}");
    let source_id = enclosing_node_id(rel_path, nodes, line);
    raw_refs.push(RawRefRecord {
        source_file: rel_path.to_string(),
        source_id,
        ref_kind: if is_write {
            "contract_write".into()
        } else {
            "contract_read".into()
        },
        target_name: canonical,
        target_hint: CONTRACT_TARGET_FILE.into(),
        alias: namespace.into(),
        line,
        col,
    });
}

/// Extract implicit `@contract` raw_refs using the already-parsed Tree-sitter AST (`0` extra parses).
pub(crate) fn extract_file_contracts(
    lang: Lang,
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    match lang {
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
            extract_ts_contracts(root, bytes, rel_path, nodes, raw_refs);
        }
        Lang::Python => {
            extract_python_contracts(root, bytes, rel_path, nodes, raw_refs);
        }
        Lang::Rust => {
            extract_rust_contracts(root, bytes, rel_path, nodes, raw_refs);
        }
        Lang::Go => {
            extract_go_contracts(root, bytes, rel_path, nodes, raw_refs);
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// TypeScript / TSX / JavaScript Contract Extraction
// ---------------------------------------------------------------------------

struct TsContractEnv {
    /// Local string constants: `KEY -> "val"` and `OBJ.KEY -> "val"`
    const_strings: HashMap<String, String>,
    /// Variables holding `URLSearchParams` / `useSearchParams()[0]` / `url.searchParams`
    search_param_vars: HashSet<String>,
    /// Variables holding `useSearchParams()[1]` setter functions
    search_param_setters: HashSet<String>,
    /// Variables aliased to `localStorage` / `sessionStorage`
    storage_vars: HashSet<String>,
    /// Variables created via `createContext(...)`
    context_vars: HashSet<String>,
    /// Variables bound to `Symbol.for("...")`
    symbol_for_vars: HashMap<String, String>,
}

// Helper to classify TS subscript writes/reads of `Symbol.for(...)` bindings.
fn resolve_ts_symbol_for_index(
    idx_node: tree_sitter::Node,
    bytes: &[u8],
    env: &TsContractEnv,
) -> Option<String> {
    let inner = unwrap_ts_expr(idx_node);
    if let Some(k) = extract_symbol_for_key(inner, bytes, &env.const_strings) {
        return Some(k);
    }
    if inner.kind() == "identifier" {
        return env.symbol_for_vars.get(text_of(inner, bytes).trim()).cloned();
    }
    None
}



fn extract_symbol_for_key(
    node: tree_sitter::Node,
    bytes: &[u8],
    consts: &HashMap<String, String>,
) -> Option<String> {
    let inner = unwrap_ts_expr(node);
    if inner.kind() != "call_expression" {
        return None;
    }
    let func = inner.child_by_field_name("function")?;
    if text_of(func, bytes).trim() != "Symbol.for" {
        return None;
    }
    let args = first_call_args(inner);
    let first = unwrap_ts_expr(*args.first()?);
    match first.kind() {
        "string" | "template_string" => {
            let v = unquote(text_of(first, bytes));
            (!v.is_empty()).then_some(v)
        }
        "identifier" | "member_expression" => consts.get(text_of(first, bytes).trim()).cloned(),
        _ => None,
    }
}

fn resolve_ts_route_arg(
    node: tree_sitter::Node,
    bytes: &[u8],
    env: &TsContractEnv,
) -> Option<String> {
    let inner = unwrap_ts_expr(node);
    match inner.kind() {
        "string" => {
            let v = unquote(text_of(inner, bytes));
            (!v.is_empty()).then_some(v)
        }
        "template_string" => {
            let raw = text_of(inner, bytes).trim();
            if raw.len() >= 2 && raw.starts_with('`') && raw.ends_with('`') {
                Some(raw[1..raw.len() - 1].to_string())
            } else {
                None
            }
        }
        "identifier" | "member_expression" => env.const_strings.get(text_of(inner, bytes).trim()).cloned(),
        _ => None,
    }
}

fn extract_ts_fetch_method(opts_node: tree_sitter::Node, bytes: &[u8], env: &TsContractEnv) -> Option<String> {
    let inner = unwrap_ts_expr(opts_node);
    if inner.kind() != "object" {
        return None;
    }
    let mut c = inner.walk();
    for ch in inner.named_children(&mut c) {
        if ch.kind() == "pair" {
            if let (Some(k), Some(v)) = (
                ch.child_by_field_name("key"),
                ch.child_by_field_name("value"),
            ) {
                let ktxt = unquote(text_of(k, bytes));
                let kname = if ktxt.is_empty() { text_of(k, bytes).trim() } else { ktxt.as_str() };
                if kname.eq_ignore_ascii_case("method") {
                    return resolve_ts_string_arg(v, bytes, env);
                }
            }
        }
    }
    None
}

fn extract_ts_axios_url_and_method(
    opts_node: tree_sitter::Node,
    bytes: &[u8],
    env: &TsContractEnv,
) -> Option<(String, String)> {
    let inner = unwrap_ts_expr(opts_node);
    if inner.kind() != "object" {
        return None;
    }
    let mut url = None;
    let mut method = "GET".to_string();
    let mut c = inner.walk();
    for ch in inner.named_children(&mut c) {
        if ch.kind() == "pair" {
            if let (Some(k), Some(v)) = (
                ch.child_by_field_name("key"),
                ch.child_by_field_name("value"),
            ) {
                let ktxt = unquote(text_of(k, bytes));
                let kname = if ktxt.is_empty() { text_of(k, bytes).trim() } else { ktxt.as_str() };
                if kname.eq_ignore_ascii_case("url") {
                    url = resolve_ts_route_arg(v, bytes, env);
                } else if kname.eq_ignore_ascii_case("method") {
                    if let Some(m) = resolve_ts_string_arg(v, bytes, env) {
                        method = m;
                    }
                }
            }
        }
    }
    url.map(|u| (method, u))
}

fn extract_nextjs_app_router_route(rel_path: &str) -> Option<String> {
    let norm = rel_path.replace('\\', "/");
    let after_app = norm
        .strip_prefix("app/")
        .or_else(|| norm.split_once("/app/").map(|(_, r)| r))?;
    let dir_part = after_app
        .strip_suffix("/route.ts")
        .or_else(|| after_app.strip_suffix("/route.tsx"))
        .or_else(|| after_app.strip_suffix("/route.js"))
        .or_else(|| after_app.strip_suffix("/route.mjs"))?;
    normalize_http_route(&format!("/{dir_part}"))
}

fn unwrap_ts_expr<'a>(mut node: tree_sitter::Node<'a>) -> tree_sitter::Node<'a> {
    loop {
        match node.kind() {
            "as_expression" | "satisfies_expression" | "parenthesized_expression"
            | "non_null_expression" | "type_assertion" => {
                if let Some(inner) = node
                    .child_by_field_name("expression")
                    .or_else(|| node.named_child(0))
                {
                    node = inner;
                    continue;
                }
            }
            _ => {}
        }
        return node;
    }
}

fn resolve_ts_string_arg(
    node: tree_sitter::Node,
    bytes: &[u8],
    env: &TsContractEnv,
) -> Option<String> {
    let inner = unwrap_ts_expr(node);
    match inner.kind() {
        "string" | "template_string" => {
            let v = unquote(text_of(inner, bytes));
            (!v.is_empty()).then_some(v)
        }
        "identifier" => env.const_strings.get(text_of(inner, bytes)).cloned(),
        "member_expression" => {
            let txt = text_of(inner, bytes).trim();
            env.const_strings.get(txt).cloned()
        }
        _ => None,
    }
}

fn first_call_args<'a>(call_node: tree_sitter::Node<'a>) -> Vec<tree_sitter::Node<'a>> {
    let mut out = Vec::new();
    if let Some(args_node) = call_node.child_by_field_name("arguments") {
        let mut c = args_node.walk();
        for ch in args_node.named_children(&mut c) {
            out.push(ch);
        }
    }
    out
}

fn extract_object_literal_keys(obj_node: tree_sitter::Node, bytes: &[u8]) -> Vec<(String, u32, u32)> {
    let mut keys = Vec::new();
    let inner = unwrap_ts_expr(obj_node);
    if inner.kind() != "object" {
        return keys;
    }
    let mut c = inner.walk();
    for ch in inner.named_children(&mut c) {
        match ch.kind() {
            "pair" => {
                if let Some(key_node) = ch.child_by_field_name("key") {
                    let raw = text_of(key_node, bytes);
                    let name = match key_node.kind() {
                        "string" | "template_string" => unquote(raw),
                        _ => raw.trim().to_string(),
                    };
                    if is_valid_contract_key(&name) {
                        keys.push((
                            name,
                            key_node.start_position().row as u32 + 1,
                            key_node.start_position().column as u32,
                        ));
                    }
                }
            }
            "shorthand_property_identifier" => {
                let name = text_of(ch, bytes).trim().to_string();
                if is_valid_contract_key(&name) {
                    keys.push((
                        name,
                        ch.start_position().row as u32 + 1,
                        ch.start_position().column as u32,
                    ));
                }
            }
            _ => {}
        }
    }
    keys
}

fn is_search_params_obj(obj: tree_sitter::Node, bytes: &[u8], env: &TsContractEnv) -> bool {
    let inner = unwrap_ts_expr(obj);
    let txt = text_of(inner, bytes).trim();
    if env.search_param_vars.contains(txt) {
        return true;
    }
    let lower = txt.to_ascii_lowercase();
    if lower == "searchparams"
        || lower.ends_with(".searchparams")
        || lower.ends_with("searchparams")
        || lower.ends_with("queryparams")
        || lower.ends_with("urlparams")
        || lower.starts_with("new urlsearchparams")
        || lower.contains("urlsearchparams(")
    {
        return true;
    }
    if inner.kind() == "new_expression" {
        if let Some(ctor) = inner.child_by_field_name("constructor") {
            if text_of(ctor, bytes).trim() == "URLSearchParams" {
                return true;
            }
        }
    }
    if inner.kind() == "member_expression" {
        if let Some(prop) = inner.child_by_field_name("property") {
            if text_of(prop, bytes).trim() == "searchParams" {
                return true;
            }
        }
    }
    false
}

fn is_storage_obj(obj: tree_sitter::Node, bytes: &[u8], env: &TsContractEnv) -> bool {
    let inner = unwrap_ts_expr(obj);
    let txt = text_of(inner, bytes).trim();
    matches!(
        txt,
        "localStorage"
            | "sessionStorage"
            | "window.localStorage"
            | "window.sessionStorage"
            | "globalThis.localStorage"
            | "globalThis.sessionStorage"
            | "self.localStorage"
            | "self.sessionStorage"
    ) || env.storage_vars.contains(txt)
}

fn is_env_container_text(txt: &str) -> bool {
    matches!(
        txt.trim(),
        "process.env"
            | "globalThis.process.env"
            | "import.meta.env"
            | "Bun.env"
    )
}

fn is_create_context_call(val: tree_sitter::Node, bytes: &[u8]) -> bool {
    let inner = unwrap_ts_expr(val);
    if inner.kind() != "call_expression" {
        return false;
    }
    let Some(func) = inner.child_by_field_name("function") else {
        return false;
    };
    let ftxt = text_of(func, bytes).trim();
    ftxt == "createContext" || ftxt.ends_with(".createContext")
}

/// Inspect destructuring pattern `const [val, setVal] = useQueryState(...)` to decide read/write roles.
fn destructuring_read_write_flags(lhs: tree_sitter::Node, bytes: &[u8]) -> (bool, bool) {
    if lhs.kind() != "array_pattern" {
        // Non-destructured binding (e.g. `const pair = useQueryState("x")`) -> both read & write.
        return (true, true);
    }
    let mut slot = 0usize;
    let mut has_read = false;
    let mut has_write = false;
    let mut c = lhs.walk();
    for ch in lhs.children(&mut c) {
        if ch.kind() == "," {
            slot += 1;
            continue;
        }
        if !ch.is_named() {
            continue;
        }
        let txt = text_of(ch, bytes).trim();
        let ignored = txt.is_empty() || txt == "_";
        if slot == 0 && !ignored {
            has_read = true;
        } else if slot == 1 && !ignored {
            has_write = true;
        }
    }
    (has_read, has_write)
}

fn collect_ts_contract_env(root: tree_sitter::Node, bytes: &[u8]) -> TsContractEnv {
    let mut env = TsContractEnv {
        const_strings: HashMap::new(),
        search_param_vars: HashSet::new(),
        search_param_setters: HashSet::new(),
        storage_vars: HashSet::new(),
        context_vars: HashSet::new(),
        symbol_for_vars: HashMap::new(),
    };
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string" | "template_string" | "comment" | "regex" => continue,
            "variable_declarator" => {
                if let (Some(name_node), Some(val_node)) = (
                    cur.child_by_field_name("name"),
                    cur.child_by_field_name("value"),
                ) {
                    let val = unwrap_ts_expr(val_node);
                    if name_node.kind() == "identifier" {
                        let var_name = text_of(name_node, bytes).trim();
                        if !var_name.is_empty() {
                            match val.kind() {
                                "string" | "template_string" => {
                                    let s = unquote(text_of(val, bytes));
                                    if is_valid_contract_key(&s) {
                                        env.const_strings.entry(var_name.to_string()).or_insert(s);
                                    }
                                }
                                "object" => {
                                    let mut oc = val.walk();
                                    for ch in val.named_children(&mut oc) {
                                        if ch.kind() == "pair" {
                                            if let (Some(k), Some(v)) = (
                                                ch.child_by_field_name("key"),
                                                ch.child_by_field_name("value"),
                                            ) {
                                                let v_inner = unwrap_ts_expr(v);
                                                if matches!(v_inner.kind(), "string" | "template_string") {
                                                    let s = unquote(text_of(v_inner, bytes));
                                                    let ktxt = text_of(k, bytes).trim();
                                                    if !ktxt.is_empty() && is_valid_contract_key(&s) {
                                                        env.const_strings
                                                            .entry(format!("{var_name}.{ktxt}"))
                                                            .or_insert(s);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }

                            if is_create_context_call(val, bytes) {
                                env.context_vars.insert(var_name.to_string());
                            }
                            if let Some(sym_key) = extract_symbol_for_key(val, bytes, &env.const_strings) {
                                env.symbol_for_vars.insert(var_name.to_string(), sym_key);
                            }
                            let vtxt = text_of(val, bytes).trim();
                            if matches!(
                                vtxt,
                                "localStorage"
                                    | "sessionStorage"
                                    | "window.localStorage"
                                    | "window.sessionStorage"
                                    | "globalThis.localStorage"
                                    | "globalThis.sessionStorage"
                            ) {
                                env.storage_vars.insert(var_name.to_string());
                            }
                            if vtxt.starts_with("new URLSearchParams")
                                || vtxt.contains("useSearchParams(")
                                || vtxt.ends_with(".searchParams")
                            {
                                env.search_param_vars.insert(var_name.to_string());
                            }
                        }
                    } else if name_node.kind() == "array_pattern" {
                        let vtxt = text_of(val, bytes).trim();
                        if vtxt.contains("useSearchParams(") {
                            let mut slot = 0usize;
                            let mut c = name_node.walk();
                            for ch in name_node.children(&mut c) {
                                if ch.kind() == "," {
                                    slot += 1;
                                    continue;
                                }
                                if ch.kind() == "identifier" {
                                    let id = text_of(ch, bytes).trim();
                                    if !id.is_empty() && id != "_" {
                                        if slot == 0 {
                                            env.search_param_vars.insert(id.to_string());
                                        } else if slot == 1 {
                                            env.search_param_setters.insert(id.to_string());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "enum_declaration" => {
                if let (Some(ename_node), Some(body)) = (
                    cur.child_by_field_name("name"),
                    cur.child_by_field_name("body"),
                ) {
                    let ename = text_of(ename_node, bytes).trim();
                    if !ename.is_empty() {
                        let mut bc = body.walk();
                        for member in body.named_children(&mut bc) {
                            if member.kind() == "enum_assignment" {
                                if let (Some(k), Some(v)) = (
                                    member.child_by_field_name("name"),
                                    member.child_by_field_name("value"),
                                ) {
                                    let v_inner = unwrap_ts_expr(v);
                                    if matches!(v_inner.kind(), "string" | "template_string") {
                                        let s = unquote(text_of(v_inner, bytes));
                                        let ktxt = text_of(k, bytes).trim();
                                        if !ktxt.is_empty() && is_valid_contract_key(&s) {
                                            env.const_strings
                                                .entry(format!("{ename}.{ktxt}"))
                                                .or_insert(s);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
    env
}

fn try_emit_ts_env_or_storage_target(
    target: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    env: &TsContractEnv,
    is_write: bool,
    raw_refs: &mut Vec<RawRefRecord>,
) -> bool {
    let inner = unwrap_ts_expr(target);
    let line = inner.start_position().row as u32 + 1;
    let col = inner.start_position().column as u32;
    match inner.kind() {
        "member_expression" => {
            let (Some(obj), Some(prop)) = (
                inner.child_by_field_name("object"),
                inner.child_by_field_name("property"),
            ) else {
                return false;
            };
            let obj_txt = text_of(obj, bytes).trim();
            let prop_txt = text_of(prop, bytes).trim();
            if is_env_container_text(obj_txt) && !prop_txt.is_empty() {
                push_contract(raw_refs, rel_path, nodes, is_write, "env", prop_txt, line, col);
                return true;
            }
            if is_storage_obj(obj, bytes, env)
                && !prop_txt.is_empty()
                && !matches!(
                    prop_txt,
                    "getItem" | "setItem" | "removeItem" | "clear" | "key" | "length"
                )
            {
                push_contract(raw_refs, rel_path, nodes, is_write, "storage", prop_txt, line, col);
                return true;
            }
        }
        "subscript_expression" => {
            let (Some(obj), Some(idx)) = (
                inner.child_by_field_name("object"),
                inner.child_by_field_name("index"),
            ) else {
                return false;
            };
            let obj_txt = text_of(obj, bytes).trim();
            if is_env_container_text(obj_txt) {
                if let Some(key) = resolve_ts_string_arg(idx, bytes, env) {
                    push_contract(raw_refs, rel_path, nodes, is_write, "env", &key, line, col);
                    return true;
                }
            }
            if is_storage_obj(obj, bytes, env) {
                if let Some(key) = resolve_ts_string_arg(idx, bytes, env) {
                    push_contract(raw_refs, rel_path, nodes, is_write, "storage", &key, line, col);
                    return true;
                }
            }
            if let Some(sym_key) = resolve_ts_symbol_for_index(idx, bytes, env) {
                push_contract(raw_refs, rel_path, nodes, is_write, "sym", &sym_key, line, col);
                return true;
            }
        }
        _ => {}
    }
    false
}

fn emit_query_hook_call(
    call_node: tree_sitter::Node,
    func_name: &str,
    read_flag: bool,
    write_flag: bool,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    env: &TsContractEnv,
    raw_refs: &mut Vec<RawRefRecord>,
) -> bool {
    let args = first_call_args(call_node);
    let line = call_node.start_position().row as u32 + 1;
    let col = call_node.start_position().column as u32;
    match func_name {
        "useQueryState" => {
            if let Some(first) = args.first() {
                if let Some(key) = resolve_ts_string_arg(*first, bytes, env) {
                    if read_flag {
                        push_contract(raw_refs, rel_path, nodes, false, "qp", &key, line, col);
                    }
                    if write_flag {
                        push_contract(raw_refs, rel_path, nodes, true, "qp", &key, line, col);
                    }
                    return true;
                }
            }
            false
        }
        "useQueryStates" => {
            if let Some(first) = args.first() {
                let keys = extract_object_literal_keys(*first, bytes);
                for (k, kline, kcol) in keys {
                    if read_flag {
                        push_contract(raw_refs, rel_path, nodes, false, "qp", &k, kline, kcol);
                    }
                    if write_flag {
                        push_contract(raw_refs, rel_path, nodes, true, "qp", &k, kline, kcol);
                    }
                }
                return true;
            }
            false
        }
        "createSearchParamsCache" | "createLoader" => {
            if let Some(first) = args.first() {
                for (k, kline, kcol) in extract_object_literal_keys(*first, bytes) {
                    push_contract(raw_refs, rel_path, nodes, false, "qp", &k, kline, kcol);
                }
                return true;
            }
            false
        }
        "createSerializer" => {
            if let Some(first) = args.first() {
                for (k, kline, kcol) in extract_object_literal_keys(*first, bytes) {
                    push_contract(raw_refs, rel_path, nodes, true, "qp", &k, kline, kcol);
                }
                return true;
            }
            false
        }
        _ => false,
    }
}

fn extract_ts_contracts(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let env = collect_ts_contract_env(root, bytes);
    let mut handled_call_ids: HashSet<usize> = HashSet::new();
    let mut emitted_raw_http: HashSet<(String, String, u32)> = HashSet::new();
    // Next.js App Router: `app/api/.../route.ts` exporting GET/POST/PUT/PATCH/DELETE handlers
    let nextjs_route = extract_nextjs_app_router_route(rel_path);
    let mut stack = vec![root];

    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "comment" | "regex" => continue,
            "string" | "template_string" => {
                let raw_txt = text_of(cur, bytes);
                let inner = if raw_txt.len() >= 2 {
                    &raw_txt[1..raw_txt.len() - 1]
                } else {
                    ""
                };
                extract_sql_contracts_from_text(
                    inner,
                    cur.start_position().row as u32 + 1,
                    rel_path,
                    nodes,
                    raw_refs,
                );
                continue;
            }
            "export_statement" => {
                if let Some(ref route) = nextjs_route {
                    let mut ec = cur.walk();
                    for ch in cur.named_children(&mut ec) {
                        if matches!(ch.kind(), "function_declaration" | "lexical_declaration") {
                            let name_opt = if ch.kind() == "function_declaration" {
                                ch.child_by_field_name("name").map(|n| text_of(n, bytes).trim())
                            } else {
                                ch.named_child(0)
                                    .and_then(|d| d.child_by_field_name("name"))
                                    .map(|n| text_of(n, bytes).trim())
                            };
                            if let Some(method_name) = name_opt {
                                if matches!(method_name, "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") {
                                    push_http_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        true,
                                        method_name,
                                        route,
                                        ch.start_position().row as u32 + 1,
                                        ch.start_position().column as u32,
                                    );
                                }
                            }
                        }
                    }
                }
            }

            "variable_declarator" => {
                if let (Some(name_node), Some(val_node)) = (
                    cur.child_by_field_name("name"),
                    cur.child_by_field_name("value"),
                ) {
                    let val = unwrap_ts_expr(val_node);
                    // 1) `const FooContext = createContext(...)`
                    if name_node.kind() == "identifier" && is_create_context_call(val, bytes) {
                        let ctx_name = text_of(name_node, bytes).trim();
                        if !ctx_name.is_empty() {
                            push_contract(
                                raw_refs,
                                rel_path,
                                nodes,
                                true,
                                "ctx",
                                ctx_name,
                                name_node.start_position().row as u32 + 1,
                                name_node.start_position().column as u32,
                            );
                        }
                    }
                    // 2) `const { OPENROUTER_API_KEY, PORT: port } = process.env`
                    if name_node.kind() == "object_pattern"
                        && is_env_container_text(text_of(val, bytes))
                    {
                        let mut pc = name_node.walk();
                        for ch in name_node.named_children(&mut pc) {
                            let (env_key, kline, kcol) = match ch.kind() {
                                "shorthand_property_identifier_pattern" => (
                                    text_of(ch, bytes).trim(),
                                    ch.start_position().row as u32 + 1,
                                    ch.start_position().column as u32,
                                ),
                                "pair_pattern" => {
                                    if let Some(k) = ch.child_by_field_name("key") {
                                        (
                                            text_of(k, bytes).trim(),
                                            k.start_position().row as u32 + 1,
                                            k.start_position().column as u32,
                                        )
                                    } else {
                                        ("", 0, 0)
                                    }
                                }
                                "object_assignment_pattern" => {
                                    if let Some(left) = ch.child_by_field_name("left") {
                                        (
                                            text_of(left, bytes).trim(),
                                            left.start_position().row as u32 + 1,
                                            left.start_position().column as u32,
                                        )
                                    } else {
                                        ("", 0, 0)
                                    }
                                }
                                _ => ("", 0, 0),
                            };
                            if !env_key.is_empty() && kline > 0 {
                                push_contract(
                                    raw_refs, rel_path, nodes, false, "env", env_key, kline, kcol,
                                );
                            }
                        }
                    }
                    // 3) `const [option, setOption] = useQueryState("option")` / `useQueryStates({ ... })`
                    if val.kind() == "call_expression" {
                        if let Some(func) = val.child_by_field_name("function") {
                            let fname = text_of(func, bytes).trim();
                            let simple = fname.rsplit('.').next().unwrap_or(fname);
                            if matches!(simple, "useQueryState" | "useQueryStates") {
                                let (r, w) = destructuring_read_write_flags(name_node, bytes);
                                if emit_query_hook_call(
                                    val, simple, r, w, bytes, rel_path, nodes, &env, raw_refs,
                                ) {
                                    handled_call_ids.insert(val.id());
                                }
                            }
                        }
                    }
                }
            }

            "assignment_expression" | "augmented_assignment_expression" => {
                if let Some(left) = cur.child_by_field_name("left") {
                    if try_emit_ts_env_or_storage_target(
                        left, bytes, rel_path, nodes, &env, true, raw_refs,
                    ) {
                        if let Some(right) = cur.child_by_field_name("right") {
                            stack.push(right);
                        }
                        continue;
                    }
                }
            }

            "unary_expression" => {
                if text_of(cur, bytes).trim_start().starts_with("delete ") {
                    if let Some(arg) = cur.child_by_field_name("argument") {
                        if try_emit_ts_env_or_storage_target(
                            arg, bytes, rel_path, nodes, &env, true, raw_refs,
                        ) {
                            continue;
                        }
                    }
                }
            }

            "call_expression" => {
                if let Some(func_node) = cur.child_by_field_name("function") {
                    let line = cur.start_position().row as u32 + 1;
                    let col = cur.start_position().column as u32;
                    let args = first_call_args(cur);

                    match func_node.kind() {
                        "identifier" => {
                            let fname = text_of(func_node, bytes).trim();
                            if !handled_call_ids.contains(&cur.id()) {
                                let _ = emit_query_hook_call(
                                    cur, fname, true, true, bytes, rel_path, nodes, &env, raw_refs,
                                );
                            }
                            if fname == "useContext" || fname == "use" {
                                if let Some(first) = args.first() {
                                    let a = unwrap_ts_expr(*first);
                                    if a.kind() == "identifier" {
                                        let cname = text_of(a, bytes).trim();
                                        let valid_for_use = fname == "useContext"
                                            || env.context_vars.contains(cname)
                                            || cname.ends_with("Context")
                                            || cname.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                                        if !cname.is_empty() && valid_for_use {
                                            push_contract(
                                                raw_refs, rel_path, nodes, false, "ctx", cname,
                                                line, col,
                                            );
                                        }
                                    }
                                }
                            } else if env.search_param_setters.contains(fname) {
                                if let Some(first) = args.first() {
                                    for (k, kline, kcol) in extract_object_literal_keys(*first, bytes) {
                                        push_contract(
                                            raw_refs, rel_path, nodes, true, "qp", &k, kline, kcol,
                                        );
                                    }
                                }
                            } else if fname == "fetch" {
                                if let Some(first) = args.first() {
                                    if let Some(route) = resolve_ts_route_arg(*first, bytes, &env) {
                                        let method = args
                                            .get(1)
                                            .and_then(|o| extract_ts_fetch_method(*o, bytes, &env))
                                            .unwrap_or_else(|| "GET".to_string());
                                        push_http_contract(
                                            raw_refs, rel_path, nodes, false, &method, &route,
                                            line, col,
                                        );
                                    }
                                }
                            } else if fname == "axios" {
                                if let Some(first) = args.first() {
                                    if let Some((method, route)) = extract_ts_axios_url_and_method(*first, bytes, &env) {
                                        push_http_contract(
                                            raw_refs, rel_path, nodes, false, &method, &route,
                                            line, col,
                                        );
                                    } else if let Some(route) = resolve_ts_route_arg(*first, bytes, &env) {
                                        let method = args
                                            .get(1)
                                            .and_then(|o| extract_ts_fetch_method(*o, bytes, &env))
                                            .unwrap_or_else(|| "GET".to_string());
                                        push_http_contract(
                                            raw_refs, rel_path, nodes, false, &method, &route,
                                            line, col,
                                        );
                                    }
                                }
                            }
                        }
                        "member_expression" => {
                            if let (Some(obj), Some(prop)) = (
                                func_node.child_by_field_name("object"),
                                func_node.child_by_field_name("property"),
                            ) {
                                let obj_txt = text_of(obj, bytes).trim();
                                let prop_txt = text_of(prop, bytes).trim();

                                // React.useContext(FooContext) / React.use(FooContext)
                                if (prop_txt == "useContext" || prop_txt == "use")
                                    && matches!(obj_txt, "React" | "react")
                                {
                                    if let Some(first) = args.first() {
                                        let a = unwrap_ts_expr(*first);
                                        if a.kind() == "identifier" {
                                            let cname = text_of(a, bytes).trim();
                                            let valid = prop_txt == "useContext"
                                                || env.context_vars.contains(cname)
                                                || cname.ends_with("Context")
                                                || cname.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                                            if !cname.is_empty() && valid {
                                                push_contract(
                                                    raw_refs, rel_path, nodes, false, "ctx", cname,
                                                    line, col,
                                                );
                                            }
                                        }
                                    }
                                }
                                // localStorage / sessionStorage getItem / setItem / removeItem
                                else if is_storage_obj(obj, bytes, &env) {
                                    let op = match prop_txt {
                                        "setItem" | "removeItem" => Some(true),
                                        "getItem" => Some(false),
                                        _ => None,
                                    };
                                    if let (Some(is_write), Some(first)) = (op, args.first()) {
                                        if let Some(key) = resolve_ts_string_arg(*first, bytes, &env) {
                                            push_contract(
                                                raw_refs, rel_path, nodes, is_write, "storage",
                                                &key, line, col,
                                            );
                                        }
                                    }
                                }
                                // URLSearchParams / searchParams get/getAll/has/set/append/delete
                                else if is_search_params_obj(obj, bytes, &env) {
                                    let op = match prop_txt {
                                        "set" | "append" | "delete" => Some(true),
                                        "get" | "getAll" | "has" => Some(false),
                                        _ => None,
                                    };
                                    if let (Some(is_write), Some(first)) = (op, args.first()) {
                                        if let Some(key) = resolve_ts_string_arg(*first, bytes, &env) {
                                            push_contract(
                                                raw_refs, rel_path, nodes, is_write, "qp", &key,
                                                line, col,
                                            );
                                        }
                                    }
                                }
                                // Deno.env.get/set/delete
                                else if obj_txt == "Deno.env" {
                                    let op = match prop_txt {
                                        "set" | "delete" => Some(true),
                                        "get" => Some(false),
                                        _ => None,
                                    };
                                    if let (Some(is_write), Some(first)) = (op, args.first()) {
                                        if let Some(key) = resolve_ts_string_arg(*first, bytes, &env) {
                                            push_contract(
                                                raw_refs, rel_path, nodes, is_write, "env", &key,
                                                line, col,
                                            );
                                        }
                                    }
                                }
                                // Namespace-called query hooks: `nuqs.useQueryState("x")`
                                else if !handled_call_ids.contains(&cur.id())
                                    && matches!(
                                        prop_txt,
                                        "useQueryState"
                                            | "useQueryStates"
                                            | "createSearchParamsCache"
                                            | "createLoader"
                                            | "createSerializer"
                                    )
                                {
                                    let _ = emit_query_hook_call(
                                        cur, prop_txt, true, true, bytes, rel_path, nodes, &env,
                                        raw_refs,
                                    );
                                }
                                // `Symbol.for("...")` cross-package runtime bridge
                                else if obj_txt == "Symbol" && prop_txt == "for" {
                                    if let Some(first) = args.first() {
                                        if let Some(key) = resolve_ts_string_arg(*first, bytes, &env) {
                                            push_contract(
                                                raw_refs, rel_path, nodes, false, "sym", &key,
                                                line, col,
                                            );
                                        }
                                    }
                                }
                                // `Object.defineProperty(globalThis, Symbol.for("...") | KEY, ...)`
                                else if obj_txt == "Object" && prop_txt == "defineProperty" {
                                    if let Some(second) = args.get(1) {
                                        if let Some(sym_key) = resolve_ts_symbol_for_index(*second, bytes, &env) {
                                            push_contract(
                                                raw_refs, rel_path, nodes, true, "sym", &sym_key,
                                                line, col,
                                            );
                                        }
                                    }
                                }
                                // HTTP clients (`axios.post`, `ky.get`, `http.post`, `api.delete`, `globalThis.fetch`)
                                // and server route handlers (`app.post`, `router.get`, `server.put`, `hono.post`, `fastify.get`)
                                else if prop_txt == "fetch" && matches!(obj_txt, "window" | "globalThis" | "self") {
                                    if let Some(first) = args.first() {
                                        if let Some(route) = resolve_ts_route_arg(*first, bytes, &env) {
                                            let method = args
                                                .get(1)
                                                .and_then(|o| extract_ts_fetch_method(*o, bytes, &env))
                                                .unwrap_or_else(|| "GET".to_string());
                                            push_http_contract(
                                                raw_refs, rel_path, nodes, false, &method, &route,
                                                line, col,
                                            );
                                        }
                                    }
                                } else if matches!(
                                    prop_txt,
                                    "get" | "post" | "put" | "patch" | "delete" | "del" | "head" | "options" | "all"
                                ) {
                                    if let Some(first) = args.first() {
                                        if let Some(route) = resolve_ts_route_arg(*first, bytes, &env) {
                                            let recv_low = obj_txt.rsplit('.').next().unwrap_or(obj_txt).to_ascii_lowercase();
                                            let is_client = matches!(
                                                recv_low.as_str(),
                                                "axios" | "ky" | "got" | "superagent" | "httpclient" | "apiclient" | "client" | "api" | "http" | "request"
                                            );
                                            let is_server = matches!(
                                                recv_low.as_str(),
                                                "app" | "router" | "server" | "fastify" | "hono" | "koa" | "express" | "routes" | "apirouter" | "r"
                                            ) || (args.len() >= 2 && !is_client);
                                            if is_client || is_server {
                                                push_http_contract(
                                                    raw_refs,
                                                    rel_path,
                                                    nodes,
                                                    is_server && !is_client,
                                                    prop_txt,
                                                    &route,
                                                    line,
                                                    col,
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }

            "member_expression" | "subscript_expression" => {
                if try_emit_ts_env_or_storage_target(
                    cur, bytes, rel_path, nodes, &env, false, raw_refs,
                ) {
                    continue;
                }
            }

            "jsx_opening_element" | "jsx_self_closing_element" => {
                if let Some(name_node) = cur.child_by_field_name("name") {
                    let line = name_node.start_position().row as u32 + 1;
                    let col = name_node.start_position().column as u32;
                    let full_name = text_of(name_node, bytes).trim();
                    if let Some(ctx_name) = full_name.strip_suffix(".Provider") {
                        let base = ctx_name.rsplit('.').next().unwrap_or(ctx_name).trim();
                        if !base.is_empty() {
                            push_contract(raw_refs, rel_path, nodes, true, "ctx", base, line, col);
                        }
                    } else if let Some(ctx_name) = full_name.strip_suffix(".Consumer") {
                        let base = ctx_name.rsplit('.').next().unwrap_or(ctx_name).trim();
                        if !base.is_empty() {
                            push_contract(raw_refs, rel_path, nodes, false, "ctx", base, line, col);
                        }
                    } else if (full_name.ends_with("Context") || env.context_vars.contains(full_name))
                        && jsx_has_value_attr(cur, bytes)
                    {
                        // React 19 `<MyContext value={...}>` direct provider
                        push_contract(raw_refs, rel_path, nodes, true, "ctx", full_name, line, col);
                    }
                }
            }

            "if_statement" => {
                if let Some(cond) = cur.child_by_field_name("condition") {
                    emit_condition_http_routes(
                        cond, cur, bytes, rel_path, nodes, raw_refs, &mut emitted_raw_http,
                    );
                }
            }

            "switch_statement" => {
                if let (Some(val), Some(body)) = (cur.child_by_field_name("value"), cur.child_by_field_name("body")) {
                    let val_txt = text_of(val, bytes).trim().trim_start_matches('(').trim_end_matches(')').trim();
                    if is_http_path_expr_text(val_txt) {
                        let method_specs = resolve_enclosing_http_method_specs(cur, bytes);
                        let mut sc = body.walk();
                        for ch in body.named_children(&mut sc) {
                            if ch.kind() == "switch_case" {
                                if let Some(case_val) = ch.child_by_field_name("value") {
                                    if let Some(route) = extract_http_route_from_expr(text_of(case_val, bytes)) {
                                        let line = case_val.start_position().row as u32 + 1;
                                        let col = case_val.start_position().column as u32;
                                        for m in &method_specs {
                                            if emitted_raw_http.insert((m.clone(), route.clone(), line)) {
                                                push_http_contract(raw_refs, rel_path, nodes, true, m, &route, line, col);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            "binary_expression" => {
                // Standalone `req.method === "POST" && req.url === "/api/..."` outside an `if_statement` condition
                let inside_if_cond = cur.parent().is_some_and(|p| {
                    matches!(p.kind(), "parenthesized_expression" | "if_statement" | "binary_expression")
                });
                if !inside_if_cond {
                    emit_condition_http_routes(
                        cur, cur, bytes, rel_path, nodes, raw_refs, &mut emitted_raw_http,
                    );
                }
            }

            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

fn jsx_has_value_attr(jsx_elem: tree_sitter::Node, bytes: &[u8]) -> bool {
    let mut c = jsx_elem.walk();
    for ch in jsx_elem.named_children(&mut c) {
        if ch.kind() == "jsx_attribute" {
            if let Some(attr_name) = ch.named_child(0) {
                if text_of(attr_name, bytes).trim() == "value" {
                    return true;
                }
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Python Contract Extraction (`env:<VAR>`)
// ---------------------------------------------------------------------------

fn collect_py_const_strings(root: tree_sitter::Node, bytes: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        if cur.kind() == "assignment" {
            if let (Some(left), Some(right)) = (
                cur.child_by_field_name("left"),
                cur.child_by_field_name("right"),
            ) {
                if left.kind() == "identifier" && right.kind() == "string" {
                    let k = text_of(left, bytes).trim();
                    let v = unquote(text_of(right, bytes));
                    if !k.is_empty() && is_valid_contract_key(&v) {
                        out.entry(k.to_string()).or_insert(v);
                    }
                }
            }
        }
        if cur.kind() != "string" && cur.kind() != "comment" {
            let mut c = cur.walk();
            for ch in cur.children(&mut c) {
                stack.push(ch);
            }
        }
    }
    out
}

fn resolve_py_string(
    node: tree_sitter::Node,
    bytes: &[u8],
    consts: &HashMap<String, String>,
) -> Option<String> {
    match node.kind() {
        "string" => {
            let v = unquote(text_of(node, bytes));
            (!v.is_empty()).then_some(v)
        }
        "identifier" => consts.get(text_of(node, bytes).trim()).cloned(),
        _ => None,
    }
}

fn extract_python_contracts(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let consts = collect_py_const_strings(root, bytes);
    let mut stack = vec![root];
    let mut emitted_raw_http: HashSet<(String, String, u32)> = HashSet::new();

    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "comment" => continue,
            "string" => {
                let raw_txt = text_of(cur, bytes);
                let stripped = unquote(raw_txt);
                let inner = if stripped.is_empty() { raw_txt } else { stripped.as_str() };
                extract_sql_contracts_from_text(
                    inner,
                    cur.start_position().row as u32 + 1,
                    rel_path,
                    nodes,
                    raw_refs,
                );
                continue;
            }
            "decorator" => {
                // FastAPI / Flask decorators: `@app.get("/api/orders")`, `@router.post("/api/orders/{id}")`, `@app.route("/api/orders", methods=["POST"])`
                if let Some(call_node) = cur.named_child(0).filter(|n| n.kind() == "call") {
                    if let Some(func) = call_node.child_by_field_name("function") {
                        let ftxt = text_of(func, bytes).trim();
                        let method_part = ftxt.rsplit('.').next().unwrap_or("");
                        let line = cur.start_position().row as u32 + 1;
                        let col = cur.start_position().column as u32;
                        if let Some(args_node) = call_node.child_by_field_name("arguments") {
                            let first_route = args_node
                                .named_child(0)
                                .and_then(|a| resolve_py_string(a, bytes, &consts));
                            if let Some(route) = first_route {
                                if matches!(
                                    method_part,
                                    "get" | "post" | "put" | "patch" | "delete" | "head" | "options"
                                ) {
                                    push_http_contract(
                                        raw_refs, rel_path, nodes, true, method_part, &route, line, col,
                                    );
                                } else if method_part == "route" {
                                    let mut found_methods = Vec::new();
                                    let mut ac = args_node.walk();
                                    for ch in args_node.named_children(&mut ac) {
                                        if ch.kind() == "keyword_argument" {
                                            let kname = ch
                                                .child_by_field_name("name")
                                                .map(|n| text_of(n, bytes).trim())
                                                .unwrap_or("");
                                            if kname == "methods" {
                                                if let Some(val) = ch.child_by_field_name("value") {
                                                    let mut vc = val.walk();
                                                    for mnode in val.named_children(&mut vc) {
                                                        if let Some(ms) = resolve_py_string(mnode, bytes, &consts) {
                                                            found_methods.push(ms);
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if found_methods.is_empty() {
                                        found_methods.push("GET".to_string());
                                    }
                                    for m in found_methods {
                                        push_http_contract(
                                            raw_refs, rel_path, nodes, true, &m, &route, line, col,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "assignment" => {
                if let Some(left) = cur.child_by_field_name("left") {
                    if left.kind() == "subscript" {
                        if let (Some(val), Some(sub)) = (
                            left.child_by_field_name("value"),
                            left.child_by_field_name("subscript"),
                        ) {
                            if text_of(val, bytes).trim() == "os.environ" {
                                if let Some(key) = resolve_py_string(sub, bytes, &consts) {
                                    push_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        true,
                                        "env",
                                        &key,
                                        left.start_position().row as u32 + 1,
                                        left.start_position().column as u32,
                                    );
                                    if let Some(right) = cur.child_by_field_name("right") {
                                        stack.push(right);
                                    }
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
            "delete_statement" => {
                let mut dc = cur.walk();
                for ch in cur.named_children(&mut dc) {
                    if ch.kind() == "subscript" {
                        if let (Some(val), Some(sub)) = (
                            ch.child_by_field_name("value"),
                            ch.child_by_field_name("subscript"),
                        ) {
                            if text_of(val, bytes).trim() == "os.environ" {
                                if let Some(key) = resolve_py_string(sub, bytes, &consts) {
                                    push_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        true,
                                        "env",
                                        &key,
                                        ch.start_position().row as u32 + 1,
                                        ch.start_position().column as u32,
                                    );
                                    continue;
                                }
                            }
                        }
                    }
                }
                continue;
            }
            "subscript" => {
                if let (Some(val), Some(sub)) = (
                    cur.child_by_field_name("value"),
                    cur.child_by_field_name("subscript"),
                ) {
                    if text_of(val, bytes).trim() == "os.environ" {
                        if let Some(key) = resolve_py_string(sub, bytes, &consts) {
                            push_contract(
                                raw_refs,
                                rel_path,
                                nodes,
                                false,
                                "env",
                                &key,
                                cur.start_position().row as u32 + 1,
                                cur.start_position().column as u32,
                            );
                            continue;
                        }
                    }
                }
            }
            "call" => {
                if let Some(func) = cur.child_by_field_name("function") {
                    let ftxt = text_of(func, bytes).trim();
                    let op = match ftxt {
                        "os.environ.get" | "os.getenv" | "getenv" => Some(false),
                        "os.environ.setdefault" | "os.environ.pop" | "os.putenv" | "os.unsetenv" => {
                            Some(true)
                        }
                        _ => None,
                    };
                    if let Some(is_write) = op {
                        if let Some(args_node) = cur.child_by_field_name("arguments") {
                            if let Some(first) = args_node.named_child(0) {
                                if let Some(key) = resolve_py_string(first, bytes, &consts) {
                                    push_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        is_write,
                                        "env",
                                        &key,
                                        cur.start_position().row as u32 + 1,
                                        cur.start_position().column as u32,
                                    );
                                }
                            }
                        }
                    } else if cur.parent().is_none_or(|p| p.kind() != "decorator") {
                        if let Some((recv, meth)) = ftxt.rsplit_once('.') {
                            let recv_low = recv.rsplit('.').next().unwrap_or(recv).to_ascii_lowercase();
                            if matches!(
                                recv_low.as_str(),
                                "requests" | "httpx" | "session" | "client" | "aiohttp" | "api"
                            ) && matches!(meth, "get" | "post" | "put" | "patch" | "delete" | "head" | "options")
                            {
                                if let Some(args_node) = cur.child_by_field_name("arguments") {
                                    if let Some(first) = args_node.named_child(0) {
                                        if let Some(route) = resolve_py_string(first, bytes, &consts) {
                                            push_http_contract(
                                                raw_refs,
                                                rel_path,
                                                nodes,
                                                false,
                                                meth,
                                                &route,
                                                cur.start_position().row as u32 + 1,
                                                cur.start_position().column as u32,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "if_statement" | "elif_clause" => {
                if let Some(cond) = cur.child_by_field_name("condition") {
                    emit_condition_http_routes(
                        cond, cur, bytes, rel_path, nodes, raw_refs, &mut emitted_raw_http,
                    );
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// Rust Contract Extraction (`env:<VAR>`)
// ---------------------------------------------------------------------------

fn collect_rust_const_strings(root: tree_sitter::Node, bytes: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        if matches!(cur.kind(), "const_item" | "static_item") {
            if let (Some(name), Some(val)) = (
                cur.child_by_field_name("name"),
                cur.child_by_field_name("value"),
            ) {
                if matches!(val.kind(), "string_literal" | "raw_string_literal") {
                    let k = text_of(name, bytes).trim();
                    let v = unquote(text_of(val, bytes));
                    if !k.is_empty() && is_valid_contract_key(&v) {
                        out.entry(k.to_string()).or_insert(v);
                    }
                }
            }
        }
        if !matches!(
            cur.kind(),
            "string_literal" | "raw_string_literal" | "line_comment" | "block_comment"
        ) {
            let mut c = cur.walk();
            for ch in cur.children(&mut c) {
                stack.push(ch);
            }
        }
    }
    out
}

fn resolve_rust_string(
    node: tree_sitter::Node,
    bytes: &[u8],
    consts: &HashMap<String, String>,
) -> Option<String> {
    match node.kind() {
        "string_literal" | "raw_string_literal" => {
            let v = unquote(text_of(node, bytes));
            (!v.is_empty()).then_some(v)
        }
        "identifier" => consts.get(text_of(node, bytes).trim()).cloned(),
        _ => None,
    }
}

fn extract_rust_contracts(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let consts = collect_rust_const_strings(root, bytes);
    let mut stack = vec![root];
    let mut emitted_raw_http: HashSet<(String, String, u32)> = HashSet::new();
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "line_comment" | "block_comment" => continue,
            "string_literal" | "raw_string_literal" => {
                let raw_txt = text_of(cur, bytes);
                let unq = unquote(raw_txt);
                let inner = if unq.is_empty() { raw_txt } else { unq.as_str() };
                extract_sql_contracts_from_text(
                    inner,
                    cur.start_position().row as u32 + 1,
                    rel_path,
                    nodes,
                    raw_refs,
                );
                continue;
            }
            "attribute_item" => {
                let attr_txt = text_of(cur, bytes);
                let line = cur.start_position().row as u32 + 1;
                let col = cur.start_position().column as u32;
                for meth in ["get", "post", "put", "patch", "delete", "head", "options"] {
                    let prefix = format!("#[{meth}(");
                    let prefix_scoped = format!("::{meth}(");
                    if let Some(pos) = attr_txt.find(&prefix).or_else(|| attr_txt.find(&prefix_scoped)) {
                        let after = &attr_txt[pos..];
                        if let Some(q1) = after.find('"') {
                            if let Some(q2) = after[q1 + 1..].find('"') {
                                let route = &after[q1 + 1..q1 + 1 + q2];
                                push_http_contract(raw_refs, rel_path, nodes, true, meth, route, line, col);
                            }
                        }
                    }
                }
            }
            "call_expression" => {
                if let Some(func) = cur.child_by_field_name("function") {
                    let ftxt = text_of(func, bytes).trim();
                    let op = match ftxt {
                        "std::env::var" | "env::var" | "std::env::var_os" | "env::var_os" => {
                            Some(false)
                        }
                        "std::env::set_var"
                        | "env::set_var"
                        | "std::env::remove_var"
                        | "env::remove_var" => Some(true),
                        _ => None,
                    };
                    if let Some(is_write) = op {
                        if let Some(args_node) = cur.child_by_field_name("arguments") {
                            if let Some(first) = args_node.named_child(0) {
                                if let Some(key) = resolve_rust_string(first, bytes, &consts) {
                                    push_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        is_write,
                                        "env",
                                        &key,
                                        cur.start_position().row as u32 + 1,
                                        cur.start_position().column as u32,
                                    );
                                }
                            }
                        }
                    } else if ftxt.ends_with(".route") {
                        if let Some(args_node) = cur.child_by_field_name("arguments") {
                            if let Some(first) = args_node.named_child(0) {
                                if let Some(route) = resolve_rust_string(first, bytes, &consts) {
                                    let line = cur.start_position().row as u32 + 1;
                                    let col = cur.start_position().column as u32;
                                    let handler_txt = args_node
                                        .named_child(1)
                                        .map(|n| text_of(n, bytes))
                                        .unwrap_or("");
                                    let mut matched_any = false;
                                    for meth in ["get", "post", "put", "patch", "delete", "head", "options"] {
                                        let needle = format!("{meth}(");
                                        if handler_txt.contains(&needle) {
                                            push_http_contract(raw_refs, rel_path, nodes, true, meth, &route, line, col);
                                            matched_any = true;
                                        }
                                    }
                                    if !matched_any {
                                        push_http_contract(raw_refs, rel_path, nodes, true, "ANY", &route, line, col);
                                    }
                                }
                            }
                        }
                    } else if let Some((_, meth)) = ftxt.rsplit_once('.') {
                        if matches!(meth, "get" | "post" | "put" | "patch" | "delete") {
                            if let Some(args_node) = cur.child_by_field_name("arguments") {
                                if let Some(first) = args_node.named_child(0) {
                                    if let Some(route) = resolve_rust_string(first, bytes, &consts) {
                                        if route.starts_with('/') || route.contains("://") {
                                            push_http_contract(
                                                raw_refs,
                                                rel_path,
                                                nodes,
                                                false,
                                                meth,
                                                &route,
                                                cur.start_position().row as u32 + 1,
                                                cur.start_position().column as u32,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "macro_invocation" => {
                if let Some(mac) = cur.child_by_field_name("macro") {
                    let mtxt = text_of(mac, bytes).trim();
                    if matches!(mtxt, "env" | "option_env" | "std::env" | "std::option_env") {
                        if let Some(tt) = cur.child_by_field_name("token_tree") {
                            let mut tc = tt.walk();
                            for ch in tt.named_children(&mut tc) {
                                if let Some(key) = resolve_rust_string(ch, bytes, &consts) {
                                    push_contract(
                                        raw_refs,
                                        rel_path,
                                        nodes,
                                        false,
                                        "env",
                                        &key,
                                        cur.start_position().row as u32 + 1,
                                        cur.start_position().column as u32,
                                    );
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            "if_expression" => {
                if let Some(cond) = cur.child_by_field_name("condition") {
                    emit_condition_http_routes(
                        cond, cur, bytes, rel_path, nodes, raw_refs, &mut emitted_raw_http,
                    );
                }
            }
            "match_arm" => {
                // Hyper/Tower classic tuple match: `(&Method::POST, "/api/v2/quotas/check") => ...`
                if let Some(pat) = cur.child_by_field_name("pattern") {
                    let mut methods = Vec::new();
                    let mut routes = Vec::new();
                    let mut pstack = vec![pat];
                    while let Some(pn) = pstack.pop() {
                        let ptxt = text_of(pn, bytes).trim();
                        if pn.kind() == "string_literal" {
                            if let Some(route) = extract_http_route_from_expr(ptxt) {
                                routes.push((route, pn.start_position().row as u32 + 1, pn.start_position().column as u32));
                            }
                            continue;
                        }
                        if let Some(m) = extract_http_method_from_expr(ptxt) {
                            if !methods.contains(&m) {
                                methods.push(m);
                            }
                            continue;
                        }
                        let mut pc = pn.walk();
                        for ch in pn.named_children(&mut pc) {
                            pstack.push(ch);
                        }
                    }
                    if !routes.is_empty() && (!methods.is_empty() || rust_match_has_http_context(cur, bytes)) {
                        if methods.is_empty() {
                            methods.push("ANY");
                        }
                        for (route, line, col) in routes {
                            for &m in &methods {
                                if emitted_raw_http.insert((m.to_string(), route.clone(), line)) {
                                    push_http_contract(raw_refs, rel_path, nodes, true, m, &route, line, col);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// Go Contract Extraction (`env:<VAR>`)
// ---------------------------------------------------------------------------

fn rust_match_has_http_context(match_arm: tree_sitter::Node, bytes: &[u8]) -> bool {
    let has_http_token = |txt: &str| -> bool {
        if txt.contains("Method::")
            || txt.contains("http::")
            || txt.contains("hyper::")
            || txt.contains("axum::")
            || txt.contains("actix_web::")
            || txt.contains("warp::")
            || txt.contains("tower::")
            || txt.contains("Router")
            || txt.contains("Request")
            || txt.contains("Response")
            || txt.contains("HeaderMap")
            || txt.contains("StatusCode")
            || txt.contains(".uri()")
            || txt.contains(".method()")
        {
            return true;
        }
        let low = txt.to_ascii_lowercase();
        low.contains("req.")
            || low.contains("request.")
            || low.contains("http_req")
            || low.contains("req:")
            || low.contains("request:")
            || low.contains("method:")
            || low.contains("uri:")
            || low.contains("(method,")
            || low.contains(", method)")
            || low.contains("&method")
    };
    let mut cur = match_arm.parent();
    let mut hops = 0usize;
    while let Some(parent) = cur {
        hops += 1;
        if hops > 12 {
            break;
        }
        if parent.kind() == "match_expression" {
            if let Some(val) = parent.child_by_field_name("value") {
                let vtxt = text_of(val, bytes);
                if has_http_token(vtxt) {
                    return true;
                }
            }
        } else if parent.kind() == "function_item" {
            // Check only the function signature (stop before body) to avoid false matches in unrelated bodies
            let sig_end = parent
                .child_by_field_name("body")
                .map(|b| b.start_byte())
                .unwrap_or_else(|| parent.end_byte());
            let sig_start = parent.start_byte();
            if sig_end > sig_start && sig_end <= bytes.len() {
                if let Ok(sig_txt) = std::str::from_utf8(&bytes[sig_start..sig_end]) {
                    if has_http_token(sig_txt) {
                        return true;
                    }
                }
            }
            break;
        }
        cur = parent.parent();
    }
    false
}

fn extract_go_contracts(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![root];
    let mut emitted_raw_http: HashSet<(String, String, u32)> = HashSet::new();
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "comment" => continue,
            "interpreted_string_literal" | "raw_string_literal" => {
                let raw_txt = text_of(cur, bytes);
                let unq = unquote(raw_txt);
                let inner = if unq.is_empty() { raw_txt } else { unq.as_str() };
                extract_sql_contracts_from_text(
                    inner,
                    cur.start_position().row as u32 + 1,
                    rel_path,
                    nodes,
                    raw_refs,
                );
                continue;
            }
            "call_expression" => {
                if let Some(func) = cur.child_by_field_name("function") {
                    let ftxt = text_of(func, bytes).trim();
                    let op = match ftxt {
                        "os.Getenv" | "os.LookupEnv" => Some(false),
                        "os.Setenv" | "os.Unsetenv" => Some(true),
                        _ => None,
                    };
                    if let Some(is_write) = op {
                        if let Some(args_node) = cur.child_by_field_name("arguments") {
                            if let Some(first) = args_node.named_child(0) {
                                if matches!(
                                    first.kind(),
                                    "interpreted_string_literal" | "raw_string_literal"
                                ) {
                                    let key = unquote(text_of(first, bytes));
                                    if !key.is_empty() {
                                        push_contract(
                                            raw_refs,
                                            rel_path,
                                            nodes,
                                            is_write,
                                            "env",
                                            &key,
                                            cur.start_position().row as u32 + 1,
                                            cur.start_position().column as u32,
                                        );
                                    }
                                }
                            }
                        }
                    } else if let Some((recv, meth)) = ftxt.rsplit_once('.') {
                        let line = cur.start_position().row as u32 + 1;
                        let col = cur.start_position().column as u32;
                        if let Some(args_node) = cur.child_by_field_name("arguments") {
                            let first_str = args_node
                                .named_child(0)
                                .filter(|n| matches!(n.kind(), "interpreted_string_literal" | "raw_string_literal"))
                                .map(|n| unquote(text_of(n, bytes)));
                            if meth == "HandleFunc" || meth == "Handle" {
                                if let Some(raw_pat) = first_str {
                                    if let Some((m, r)) = raw_pat.trim().split_once(' ') {
                                        if normalize_http_method(m).is_some() {
                                            push_http_contract(raw_refs, rel_path, nodes, true, m, r, line, col);
                                        }
                                    } else {
                                        push_http_contract(raw_refs, rel_path, nodes, true, "ANY", &raw_pat, line, col);
                                    }
                                }
                            } else if recv == "http" && matches!(meth, "Get" | "Post" | "Head") {
                                if let Some(route) = first_str {
                                    push_http_contract(raw_refs, rel_path, nodes, false, meth, &route, line, col);
                                }
                            } else if recv == "http" && (meth == "NewRequest" || meth == "NewRequestWithContext") {
                                let method_idx = if meth == "NewRequestWithContext" { 1 } else { 0 };
                                let url_idx = method_idx + 1;
                                if let (Some(mn), Some(un)) = (args_node.named_child(method_idx), args_node.named_child(url_idx)) {
                                    let m = unquote(text_of(mn, bytes));
                                    let u = unquote(text_of(un, bytes));
                                    if !m.is_empty() && !u.is_empty() {
                                        push_http_contract(raw_refs, rel_path, nodes, false, &m, &u, line, col);
                                    }
                                }
                            } else if matches!(
                                meth,
                                "Get" | "Post" | "Put" | "Patch" | "Delete" | "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
                            ) {
                                if let Some(route) = first_str {
                                    push_http_contract(raw_refs, rel_path, nodes, true, meth, &route, line, col);
                                }
                            }
                        }
                    }
                }
            }
            "if_statement" => {
                if let Some(cond) = cur.child_by_field_name("condition") {
                    emit_condition_http_routes(
                        cond, cur, bytes, rel_path, nodes, raw_refs, &mut emitted_raw_http,
                    );
                }
            }
            "expression_switch_statement" => {
                if let Some(val) = cur.child_by_field_name("value") {
                    if is_http_path_expr_text(text_of(val, bytes)) {
                        let method_specs = resolve_enclosing_http_method_specs(cur, bytes);
                        let mut sc = cur.walk();
                        for ch in cur.named_children(&mut sc) {
                            if ch.kind() == "expression_case" {
                                if let Some(val_list) = ch.child_by_field_name("value") {
                                    let mut vc = val_list.walk();
                                    for item in val_list.named_children(&mut vc) {
                                        if let Some(route) = extract_http_route_from_expr(text_of(item, bytes)) {
                                            let line = item.start_position().row as u32 + 1;
                                            let col = item.start_position().column as u32;
                                            for m in &method_specs {
                                                if emitted_raw_http.insert((m.clone(), route.clone(), line)) {
                                                    push_http_contract(raw_refs, rel_path, nodes, true, m, &route, line, col);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// `<2ms` Native SQLite `@contract` Query (`op: "contracts"`)
// ---------------------------------------------------------------------------

pub(crate) fn normalize_contract_target(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    for prefix in ["qp:", "storage:", "ctx:", "env:", "sym:"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let clean = rest.trim();
            return Some(format!("{prefix}{clean}"));
        }
    }
    if let Some(rest) = t.strip_prefix("sql:") {
        let clean = rest.trim().to_ascii_lowercase();
        if !clean.is_empty() {
            return Some(format!("sql:{clean}"));
        }
    }
    if let Some(rest) = t.strip_prefix("http:") {
        let rest = rest.trim();
        if let Some((method, route)) = rest.split_once(':') {
            let norm_m = if method.trim() == "*" {
                "*"
            } else {
                normalize_http_method(method)?
            };
            let norm_r = normalize_http_route(route)?;
            return Some(format!("http:{norm_m}:{norm_r}"));
        }
        if let Some(norm_r) = normalize_http_route(rest) {
            return Some(format!("http:*:{norm_r}"));
        }
    }
    if let Some(inner) = t
        .strip_prefix("Symbol.for(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let key = unquote(inner);
        if !key.is_empty() {
            return Some(format!("sym:{key}"));
        }
    }
    if let Some((first, rest)) = t.split_once(char::is_whitespace) {
        if let Some(m) = normalize_http_method(first) {
            if let Some(norm_r) = normalize_http_route(rest.trim()) {
                return Some(format!("http:{m}:{norm_r}"));
            }
        }
    }
    if t.starts_with('/') {
        if let Some(norm_r) = normalize_http_route(t) {
            return Some(format!("http:*:{norm_r}"));
        }
    }
    if let Some(rest) = t.strip_prefix('?') {
        let key = rest.split('=').next().unwrap_or("").trim();
        if !key.is_empty() {
            return Some(format!("qp:{key}"));
        }
    }
    if let Some(rest) = t
        .strip_prefix("localStorage.")
        .or_else(|| t.strip_prefix("sessionStorage."))
    {
        let key = rest.trim();
        if !key.is_empty() {
            return Some(format!("storage:{key}"));
        }
    }
    if let Some(rest) = t
        .strip_prefix("process.env.")
        .or_else(|| t.strip_prefix("import.meta.env."))
        .or_else(|| t.strip_prefix("Bun.env."))
        .or_else(|| t.strip_prefix("env."))
    {
        let key = rest.trim();
        if !key.is_empty() {
            return Some(format!("env:{key}"));
        }
    }
    if t.len() >= 3
        && t.contains('_')
        && t.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && t.as_bytes()[0].is_ascii_uppercase()
    {
        return Some(format!("env:{t}"));
    }
    if t.ends_with("Context")
        && t.len() > "Context".len()
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
    {
        return Some(format!("ctx:{t}"));
    }
    None
}

pub(crate) fn query_contracts(
    conn: &Connection,
    canonical_root: &Path,
    args: &Value,
    expected_schema_version: i32,
) -> Result<Value, String> {
    let started = Instant::now();
    let user_version: i32 = conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .unwrap_or(0);
    let contracts_indexed = user_version >= expected_schema_version;

    let raw_target = args
        .get("target")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50)
        .clamp(1, 300) as usize;
    let include_tests = args
        .get("includeTests")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if !contracts_indexed {
        return Ok(json!({
            "ready": true,
            "contractsIndexed": false,
            "target": raw_target,
            "writers": [],
            "readers": [],
            "totalWriters": 0,
            "totalReaders": 0,
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    // Inventory / prefix mode: `target` is empty, `"*"`, or `"qp:"`/`"storage:"`/`"ctx:"`/`"env:"`
    let is_prefix_list = raw_target.is_empty()
        || raw_target == "*"
        || matches!(
            raw_target,
            "qp:" | "storage:" | "ctx:" | "env:" | "http:" | "sql:" | "sym:"
        );
    if is_prefix_list {
        let like_pat = if raw_target.is_empty() || raw_target == "*" {
            "%".to_string()
        } else {
            format!("{raw_target}%")
        };
        let mut stmt = conn
            .prepare(
                "SELECT e.target_symbol,
                        SUM(CASE WHEN e.kind = 'contract_write' THEN 1 ELSE 0 END) AS writes,
                        SUM(CASE WHEN e.kind = 'contract_read' THEN 1 ELSE 0 END) AS reads
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = '@contract'
                   AND e.target_symbol LIKE ?1
                   AND (?2 = 1 OR COALESCE(f.role, 'prod') NOT IN ('test', 'mock'))
                 GROUP BY e.target_symbol
                 ORDER BY (writes + reads) DESC, e.target_symbol ASC
                 LIMIT ?3",
            )
            .map_err(|e| format!("contracts list query: {e}"))?;
        let rows = stmt
            .query_map(
                params![like_pat, i32::from(include_tests), limit as i64],
                |r| {
                    Ok(json!({
                        "contract": r.get::<_, String>(0)?,
                        "writers": r.get::<_, i64>(1)?,
                        "readers": r.get::<_, i64>(2)?,
                    }))
                },
            )
            .map_err(|e| format!("contracts list map: {e}"))?;
        let contracts: Vec<Value> = rows.flatten().collect();
        return Ok(json!({
            "ready": true,
            "contractsIndexed": true,
            "mode": "list",
            "target": raw_target,
            "contracts": contracts,
            "totalContracts": contracts.len(),
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    let canonical = normalize_contract_target(raw_target);
    let mut writers: Vec<Value> = Vec::new();
    let mut readers: Vec<Value> = Vec::new();
    let mut seen_writer: HashSet<(String, String, u32)> = HashSet::new();
    let mut seen_reader: HashSet<(String, String, u32)> = HashSet::new();
    let mut resolved_contract = canonical.clone();
    let include_external_repos = args
        .get("includeExternalRepos")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut external_repos_queried: usize = 0;

    let mut collect_from_db = |db_conn: &Connection,
                               db_root: &Path,
                               repo_label: Option<&str>,
                               contract_key: &str|
     -> Result<usize, String> {
        let mut added = 0usize;
        let mut row_tuples: Vec<(String, String, String, u32, u32, String, String)> = Vec::new();
        if let Some(route_part) = contract_key.strip_prefix("http:*:") {
            let like_pat = format!("http:%:{route_part}");
            let mut stmt = db_conn
                .prepare(
                    "SELECT e.source_file, e.source_id, e.kind, e.line, e.col, COALESCE(f.role, 'prod'), e.target_symbol
                     FROM edges e
                     LEFT JOIN files f ON f.path = e.source_file
                     WHERE e.target_file = '@contract'
                       AND e.target_symbol LIKE ?1
                     ORDER BY CASE WHEN COALESCE(f.role, 'prod') = 'prod' THEN 0 ELSE 1 END,
                              e.source_file ASC,
                              e.line ASC",
                )
                .map_err(|e| format!("contracts wildcard lookup: {e}"))?;
            let rows = stmt
                .query_map(params![like_pat], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)? as u32,
                        r.get::<_, i64>(4)? as u32,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })
                .map_err(|e| format!("contracts wildcard map: {e}"))?;
            for row in rows.flatten() {
                row_tuples.push(row);
            }
        } else {
            let target_id = format!("{CONTRACT_TARGET_FILE}::{contract_key}");
            if let Some(rest) = contract_key.strip_prefix("http:") {
                if let Some((query_m, route_part)) = rest.split_once(':') {
                    let any_id = format!("{CONTRACT_TARGET_FILE}::http:ANY:{route_part}");
                    let star_id = format!("{CONTRACT_TARGET_FILE}::http:*:{route_part}");
                    let any_excl_like = format!("http:ANY!%:{route_part}");
                    let mut stmt = db_conn
                        .prepare(
                            "SELECT e.source_file, e.source_id, e.kind, e.line, e.col, COALESCE(f.role, 'prod'), e.target_symbol
                             FROM edges e
                             LEFT JOIN files f ON f.path = e.source_file
                             WHERE e.target_file = '@contract'
                               AND (e.target_id IN (?1, ?2, ?3) OR e.target_symbol LIKE ?4)
                             ORDER BY CASE WHEN COALESCE(f.role, 'prod') = 'prod' THEN 0 ELSE 1 END,
                                      e.source_file ASC,
                                      e.line ASC",
                        )
                        .map_err(|e| format!("contracts http lookup: {e}"))?;
                    let rows = stmt
                        .query_map(params![target_id, any_id, star_id, any_excl_like], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, i64>(3)? as u32,
                                r.get::<_, i64>(4)? as u32,
                                r.get::<_, String>(5)?,
                                r.get::<_, String>(6)?,
                            ))
                        })
                        .map_err(|e| format!("contracts http lookup map: {e}"))?;
                    for row in rows.flatten() {
                        if let Some(after_excl) = row.6.strip_prefix("http:ANY!") {
                            let Some((excl_part, matched_route)) = after_excl.split_once(':') else {
                                continue;
                            };
                            if matched_route != route_part
                                || excl_part.split(',').any(|ex| ex.eq_ignore_ascii_case(query_m))
                            {
                                continue;
                            }
                        }
                        row_tuples.push(row);
                    }
                }
            } else {
                let mut stmt = db_conn
                    .prepare(
                        "SELECT e.source_file, e.source_id, e.kind, e.line, e.col, COALESCE(f.role, 'prod'), e.target_symbol
                         FROM edges e
                         LEFT JOIN files f ON f.path = e.source_file
                         WHERE e.target_id = ?1
                           AND e.target_file = '@contract'
                         ORDER BY CASE WHEN COALESCE(f.role, 'prod') = 'prod' THEN 0 ELSE 1 END,
                                  e.source_file ASC,
                                  e.line ASC",
                    )
                    .map_err(|e| format!("contracts lookup: {e}"))?;
                let rows = stmt
                    .query_map(params![target_id], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)? as u32,
                            r.get::<_, i64>(4)? as u32,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                        ))
                    })
                    .map_err(|e| format!("contracts lookup map: {e}"))?;
                for row in rows.flatten() {
                    row_tuples.push(row);
                }
            }
        }
        for (sf, sid, kind, line, col, role, matched_sym) in row_tuples {
            let is_test = matches!(role.as_str(), "test" | "mock");
            if is_test && !include_tests {
                continue;
            }
            let is_write = kind == "contract_write";
            let repo_key = repo_label.unwrap_or("").to_string();
            let dedup = if is_write {
                seen_writer.insert((repo_key.clone(), sf.clone(), line))
            } else {
                seen_reader.insert((repo_key.clone(), sf.clone(), line))
            };
            if !dedup {
                continue;
            }
            let preview = read_line_preview(db_root, &sf, line);
            let display_path = if let Some(repo) = repo_label {
                format!("[{repo}] {sf}")
            } else {
                sf
            };
            let mut item = json!({
                "path": display_path,
                "line": line,
                "col": col,
                "symbol": node_display_symbol(&sid),
                "role": role,
                "isTest": is_test,
                "preview": preview,
                "contract": matched_sym,
            });
            if let Some(repo) = repo_label {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("repo".into(), Value::String(repo.to_string()));
                    obj.insert("external".into(), Value::Bool(true));
                }
            }
            if is_write {
                writers.push(item);
            } else {
                readers.push(item);
            }
            added += 1;
        }
        Ok(added)
    };

    if let Some(ref key) = canonical {
        let _ = collect_from_db(conn, canonical_root, None, key)?;
    } else {
        for ns in ["qp", "storage", "ctx", "env", "sql", "sym"] {
            let candidate = format!("{ns}:{raw_target}");
            if collect_from_db(conn, canonical_root, None, &candidate)? > 0 {
                resolved_contract = Some(candidate);
                break;
            }
        }
    }

    if include_external_repos {
        if let Some(ref key) = resolved_contract {
            let current_db = super::graph::graph_db_path(canonical_root);
            let projects_dir = super::graph::navigation_state_home().join("projects");
            if let Ok(entries) = std::fs::read_dir(&projects_dir) {
                let mut sibling_dbs: Vec<(String, PathBuf)> = entries
                    .flatten()
                    .filter_map(|e| {
                        let dir_path = e.path();
                        let db = dir_path.join("graph.sqlite");
                        if !db.is_file() || db == current_db {
                            return None;
                        }
                        let slug = dir_path.file_name()?.to_string_lossy().into_owned();
                        Some((slug, db))
                    })
                    .collect();
                sibling_dbs.sort_by(|a, b| a.0.cmp(&b.0));
                for (slug, sib_db) in sibling_dbs.into_iter().take(20) {
                    if started.elapsed().as_millis() > 60 {
                        break;
                    }
                    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                    let Ok(sib_conn) = Connection::open_with_flags(&sib_db, flags) else {
                        continue;
                    };
                    let sib_ver: i32 = sib_conn
                        .query_row("PRAGMA user_version;", [], |r| r.get(0))
                        .unwrap_or(0);
                    if sib_ver < expected_schema_version {
                        continue;
                    }
                    let sib_root_str: String = sib_conn
                        .query_row("SELECT value FROM meta WHERE key = 'root'", [], |r| r.get(0))
                        .unwrap_or_default();
                    let sib_root = if sib_root_str.is_empty() {
                        canonical_root.to_path_buf()
                    } else {
                        PathBuf::from(&sib_root_str)
                    };
                    let label = sib_root
                        .file_name()
                        .and_then(|n| n.to_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&slug)
                        .to_string();
                    external_repos_queried += 1;
                    let _ = collect_from_db(&sib_conn, &sib_root, Some(&label), key);
                }
            }
        }
    }

    let total_writers = writers.len();
    let total_readers = readers.len();
    writers.truncate(limit);
    readers.truncate(limit);

    Ok(json!({
        "ready": true,
        "contractsIndexed": true,
        "target": raw_target,
        "canonicalContract": resolved_contract,
        "writers": writers,
        "readers": readers,
        "totalWriters": total_writers,
        "totalReaders": total_readers,
        "externalReposQueried": external_repos_queried,
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::graph::tests::with_isolated_state_home;
    use crate::index::graph::{graph_sync, query_graph};
    use crate::read::resolver::ModuleResolver;
    use std::fs;

    #[test]
    fn extracts_and_queries_all_four_contract_namespaces_with_const_folding() {
        with_isolated_state_home(|_| {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            fs::write(root.join("package.json"), r#"{"name":"contract-fixture"}"#).unwrap();
            fs::create_dir_all(root.join("src")).unwrap();

            fs::write(
                root.join("src/context.tsx"),
                r#"
import { createContext, useContext } from 'react';
export const StudioOptionDecisionContext = createContext<string | null>(null);
export function ProviderWrap({ children }: { children: any }) {
  return <StudioOptionDecisionContext.Provider value="a">{children}</StudioOptionDecisionContext.Provider>;
}
export function ConsumerLeaf() {
  return useContext(StudioOptionDecisionContext);
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/query_and_storage.tsx"),
                r#"
import { useQueryState, useQueryStates } from 'nuqs';
const AUTH_KEY = 'auth';
const OPTION_KEY = 'option';
export function Controls() {
  const [opt, setOpt] = useQueryState(OPTION_KEY);
  const [filters] = useQueryStates({ tab: 'all' });
  const params = new URLSearchParams(window.location.search);
  params.set('option', 'v2');
  localStorage.setItem(AUTH_KEY, 'tok');
  const apiKey = process.env.OPENROUTER_API_KEY;
  return [opt, setOpt, filters, apiKey];
}
export function Reader() {
  const sp = new URLSearchParams(window.location.search);
  const current = sp.get('option');
  const tok = localStorage.getItem('auth');
  return [current, tok];
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/worker.py"),
                r#"
import os
def load_key():
    return os.environ.get("OPENROUTER_API_KEY")
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/native.rs"),
                r#"
pub fn read_key() -> Option<String> {
    std::env::var("OPENROUTER_API_KEY").ok()
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(&root);
            let sync = graph_sync(&root, &resolver, None, true, None).unwrap();
            assert!(sync.ok);

            let qp = query_graph(&root, &json!({ "op": "contracts", "target": "qp:option" }), None).unwrap();
            assert_eq!(qp["ready"], true);
            assert_eq!(qp["contractsIndexed"], true);
            assert!(qp["totalWriters"].as_u64().unwrap_or(0) >= 2, "qp writers: {qp}");
            assert!(qp["totalReaders"].as_u64().unwrap_or(0) >= 2, "qp readers: {qp}");

            let st = query_graph(&root, &json!({ "op": "contracts", "target": "storage:auth" }), None).unwrap();
            assert_eq!(st["totalWriters"].as_u64().unwrap_or(0), 1, "storage writers: {st}");
            assert_eq!(st["totalReaders"].as_u64().unwrap_or(0), 1, "storage readers: {st}");

            let ctx = query_graph(
                &root,
                &json!({ "op": "contracts", "target": "ctx:StudioOptionDecisionContext" }),
                None,
            )
            .unwrap();
            assert!(ctx["totalWriters"].as_u64().unwrap_or(0) >= 2, "ctx writers: {ctx}");
            assert_eq!(ctx["totalReaders"].as_u64().unwrap_or(0), 1, "ctx readers: {ctx}");

            let env_q = query_graph(
                &root,
                &json!({ "op": "contracts", "target": "env:OPENROUTER_API_KEY" }),
                None,
            )
            .unwrap();
            assert_eq!(env_q["totalReaders"].as_u64().unwrap_or(0), 3, "env readers across TS/Py/Rust: {env_q}");
        });
    }

    #[test]
    fn extracts_cross_stack_http_sql_and_sym_protocols_plus_sibling_federation() {
        with_isolated_state_home(|_| {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            fs::write(root.join("package.json"), r#"{"name":"proto-repo"}"#).unwrap();
            fs::create_dir_all(root.join("src")).unwrap();
            fs::create_dir_all(root.join("migrations")).unwrap();

            fs::write(
                root.join("src/client.ts"),
                r#"
const BRIDGE = Symbol.for("pi.jeito.test");
(globalThis as any)[BRIDGE] = { version: 1 };
export async function submitOrder(id: string) {
  return fetch(`/api/orders/${id}`, { method: "POST" });
}
export async function createOrder() {
  return fetch("/api/orders", { method: "POST" });
}
export function listOrdersSql(db: any) {
  return db.prepare("SELECT id, total FROM orders WHERE status = 'open'").all();
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/server.py"),
                r#"
from fastapi import FastAPI
app = FastAPI()

@app.post("/api/orders/{order_id}")
def update_order(order_id: str):
    sql = "UPDATE orders SET status = 'paid' WHERE id = ?"
    return sql

@app.post("/api/orders")
def create_order():
    return "INSERT INTO orders (id) VALUES (?)"
"#,
            )
            .unwrap();

            fs::write(
                root.join("migrations/001_orders.sql"),
                "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, total INTEGER);\n",
            )
            .unwrap();

            fs::write(
                root.join("src/reader.ts"),
                r#"
export function readBridge() {
  return (globalThis as any)[Symbol.for("pi.jeito.test")];
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(&root);
            let sync = graph_sync(&root, &resolver, None, true, None).unwrap();
            assert!(sync.ok);

            let http_exact = query_graph(&root, &json!({ "op": "contracts", "target": "POST /api/orders" }), None).unwrap();
            assert_eq!(http_exact["canonicalContract"], "http:POST:/api/orders");
            assert_eq!(http_exact["totalWriters"].as_u64().unwrap_or(0), 1, "POST /api/orders server: {http_exact}");
            assert_eq!(http_exact["totalReaders"].as_u64().unwrap_or(0), 1, "POST /api/orders client: {http_exact}");

            let http_param = query_graph(&root, &json!({ "op": "contracts", "target": "/api/orders/:id" }), None).unwrap();
            assert_eq!(http_param["canonicalContract"], "http:*:/api/orders/:param");
            assert_eq!(http_param["totalWriters"].as_u64().unwrap_or(0), 1, "param route server: {http_param}");
            assert_eq!(http_param["totalReaders"].as_u64().unwrap_or(0), 1, "param route client: {http_param}");

            let sql_q = query_graph(&root, &json!({ "op": "contracts", "target": "sql:orders" }), None).unwrap();
            assert!(sql_q["totalWriters"].as_u64().unwrap_or(0) >= 3, "sql writers (DDL + INSERT + UPDATE): {sql_q}");
            assert_eq!(sql_q["totalReaders"].as_u64().unwrap_or(0), 1, "sql readers (SELECT): {sql_q}");

            let sym_q = query_graph(&root, &json!({ "op": "contracts", "target": "Symbol.for('pi.jeito.test')" }), None).unwrap();
            assert_eq!(sym_q["canonicalContract"], "sym:pi.jeito.test");
            assert_eq!(sym_q["totalWriters"].as_u64().unwrap_or(0), 1, "sym writers: {sym_q}");
            assert!(sym_q["totalReaders"].as_u64().unwrap_or(0) >= 1, "sym readers: {sym_q}");

            // Sibling repo federation test (`includeExternalRepos: true`)
            let sib = tempfile::tempdir().unwrap();
            let sib_root = sib.path().canonicalize().unwrap();
            fs::write(sib_root.join("package.json"), r#"{"name":"sibling-web"}"#).unwrap();
            fs::create_dir_all(sib_root.join("src")).unwrap();
            fs::write(
                sib_root.join("src/web.ts"),
                r#"export const go = () => fetch("/api/orders", { method: "POST" });"#,
            )
            .unwrap();
            let sib_resolver = ModuleResolver::new(&sib_root);
            assert!(graph_sync(&sib_root, &sib_resolver, None, true, None).unwrap().ok);

            let fed = query_graph(
                &root,
                &json!({ "op": "contracts", "target": "POST /api/orders", "includeExternalRepos": true }),
                None,
            )
            .unwrap();
            assert!(fed["totalReaders"].as_u64().unwrap_or(0) >= 2, "federated sibling reader: {fed}");
            assert!(fed["externalReposQueried"].as_u64().unwrap_or(0) >= 1, "externalReposQueried: {fed}");
        });
    }

    #[test]
    fn extracts_raw_node_http_and_polyglot_comparison_routes() {
        with_isolated_state_home(|_| {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            fs::write(root.join("package.json"), r#"{"name":"raw-http-repo"}"#).unwrap();
            fs::create_dir_all(root.join("src")).unwrap();

            fs::write(
                root.join("src/server.ts"),
                r#"
export function handleReq(req: any, res: any) {
  if (req.method === "POST" && req.url === "/api/v2/quotas/check") {
    res.end("ok");
    return;
  }
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/v2/tokens")) {
    res.end("tokens");
  }
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/client.ts"),
                r#"
export async function checkQuota() {
  return fetch("/api/v2/quotas/check", { method: "POST" });
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/handler.go"),
                r#"
package main
import "net/http"
func serve(w http.ResponseWriter, r *http.Request) {
    if r.Method == http.MethodPost && r.URL.Path == "/api/v2/quotas/check" {
        w.WriteHeader(200)
    }
}
"#,
            )
            .unwrap();

            fs::write(
                root.join("src/service.rs"),
                r#"
fn dispatch(method: &Method, path: &str) {
    match (method, path) {
        (&Method::POST, "/api/v2/quotas/check") => {}
        _ => {}
    }
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(&root);
            let sync = graph_sync(&root, &resolver, None, true, None).unwrap();
            assert!(sync.ok);

            let post_q = query_graph(&root, &json!({ "op": "contracts", "target": "POST /api/v2/quotas/check" }), None).unwrap();
            assert_eq!(post_q["canonicalContract"], "http:POST:/api/v2/quotas/check");
            assert!(post_q["totalWriters"].as_u64().unwrap_or(0) >= 3, "TS + Go + Rust handlers: {post_q}");
            assert_eq!(post_q["totalReaders"].as_u64().unwrap_or(0), 1, "TS fetch client: {post_q}");

            let any_q = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/tokens" }), None).unwrap();
            assert!(any_q["totalWriters"].as_u64().unwrap_or(0) >= 1, "method-agnostic startsWith handler matches GET query: {any_q}");
        });
    }

    #[test]
    fn seals_else_inversion_python_neq_nullish_url_and_rust_non_http_match() {
        with_isolated_state_home(|_| {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().canonicalize().unwrap();
            fs::write(root.join("package.json"), r#"{"name":"seal7a-contracts-repo"}"#).unwrap();
            fs::create_dir_all(root.join("src")).unwrap();

            // #9.1 else branch inversion + #9.3 nullish/parenthesized req.url
            fs::write(
                root.join("src/server.ts"),
                r#"
export function handle(req: { method?: string; url?: string }, res: { end: (s: string) => void }) {
  if (req.method === "POST") {
    if (req.url === "/api/v2/items/create") { res.end("created"); return; }
  } else {
    if (req.url === "/api/v2/items/list") { res.end("listed"); return; }
  }
  if (req.method !== "PUT") {
    // non-PUT
  } else {
    if (req.url === "/api/v2/items/replace") { res.end("replaced"); return; }
  }
  if ((req.url ?? "").split("?")[0] === "/api/v2/quotas/strict") {
    res.end("strict");
    return;
  }
  if ((req.url ?? "").startsWith("/api/v2/stream/events")) {
    res.end("events");
    return;
  }
  if ((req.url || "/").split("?")[0] === "/api/v2/quotas/fallback") {
    res.end("fallback");
  }
}
"#,
            )
            .unwrap();

            // #9.2 Python `!=` operator
            fs::write(
                root.join("src/handler.py"),
                r#"
def handle(req):
    if req.method != "DELETE" and req.path == "/api/v2/py/keep":
        return "kept"
    return None
"#,
            )
            .unwrap();

            // #9.4 Rust non-HTTP match_arm guard
            fs::write(
                root.join("src/config.rs"),
                r#"
pub fn is_nginx_config(path: &str) -> bool {
    match path {
        "/etc/nginx/nginx_main" => true,
        _ => false,
    }
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(&root);
            let sync = graph_sync(&root, &resolver, None, true, None).unwrap();
            assert!(sync.ok);

            // #9.1: else branch of `if (req.method === "POST")` matches GET and NEVER POST
            let list_get = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/items/list" }), None).unwrap();
            assert_eq!(list_get["totalWriters"].as_u64().unwrap_or(0), 1, "GET must match else branch: {list_get}");
            let list_post = query_graph(&root, &json!({ "op": "contracts", "target": "POST /api/v2/items/list" }), None).unwrap();
            assert_eq!(list_post["totalWriters"].as_u64().unwrap_or(0), 0, "POST must NOT match else branch of POST: {list_post}");
            let create_post = query_graph(&root, &json!({ "op": "contracts", "target": "POST /api/v2/items/create" }), None).unwrap();
            assert_eq!(create_post["totalWriters"].as_u64().unwrap_or(0), 1, "POST must match consequence branch: {create_post}");
            // Negated `else` branch (`if (req.method !== "PUT") {} else { ... }`) matches PUT and not GET
            let rep_put = query_graph(&root, &json!({ "op": "contracts", "target": "PUT /api/v2/items/replace" }), None).unwrap();
            assert_eq!(rep_put["totalWriters"].as_u64().unwrap_or(0), 1, "PUT must match else of !== PUT: {rep_put}");
            let rep_get = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/items/replace" }), None).unwrap();
            assert_eq!(rep_get["totalWriters"].as_u64().unwrap_or(0), 0, "GET must NOT match else of !== PUT: {rep_get}");

            // #9.2: Python `!=` must exclude DELETE and allow GET
            let py_del = query_graph(&root, &json!({ "op": "contracts", "target": "DELETE /api/v2/py/keep" }), None).unwrap();
            assert_eq!(py_del["totalWriters"].as_u64().unwrap_or(0), 0, "DELETE must be excluded by != DELETE: {py_del}");
            let py_get = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/py/keep" }), None).unwrap();
            assert_eq!(py_get["totalWriters"].as_u64().unwrap_or(0), 1, "GET must match != DELETE: {py_get}");

            // #9.3: strict-TS `(req.url ?? "").split("?")[0]` / `.startsWith(...)` / `(req.url || "/")`
            let strict_q = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/quotas/strict" }), None).unwrap();
            assert_eq!(strict_q["totalWriters"].as_u64().unwrap_or(0), 1, "nullish split must extract: {strict_q}");
            let stream_q = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/stream/events" }), None).unwrap();
            assert_eq!(stream_q["totalWriters"].as_u64().unwrap_or(0), 1, "nullish startsWith must extract: {stream_q}");
            let fb_q = query_graph(&root, &json!({ "op": "contracts", "target": "GET /api/v2/quotas/fallback" }), None).unwrap();
            assert_eq!(fb_q["totalWriters"].as_u64().unwrap_or(0), 1, "logical-or split must extract: {fb_q}");

            // #9.4: Rust non-HTTP match_arm must NOT emit HTTP route
            let nginx_q = query_graph(&root, &json!({ "op": "contracts", "target": "GET /etc/nginx/nginx_main" }), None).unwrap();
            assert_eq!(nginx_q["totalWriters"].as_u64().unwrap_or(0), 0, "non-HTTP Rust match must emit 0 routes: {nginx_q}");
        });
    }
}
