use std::path::PathBuf;

use serde_json::{json, Value};

use crate::dispatch::OperationContext;
use crate::index::graph::{graph_status, graph_sync_if_stale, graph_sync_with_limits, query_graph_with_resolver};
use crate::output::ToolOutput;
use crate::read::resolver::ModuleResolver;

pub(crate) fn tool_graph_sync_output(
    args: &Value,
    resolver: &ModuleResolver,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|e| e.to_string())?;
    let status_only = args
        .get("statusOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if status_only {
        let st = graph_status(&context.root)?;
        let text = if st.ready {
            format!(
                "Graph ready: {} files ({} partial), {} nodes, {} edges",
                st.files, st.partial_files, st.nodes, st.edges
            )
        } else {
            "Graph cold (not yet synced)".to_string()
        };
        let data = serde_json::to_value(&st).map_err(|e| e.to_string())?;
        return Ok(ToolOutput::complete(
            "pi_nav_graph_sync",
            text,
            data,
            st.files,
            st.files,
        ));
    }

    let force = args
        .get("force")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let skip_unchanged = args
        .get("skipUnchanged")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let check_dir = args
        .get("dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let max_files = args
        .get("maxFiles")
        .and_then(Value::as_u64)
        .map(|v| v as usize);
    let max_bytes = args
        .get("maxBytes")
        .and_then(Value::as_u64);
    let paths: Option<Vec<PathBuf>> = args.get("paths").and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .map(PathBuf::from)
            .collect()
    });

    let result = if skip_unchanged && !force {
        graph_sync_if_stale(
            &context.root,
            resolver,
            paths.as_deref(),
            check_dir,
            max_files,
            max_bytes,
            Some(context),
        )?
    } else {
        graph_sync_with_limits(
            &context.root,
            resolver,
            paths.as_deref(),
            force,
            max_files,
            max_bytes,
            Some(context),
        )?
    };
    let text = if result.status == "skipped_unsafe_root" {
        format!(
            "Graph sync skipped (unsafe root): {}",
            result.reason.as_deref().unwrap_or("unsafe root")
        )
    } else if result.status == "capped_background_limit" {
        format!(
            "Graph sync capped ({} files): {}",
            result.total_files,
            result.reason.as_deref().unwrap_or("background cap exceeded")
        )
    } else if result.status == "partial_deadline" {
        format!(
            "Graph sync partial ({} existing files preserved): {}",
            result.total_files,
            result.reason.as_deref().unwrap_or("walk/extract hit deadline before completing")
        )
    } else {
        format!(
            "Graph synced: {} files ({} parsed, {} deleted, {} partial), {} nodes, {} edges in {}ms",
            result.total_files,
            result.files_parsed,
            result.files_deleted,
            result.partial_files,
            result.nodes,
            result.edges,
            result.elapsed_ms
        )
    };
    let data = serde_json::to_value(&result).map_err(|e| e.to_string())?;
    Ok(ToolOutput::complete(
        "pi_nav_graph_sync",
        text,
        data,
        result.total_files,
        result.total_files,
    ))
}

pub(crate) fn tool_graph_query_output(
    args: &Value,
    resolver: &ModuleResolver,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|e| e.to_string())?;
    let op = args
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or("refs");
    let data = query_graph_with_resolver(&context.root, Some(resolver), args, Some(context))?;
    let ready = data.get("ready").and_then(Value::as_bool).unwrap_or(false);
    let text = if ready {
        format!("Graph query ({op}) completed.")
    } else {
        format!("Graph query ({op}): graph cold.")
    };
    Ok(ToolOutput::complete(
        "pi_nav_graph_query",
        text,
        if data.is_object() {
            data
        } else {
            json!({ "result": data })
        },
        1,
        1,
    ))
}
