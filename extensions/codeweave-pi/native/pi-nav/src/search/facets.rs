use std::path::{Path, PathBuf};

use crate::types::Match;

/// Faceted search results grouped by match type and location.
pub struct FacetedResult {
    pub definitions: Vec<Match>,
    pub implementations: Vec<Match>,
    pub tests: Vec<Match>,
    pub usages_local: Vec<Match>,
    pub usages_cross: Vec<Match>,
}

/// Group matches into facets when there are many results (>5).
/// Partitions by definition type, test status, and package locality.
pub fn facet_matches(matches: Vec<Match>, _scope: &Path) -> FacetedResult {
    // Find primary definition's package root for local/cross determination
    let primary_pkg = matches
        .iter()
        .find(|m| m.is_definition)
        .and_then(|m| m.path.parent())
        .and_then(crate::lang::package_root)
        .map(std::path::Path::to_path_buf);

    let mut definitions = Vec::new();
    let mut implementations = Vec::new();
    let mut tests = Vec::new();
    let mut usages_local = Vec::new();
    let mut usages_cross = Vec::new();

    for m in matches {
        if m.is_definition && m.impl_target.is_some() {
            implementations.push(m);
        } else if m.is_definition {
            definitions.push(m);
        } else if is_test_match(&m) {
            tests.push(m);
        } else if is_same_package(&m.path, primary_pkg.as_ref()) {
            usages_local.push(m);
        } else {
            usages_cross.push(m);
        }
    }

    FacetedResult {
        definitions,
        implementations,
        tests,
        usages_local,
        usages_cross,
    }
}

/// Check if a match is in a test file or contains test markers.
fn is_test_match(m: &Match) -> bool {
    // Path-based detection
    let path_str = m.path.to_string_lossy();
    if path_str.contains("_test.")
        || path_str.contains("/test/")
        || path_str.contains("/tests/")
        || path_str.contains("_spec.")
        || path_str.contains("/spec/")
    {
        return true;
    }

    // Content-based detection
    let text = &m.text;
    text.contains("#[test]")
        || text.contains("#[cfg(test)]")
        || text.contains("@Test")
        || text.contains("def test_")
        || ["it(\"", "it('", "describe(\"", "describe('"]
            .iter()
            .any(|marker| starts_call(text, marker))
        || text.contains("func Test")
}

/// A test-runner call such as `it("…")`, not the tail of another name:
/// `split("\n")` ends in `it("` but is not a test.
fn starts_call(text: &str, marker: &str) -> bool {
    text.match_indices(marker).any(|(index, _)| {
        text[..index]
            .chars()
            .next_back()
            .is_none_or(|before| !(before.is_alphanumeric() || matches!(before, '_' | '$' | '.')))
    })
}

/// Check if path is in the same package as the primary definition.
fn is_same_package(path: &Path, primary_pkg: Option<&PathBuf>) -> bool {
    let Some(pkg_root) = primary_pkg else {
        return false;
    };

    path.parent()
        .and_then(crate::lang::package_root)
        .is_some_and(|p| p == pkg_root.as_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(text: &str) -> Match {
        Match {
            path: PathBuf::from("src/core/render.ts"),
            line: 1,
            text: text.into(),
            is_definition: false,
            exact: true,
            file_lines: 1,
            mtime: std::time::SystemTime::UNIX_EPOCH,
            declaration: None,
            source_association: None,
            def_range: None,
            def_name: None,
            def_weight: 0,
            impl_target: None,
        }
    }

    #[test]
    fn split_call_is_not_a_test_marker() {
        assert!(!is_test_match(&usage(r#"return cap(lines.join("\n").split("\n"), w);"#)));
        assert!(!is_test_match(&usage("const parts = value.split('/');")));
        assert!(!is_test_match(&usage(r#"await emit("done")"#)));
    }

    #[test]
    fn test_runner_calls_remain_test_markers() {
        assert!(is_test_match(&usage(r#"it("caps rendered lines", () => {"#)));
        assert!(is_test_match(&usage("  describe('render', () => {")));
        assert!(is_test_match(&usage(r#"rows.forEach(row => it("works", f))"#)));
    }
}
