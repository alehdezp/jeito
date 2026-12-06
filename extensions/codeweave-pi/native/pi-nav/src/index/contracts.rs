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

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Instant;

use rusqlite::{params, Connection};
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
        && key.len() <= 128
        && !key.chars().any(|c| c.is_whitespace() || c.is_control())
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

            "assignment_expression" => {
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

    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string" | "comment" => continue,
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
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string_literal" | "raw_string_literal" | "line_comment" | "block_comment" => continue,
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

fn extract_go_contracts(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &[NodeRecord],
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "interpreted_string_literal" | "raw_string_literal" | "comment" => continue,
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
    for prefix in ["qp:", "storage:", "ctx:", "env:"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let clean = rest.trim();
            return Some(format!("{prefix}{clean}"));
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
        || matches!(raw_target, "qp:" | "storage:" | "ctx:" | "env:");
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
    let mut seen_writer: HashSet<(String, u32)> = HashSet::new();
    let mut seen_reader: HashSet<(String, u32)> = HashSet::new();
    let mut resolved_contract = canonical.clone();

    let mut collect_for_key = |contract_key: &str| -> Result<usize, String> {
        let mut added = 0usize;
        let target_id = format!("{CONTRACT_TARGET_FILE}::{contract_key}");
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.kind, e.line, e.col, COALESCE(f.role, 'prod')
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
                ))
            })
            .map_err(|e| format!("contracts lookup map: {e}"))?;
        for (sf, sid, kind, line, col, role) in rows.flatten() {
            let is_test = matches!(role.as_str(), "test" | "mock");
            if is_test && !include_tests {
                continue;
            }
            let is_write = kind == "contract_write";
            let dedup = if is_write {
                seen_writer.insert((sf.clone(), line))
            } else {
                seen_reader.insert((sf.clone(), line))
            };
            if !dedup {
                continue;
            }
            let preview = read_line_preview(canonical_root, &sf, line);
            let item = json!({
                "path": sf,
                "line": line,
                "col": col,
                "symbol": node_display_symbol(&sid),
                "role": role,
                "isTest": is_test,
                "preview": preview,
            });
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
        let _ = collect_for_key(key)?;
    } else {
        // Bare key fallback: probe across the 4 canonical namespaces in order.
        for ns in ["qp", "storage", "ctx", "env"] {
            let candidate = format!("{ns}:{raw_target}");
            if collect_for_key(&candidate)? > 0 {
                resolved_contract = Some(candidate);
                break;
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
}
