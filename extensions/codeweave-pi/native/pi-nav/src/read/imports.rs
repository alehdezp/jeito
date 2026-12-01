//! Resolve import statements to local file paths.
//! Used by the MCP layer to hint related files after an outlined read.

use std::fs;
use std::path::{Path, PathBuf};

use crate::lang::detect_file_type;
use crate::types::{FileType, Lang};

const MAX_SUGGESTIONS: usize = 8;

/// Extract import sources from a code file and resolve them to existing local file paths.
/// Returns empty Vec for non-code files, files with no imports, or when all imports are external.
pub fn resolve_related_files(file_path: &Path) -> Vec<PathBuf> {
    let Ok(content) = fs::read_to_string(file_path) else {
        return Vec::new();
    };
    resolve_related_files_with_content(file_path, &content)
}

/// Same as `resolve_related_files` but takes pre-read content to avoid a redundant file read.
pub fn resolve_related_files_with_content(file_path: &Path, content: &str) -> Vec<PathBuf> {
    resolve_with_content(file_path, content, None)
}

/// The ranked path retains every positive and negative precedence probe.
/// A missing or excluded path is not permission to inspect it outside admission.
pub(crate) fn resolve_related_files_with_sources(file_path: &Path, content: &str, sources: &crate::search::OperationSources) -> Vec<PathBuf> {
    resolve_with_content(file_path, content, Some(sources))
}

fn resolve_with_content(file_path: &Path, content: &str, sources: Option<&crate::search::OperationSources>) -> Vec<PathBuf> {
    let FileType::Code(lang) = detect_file_type(file_path) else {
        return Vec::new();
    };

    let Some(dir) = file_path.parent() else {
        return Vec::new();
    };

    let mut results = Vec::new();
    for line in content.lines() {
        if results.len() >= MAX_SUGGESTIONS {
            break;
        }
        if !is_import_line(line, lang) {
            continue;
        }
        let source = crate::lang::outline::extract_import_source(line, Some(lang));
        if source.is_empty() {
            continue;
        }
        if is_external(&source, lang) && lang != Lang::Python {
            continue;
        }
        if let Some(path) = resolve_with_sources(dir, &source, lang, sources) {
            if !results.contains(&path) {
                results.push(path);
            }
        }
    }
    results
}

pub(crate) fn is_import_line(line: &str, lang: Lang) -> bool {
    let trimmed = line.trim_start();
    match lang {
        Lang::Rust => trimmed.starts_with("use "),
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
            trimmed.starts_with("import ") || trimmed.starts_with("import{")
        }
        Lang::Python => trimmed.starts_with("import ") || trimmed.starts_with("from "),
        Lang::Go | Lang::Java | Lang::Scala | Lang::Kotlin => trimmed.starts_with("import "),
        Lang::C | Lang::Cpp => trimmed.starts_with("#include"),
        Lang::Elixir => {
            trimmed.starts_with("alias ")
                || trimmed.starts_with("import ")
                || trimmed.starts_with("use ")
                || trimmed.starts_with("require ")
        }
        Lang::Bash => trimmed
            .strip_prefix("source")
            .or_else(|| trimmed.strip_prefix('.'))
            .is_some_and(|rest| rest.starts_with(char::is_whitespace)),
        _ => false,
    }
}

pub(crate) fn is_external(source: &str, lang: Lang) -> bool {
    match lang {
        Lang::Rust => {
            !(source.starts_with("crate::")
                || source.starts_with("self::")
                || source.starts_with("super::"))
        }
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
            !(source.starts_with('.') || source.starts_with("@/") || source.starts_with("~/"))
        }
        // Bash: dot-relative paths are local; anything else (bare name, /abs/path) is external.
        Lang::Python | Lang::Bash => !source.starts_with('.'),
        Lang::C | Lang::Cpp => !source.starts_with('"'),
        // Elixir, Go, Java, Scala, Kotlin — can't resolve without build system knowledge.
        _ => true,
    }
}

fn resolve_with_sources(dir: &Path, source: &str, lang: Lang, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let raw = match lang {
        Lang::Rust => resolve_rust(dir, source, sources),
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => resolve_js_with_sources(dir, source, sources),
        Lang::Python => resolve_python(dir, source, sources),
        Lang::C | Lang::Cpp => resolve_c_include(dir, source, sources),
        Lang::Bash => resolve_bash(dir, source, sources),
        // Elixir, Go, Java, etc. — module-to-file mapping requires build system conventions.
        _ => None,
    };
    raw.map(|p| normalize_path(&p))
}

fn exists(path: &Path, sources: Option<&crate::search::OperationSources>) -> bool {
    match sources {
        Some(sources) => sources.input_exists(&normalize_path(path)),
        None => path.exists(),
    }
}

fn is_file(path: &Path, sources: Option<&crate::search::OperationSources>) -> bool {
    match sources {
        Some(sources) => sources.input_is_file(&normalize_path(path)),
        None => path.is_file(),
    }
}

/// Lexically collapse `.` and `..` components without touching the filesystem.
/// `dir.join("../foo")` returns a `PathBuf` containing literal `..`; without this,
/// distinct spellings of the same target file produce distinct `PathBuf`s and
/// downstream callers (dedup loops, `HashMap` keys) treat them as different files.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                let pop_ok = matches!(
                    out.components().next_back(),
                    Some(Component::Normal(_) | Component::Prefix(_))
                );
                if pop_ok {
                    out.pop();
                } else {
                    out.push(comp);
                }
            }
            _ => out.push(comp),
        }
    }
    out
}

// --- Rust ---

fn resolve_rust(dir: &Path, source: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    if let Some(rest) = source.strip_prefix("crate::") {
        let src_dir = find_src_ancestor(dir).unwrap_or(dir);
        try_rust_path(src_dir, rest, sources)
    } else if let Some(rest) = source.strip_prefix("self::") {
        try_rust_path(dir, rest, sources)
    } else if let Some(rest) = source.strip_prefix("super::") {
        try_rust_path(dir.parent()?, rest, sources)
    } else {
        None
    }
}

/// Try progressively shorter paths until one resolves.
/// `cache::OutlineCache` → try cache/OutlineCache.rs (no) → cache.rs (yes).
/// `read::imports` → try read/imports.rs (yes) → stop.
fn try_rust_path(base: &Path, rest: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let segments: Vec<&str> = rest.split("::").collect();
    for len in (1..=segments.len()).rev() {
        let rel: PathBuf = segments[..len].iter().collect();
        if let Some(found) = try_rust_module(&base.join(&rel), sources) {
            return Some(found);
        }
    }
    None
}

fn try_rust_module(base: &Path, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let with_rs = base.with_extension("rs");
    if exists(&with_rs, sources) {
        return Some(with_rs);
    }
    let mod_rs = base.join("mod.rs");
    if exists(&mod_rs, sources) {
        return Some(mod_rs);
    }
    None
}

fn find_src_ancestor(start: &Path) -> Option<&Path> {
    let mut current = start;
    loop {
        if current.file_name().and_then(|n| n.to_str()) == Some("src") {
            return Some(current);
        }
        current = current.parent()?;
    }
}

// --- JS/TS ---

fn resolve_js_with_sources(dir: &Path, source: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let base = dir.join(source);
    // Try with extensions
    for ext in &[".ts", ".tsx", ".js", ".jsx"] {
        let candidate = PathBuf::from(format!("{}{ext}", base.display()));
        if exists(&candidate, sources) {
            return Some(candidate);
        }
    }
    // Already has extension
    if exists(&base, sources) && is_file(&base, sources) {
        return Some(base);
    }
    // Index files
    for name in &["index.ts", "index.tsx", "index.js", "index.jsx"] {
        let candidate = base.join(name);
        if exists(&candidate, sources) {
            return Some(candidate);
        }
    }
    None
}

// --- Python ---

fn resolve_python(dir: &Path, source: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let dots = source.bytes().take_while(|&b| b == b'.').count();
    if dots == 0 {
        let rel = source.replace('.', "/");
        let as_file = dir.join(format!("{rel}.py"));
        if exists(&as_file, sources) {
            return Some(as_file);
        }
        let as_pkg = dir.join(&rel).join("__init__.py");
        if exists(&as_pkg, sources) {
            return Some(as_pkg);
        }
        return None;
    }
    // Each dot beyond the first goes up one directory.
    let mut base = dir.to_path_buf();
    for _ in 1..dots {
        base = base.parent()?.to_path_buf();
    }
    let module_part = &source[dots..];
    if module_part.is_empty() {
        // Bare `from . import X`
        let init = base.join("__init__.py");
        return exists(&init, sources).then_some(init);
    }
    let rel = module_part.replace('.', "/");
    let as_file = base.join(format!("{rel}.py"));
    if exists(&as_file, sources) {
        return Some(as_file);
    }
    let as_pkg = base.join(&rel).join("__init__.py");
    if exists(&as_pkg, sources) {
        return Some(as_pkg);
    }
    None
}

// --- C/C++ ---

fn resolve_c_include(dir: &Path, source: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    let clean = source.trim_matches('"');
    let candidate = dir.join(clean);
    exists(&candidate, sources).then_some(candidate)
}

// --- Bash ---

fn resolve_bash(dir: &Path, source: &str, sources: Option<&crate::search::OperationSources>) -> Option<PathBuf> {
    // Only resolve literal relative paths — no extension inference. A single
    // metadata() stat avoids the exists()+is_file() two-call TOCTOU for ordinary
    // hints; source-aware queries instead retain their file/non-file probe.
    let candidate = dir.join(source);
    match sources {
        Some(_) => is_file(&candidate, sources).then_some(candidate),
        None => std::fs::metadata(&candidate).is_ok_and(|m| m.is_file()).then_some(candidate),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn normalize_collapses_dot_and_parent_components() {
        let p = Path::new("temporal/workflows/../utils/activityProxies.ts");
        assert_eq!(
            normalize_path(p),
            PathBuf::from("temporal/utils/activityProxies.ts")
        );
        let p = Path::new("app/db/./db.ts");
        assert_eq!(normalize_path(p), PathBuf::from("app/db/db.ts"));
    }

    #[test]
    fn normalize_preserves_leading_parent_when_unresolvable() {
        // No prior Normal component to pop, so ".." is kept.
        let p = Path::new("../outside.ts");
        assert_eq!(normalize_path(p), PathBuf::from("../outside.ts"));
    }

    #[test]
    fn js_resolve_returns_normalized_path_for_parent_import() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("temporal/workflows")).unwrap();
        fs::create_dir_all(root.join("temporal/utils")).unwrap();
        fs::write(root.join("temporal/utils/activityProxies.ts"), "").unwrap();

        let resolved = resolve_js_with_sources(&root.join("temporal/workflows"), "../utils/activityProxies", None)
            .expect("should resolve");
        let normalized = normalize_path(&resolved);
        assert_eq!(normalized, root.join("temporal/utils/activityProxies.ts"));
        // No "../" component should survive normalization.
        assert!(
            !normalized
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
            "normalized path still contains '..': {normalized:?}"
        );
    }

    #[test]
    fn js_resolve_dedups_different_spellings_of_same_file() {
        // Two importers of the same file via different relative paths must
        // produce the same PathBuf so that hot-file counting aggregates them.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::create_dir_all(root.join("a/c")).unwrap();
        fs::write(root.join("a/b/target.ts"), "").unwrap();

        let from_sibling =
            resolve_with_sources(&root.join("a/b"), "./target", Lang::TypeScript, None).expect("sibling");
        let from_cousin =
            resolve_with_sources(&root.join("a/c"), "../b/target", Lang::TypeScript, None).expect("cousin");

        assert_eq!(
            from_sibling, from_cousin,
            "different spellings should normalize to the same PathBuf"
        );
    }

    #[test]
    fn bash_is_import_line_tab_separated() {
        // Tab between `source` and path is valid bash and must be detected.
        assert!(
            is_import_line("source\t./lib.sh", Lang::Bash),
            "source<TAB>./lib.sh should be detected as an import line"
        );
        // False positives: `sourcefile=1` looks like it starts with `source` but
        // has no whitespace separator.
        assert!(
            !is_import_line("sourcefile=1", Lang::Bash),
            "sourcefile=1 must not be detected as an import line"
        );
        // `./script.sh` is a script execution, not a source directive.
        assert!(
            !is_import_line("./script.sh", Lang::Bash),
            "./script.sh must not be detected as an import line"
        );
        // `.bashrc` — dot followed by non-whitespace, not a source directive.
        assert!(
            !is_import_line(".bashrc", Lang::Bash),
            ".bashrc must not be detected as an import line"
        );
    }
    #[test]
    fn tracked_rust_precedence_detects_created_and_deleted_inputs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let source = root.join("src/lib.rs");
        let earlier = root.join("src/helper/helper.rs");
        let later = root.join("src/helper.rs");
        fs::create_dir_all(root.join("src/helper")).unwrap();
        let content = "use crate::helper::helper;\nfn run() { helper(); }\n";
        fs::write(&source, content).unwrap();
        fs::write(&later, "fn helper() {}\n").unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let sources = crate::search::OperationSources::default();
        assert_eq!(resolve_related_files_with_sources(&source, content, &sources), vec![later.clone()]);
        assert!(sources.validate_retained(&context).is_ok());
        fs::write(&earlier, "fn helper() {}\n").unwrap();
        assert!(sources.validate_retained(&context).unwrap_err().contains("source input changed"));
        let sources = crate::search::OperationSources::default();
        assert_eq!(resolve_related_files_with_sources(&source, content, &sources), vec![earlier.clone()]);
        fs::remove_file(&earlier).unwrap();
        assert!(sources.validate_retained(&context).unwrap_err().contains("source input changed"));
        assert_eq!(resolve_related_files_with_content(&source, content), vec![later]);
    }

    #[cfg(unix)]
    #[test]
    fn tracked_rust_import_retarget_is_not_replayed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("src")).unwrap();
        let source = root.join("src/lib.rs");
        let target = root.join("src/helper.rs");
        let replacement = root.join("src/replacement.rs");
        let content = "use crate::helper::run;\n";
        fs::write(&source, content).unwrap();
        fs::write(&target, "fn run() {}\n").unwrap();
        fs::write(&replacement, "fn run() {}\n").unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let sources = crate::search::OperationSources::default();
        assert_eq!(resolve_related_files_with_sources(&source, content, &sources), vec![target.clone()]);
        fs::remove_file(&target).unwrap();
        std::os::unix::fs::symlink(&replacement, &target).unwrap();
        assert!(sources.validate_retained(&context).unwrap_err().contains("source input changed"));
    }

    #[test]
    fn admitted_probe_excludes_private_import_but_ordinary_hints_remain() {
        use serde_json::json;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("src")).unwrap();
        let source = root.join("src/lib.rs");
        let private = root.join("src/helper.rs");
        let content = "use crate::helper::run;\n";
        fs::write(&source, content).unwrap();
        fs::write(&private, "fn run() { secret(); }\n").unwrap();
        let admission = json!({"corpusAdmission":{"root":root,"files":["src/lib.rs"],
            "policyDigest":"a".repeat(64),"policyFiles":[{"path":root.join(".pi/navigation/ignore"),"digest":null}]}});
        let sources = crate::search::OperationSources::from_arguments(&admission, &root).unwrap();
        assert!(resolve_related_files_with_sources(&source, content, &sources).is_empty());
        assert!(sources.read_text(&private).is_err());
        assert_eq!(resolve_related_files_with_content(&source, content), vec![private]);
    }

    #[test]
    fn tracked_bash_file_probe_uses_normalized_source_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("scripts")).unwrap();
        let source = root.join("scripts/start.sh");
        let lib = root.join("lib.sh");
        let content = "source ../lib.sh\n";
        fs::write(&source, content).unwrap();
        fs::write(&lib, "echo ok\n").unwrap();
        let native = crate::dispatch::NativeSession::new(&root, false).unwrap();
        let context = crate::dispatch::OperationContext::for_session(&native, crate::dispatch::ReadFormat::Plain, true);
        let sources = crate::search::OperationSources::default();
        assert_eq!(resolve_related_files_with_sources(&source, content, &sources), vec![lib.clone()]);
        assert_eq!(resolve_related_files_with_content(&source, content), vec![lib.clone()]);
        fs::remove_file(&lib).unwrap();
        assert!(sources.validate_retained(&context).unwrap_err().contains("source input changed"));
    }
}
