//! Comment-preserving surgical TOML editing (`pi_nav_toml_edit`) via `toml_edit`.
//!
//! Preserves 100% of `#` comments, blank lines, whitespace, key order, and inline tables
//! when performing `set`, `delete`, or `get` operations along dotted/array key paths.

use std::fs;
use std::path::Path;

use serde_json::{json, Value as JsonValue};
use toml_edit::{Array, DocumentMut, Formatted, InlineTable, Item, Key, Table, Value as TomlValue};

use crate::dispatch::OperationContext;
use crate::output::ToolOutput;

fn parse_key_path(raw: &JsonValue) -> Result<Vec<String>, String> {
    if let Some(arr) = raw.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for seg in arr {
            let s = seg
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "keyPath array segments must be non-empty strings".to_string())?;
            out.push(s.to_string());
        }
        if out.is_empty() {
            return Err("keyPath must not be empty".to_string());
        }
        return Ok(out);
    }
    let Some(s) = raw.as_str() else {
        return Err("keyPath must be a dotted string or array of strings".to_string());
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err("keyPath must not be empty".to_string());
    }
    // Split on dots outside single/double quotes (so `dependencies."foo.bar".version` works).
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for ch in trimmed.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
            }
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
            }
            None if ch == '.' => {
                let seg = current.trim().to_string();
                if seg.is_empty() {
                    return Err(format!("invalid empty segment in keyPath '{trimmed}'"));
                }
                segments.push(seg);
                current.clear();
            }
            None => current.push(ch),
        }
    }
    if quote.is_some() {
        return Err(format!("unclosed quote in keyPath '{trimmed}'"));
    }
    let last = current.trim().to_string();
    if last.is_empty() {
        return Err(format!("invalid trailing dot in keyPath '{trimmed}'"));
    }
    segments.push(last);
    Ok(segments)
}

fn json_to_toml_value(val: &JsonValue) -> Result<TomlValue, String> {
    match val {
        JsonValue::String(s) => Ok(TomlValue::from(s.as_str())),
        JsonValue::Bool(b) => Ok(TomlValue::from(*b)),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(TomlValue::from(i))
            } else if let Some(u) = n.as_u64() {
                i64::try_from(u)
                    .map(TomlValue::from)
                    .map_err(|_| format!("integer {u} exceeds TOML i64 range"))
            } else if let Some(f) = n.as_f64() {
                Ok(TomlValue::from(f))
            } else {
                Err(format!("unsupported TOML number: {n}"))
            }
        }
        JsonValue::Array(arr) => {
            let mut toml_arr = Array::new();
            for item in arr {
                toml_arr.push(json_to_toml_value(item)?);
            }
            Ok(TomlValue::Array(toml_arr))
        }
        JsonValue::Object(map) => {
            let mut tbl = InlineTable::new();
            for (k, v) in map {
                tbl.insert(k, json_to_toml_value(v)?);
            }
            Ok(TomlValue::InlineTable(tbl))
        }
        JsonValue::Null => Err("TOML does not support null values; use op:'delete' to remove a key".to_string()),
    }
}

fn toml_value_to_json(val: &TomlValue) -> JsonValue {
    match val {
        TomlValue::String(s) => JsonValue::String(s.value().clone()),
        TomlValue::Integer(i) => json!(*i.value()),
        TomlValue::Float(f) => json!(*f.value()),
        TomlValue::Boolean(b) => JsonValue::Bool(*b.value()),
        TomlValue::Datetime(d) => JsonValue::String(d.value().to_string()),
        TomlValue::Array(arr) => JsonValue::Array(arr.iter().map(toml_value_to_json).collect()),
        TomlValue::InlineTable(tbl) => {
            let mut map = serde_json::Map::new();
            for (k, v) in tbl {
                map.insert(k.to_string(), toml_value_to_json(v));
            }
            JsonValue::Object(map)
        }
    }
}

fn toml_item_to_json(item: &Item) -> JsonValue {
    match item {
        Item::None => JsonValue::Null,
        Item::Value(v) => toml_value_to_json(v),
        Item::Table(t) => {
            let mut map = serde_json::Map::new();
            for (k, v) in t {
                map.insert(k.to_string(), toml_item_to_json(v));
            }
            JsonValue::Object(map)
        }
        Item::ArrayOfTables(aot) => JsonValue::Array(
            aot.iter()
                .map(|t| {
                    let mut map = serde_json::Map::new();
                    for (k, v) in t {
                        map.insert(k.to_string(), toml_item_to_json(v));
                    }
                    JsonValue::Object(map)
                })
                .collect(),
        ),
    }
}

fn replace_value_preserving_decor(slot: &mut TomlValue, new_val: TomlValue) {
    let old_decor = slot.decor().clone();
    let mut updated = new_val;
    *updated.decor_mut() = old_decor;
    *slot = updated;
}

fn set_in_inline_table(
    tbl: &mut InlineTable,
    segments: &[String],
    new_val: TomlValue,
) -> Result<bool, String> {
    if segments.is_empty() {
        return Err("keyPath cannot be empty".to_string());
    }
    let head = &segments[0];
    if segments.len() == 1 {
        if let Some(existing) = tbl.get_mut(head) {
            let before = existing.to_string();
            replace_value_preserving_decor(existing, new_val);
            return Ok(existing.to_string() != before);
        }
        let mut val = new_val;
        if val.decor().prefix().is_none() {
            val.decor_mut().set_prefix(" ");
        }
        tbl.insert(head, val);
        return Ok(true);
    }
    let entry = tbl.get_mut(head);
    if let Some(existing) = entry {
        if let Some(sub) = existing.as_inline_table_mut() {
            return set_in_inline_table(sub, &segments[1..], new_val);
        }
        return Err(format!(
            "cannot descend through non-table inline key '{head}'"
        ));
    }
    let mut sub = InlineTable::new();
    let changed = set_in_inline_table(&mut sub, &segments[1..], new_val)?;
    tbl.insert(head, TomlValue::InlineTable(sub));
    Ok(changed)
}

fn delete_in_inline_table(tbl: &mut InlineTable, segments: &[String]) -> Result<bool, String> {
    if segments.is_empty() {
        return Ok(false);
    }
    let head = &segments[0];
    if segments.len() == 1 {
        return Ok(tbl.remove(head).is_some());
    }
    if let Some(existing) = tbl.get_mut(head) {
        if let Some(sub) = existing.as_inline_table_mut() {
            return delete_in_inline_table(sub, &segments[1..]);
        }
    }
    Ok(false)
}

fn set_in_table(
    tbl: &mut Table,
    segments: &[String],
    new_val: TomlValue,
    prefer_inline: bool,
) -> Result<bool, String> {
    let head = &segments[0];
    if segments.len() == 1 {
        if let Some(existing) = tbl.get_mut(head) {
            match existing {
                Item::Value(existing_val) => {
                    let before = existing_val.to_string();
                    replace_value_preserving_decor(existing_val, new_val);
                    return Ok(existing_val.to_string() != before);
                }
                _ => {
                    *existing = Item::Value(new_val);
                    return Ok(true);
                }
            }
        }
        let mut val = new_val;
        if val.decor().prefix().is_none() {
            val.decor_mut().set_prefix(" ");
        }
        tbl.insert(head, Item::Value(val));
        return Ok(true);
    }

    if let Some(existing) = tbl.get_mut(head) {
        match existing {
            Item::Table(sub) => return set_in_table(sub, &segments[1..], new_val, prefer_inline),
            Item::Value(TomlValue::InlineTable(sub)) => {
                return set_in_inline_table(sub, &segments[1..], new_val);
            }
            Item::None => {}
            _ => {
                return Err(format!(
                    "cannot descend through non-table key '{head}'"
                ));
            }
        }
    }

    if prefer_inline {
        let mut inline = InlineTable::new();
        let changed = set_in_inline_table(&mut inline, &segments[1..], new_val)?;
        let mut v = TomlValue::InlineTable(inline);
        v.decor_mut().set_prefix(" ");
        tbl.insert(head, Item::Value(v));
        return Ok(changed);
    }

    let mut sub = Table::new();
    sub.set_implicit(segments.len() > 2);
    let changed = set_in_table(&mut sub, &segments[1..], new_val, prefer_inline)?;
    tbl.insert(head, Item::Table(sub));
    Ok(changed)
}

fn delete_in_table(tbl: &mut Table, segments: &[String]) -> Result<bool, String> {
    if segments.is_empty() {
        return Ok(false);
    }
    let head = &segments[0];
    if segments.len() == 1 {
        return Ok(tbl.remove(head).is_some());
    }
    if let Some(existing) = tbl.get_mut(head) {
        match existing {
            Item::Table(sub) => return delete_in_table(sub, &segments[1..]),
            Item::Value(TomlValue::InlineTable(sub)) => {
                return delete_in_inline_table(sub, &segments[1..]);
            }
            _ => {}
        }
    }
    Ok(false)
}

fn get_in_table(tbl: &Table, segments: &[String]) -> Option<JsonValue> {
    if segments.is_empty() {
        return None;
    }
    let mut cur_item: &Item = tbl.get(&segments[0])?;
    for seg in &segments[1..] {
        match cur_item {
            Item::Table(sub) => {
                cur_item = sub.get(seg)?;
            }
            Item::Value(TomlValue::InlineTable(sub)) => {
                let mut cur_val: &TomlValue = sub.get(seg)?;
                let idx = segments
                    .iter()
                    .position(|s| std::ptr::eq(s, seg))
                    .unwrap_or(0);
                for rest in &segments[idx + 1..] {
                    cur_val = cur_val.as_inline_table()?.get(rest)?;
                }
                return Some(toml_value_to_json(cur_val));
            }
            _ => return None,
        }
    }
    Some(toml_item_to_json(cur_item))
}

/// Apply one or more surgical `toml_edit` operations to a TOML string.
pub(crate) fn apply_toml_edits(
    source: &str,
    operations: &[JsonValue],
) -> Result<(String, bool, serde_json::Map<String, JsonValue>, usize), String> {
    let mut doc: DocumentMut = source
        .parse::<DocumentMut>()
        .map_err(|e| format!("invalid TOML document: {e}"))?;

    let mut changed_any = false;
    let mut reads = serde_json::Map::new();
    let mut applied = 0usize;

    for op_obj in operations {
        let op = op_obj
            .get("op")
            .and_then(JsonValue::as_str)
            .unwrap_or("set")
            .trim()
            .to_ascii_lowercase();
        let key_path_val = op_obj
            .get("keyPath")
            .or_else(|| op_obj.get("key"))
            .or_else(|| op_obj.get("path"))
            .ok_or_else(|| "toml_edit operation requires 'keyPath'".to_string())?;
        let segments = parse_key_path(key_path_val)?;
        let dotted = segments.join(".");

        match op.as_str() {
            "set" => {
                let val = op_obj
                    .get("value")
                    .ok_or_else(|| format!("toml_edit set for '{dotted}' requires 'value'"))?;
                let prefer_inline = op_obj
                    .get("inlineTable")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false);
                let toml_val = json_to_toml_value(val)?;
                if set_in_table(doc.as_table_mut(), &segments, toml_val, prefer_inline)? {
                    changed_any = true;
                }
                applied += 1;
            }
            "delete" | "remove" => {
                if delete_in_table(doc.as_table_mut(), &segments)? {
                    changed_any = true;
                }
                applied += 1;
            }
            "get" => {
                let found = get_in_table(doc.as_table(), &segments).unwrap_or(JsonValue::Null);
                reads.insert(dotted, found);
                applied += 1;
            }
            other => {
                return Err(format!(
                    "unknown toml_edit op '{other}' (expected 'set', 'delete', or 'get')"
                ));
            }
        }
    }

    // Keep unused import suppression clean while preserving Formatted/Key helper availability
    let _ = (std::marker::PhantomData::<Formatted<String>>, std::marker::PhantomData::<Key>);

    let after = doc.to_string();
    let changed = changed_any || after != source;
    Ok((after, changed, reads, applied))
}

pub(crate) fn tool_toml_edit_output(
    args: &JsonValue,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|e| e.to_string())?;
    let source = if let Some(text) = args
        .get("text")
        .or_else(|| args.get("suppliedSource"))
        .and_then(JsonValue::as_str)
    {
        text.to_string()
    } else if let Some(raw_path) = args.get("path").and_then(JsonValue::as_str) {
        let p = Path::new(raw_path);
        fs::read_to_string(p).map_err(|e| format!("failed to read TOML file '{}': {e}", p.display()))?
    } else {
        return Err("pi_nav_toml_edit requires 'text' or 'path'".to_string());
    };

    let ops: Vec<JsonValue> = if let Some(arr) = args.get("operations").and_then(JsonValue::as_array) {
        arr.clone()
    } else if args.get("keyPath").is_some() || args.get("key").is_some() {
        vec![args.clone()]
    } else {
        return Err("pi_nav_toml_edit requires 'operations' array or single 'keyPath' operation".to_string());
    };

    let (after, changed, reads, applied) = apply_toml_edits(&source, &ops)?;
    let data = json!({
        "ok": true,
        "changed": changed,
        "text": after,
        "operationsApplied": applied,
        "values": reads,
    });
    let summary = format!(
        "toml_edit: {applied} op(s) applied ({})",
        if changed { "modified" } else { "unchanged" }
    );
    Ok(ToolOutput::complete(
        "pi_nav_toml_edit",
        summary,
        data,
        applied,
        applied,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_comments_whitespace_and_inline_tables_on_cargo_and_pyproject() {
        let cargo = r#"# Top file header comment
[package]
name = "demo" # inline package comment
version = "0.1.0"

# Dependencies section
[dependencies]
serde = { version = "1.0.100", features = ["derive"] } # keep this comment!
tokio = "1.35"
obsolete = "0.2"
"#;

        let ops = vec![
            json!({ "op": "set", "keyPath": "package.version", "value": "0.2.0" }),
            json!({ "op": "set", "keyPath": "dependencies.serde.version", "value": "1.0.210" }),
            json!({ "op": "delete", "keyPath": "dependencies.obsolete" }),
            json!({ "op": "get", "keyPath": "dependencies.serde.features" }),
        ];

        let (out, changed, reads, applied) = apply_toml_edits(cargo, &ops).unwrap();
        assert!(changed);
        assert_eq!(applied, 4);
        assert_eq!(reads["dependencies.serde.features"], json!(["derive"]));
        assert!(out.contains("# Top file header comment"));
        assert!(out.contains("name = \"demo\" # inline package comment"));
        assert!(out.contains("version = \"0.2.0\""));
        assert!(out.contains("serde = { version = \"1.0.210\", features = [\"derive\"] } # keep this comment!"));
        assert!(!out.contains("obsolete"));
        assert!(out.contains("# Dependencies section"));

        let pyproject = r#"# Project metadata
[project]
name = "demo-py"
requires-python = ">=3.11" # pinned

[tool.ruff]
line-length = 100 # keep style
"#;
        let (py_out, py_changed, _, _) = apply_toml_edits(
            pyproject,
            &[json!({ "op": "set", "keyPath": ["tool", "ruff", "line-length"], "value": 120 })],
        )
        .unwrap();
        assert!(py_changed);
        assert!(py_out.contains("# Project metadata"));
        assert!(py_out.contains("requires-python = \">=3.11\" # pinned"));
        assert!(py_out.contains("line-length = 120 # keep style"));
    }
}
