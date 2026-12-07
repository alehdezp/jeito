//! Shared tree-sitter utilities used by symbol search and caller search.

/// Definition node kinds across tree-sitter grammars.
pub(crate) const DEFINITION_KINDS: &[&str] = &[
    // Functions
    "function_declaration",
    "function_definition",
    "function_item",
    "method_definition",
    "method_declaration",
    // Classes, structs & Kotlin objects
    "class_declaration",
    "class_definition",
    "struct_item",
    "object_declaration",
    // Interfaces & types (TS)
    "interface_declaration",
    "trait_declaration",
    "type_alias_declaration",
    "type_item",
    // Swift uses distinct nodes for these declarations already handled by the outline.
    "protocol_declaration",
    "typealias_declaration",
    "init_declaration",
    // Enums
    "enum_item",
    "enum_variant",
    "enum_declaration",
    // Variables, constants & properties (Kotlin, C#, Swift)
    "lexical_declaration",
    "variable_declaration",
    "variable_assignment", // Bash top-level assignments (bash-only today; a future grammar reusing this node kind would inherit definition_weight 60)
    "const_item",
    "const_declaration",
    "static_item",
    "property_declaration",
    // Rust-specific
    "trait_item",
    "impl_item",
    "mod_item",
    "namespace_definition",
    // Python
    "decorated_definition",
    // Go
    "type_declaration",
    // Exports
    "export_statement",
];

/// C/C++ declarator spine kinds. A declared name hides inside nested
/// `declarator` fields (`function_declarator`, `pointer_declarator`, ...),
/// never as a direct `name` field on the definition node.
const C_DECLARATOR_KINDS: &[&str] = &[
    "function_declarator",
    "pointer_declarator",
    "array_declarator",
    "parenthesized_declarator",
    "reference_declarator",
    "init_declarator",
    "abstract_function_declarator",
    "abstract_pointer_declarator",
    "abstract_parenthesized_declarator",
    "abstract_reference_declarator",
    "abstract_array_declarator",
];

/// Name endpoints: node kinds whose own text is the declared name.
const C_DECLARATOR_NAME_KINDS: &[&str] = &[
    "identifier",
    "field_identifier",
    "type_identifier",
    "namespace_identifier",
    "qualified_identifier",
    "template_function",
    "template_method",
    "destructor_name",
    "operator_name",
];

/// Extract the name declared by a C/C++ declarator subtree.
///
/// Descends `declarator` fields (and the unnamed inner declarator of a
/// parenthesized declarator) to the innermost identifier, preserving qualified
/// names (`ns::Class::method`), destructors (`~Foo`) and ordinary operator names.
/// Abstract declarators (prototypes without names, function-pointer types)
/// yield `None`: a callsite or binding must never be invented for them.
/// Parameters are never descended into, so named parameters cannot leak out.
pub(crate) fn declarator_name(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    let mut current = node;
    for _ in 0..32 {
        let kind = current.kind();
        // Abstract declarators describe a type, never a binding. Their size or
        // parameter expressions can contain identifiers that are not names.
        if kind.starts_with("abstract_") {
            return None;
        }
        if C_DECLARATOR_NAME_KINDS.contains(&kind) {
            let text = node_text_simple(current, lines);
            return (!text.is_empty()).then_some(text);
        }
        if C_DECLARATOR_KINDS.contains(&kind) {
            let next = current.child_by_field_name("declarator").or_else(|| {
                if !matches!(kind, "parenthesized_declarator" | "reference_declarator") {
                    return None;
                }
                let mut cursor = current.walk();
                let found = current.children(&mut cursor).find(|child| {
                    child.is_named()
                        && (C_DECLARATOR_NAME_KINDS.contains(&child.kind())
                            || C_DECLARATOR_KINDS.contains(&child.kind()))
                });
                drop(cursor);
                found
            });
            match next {
                Some(next) => current = next,
                None => return None,
            }
            continue;
        }
        return None;
    }
    None
}

/// Extract the name defined by a tree-sitter definition node.
///
/// Walks standard field names (`name`, `identifier`, `declarator`) and handles
/// nested declarators and export statements.
pub(crate) fn extract_definition_name(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    // Try standard field names
    for field in &["name", "identifier", "declarator"] {
        if let Some(child) = node.child_by_field_name(field) {
            let text = node_text_simple(child, lines);
            if !text.is_empty() {
                // C-family spines need structural descent; retain the existing
                // name-field behavior for other languages' declarators.
                if C_DECLARATOR_KINDS.contains(&child.kind()) {
                    return declarator_name(child, lines);
                }
                if child.kind().contains("declarator") {
                    if let Some(id) = child.child_by_field_name("name") {
                        return Some(node_text_simple(id, lines));
                    }
                }
                return Some(text);
            }
        }
    }

    // For export_statement, check the declaration child
    if node.kind() == "export_statement" {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if DEFINITION_KINDS.contains(&child.kind()) {
                return extract_definition_name(child, lines);
            }
        }
    }

    // Go `type_declaration` wraps `type_spec` / `type_alias` carrying the `name` field.
    if node.kind() == "type_declaration" {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if matches!(child.kind(), "type_spec" | "type_alias") {
                if let Some(name_node) = child.child_by_field_name("name") {
                    let text = node_text_simple(name_node, lines);
                    if !text.is_empty() {
                        return Some(text);
                    }
                }
            }
        }
    }

    // JS/TS `lexical_declaration` and C# `variable_declaration` store the
    // identifier inside a `variable_declarator` child (field "declarations" /
    // unnamed children), not as a direct named field on the declaration node.
    // Walk children to find the first `variable_declarator` and pull its `name`.
    if node.kind() == "lexical_declaration" || node.kind() == "variable_declaration" {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if child.kind() == "variable_declarator" {
                if let Some(name_node) = child.child_by_field_name("name") {
                    let text = node_text_simple(name_node, lines);
                    if !text.is_empty() {
                        return Some(text);
                    }
                }
            }
        }
    }

    None
}

/// Get the text of a single-line node from pre-split source lines.
///
/// Returns the text slice for single-line nodes, or the text from the start
/// column to end-of-line for multi-line nodes.
pub(crate) fn node_text_simple(node: tree_sitter::Node, lines: &[&str]) -> String {
    let row = node.start_position().row;
    let col_start = node.start_position().column;
    let end_row = node.end_position().row;
    if row < lines.len() && row == end_row {
        let line = lines[row];
        let start = line.floor_char_boundary(col_start.min(line.len()));
        let end = line.ceil_char_boundary(node.end_position().column.min(line.len())).max(start);
        line[start..end].to_string()
    } else if row < lines.len() {
        let line = lines[row];
        let start = line.floor_char_boundary(col_start.min(line.len()));
        line[start..].to_string()
    } else {
        String::new()
    }
}

/// Extract trait name from Rust `impl Trait for Type` node.
/// Returns None for inherent impls (no trait).
pub(crate) fn extract_impl_trait(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    let trait_node = node.child_by_field_name("trait")?;
    Some(node_text_simple(trait_node, lines))
}

/// Extract implementing type from Rust `impl ... for Type` node.
pub(crate) fn extract_impl_type(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    let type_node = node.child_by_field_name("type")?;
    Some(node_text_simple(type_node, lines))
}

/// Extract the bare implementing type identifier from a Rust `impl_item`
/// (e.g. `impl<'a> crate::Connection<'a>` → `Connection`).
pub(crate) fn extract_impl_base_type(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    let mut ty = node.child_by_field_name("type")?;
    for _ in 0..8 {
        match ty.kind() {
            "generic_type" | "reference_type" => {
                if let Some(inner) = ty.child_by_field_name("type") {
                    ty = inner;
                    continue;
                }
            }
            "scoped_type_identifier" => {
                if let Some(name) = ty.child_by_field_name("name") {
                    ty = name;
                    continue;
                }
            }
            _ => {}
        }
        break;
    }
    let raw = node_text_simple(ty, lines);
    let stripped = raw.split('<').next().unwrap_or(&raw).trim();
    let leaf = stripped.rsplit("::").next().unwrap_or(stripped).trim();
    (!leaf.is_empty()).then(|| leaf.to_string())
}

/// Human-readable label for a Rust `impl_item` (`Connection` or `Display for Connection`).
pub(crate) fn extract_impl_label(node: tree_sitter::Node, lines: &[&str]) -> Option<String> {
    let ty = extract_impl_type(node, lines)?;
    let ty = ty.trim();
    if ty.is_empty() {
        return None;
    }
    if let Some(tr) = extract_impl_trait(node, lines) {
        let tr = tr.trim();
        if !tr.is_empty() {
            return Some(format!("{tr} for {ty}"));
        }
    }
    Some(ty.to_string())
}

/// Extract implemented interface names from TS/Java class declaration.
/// Walks `implements_clause` (TS) and `super_interfaces` (Java) children.
pub(crate) fn extract_implemented_interfaces(
    node: tree_sitter::Node,
    lines: &[&str],
) -> Vec<String> {
    let mut interfaces = Vec::new();
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "implements_clause" || child.kind() == "super_interfaces" {
            let mut inner = child.walk();
            for ident in child.children(&mut inner) {
                if ident.kind().contains("identifier") {
                    let text = node_text_simple(ident, lines);
                    if !text.is_empty() {
                        interfaces.push(text);
                    }
                }
            }
        }
    }
    interfaces
}

// ---------------------------------------------------------------------------
// Elixir-specific definition helpers
// ---------------------------------------------------------------------------

/// Elixir call-node target identifiers that define named symbols.
/// This is the complete set used for definition detection in symbol search/index.
/// See also `ELIXIR_DEF_KEYWORDS` in `outline.rs` which is the subset of
/// function-like keywords (excludes container keywords like `defmodule`,
/// `defprotocol`, `defimpl`, `defstruct`, `defexception` that have their own
/// outline handling).
const ELIXIR_DEFINITION_TARGETS: &[&str] = &[
    "defmodule",
    "def",
    "defp",
    "defmacro",
    "defmacrop",
    "defguard",
    "defguardp",
    "defdelegate",
    "defstruct",
    "defexception",
    "defprotocol",
    "defimpl",
];

/// Find the `arguments` child of an Elixir `call` node.
/// In tree-sitter-elixir, `arguments` is a node kind, not a named field,
/// so `child_by_field_name("arguments")` doesn't work.
pub(crate) fn elixir_arguments(node: tree_sitter::Node) -> Option<tree_sitter::Node> {
    let mut cursor = node.walk();
    // Node is Copy (arena index) — the returned node survives cursor drop.
    let result = node.children(&mut cursor).find(|c| c.kind() == "arguments");
    result
}

/// Check if a tree-sitter node is an Elixir definition.
/// In Elixir all definitions are `call` nodes whose `target` identifier
/// is one of `defmodule`, `def`, `defp`, etc.
pub(crate) fn is_elixir_definition(node: tree_sitter::Node, lines: &[&str]) -> bool {
    if node.kind() != "call" {
        return false;
    }
    let Some(target) = node.child_by_field_name("target") else {
        return false;
    };
    let kw = node_text_simple(target, lines);
    ELIXIR_DEFINITION_TARGETS.contains(&kw.as_str())
}

/// Extract the defined name from an Elixir definition `call` node.
///
/// - `defmodule Foo.Bar do...end` → `"Foo.Bar"`
/// - `def greet(name) do...end`  → `"greet"`
/// - `defstruct [:a, :b]`       → `"defstruct"`
pub(crate) fn extract_elixir_definition_name(
    node: tree_sitter::Node,
    lines: &[&str],
) -> Option<String> {
    let target = node.child_by_field_name("target")?;
    let kw = node_text_simple(target, lines);
    let args = elixir_arguments(node)?;

    match kw.as_str() {
        "defmodule" | "defprotocol" | "defimpl" => {
            // First named child of arguments is the module/protocol alias.
            // For `defimpl Printable, for: User`, this returns "Printable" (the
            // protocol name), not "User" (the implementing type). Searching for
            // the protocol name will find both the protocol and all its impls.
            let mut cursor = args.walk();
            for child in args.children(&mut cursor) {
                if child.is_named() {
                    return Some(node_text_simple(child, lines));
                }
            }
            None
        }
        "def" | "defp" | "defmacro" | "defmacrop" | "defguard" | "defguardp" | "defdelegate" => {
            // First named child is:
            //   `call`              — normal: `def greet(name)`
            //   `identifier`        — no-arg: `def bar, do: :ok`
            //   `binary_operator`   — guard:  `def foo(x) when x > 0`
            let mut cursor = args.walk();
            for child in args.children(&mut cursor) {
                if !child.is_named() {
                    continue;
                }
                return elixir_extract_func_head_name(child, lines);
            }
            None
        }
        // In Elixir, a struct IS its enclosing module (`%MyModule{}`), and only
        // one struct per module is allowed. There's no standalone struct name to
        // extract, so we index the keyword itself. Search for the struct by its
        // module name instead.
        "defstruct" | "defexception" => Some(kw.clone()),
        _ => None,
    }
}

/// Extract function name from the first argument of a `def`/`defp`/`defmacro` call.
///
/// The first argument can be:
/// - `call` node: `def greet(name)` → target is `greet`
/// - `identifier` node: `def bar, do: :ok` → text is `bar`
/// - `binary_operator` with `when`: `def foo(x) when x > 0` → unwrap left, then recurse
pub(crate) fn elixir_extract_func_head_name(
    node: tree_sitter::Node,
    lines: &[&str],
) -> Option<String> {
    match node.kind() {
        "call" => node
            .child_by_field_name("target")
            .map(|t| node_text_simple(t, lines)),
        "identifier" => Some(node_text_simple(node, lines)),
        "binary_operator" => {
            // Guard clause: `foo(x) when x > 0` → left is the function head
            let left = node.child_by_field_name("left")?;
            elixir_extract_func_head_name(left, lines)
        }
        _ => None,
    }
}

/// Semantic weight for Elixir definition keywords.
pub(crate) fn elixir_definition_weight(node: tree_sitter::Node, lines: &[&str]) -> u16 {
    let Some(target) = node.child_by_field_name("target") else {
        return 50;
    };
    let kw = node_text_simple(target, lines);
    match kw.as_str() {
        "defmodule" | "defprotocol" | "def" | "defp" | "defmacro" | "defmacrop" | "defguard"
        | "defguardp" | "defdelegate" => 100,
        "defimpl" => 90,
        "defstruct" | "defexception" => 80,
        _ => 50,
    }
}

/// Semantic weight for definition kinds. Primary declarations rank highest.
pub(crate) fn definition_weight(kind: &str) -> u16 {
    match kind {
        "function_declaration"
        | "function_definition"
        | "function_item"
        | "method_definition"
        | "method_declaration"
        | "class_declaration"
        | "class_definition"
        | "struct_item"
        | "interface_declaration"
        | "trait_declaration"
        | "trait_item"
        | "protocol_declaration"
        | "enum_item"
        | "enum_declaration"
        | "type_item"
        | "type_declaration"
        | "typealias_declaration"
        | "init_declaration"
        | "decorated_definition" => 100,
        "impl_item" | "object_declaration" => 90,
        "const_item" | "const_declaration" | "static_item" | "enum_variant" => 80,
        "mod_item" | "namespace_definition" | "property_declaration" => 70,
        "lexical_declaration" | "variable_declaration" => 40,
        "variable_assignment" => 60,
        "export_statement" => 30,
        _ => 50,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::outline::outline_language;
    use crate::types::Lang;

    #[test]
    fn definition_weight_covers_every_tier() {
        // 100 — primary declarations, one per source language shape
        // (Rust function_item/enum_item, TS class_declaration/interface_declaration, Python decorated_definition).
        assert_eq!(definition_weight("function_item"), 100);
        assert_eq!(definition_weight("class_declaration"), 100);
        assert_eq!(definition_weight("interface_declaration"), 100);
        assert_eq!(definition_weight("enum_item"), 100);
        assert_eq!(definition_weight("decorated_definition"), 100);
        // 90 — impls / object-like declarations (Rust impl_item, Kotlin object_declaration).
        assert_eq!(definition_weight("impl_item"), 90);
        assert_eq!(definition_weight("object_declaration"), 90);
        // 80 — const/static.
        assert_eq!(definition_weight("const_item"), 80);
        assert_eq!(definition_weight("static_item"), 80);
        // 70 — module/namespace/property.
        assert_eq!(definition_weight("mod_item"), 70);
        assert_eq!(definition_weight("property_declaration"), 70);
        // 60 — Bash top-level assignment (special-cased above the 40 tier).
        assert_eq!(definition_weight("variable_assignment"), 60);
        // 40 — plain variable declarations (JS/TS lexical_declaration, C#/Kotlin variable_declaration).
        assert_eq!(definition_weight("lexical_declaration"), 40);
        assert_eq!(definition_weight("variable_declaration"), 40);
        // 30 — export wrapper (unwrapped recursively by extract_definition_name).
        assert_eq!(definition_weight("export_statement"), 30);
        // 50 — unrecognized kind falls to the default tier, not 0.
        assert_eq!(definition_weight("comment"), 50);
    }

    /// Parse `src` with `lang`'s grammar and return the owned tree.
    fn parse(src: &str, lang: Lang) -> tree_sitter::Tree {
        let language = outline_language(lang).expect("grammar available for test language");
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&language).expect("grammar loads");
        parser.parse(src, None).expect("parse succeeds")
    }

    /// Depth-first search for the first descendant node of the given kind.
    fn find_by_kind<'a>(root: tree_sitter::Node<'a>, kind: &str) -> tree_sitter::Node<'a> {
        let mut cursor = root.walk();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if node.kind() == kind {
                return node;
            }
            stack.extend(node.children(&mut cursor));
        }
        panic!("no {kind} node found in parsed tree");
    }

    #[test]
    fn extract_definition_name_rust_function_item() {
        let src = "fn greet(name: &str) -> String { name.to_string() }\n";
        let tree = parse(src, Lang::Rust);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "function_item");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("greet".to_string())
        );
    }

    #[test]
    fn extract_definition_name_python_class_definition() {
        let src = "class Widget:\n    pass\n";
        let tree = parse(src, Lang::Python);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "class_definition");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("Widget".to_string())
        );
    }

    #[test]
    fn extract_definition_name_unwraps_export_statement() {
        // export_statement has no "name"/"identifier"/"declarator" field of its
        // own — extract_definition_name must recurse into the wrapped
        // function_declaration to find the name (the node.kind() == "export_statement"
        // branch).
        let src = "export function handler() {}\n";
        let tree = parse(src, Lang::TypeScript);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "export_statement");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("handler".to_string())
        );
    }

    #[test]
    fn extract_definition_name_walks_lexical_declaration_declarator() {
        // lexical_declaration stores its identifier inside a child
        // variable_declarator, not as a direct field on the declaration node —
        // exercises the dedicated child-walk branch.
        let src = "const total = 42;\n";
        let tree = parse(src, Lang::TypeScript);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "lexical_declaration");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("total".to_string())
        );
    }

    #[test]
    fn extract_definition_name_returns_none_when_no_name_field_present() {
        // impl_item has no "name"/"identifier"/"declarator" field and isn't
        // handled by any of the special-cased branches — must fall through to
        // None rather than panic or return an empty string.
        let src = "impl Widget {}\n";
        let tree = parse(src, Lang::Rust);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "impl_item");
        assert_eq!(extract_definition_name(node, &lines), None);
    }

    #[test]
    fn extract_definition_name_c_pointer_return_function() {
        // tree-sitter-c nests the name under declarator/function_declarator:
        // the outline must see the identifier, not "<anonymous>" and not the
        // whole declarator span ("*ts_malloc_default(size_t size)").
        let src = "void *ts_malloc_default(size_t size) {\n    return 0;\n}\n";
        let tree = parse(src, Lang::C);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "function_definition");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("ts_malloc_default".to_string())
        );
    }

    #[test]
    fn extract_definition_name_c_prototype_keeps_name() {
        // A declaration-level prototype carries its name the same way.
        let src = "int add(int a, int b);\n";
        let tree = parse(src, Lang::C);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "declaration");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("add".to_string())
        );
    }

    #[test]
    fn extract_definition_name_c_function_pointer_variable() {
        // Nested parenthesized/pointer declarators resolve to the inner
        // identifier rather than the declarator text.
        let src = "static void (*handler)(int);\n";
        let tree = parse(src, Lang::C);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "declaration");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("handler".to_string())
        );
    }

    #[test]
    fn extract_definition_name_c_abstract_declarator_refuses() {
        // A nameless abstract declarator must yield None: no callsite or
        // binding may be invented for it, and declarator text must not leak
        // out as a name.
        let src = "void register_cb(void (*)(int), int flags);\n";
        let tree = parse(src, Lang::C);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "abstract_function_declarator");
        assert_eq!(declarator_name(node, &lines), None);
    }

    #[test]
    fn abstract_array_size_is_not_a_declared_name() {
        let src = "void consume(int count, int [count]);\n";
        let tree = parse(src, Lang::C);
        assert!(!tree.root_node().has_error());
        let lines = src.lines().collect::<Vec<_>>();
        let node = find_by_kind(tree.root_node(), "abstract_array_declarator");
        assert_eq!(declarator_name(node, &lines), None);
    }

    #[test]
    fn extract_definition_name_cpp_destructor_keeps_spelling() {
        let src = "struct Foo {\n    ~Foo();\n};\n";
        let tree = parse(src, Lang::Cpp);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "destructor_name");
        assert_eq!(
            declarator_name(node, &lines),
            Some("~Foo".to_string())
        );
    }

    #[test]
    fn extract_definition_name_cpp_qualified_method() {
        let src = "int Widget::count() {\n    return n;\n}\n";
        let tree = parse(src, Lang::Cpp);
        let lines: Vec<&str> = src.lines().collect();
        let node = find_by_kind(tree.root_node(), "function_definition");
        assert_eq!(
            extract_definition_name(node, &lines),
            Some("Widget::count".to_string())
        );
    }

    /// Depth-first collection of every descendant node of the given kind.
    fn find_all_by_kind<'a>(root: tree_sitter::Node<'a>, kind: &str) -> Vec<tree_sitter::Node<'a>> {
        let mut cursor = root.walk();
        let mut out = Vec::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if node.kind() == kind {
                out.push(node);
            }
            stack.extend(node.children(&mut cursor));
        }
        out
    }

    #[test]
    fn swift_declaration_gate_names_protocol_typealias_init_and_function() {
        // Symbol search must admit the same Swift declarations as the outline;
        // extraction still uses their parser-owned name fields.
        for (src, kind, expected) in [
            ("protocol Greetable {\n}\n", "protocol_declaration", "Greetable"),
            ("typealias Name = String\n", "typealias_declaration", "Name"),
            (
                "struct Greeter {\n    init(name: String) {\n        self.name = name\n    }\n    var name: String\n}\n",
                "init_declaration",
                "init",
            ),
            (
                "func greet(name: String) -> String {\n    return name\n}\n",
                "function_declaration",
                "greet",
            ),
        ] {
            let tree = parse(src, Lang::Swift);
            assert!(!tree.root_node().has_error(), "clean parse for {kind}");
            assert!(
                DEFINITION_KINDS.contains(&kind),
                "{kind} must pass the declaration gate"
            );
            let lines: Vec<&str> = src.lines().collect();
            let node = find_by_kind(tree.root_node(), kind);
            assert_eq!(extract_definition_name(node, &lines), Some(expected.to_string()));
        }
    }

    #[test]
    fn swift_overloads_keep_plain_names_without_invented_uniqueness() {
        // Overloads share one spelling: extraction must return the plain name
        // for each overload, never a synthetic suffix (`greet#2`) or a
        // qualified invention (`Greeter.greet`).
        let src = "func greet(name: String) -> String {\n    return name\n}\nfunc greet() -> String {\n    return \"hi\"\n}\n";
        let tree = parse(src, Lang::Swift);
        assert!(!tree.root_node().has_error());
        let lines: Vec<&str> = src.lines().collect();
        let nodes = find_all_by_kind(tree.root_node(), "function_declaration");
        assert_eq!(nodes.len(), 2);
        for node in nodes {
            assert_eq!(
                extract_definition_name(node, &lines),
                Some("greet".to_string())
            );
        }
    }

    #[test]
    fn declaration_gate_controls_rust_trait_type_and_ts_interface_type() {
        // Controls: these neighboring-language kinds already pass the gate;
        // the Swift additions must behave the same way, not better.
        for (src, lang, kind, expected) in [
            ("trait Greetable {}\n", Lang::Rust, "trait_item", "Greetable"),
            ("type Name = String;\n", Lang::Rust, "type_item", "Name"),
            (
                "interface Greetable {}\n",
                Lang::TypeScript,
                "interface_declaration",
                "Greetable",
            ),
            (
                "type Name = string;\n",
                Lang::TypeScript,
                "type_alias_declaration",
                "Name",
            ),
        ] {
            let tree = parse(src, lang);
            assert!(!tree.root_node().has_error(), "clean parse for {kind}");
            assert!(
                DEFINITION_KINDS.contains(&kind),
                "{kind} must pass the declaration gate"
            );
            let lines: Vec<&str> = src.lines().collect();
            let node = find_by_kind(tree.root_node(), kind);
            assert_eq!(extract_definition_name(node, &lines), Some(expected.to_string()));
        }
    }

    #[test]
    fn definition_weight_covers_swift_declaration_gate() {
        // Gate-admitted Swift kinds rank as primary declarations (100),
        // matching the outline's Interface/TypeAlias/Function mapping.
        assert_eq!(definition_weight("protocol_declaration"), 100);
        assert_eq!(definition_weight("typealias_declaration"), 100);
        assert_eq!(definition_weight("init_declaration"), 100);
    }
}
