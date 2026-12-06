//! Native op wrappers for `pi_nav_ast_grep` and `pi_nav_ast_shapes`.

use serde_json::Value;

use crate::ast_grep::{run_ast_grep, run_ast_shapes};
use crate::dispatch::OperationContext;
use crate::output::ToolOutput;

pub(crate) fn tool_ast_grep_output(
    args: &Value,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    let data = run_ast_grep(args, context)?;
    let returned = data
        .get("returnedMatches")
        .or_else(|| data.get("totalMatches"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let total = data
        .get("totalMatches")
        .and_then(Value::as_u64)
        .unwrap_or(returned as u64) as usize;
    let text = format!("ast_grep: {returned}/{total} match(es)");
    Ok(ToolOutput::complete(
        "pi_nav_ast_grep",
        text,
        data,
        returned,
        total,
    ))
}

pub(crate) fn tool_ast_shapes_output(
    args: &Value,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    let data = run_ast_shapes(args, context)?;
    let total = data
        .get("totalSites")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let text = format!("ast_shapes: {total} site(s) classified");
    Ok(ToolOutput::complete(
        "pi_nav_ast_shapes",
        text,
        data,
        total,
        total,
    ))
}
