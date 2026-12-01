//! Live Markdown structure and smart-outline rendering via tree-sitter-md.

use std::collections::HashMap;

use serde::Serialize;
use tree_sitter::{Node, Parser, Range};

use crate::lang::outline::{heading_level, heading_text, parse_markdown};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownSection {
    pub selector: String,
    pub title: String,
    pub level: u8,
    pub parent: Option<String>,
    pub children: Vec<String>,
    pub heading_start_byte: usize,
    pub heading_end_byte: usize,
    pub heading_start_line: u32,
    pub heading_end_line: u32,
    pub own_end_byte: usize,
    pub own_end_line: u32,
    pub subtree_end_byte: usize,
    pub subtree_end_line: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownStructure {
    pub total_lines: u32,
    pub code_block_count: u32,
    pub sections: Vec<MarkdownSection>,
}

/// Source-site facts only: a literal destination has not been admitted or resolved.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownLink {
    pub destination: Option<String>,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    pub start_byte: usize,
    pub end_byte: usize,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownLinks {
    pub links: Vec<MarkdownLink>,
    pub completeness: MarkdownLinkCompleteness,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownLinkCompleteness {
    pub complete: bool,
    pub omitted_at_least: usize,
    pub limitations: Vec<&'static str>,
}

const MAX_LINKS: usize = 512;
const MAX_LINK_FACT_BYTES: usize = 96 * 1024;
const MAX_DESTINATION_BYTES: usize = 1024;
const MAX_INLINE_BLOCKS: usize = 4096;

/// Opt-in inline association over the same block grammar as `structure`.
/// Included ranges skip block continuations; parsing each `inline` in isolation
/// prevents code blocks and neighboring block text from becoming apparent links.
#[must_use]
pub fn links(content: &str) -> Option<MarkdownLinks> {
    let block = parse_markdown(content)?;
    let mut inline_nodes = Vec::new();
    let inline_capped = !collect_inline_nodes(block.root_node(), &mut inline_nodes);
    let mut parser = Parser::new();
    parser.set_language(&tree_sitter_md::INLINE_LANGUAGE.into()).ok()?;
    let mut result = MarkdownLinks {
        links: Vec::new(),
        completeness: MarkdownLinkCompleteness { complete: true, omitted_at_least: 0, limitations: Vec::new() },
    };
    if inline_capped {
        result.completeness.complete = false;
        result.completeness.omitted_at_least = 1;
        result.completeness.limitations.push("inline_block_cap");
    }
    let mut used = 0;
    for node in inline_nodes {
        let mut range = node.range();
        let mut ranges = Vec::new();
        let mut cursor = node.walk();
        // The upstream MarkdownParser uses these exact gaps around named
        // block-continuation children, instead of reparsing transformed text.
        if cursor.goto_first_child() {
            while cursor.goto_next_sibling() {
                if !cursor.node().is_named() { continue; }
                let child = cursor.node().range();
                ranges.push(Range { start_byte: range.start_byte, start_point: range.start_point,
                    end_byte: child.start_byte, end_point: child.start_point });
                range.start_byte = child.end_byte;
                range.start_point = child.end_point;
            }
        }
        ranges.push(range);
        if parser.set_included_ranges(&ranges).is_err() {
            result.completeness.complete = false;
            result.completeness.limitations.push("inline_ranges_unavailable");
            break;
        }
        let Some(tree) = parser.parse(content, None) else {
            result.completeness.complete = false;
            result.completeness.limitations.push("inline_parse_unavailable");
            break;
        };
        if tree.root_node().has_error() {
            result.completeness.complete = false;
            if !result.completeness.limitations.contains(&"malformed_inline_syntax") {
                result.completeness.limitations.push("malformed_inline_syntax");
            }
        }
        if !collect_link_facts(tree.root_node(), content, &mut result, &mut used) { break; }
    }
    Some(result)
}

fn collect_inline_nodes<'a>(node: Node<'a>, out: &mut Vec<Node<'a>>) -> bool {
    if matches!(node.kind(), "fenced_code_block" | "indented_code_block") { return true; }
    if matches!(node.kind(), "inline" | "pipe_table_cell") {
        if out.len() == MAX_INLINE_BLOCKS { return false; }
        out.push(node);
        return true;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if !collect_inline_nodes(child, out) { return false; }
    }
    true
}

fn collect_link_facts(node: Node, content: &str, output: &mut MarkdownLinks, used: &mut usize) -> bool {
    match node.kind() {
        "inline_link" | "full_reference_link" | "collapsed_reference_link" | "shortcut_link" => {
            if output.links.len() == MAX_LINKS {
                output.completeness.complete = false;
                output.completeness.omitted_at_least = 1;
                output.completeness.limitations.push("link_count_cap");
                return false;
            }
            let mut destination = None;
            let mut reason = if node.has_error() { Some("malformed_link") }
                else if node.kind() == "inline_link" { None }
                else { Some("reference_definition_not_resolved") };
            if reason.is_none() {
                let mut cursor = node.walk();
                let target = node.named_children(&mut cursor).find(|child| child.kind() == "link_destination");
                if let Some(target) = target {
                    if let Some(raw) = content.get(target.byte_range()) {
                        let literal = raw.strip_prefix('<').and_then(|value| value.strip_suffix('>')).unwrap_or(raw);
                        if target.has_error() { reason = Some("malformed_link"); }
                        else if literal.contains(['\\', '&']) { reason = Some("escaped_or_entity_destination"); }
                        else if literal.len() > MAX_DESTINATION_BYTES { reason = Some("destination_too_long"); }
                        else { destination = Some(literal.to_owned()); }
                    } else { reason = Some("invalid_destination_span"); }
                } else { reason = Some("missing_destination"); }
            }
            let fact = MarkdownLink { destination, status: if reason.is_some() { "unresolved" } else { "literal" },
                reason, start_byte: node.start_byte(), end_byte: node.end_byte(),
                start_line: node.start_position().row as u32 + 1, end_line: inclusive_end_line(node) };
            let size = serde_json::to_vec(&fact).map_or(MAX_LINK_FACT_BYTES + 1, |bytes| bytes.len());
            if *used + size > MAX_LINK_FACT_BYTES {
                output.completeness.complete = false;
                output.completeness.omitted_at_least = 1;
                output.completeness.limitations.push("link_fact_byte_cap");
                return false;
            }
            *used += size;
            if reason.is_some() && !output.completeness.limitations.contains(&"unresolved_links") {
                output.completeness.complete = false;
                output.completeness.limitations.push("unresolved_links");
            }
            output.links.push(fact);
            // An outer link owns its source site; never mistake links nested in
            // its text for independent top-level relationships.
            return true;
        }
        "code_span" | "image" => return true,
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if !collect_link_facts(child, content, output, used) { return false; }
    }
    true
}

#[derive(Clone, Debug)]
struct Heading {
    title: String,
    level: u8,
    start_byte: usize,
    end_byte: usize,
    start_line: u32,
    end_line: u32,
}

#[must_use]
pub fn structure(content: &str) -> Option<MarkdownStructure> {
    let tree = parse_markdown(content)?;
    let lines: Vec<&str> = content.lines().collect();
    let mut headings = Vec::new();
    let mut code_block_count = 0;
    collect_headings(
        tree.root_node(),
        &lines,
        &mut headings,
        &mut code_block_count,
    );
    headings.sort_by_key(|heading| heading.start_byte);
    headings.dedup_by_key(|heading| heading.start_byte);

    let total_lines = lines.len() as u32;
    let mut sections: Vec<MarkdownSection> = Vec::with_capacity(headings.len());
    let mut parents = Vec::with_capacity(headings.len());
    let mut stack: Vec<usize> = Vec::new();
    let mut used_slugs = HashMap::new();

    for (index, heading) in headings.iter().enumerate() {
        while stack
            .last()
            .is_some_and(|parent| headings[*parent].level >= heading.level)
        {
            stack.pop();
        }
        let parent_index = stack.last().copied();
        let parent_slug = parent_index.map_or("", |parent| {
            sections[parent].selector.split('#').next().unwrap_or("")
        });
        let leaf = slugify(&heading.title);
        let desired = if parent_slug.is_empty() {
            leaf
        } else {
            format!("{parent_slug}/{leaf}")
        };
        let slug_path = unique_slug(desired, &mut used_slugs);
        let selector = format!("{slug_path}#{}", heading.level);

        let own_end_index = index + 1;
        let own_end_byte = headings
            .get(own_end_index)
            .map_or(content.len(), |next| next.start_byte);
        let own_end_line = headings
            .get(own_end_index)
            .map_or(total_lines, |next| next.start_line.saturating_sub(1));
        let subtree_end = headings[index + 1..]
            .iter()
            .find(|next| next.level <= heading.level);
        let subtree_end_byte = subtree_end.map_or(content.len(), |next| next.start_byte);
        let subtree_end_line =
            subtree_end.map_or(total_lines, |next| next.start_line.saturating_sub(1));

        sections.push(MarkdownSection {
            selector,
            title: heading.title.clone(),
            level: heading.level,
            parent: None,
            children: Vec::new(),
            heading_start_byte: heading.start_byte,
            heading_end_byte: heading.end_byte,
            heading_start_line: heading.start_line,
            heading_end_line: heading.end_line,
            own_end_byte,
            own_end_line,
            subtree_end_byte,
            subtree_end_line,
        });
        parents.push(parent_index);
        stack.push(index);
    }

    for (index, parent_index) in parents.into_iter().enumerate() {
        if let Some(parent_index) = parent_index {
            let parent_selector = sections[parent_index].selector.clone();
            let child_selector = sections[index].selector.clone();
            sections[index].parent = Some(parent_selector);
            sections[parent_index].children.push(child_selector);
        }
    }

    Some(MarkdownStructure {
        total_lines,
        code_block_count,
        sections,
    })
}

#[must_use]
pub fn owner_at_byte(
    structure: &MarkdownStructure,
    byte_offset: usize,
) -> Option<&MarkdownSection> {
    structure
        .sections
        .iter()
        .filter(|section| {
            section.heading_start_byte <= byte_offset && byte_offset < section.subtree_end_byte
        })
        .max_by_key(|section| (section.level, section.heading_start_byte))
}

#[must_use]
pub fn section_by_selector<'a>(
    structure: &'a MarkdownStructure,
    selector: &str,
) -> Option<&'a MarkdownSection> {
    structure
        .sections
        .iter()
        .find(|section| section.selector == selector)
}

#[must_use]
pub fn outline(buf: &[u8], max_lines: usize) -> String {
    let Ok(content) = std::str::from_utf8(buf) else {
        return String::new();
    };
    let Some(structure) = structure(content) else {
        return String::new();
    };
    let mut entries = structure
        .sections
        .iter()
        .take(max_lines)
        .map(|section| {
            let indent = "  ".repeat(usize::from(section.level.saturating_sub(1)));
            let hashes = "#".repeat(usize::from(section.level));
            let title = if section.title.len() > 80 {
                format!("{}...", crate::types::truncate_str(&section.title, 77))
            } else {
                section.title.clone()
            };
            format!(
                "[{}..{}] {indent}{hashes} {title}",
                section.heading_start_line, section.subtree_end_line
            )
        })
        .collect::<Vec<_>>();
    if structure.code_block_count > 0 && entries.len() < max_lines {
        entries.push(format!("\n({} code blocks)", structure.code_block_count));
    }
    entries.join("\n")
}

fn collect_headings(
    node: tree_sitter::Node,
    lines: &[&str],
    headings: &mut Vec<Heading>,
    code_block_count: &mut u32,
) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "atx_heading" | "setext_heading" => {
                if let Some(level) = heading_level(child) {
                    let mut title = heading_text(child, lines);
                    if title.is_empty() && child.kind() == "setext_heading" {
                        let start = child.start_position().row;
                        let end = child.end_position().row.min(lines.len().saturating_sub(1));
                        title = lines[start..=end]
                            .iter()
                            .map(|line| line.trim())
                            .take_while(|line| {
                                !line.chars().all(|character| matches!(character, '=' | '-'))
                            })
                            .filter(|line| !line.is_empty())
                            .collect::<Vec<_>>()
                            .join(" ");
                    }
                    headings.push(Heading {
                        title,
                        level,
                        start_byte: child.start_byte(),
                        end_byte: child.end_byte(),
                        start_line: child.start_position().row as u32 + 1,
                        end_line: inclusive_end_line(child),
                    });
                }
            }
            "fenced_code_block" => *code_block_count += 1,
            _ => collect_headings(child, lines, headings, code_block_count),
        }
    }
}

fn inclusive_end_line(node: tree_sitter::Node) -> u32 {
    let end = node.end_position();
    if end.column == 0 {
        end.row as u32
    } else {
        end.row as u32 + 1
    }
}

fn slugify(title: &str) -> String {
    let mut slug = String::new();
    let mut separator = false;
    for character in title.trim().to_lowercase().chars() {
        if character.is_alphanumeric() {
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            separator = false;
            slug.push(character);
        } else if character.is_whitespace() || matches!(character, '_' | '-') {
            separator = true;
        }
    }
    if slug.is_empty() {
        "section".to_string()
    } else {
        slug
    }
}

fn unique_slug(desired: String, used: &mut HashMap<String, u32>) -> String {
    let Some(current) = used.get(&desired).copied() else {
        used.insert(desired.clone(), 1);
        return desired;
    };
    let mut count = current + 1;
    used.insert(desired.clone(), count);
    loop {
        let candidate = format!("{desired}-{count}");
        if !used.contains_key(&candidate) {
            used.insert(candidate.clone(), 1);
            return candidate;
        }
        count += 1;
        used.insert(desired.clone(), count);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_nested_ranges_and_ownership() {
        let input = "# A\ntext\n## B\nchild\n## C\nmore\n# D\nlast\n";
        let structure = structure(input).unwrap();
        assert_eq!(structure.sections.len(), 4);
        assert_eq!(structure.sections[0].selector, "a#1");
        assert_eq!(structure.sections[0].subtree_end_line, 6);
        assert_eq!(structure.sections[1].parent.as_deref(), Some("a#1"));
        assert_eq!(structure.sections[0].children, ["a/b#2", "a/c#2"]);
        let owner = owner_at_byte(&structure, input.find("child").unwrap()).unwrap();
        assert_eq!(owner.selector, "a/b#2");
        assert_eq!(
            outline(input.as_bytes(), 100).lines().next(),
            Some("[1..6] # A")
        );
    }

    #[test]
    fn includes_setext_and_ignores_fenced_fake_headings() {
        let input = "Top\n===\n\n```python\n# fake\n```\n\nReal child\n----------\nbody\n";
        let structure = structure(input).unwrap();
        assert_eq!(structure.code_block_count, 1);
        assert_eq!(structure.sections.len(), 2);
        assert_eq!(structure.sections[0].selector, "top#1");
        assert_eq!(structure.sections[1].selector, "top/real-child#2");
    }

    #[test]
    fn disambiguates_duplicate_hierarchical_slugs() {
        let structure = structure("# Root\n## Example\na\n## Example\nb\n").unwrap();
        assert_eq!(structure.sections[1].selector, "root/example#2");
        assert_eq!(structure.sections[2].selector, "root/example-2#2");
        assert!(section_by_selector(&structure, "root/example-2#2").is_some());
    }

    #[test]
    fn handles_unicode_and_crlf_byte_positions() {
        let input = "# Résumé\r\nαβγ\r\n## Niño\r\nanswer\r\n";
        let structure = structure(input).unwrap();
        let offset = input.find("answer").unwrap();
        let owner = owner_at_byte(&structure, offset).unwrap();
        assert_eq!(owner.selector, "résumé/niño#2");
        assert_eq!(owner.heading_start_line, 3);
    }

    #[test]
    fn empty_file_has_no_sections() {
        let structure = structure("").unwrap();
        assert!(structure.sections.is_empty());
        assert_eq!(structure.total_lines, 0);
        assert_eq!(outline(b"", 100), "");
    }
    #[test]
    fn projects_real_document_relative_link_and_code_exclusions() {
        let content = include_str!("../../../../../docs/management.md");
        let facts = links(content).unwrap();
        let site = content.find("[`src/core/markdown-frontmatter.ts`](../src/core/markdown-frontmatter.ts)").unwrap();
        let found = facts.links.iter().find(|fact| fact.start_byte == site).unwrap();
        assert_eq!(found.destination.as_deref(), Some("../src/core/markdown-frontmatter.ts"));
        assert_eq!(found.start_line, 47);
        assert_eq!(found.end_line, 47);
        assert_eq!(found.status, "literal");
        let sample = "[real](../a.md) ` [fake](bad.md) `\n```md\n[fake](fenced.md)\n```\n    [fake](indented.md)\n";
        let found = links(sample).unwrap();
        assert_eq!(found.links.len(), 1);
        assert_eq!(found.links[0].destination.as_deref(), Some("../a.md"));
    }

    #[test]
    fn keeps_utf8_crlf_positions_and_unresolved_facts() {
        let content = "# Niño\r\nα [sí](<../hello world.md>)\r\n[ref][id] [gone][] [escape](../a\\.md) [entity](a&amp;b.md)\r\n\r\n[id]: ../target.md\r\n";
        let facts = links(content).unwrap();
        assert_eq!(facts.links.len(), 5);
        assert_eq!(facts.links[1].reason, Some("reference_definition_not_resolved"));
        assert_eq!(facts.links[2].reason, Some("reference_definition_not_resolved"));
        assert_eq!(facts.links[3].reason, Some("escaped_or_entity_destination"));
        assert_eq!(facts.links[4].reason, Some("escaped_or_entity_destination"));
        let first = &facts.links[0];
        assert_eq!(first.destination.as_deref(), Some("../hello world.md"));
        assert_eq!(first.start_byte, content.find("[sí]").unwrap());
        assert_eq!(first.end_byte, content.find("\r\n[ref]").unwrap());
        assert_eq!((first.start_line, first.end_line), (2, 2));
        for fact in facts.links.iter().skip(1) {
            assert_eq!(fact.status, "unresolved");
            assert!(fact.destination.is_none());
            assert!(content.is_char_boundary(fact.start_byte));
            assert!(content.is_char_boundary(fact.end_byte));
        }
        assert!(!facts.completeness.complete);
        assert!(facts.completeness.limitations.contains(&"unresolved_links"));
    }

    #[test]
    fn refuses_oversize_destination_and_marks_unvisited_inline_blocks() {
        let long = format!("[a]({})", "x".repeat(MAX_DESTINATION_BYTES + 1));
        let facts = links(&long).unwrap();
        assert_eq!(facts.links.len(), 1);
        assert_eq!(facts.links[0].reason, Some("destination_too_long"));
        assert!(facts.links[0].destination.is_none());
        assert!(!facts.completeness.complete);
        let paragraphs = format!("{}[last](x.md)", "plain\n\n".repeat(MAX_INLINE_BLOCKS));
        let facts = links(&paragraphs).unwrap();
        assert!(facts.links.is_empty());
        assert_eq!(facts.completeness.omitted_at_least, 1);
        assert!(facts.completeness.limitations.contains(&"inline_block_cap"));
    }

    #[test]
    fn reports_both_fact_count_and_byte_caps_without_false_completeness() {
        let many = "[a](x.md) ".repeat(520);
        let facts = links(&many).unwrap();
        assert_eq!(facts.links.len(), MAX_LINKS);
        assert_eq!(facts.completeness.omitted_at_least, 1);
        assert!(facts.completeness.limitations.contains(&"link_count_cap"));
        let large = format!("[a]({}) ", "x".repeat(900)).repeat(140);
        let facts = links(&large).unwrap();
        assert!(facts.links.len() < 140);
        assert_eq!(facts.completeness.omitted_at_least, 1);
        assert!(facts.completeness.limitations.contains(&"link_fact_byte_cap"));
    }
}
