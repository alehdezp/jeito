use std::path::Path;

use serde_json::{json, Value};

use crate::dispatch::OperationContext;
use crate::output::ToolOutput;
use crate::read::resolver::ModuleResolver;

use super::resolve_read_path;

pub(crate) fn tool_resolve_imports_output(
    args: &Value,
    resolver: &ModuleResolver,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|e| e.to_string())?;
    let clear_cache = args
        .get("clearCache")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if clear_cache && args.get("path").and_then(Value::as_str).is_none() {
        resolver.clear_cache(&context.root);
        return Ok(ToolOutput::complete(
            "pi_nav_resolve_imports",
            "Cleared module resolver cache.".into(),
            json!({ "cleared": true, "imports": [] }),
            0,
            0,
        ));
    }

    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing required 'path' parameter".to_string())?;
    let root = args.get("root").and_then(Value::as_str).map(Path::new);
    let path = resolve_read_path(Path::new(raw_path), root.or(Some(&context.root)))?;

    let imports = resolver.resolve_file_imports(&path, &context.root, clear_cache)?;
    let count = imports.len();
    let workspace_count = imports.iter().filter(|i| i.kind == "workspace").count();
    let text = format!(
        "Resolved {} import(s) ({} workspace) for {}",
        count,
        workspace_count,
        path.strip_prefix(&context.root).unwrap_or(&path).display()
    );
    let data = json!({
        "path": path.strip_prefix(&context.root).unwrap_or(&path).to_string_lossy().replace('\\', "/"),
        "canonicalPath": path.canonicalize().unwrap_or(path).to_string_lossy(),
        "imports": imports,
    });
    Ok(ToolOutput::complete(
        "pi_nav_resolve_imports",
        text,
        data,
        count,
        count,
    ))
}
