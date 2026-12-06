use std::path::Path;

use serde_json::{json, Value};

use crate::cache::OutlineCache;
use crate::dispatch::OperationContext;
use crate::output::ToolOutput;
use crate::read::resolver::ModuleResolver;

use super::resolve_read_path;

pub(crate) fn tool_resolve_declaration_output(
    args: &Value,
    resolver: &ModuleResolver,
    cache: &OutlineCache,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|e| e.to_string())?;

    let specifier = args
        .get("package")
        .or_else(|| args.get("specifier"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing required 'package' (or 'specifier') parameter".to_string())?;

    let mut symbols: Vec<String> = Vec::new();
    if let Some(arr) = args.get("symbols").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if !symbols.iter().any(|x| x == s) {
                    symbols.push(s.to_string());
                }
            }
        }
    }
    if let Some(single) = args
        .get("symbol")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !symbols.iter().any(|x| x == single) {
            symbols.push(single.to_string());
        }
    }

    let max_lines = args
        .get("maxLines")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(8, 80) as usize;

    let root = args.get("root").and_then(Value::as_str).map(Path::new);
    let from_file = match args
        .get("fromFile")
        .or_else(|| args.get("path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(resolve_read_path(
            Path::new(raw),
            root.or(Some(&context.root)),
        )?),
        None => None,
    };

    let card = resolver.resolve_package_api(
        specifier,
        &symbols,
        from_file.as_deref(),
        &context.root,
        cache,
        max_lines,
    )?;

    let returned = card.resolved_symbols.len();
    let total = if symbols.is_empty() {
        returned
    } else {
        symbols.len()
    };
    let text = card.card.clone();
    let data = serde_json::to_value(&card).unwrap_or_else(|_| json!({ "ok": card.ok }));

    Ok(ToolOutput::complete(
        "pi_nav_resolve_declaration",
        text,
        data,
        returned,
        total,
    ))
}
