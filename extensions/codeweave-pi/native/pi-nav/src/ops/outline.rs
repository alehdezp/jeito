use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{Instant, SystemTime};

use serde::Serialize;
use serde_json::{json, Value};

use crate::cache::OutlineCache;
use crate::dispatch::OperationContext;
use crate::lang::treesitter::{
    declarator_name, extract_elixir_definition_name, is_elixir_definition,
};
use crate::output::ToolOutput;
use crate::types::{FileType, Lang};

const MAX_OUTLINE_SOURCE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SYNTAX_DIAGNOSTICS: usize = 10;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotBlock {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) kind: &'static str,
    pub(crate) label: String,
    pub(crate) parser: &'static str,
    pub(crate) grammar: &'static str,
    pub(crate) grammar_version: &'static str,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyntaxDiagnostic {
    pub(crate) line: usize,
    pub(crate) column: usize,
    pub(crate) end_line: usize,
    pub(crate) end_column: usize,
    pub(crate) kind: &'static str,
    pub(crate) node_type: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutlineMode {
    Blocks,
    Syntax,
    Both,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutlineGrammar {
    Code(Lang),
    Markdown,
}

fn grammar_for_path(path: &Path) -> Option<(OutlineGrammar, &'static str)> {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("jsx"))
    {
        return Some((OutlineGrammar::Code(Lang::Tsx), "tsx"));
    }
    match crate::lang::detect_file_type(path) {
        FileType::Code(lang) => {
            crate::lang::outline::outline_language(lang)?;
            let name = match lang {
                Lang::TypeScript => "typescript",
                Lang::Tsx => "tsx",
                Lang::JavaScript => "javascript",
                Lang::Python => "python",
                Lang::Go => "go",
                Lang::Rust => "rust",
                Lang::Java => "java",
                Lang::Kotlin => "kotlin",
                Lang::C => "c",
                Lang::Cpp => "cpp",
                Lang::Ruby => "ruby",
                Lang::Php => "php",
                Lang::Scala => "scala",
                Lang::CSharp => "csharp",
                Lang::Swift => "swift",
                Lang::Elixir => "elixir",
                Lang::Bash => "bash",
                Lang::Dockerfile | Lang::Make => return None,
            };
            Some((OutlineGrammar::Code(lang), name))
        }
        FileType::Markdown => {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            match ext.as_deref() {
                Some("md" | "mdx" | "markdown") => Some((OutlineGrammar::Markdown, "markdown")),
                _ => None,
            }
        }
        _ => None,
    }
}

fn block_kind_for_node(
    grammar: OutlineGrammar,
    node: tree_sitter::Node,
    lines: &[&str],
) -> Option<&'static str> {
    let kind = node.kind();
    match grammar {
        OutlineGrammar::Markdown => {
            if kind == "section" {
                let mut cursor = node.walk();
                let has_heading = node
                    .children(&mut cursor)
                    .any(|child| matches!(child.kind(), "atx_heading" | "setext_heading"));
                has_heading.then_some("heading")
            } else {
                None
            }
        }
        OutlineGrammar::Code(lang) => match lang {
            Lang::TypeScript | Lang::Tsx => match kind {
                "function_declaration" | "method_definition" => Some("function"),
                "class_declaration" | "abstract_class_declaration" | "enum_declaration" => Some("class"),
                "interface_declaration" => Some("interface"),
                "type_alias_declaration" => Some("type"),
                _ => None,
            },
            Lang::JavaScript => match kind {
                "function_declaration" | "method_definition" => Some("function"),
                "class_declaration" => Some("class"),
                _ => None,
            },
            Lang::Python => match kind {
                "function_definition" => Some("function"),
                "class_definition" => Some("class"),
                _ => None,
            },
            Lang::Go => match kind {
                "function_declaration" | "method_declaration" => Some("function"),
                "type_declaration" => Some("class"),
                _ => None,
            },
            Lang::Rust => match kind {
                "function_item" => Some("function"),
                "impl_item" | "trait_item" | "struct_item" | "enum_item" => Some("class"),
                _ => None,
            },
            Lang::Java => match kind {
                "method_declaration" | "constructor_declaration" => Some("function"),
                "class_declaration" | "interface_declaration" | "enum_declaration" => Some("class"),
                _ => None,
            },
            Lang::Kotlin => match kind {
                "function_declaration" => Some("function"),
                "class_declaration" | "object_declaration" => Some("class"),
                _ => None,
            },
            Lang::C | Lang::Cpp => match kind {
                "function_definition" => Some("function"),
                "struct_specifier" | "class_specifier" | "enum_specifier"
                | "namespace_definition" => Some("class"),
                _ => None,
            },
            Lang::Ruby => match kind {
                "method" | "singleton_method" => Some("function"),
                "class" | "module" => Some("class"),
                _ => None,
            },
            Lang::Php => match kind {
                "function_definition" | "method_declaration" => Some("function"),
                "class_declaration" | "interface_declaration" | "trait_declaration"
                | "enum_declaration" => Some("class"),
                _ => None,
            },
            Lang::Scala => match kind {
                "function_definition" => Some("function"),
                "class_definition" | "object_definition" | "trait_definition"
                | "enum_definition" => Some("class"),
                _ => None,
            },
            Lang::CSharp => match kind {
                "method_declaration" | "constructor_declaration" => Some("function"),
                "class_declaration" | "interface_declaration" | "struct_declaration"
                | "enum_declaration" | "record_declaration" => Some("class"),
                _ => None,
            },
            Lang::Swift => match kind {
                "function_declaration" | "init_declaration" => Some("function"),
                "class_declaration" | "protocol_declaration" => Some("class"),
                _ => None,
            },
            Lang::Elixir => {
                if kind == "call" && is_elixir_definition(node, lines) {
                    let row = node.start_position().row;
                    let trimmed = lines.get(row).copied().unwrap_or_default().trim_start();
                    if trimmed.starts_with("defmodule")
                        || trimmed.starts_with("defprotocol")
                        || trimmed.starts_with("defimpl")
                    {
                        Some("class")
                    } else {
                        Some("function")
                    }
                } else {
                    None
                }
            }
            Lang::Bash => match kind {
                "function_definition" => Some("function"),
                _ => None,
            },
            Lang::Dockerfile | Lang::Make => None,
        },
    }
}

fn label_for_node(
    grammar: OutlineGrammar,
    node: tree_sitter::Node,
    kind: &'static str,
    source: &str,
    lines: &[&str],
) -> String {
    let start_row = node.start_position().row;
    if kind == "heading" {
        return lines
            .get(start_row)
            .copied()
            .unwrap_or("heading")
            .trim()
            .to_string();
    }
    if let OutlineGrammar::Code(Lang::Elixir) = grammar {
        if let Some(name) = extract_elixir_definition_name(node, lines) {
            if !name.is_empty() {
                return format!("{kind} {name}");
            }
        }
    }
    if let OutlineGrammar::Code(Lang::Rust) = grammar {
        if node.kind() == "impl_item" {
            if let Some(label) = crate::lang::treesitter::extract_impl_label(node, lines) {
                return format!("impl {label}");
            }
        }
        if node.kind() == "function_item" {
            if let Some(name_node) = node.child_by_field_name("name") {
                if let Ok(text) = name_node.utf8_text(source.as_bytes()) {
                    let fn_name = text.trim();
                    if !fn_name.is_empty() {
                        let mut cur = node.parent();
                        while let Some(p) = cur {
                            if p.kind() == "impl_item" {
                                if let Some(base) = crate::lang::treesitter::extract_impl_base_type(p, lines) {
                                    return format!("{kind} {base}::{fn_name}");
                                }
                                break;
                            }
                            cur = p.parent();
                        }
                        return format!("{kind} {fn_name}");
                    }
                }
            }
        }
    }
    if let Some(name_node) = node.child_by_field_name("name") {
        if let Ok(text) = name_node.utf8_text(source.as_bytes()) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return format!("{kind} {trimmed}");
            }
        }
    }
    if matches!(grammar, OutlineGrammar::Code(Lang::C | Lang::Cpp)) {
        if let Some(decl) = node.child_by_field_name("declarator") {
            if let Some(name) = declarator_name(decl, lines) {
                if !name.is_empty() {
                    return format!("{kind} {name}");
                }
            }
        }
    }
    // Kotlin `class_declaration` / `function_declaration` may expose a `simple_identifier` or `type_identifier` child without a `name` field.
    if let OutlineGrammar::Code(Lang::Kotlin) = grammar {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if matches!(child.kind(), "simple_identifier" | "type_identifier" | "identifier") {
                if let Ok(text) = child.utf8_text(source.as_bytes()) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        return format!("{kind} {trimmed}");
                    }
                }
            }
        }
    }
    let fallback = lines.get(start_row).copied().unwrap_or(kind).trim();
    fallback.chars().take(160).collect()
}

fn extract_blocks(
    root: tree_sitter::Node,
    grammar: OutlineGrammar,
    grammar_name: &'static str,
    source: &str,
) -> Vec<SnapshotBlock> {
    let lines: Vec<&str> = source.split('\n').collect();
    let mut blocks = Vec::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if let Some(kind) = block_kind_for_node(grammar, node, &lines) {
            let start_pos = node.start_position();
            let end_pos = node.end_position();
            let start = start_pos.row + 1;
            let raw_end = if end_pos.column == 0 && end_pos.row > start_pos.row {
                end_pos.row
            } else {
                end_pos.row + 1
            };
            let end = raw_end.max(start);
            if end > start {
                let label = label_for_node(grammar, node, kind, source, &lines);
                blocks.push(SnapshotBlock {
                    start,
                    end,
                    kind,
                    label,
                    parser: "pi-nav-native",
                    grammar: grammar_name,
                    grammar_version: "native",
                });
            }
        }
        let mut cursor = node.walk();
        let children: Vec<_> = node.named_children(&mut cursor).collect();
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    let mut seen = HashSet::new();
    blocks.retain(|block| {
        seen.insert((
            block.start,
            block.end,
            block.kind,
            block.label.clone(),
        ))
    });
    blocks.sort_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then_with(|| b.end.cmp(&a.end))
            .then_with(|| a.label.cmp(&b.label))
    });
    blocks
}

fn extract_syntax_diagnostics(root: tree_sitter::Node) -> Vec<SyntaxDiagnostic> {
    let mut diagnostics = Vec::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if diagnostics.len() >= MAX_SYNTAX_DIAGNOSTICS {
            break;
        }
        if node.kind() == "ERROR" || node.is_missing() {
            let start = node.start_position();
            let end = node.end_position();
            diagnostics.push(SyntaxDiagnostic {
                line: start.row + 1,
                column: start.column + 1,
                end_line: end.row + 1,
                end_column: end.column + 1,
                kind: if node.is_missing() { "MISSING" } else { "ERROR" },
                node_type: node.kind().to_string(),
            });
        }
        let child_count = node.child_count();
        for index in (0..child_count).rev() {
            if let Some(child) = node.child(index as u32) {
                stack.push(child);
            }
        }
    }
    diagnostics
}

pub(crate) fn tool_outline_output(
    args: &Value,
    cache: &OutlineCache,
    context: &OperationContext,
) -> Result<ToolOutput, String> {
    context.check().map_err(|error| error.to_string())?;
    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or("missing required parameter: path")?;
    if raw_path.is_empty() {
        return Err("path must not be empty".into());
    }
    let mode = match args.get("mode").and_then(Value::as_str).unwrap_or("blocks") {
        "blocks" => OutlineMode::Blocks,
        "syntax" => OutlineMode::Syntax,
        "both" => OutlineMode::Both,
        other => {
            return Err(format!(
                "invalid outline mode \"{other}\": must be blocks, syntax, or both"
            ));
        }
    };
    let supplied_source = match args.get("suppliedSource") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            if text.len() > MAX_OUTLINE_SOURCE_BYTES {
                return Err(format!(
                    "suppliedSource exceeds {MAX_OUTLINE_SOURCE_BYTES}-byte limit"
                ));
            }
            Some(text.as_str())
        }
        Some(_) => return Err("suppliedSource must be a string".into()),
    };

    let path = Path::new(raw_path);
    let Some((grammar, grammar_name)) = grammar_for_path(path) else {
        let data = json!({
            "supported": false,
            "language": Value::Null,
            "blocks": [],
            "diagnostics": [],
            "cache": "miss",
            "parseMs": 0.0,
        });
        return Ok(ToolOutput::complete("pi_nav_outline", String::new(), data, 0, 0));
    };

    let started = Instant::now();
    let (tree, content_arc, cache_hit) = match (supplied_source, grammar) {
        (Some(text), OutlineGrammar::Code(lang)) => {
            let (parsed, hit) = cache
                .get_or_parse_supplied(lang, text)
                .ok_or_else(|| format!("failed to parse {grammar_name} source"))?;
            (parsed.tree.clone(), Arc::clone(&parsed.content), hit)
        }
        (Some(text), OutlineGrammar::Markdown) => {
            let (parsed, hit) = cache
                .get_or_parse_markdown_supplied(text)
                .ok_or("failed to parse markdown source")?;
            (parsed.tree.clone(), Arc::clone(&parsed.content), hit)
        }
        (None, OutlineGrammar::Code(lang)) => {
            let resolved = super::resolve_read_path(path, Some(&context.root))?;
            let meta = std::fs::metadata(&resolved)
                .map_err(|error| format!("failed to stat {}: {error}", resolved.display()))?;
            if meta.len() as usize > MAX_OUTLINE_SOURCE_BYTES {
                return Err(format!(
                    "source file exceeds {MAX_OUTLINE_SOURCE_BYTES}-byte limit"
                ));
            }
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let text = std::fs::read_to_string(&resolved)
                .map_err(|error| format!("failed to read {}: {error}", resolved.display()))?;
            if lang == Lang::Tsx
                && resolved
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jsx"))
            {
                let (parsed, hit) = cache
                    .get_or_parse_supplied(Lang::Tsx, &text)
                    .ok_or_else(|| format!("failed to parse {grammar_name} source"))?;
                (parsed.tree.clone(), Arc::clone(&parsed.content), hit)
            } else {
                let content = Arc::new(text);
                let (parsed, hit) = cache
                    .get_or_parse_source_with_hit(&resolved, mtime, content)
                    .ok_or_else(|| format!("failed to parse {grammar_name} source"))?;
                (parsed.tree.clone(), Arc::clone(&parsed.content), hit)
            }
        }
        (None, OutlineGrammar::Markdown) => {
            let resolved = super::resolve_read_path(path, Some(&context.root))?;
            let meta = std::fs::metadata(&resolved)
                .map_err(|error| format!("failed to stat {}: {error}", resolved.display()))?;
            if meta.len() as usize > MAX_OUTLINE_SOURCE_BYTES {
                return Err(format!(
                    "source file exceeds {MAX_OUTLINE_SOURCE_BYTES}-byte limit"
                ));
            }
            let text = std::fs::read_to_string(&resolved)
                .map_err(|error| format!("failed to read {}: {error}", resolved.display()))?;
            let (parsed, hit) = cache
                .get_or_parse_markdown_supplied(&text)
                .ok_or("failed to parse markdown source")?;
            (parsed.tree.clone(), Arc::clone(&parsed.content), hit)
        }
    };

    context.check().map_err(|error| error.to_string())?;
    let root_node = tree.root_node();
    let blocks = if matches!(mode, OutlineMode::Blocks | OutlineMode::Both) {
        extract_blocks(root_node, grammar, grammar_name, content_arc.as_str())
    } else {
        Vec::new()
    };
    let diagnostics = if matches!(mode, OutlineMode::Syntax | OutlineMode::Both) {
        extract_syntax_diagnostics(root_node)
    } else {
        Vec::new()
    };
    let parse_ms = (started.elapsed().as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0;
    let returned = match mode {
        OutlineMode::Blocks => blocks.len(),
        OutlineMode::Syntax => diagnostics.len(),
        OutlineMode::Both => blocks.len() + diagnostics.len(),
    };
    let data = json!({
        "supported": true,
        "language": grammar_name,
        "blocks": blocks,
        "diagnostics": diagnostics,
        "cache": if cache_hit { "hit" } else { "miss" },
        "parseMs": parse_ms,
    });
    Ok(ToolOutput::complete(
        "pi_nav_outline",
        String::new(),
        data,
        returned,
        returned,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{NativeSession, OperationContext, ReadFormat};

    fn ctx(root: &Path) -> OperationContext {
        let session = NativeSession::new(root, false).unwrap();
        OperationContext::for_session(&session, ReadFormat::Plain, true)
    }

    #[test]
    fn outline_supports_all_code_languages_and_markdown() {
        let tmp = tempfile::tempdir().unwrap();
        let context = ctx(tmp.path());
        let cache = OutlineCache::new();
        let cases = [
            ("demo.ts", "export function work() {\n  return 1;\n}\n", "function"),
            ("demo.tsx", "export function View() {\n  return <Panel />;\n}\n", "function"),
            ("demo.js", "class Service {\n  run() { return 1; }\n}\n", "class"),
            ("demo.jsx", "export function View() {\n  return <Panel />;\n}\n", "function"),
            ("demo.py", "def work():\n    return 1\n", "function"),
            ("demo.go", "package demo\nfunc work() int {\n return 1\n}\n", "function"),
            ("demo.rs", "fn work() -> i32 {\n  1\n}\n", "function"),
            ("Demo.java", "class Demo {\n  int work() { return 1; }\n}\n", "class"),
            ("Demo.kt", "class Demo {\n  fun work(): Int = 1\n}\n", "class"),
            ("demo.c", "int work() {\n  return 1;\n}\n", "function"),
            ("demo.cpp", "class Box {\n  int x;\n};\n", "class"),
            ("demo.rb", "def work\n  1\nend\n", "function"),
            ("demo.php", "<?php\nfunction work() {\n  return 1;\n}\n", "function"),
            ("demo.scala", "class Demo {\n  def work(): Int = 1\n}\n", "class"),
            ("Demo.cs", "class Demo {\n  int Work() { return 1; }\n}\n", "class"),
            ("Demo.swift", "func work() -> Int {\n  return 1\n}\n", "function"),
            ("demo.ex", "defmodule Demo do\n  def work do\n    1\n  end\nend\n", "class"),
            ("demo.sh", "work() {\n  echo 1\n}\n", "function"),
            ("guide.md", "# Guide\nbody\n## Child\nchild body\n# Next\nnext body\n", "heading"),
        ];
        for (path, source, expected_kind) in cases {
            let output = tool_outline_output(
                &json!({ "path": path, "mode": "blocks", "suppliedSource": source }),
                &cache,
                &context,
            )
            .unwrap();
            let blocks = output.structured["data"]["blocks"].as_array().unwrap();
            assert!(
                blocks.iter().any(|b| b["kind"] == expected_kind
                    && b["end"].as_u64().unwrap() > b["start"].as_u64().unwrap()
                    && b["parser"] == "pi-nav-native"),
                "{path}: {blocks:?}"
            );
        }
    }

    #[test]
    fn outline_syntax_reports_errors_and_missing_nodes_and_hits_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let context = ctx(tmp.path());
        let cache = OutlineCache::new();
        let broken = "export const value: number = ;\n";
        let first = tool_outline_output(
            &json!({ "path": "sample.ts", "mode": "syntax", "suppliedSource": broken }),
            &cache,
            &context,
        )
        .unwrap();
        assert_eq!(first.structured["data"]["cache"], "miss");
        let diags = first.structured["data"]["diagnostics"].as_array().unwrap();
        assert!(!diags.is_empty(), "expected syntax diagnostics: {first:?}");
        assert!(diags
            .iter()
            .any(|d| d["kind"] == "ERROR" || d["kind"] == "MISSING"));

        let second = tool_outline_output(
            &json!({ "path": "sample.ts", "mode": "syntax", "suppliedSource": broken }),
            &cache,
            &context,
        )
        .unwrap();
        assert_eq!(second.structured["data"]["cache"], "hit");
    }

    #[test]
    fn outline_unsupported_extension_returns_supported_false() {
        let tmp = tempfile::tempdir().unwrap();
        let context = ctx(tmp.path());
        let cache = OutlineCache::new();
        let output = tool_outline_output(
            &json!({ "path": "data.xyz", "mode": "blocks", "suppliedSource": "hello\nworld\n" }),
            &cache,
            &context,
        )
        .unwrap();
        assert_eq!(output.structured["data"]["supported"], false);
    }
}
