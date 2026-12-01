use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use dashmap::DashMap;
use sha2::{Digest, Sha256};

use crate::types::Lang;

/// Hard total retained source-byte bound across supplied-source AST caches (32 MiB).
const MAX_SUPPLIED_CACHE_BYTES: usize = 32 * 1024 * 1024;
/// Maximum single code file size parsed into `OutlineCache::parsed` (2 MiB).
/// Prevents generated multi-megabyte parser tables (e.g. 6–35 MiB `parser.c`)
/// from monopolizing CPU and RSS during whole-repo scans.
pub(crate) const MAX_PARSED_FILE_BYTES: usize = 2 * 1024 * 1024;
/// Soft entry bound for `OutlineCache::parsed` to prevent unbounded RSS growth.
const MAX_PARSED_CACHE_ENTRIES: usize = 512;
/// Fast SHA-256 content digest used to validate cached ASTs across calls.
#[inline]
fn content_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum SuppliedKey {
    Code(Lang, usize, [u8; 32]),
    Markdown(usize, [u8; 32]),
}

#[derive(Clone)]
enum SuppliedValue {
    Code(Arc<ParsedFile>),
    Markdown(Arc<ParsedMarkdown>),
}

/// Byte-bounded FIFO cache for caller-supplied source ASTs.
struct BoundedSuppliedCache {
    entries: HashMap<SuppliedKey, (SuppliedValue, usize)>,
    order: VecDeque<SuppliedKey>,
    total_bytes: usize,
    max_bytes: usize,
}

impl BoundedSuppliedCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_bytes,
        }
    }

    fn get(&self, key: &SuppliedKey) -> Option<SuppliedValue> {
        self.entries.get(key).map(|(value, _)| value.clone())
    }

    fn insert(&mut self, key: SuppliedKey, value: SuppliedValue, bytes: usize) {
        if bytes > self.max_bytes {
            return;
        }
        if self.entries.contains_key(&key) {
            return;
        }
        while self.total_bytes.saturating_add(bytes) > self.max_bytes {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some((_, removed_bytes)) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
            }
        }
        self.entries.insert(key, (value, bytes));
        self.order.push_back(key);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
    }
}

/// Cached outline entry keyed by path. `mtime` is stored in the value so a
/// stale entry is detected and evicted in O(1) (one map lookup, no `retain`).
struct CacheEntry {
    mtime: SystemTime,
    outline: Arc<str>,
}

/// File contents and its tree-sitter parse, cached together so AST consumers
/// don't re-parse on every call. `content` is `Arc<String>` so callers can
/// hold the bytes for `Node::utf8_text` without copying.
pub struct ParsedFile {
    pub content: Arc<String>,
    pub tree: tree_sitter::Tree,
    pub lang: Lang,
}

/// Markdown contents and its tree-sitter-md parse.
pub struct ParsedMarkdown {
    pub content: Arc<String>,
    pub tree: tree_sitter::Tree,
}

/// Cached parsed entry keyed by path.
/// Storing `(mtime, len, content_digest)` gives O(1) cache hits even when
/// callers pass a newly-allocated `Arc<String>` with identical bytes.
struct ParsedEntry {
    mtime: SystemTime,
    len: usize,
    content_digest: [u8; 32],
    file: Arc<ParsedFile>,
}

/// Outline cache keyed by canonical path. Eviction is O(1): on every access
/// the stored `mtime` is compared to the caller-supplied value; a mismatch
/// replaces the entry without scanning the whole map.
///
/// Stores two derived analyses: rendered outline strings (used by search
/// formatting) and parsed tree-sitter trees (used by AST scope queries).
/// Both share the same key + invalidation; nothing else is shared.
pub struct OutlineCache {
    entries: DashMap<PathBuf, CacheEntry>,
    parsed: DashMap<PathBuf, ParsedEntry>,
    supplied: Mutex<BoundedSuppliedCache>,
}

impl Default for OutlineCache {
    fn default() -> Self {
        Self {
            entries: DashMap::new(),
            parsed: DashMap::new(),
            supplied: Mutex::new(BoundedSuppliedCache::new(MAX_SUPPLIED_CACHE_BYTES)),
        }
    }
}

impl OutlineCache {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Get cached outline or compute and cache it. Accepts `&Path` (not `&PathBuf`).
    pub fn get_or_compute(
        &self,
        path: &Path,
        mtime: SystemTime,
        compute: impl FnOnce() -> String,
    ) -> Arc<str> {
        let key = path.to_path_buf();
        // Fast path: entry exists and mtime matches.
        if let Some(e) = self.entries.get(&key) {
            if e.mtime == mtime {
                return Arc::clone(&e.outline);
            }
        }
        // Stale or absent — compute and insert, replacing any stale entry.
        let outline: Arc<str> = compute().into();
        self.entries.insert(
            key,
            CacheEntry {
                mtime,
                outline: Arc::clone(&outline),
            },
        );
        outline
    }

    /// Parse a code file with tree-sitter and cache the result. Returns
    /// `None` for non-code files, files larger than the 500 KB cap, or parse
    /// failures.
    #[must_use]
    pub fn get_or_parse(&self, path: &Path) -> Option<Arc<ParsedFile>> {
        let meta = std::fs::metadata(path).ok()?;
        let mtime = meta.modified().ok()?;
        if meta.len() > 500_000 {
            return None;
        }
        let key = path.to_path_buf();
        let meta_len = usize::try_from(meta.len()).ok()?;
        // Fast path: entry exists and (mtime, len) matches.
        if let Some(e) = self.parsed.get(&key) {
            if e.mtime == mtime && e.len == meta_len {
                return Some(Arc::clone(&e.file));
            }
        }
        // Stale or absent — parse and insert.
        let crate::types::FileType::Code(lang) = crate::lang::detect_file_type(path) else {
            return None;
        };
        let ts_lang = crate::lang::outline::outline_language(lang)?;
        let content = std::fs::read_to_string(path).ok()?;
        let len = content.len();
        let digest = content_digest(content.as_bytes());
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&ts_lang).ok()?;
        let tree = parser.parse(&content, None)?;
        let file = Arc::new(ParsedFile {
            content: Arc::new(content),
            tree,
            lang,
        });
        if self.parsed.len() >= MAX_PARSED_CACHE_ENTRIES && !self.parsed.contains_key(&key) {
            self.parsed.clear();
        }
        self.parsed.insert(
            key,
            ParsedEntry {
                mtime,
                len,
                content_digest: digest,
                file: Arc::clone(&file),
            },
        );
        Some(file)
    }

    /// Parse an already-read current source snapshot without rereading the path.
    /// The caller supplies the metadata identity captured with that source.
    pub(crate) fn get_or_parse_source(
        &self,
        path: &Path,
        mtime: SystemTime,
        content: Arc<String>,
    ) -> Option<Arc<ParsedFile>> {
        self.get_or_parse_source_with_hit(path, mtime, content)
            .map(|(file, _)| file)
    }

    /// Same as [`Self::get_or_parse_source`], returning `(parsed, cache_hit)`.
    pub(crate) fn get_or_parse_source_with_hit(
        &self,
        path: &Path,
        mtime: SystemTime,
        content: Arc<String>,
    ) -> Option<(Arc<ParsedFile>, bool)> {
        let len = content.len();
        if len > MAX_PARSED_FILE_BYTES {
            return None;
        }
        let key = path.to_path_buf();
        let mut digest_opt: Option<[u8; 32]> = None;
        if let Some(entry) = self.parsed.get(&key) {
            if entry.mtime == mtime && entry.len == len {
                if Arc::ptr_eq(&entry.file.content, &content) {
                    return Some((Arc::clone(&entry.file), true));
                }
                let digest = *digest_opt.get_or_insert_with(|| content_digest(content.as_bytes()));
                if entry.content_digest == digest {
                    return Some((Arc::clone(&entry.file), true));
                }
            }
        }
        let crate::types::FileType::Code(lang) = crate::lang::detect_file_type(path) else {
            return None;
        };
        let ts_lang = crate::lang::outline::outline_language(lang)?;
        let digest = digest_opt.unwrap_or_else(|| content_digest(content.as_bytes()));
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&ts_lang).ok()?;
        let tree = parser.parse(content.as_str(), None)?;
        let file = Arc::new(ParsedFile {
            content,
            tree,
            lang,
        });
        if self.parsed.len() >= MAX_PARSED_CACHE_ENTRIES && !self.parsed.contains_key(&key) {
            self.parsed.clear();
        }
        self.parsed.insert(
            key,
            ParsedEntry {
                mtime,
                len,
                content_digest: digest,
                file: Arc::clone(&file),
            },
        );
        Some((file, false))
    }

    /// Parse caller-supplied code source and cache by `(lang, len, sha256)` under a 32 MiB byte bound.
    pub(crate) fn get_or_parse_supplied(
        &self,
        lang: Lang,
        source: &str,
    ) -> Option<(Arc<ParsedFile>, bool)> {
        let len = source.len();
        let digest = content_digest(source.as_bytes());
        let key = SuppliedKey::Code(lang, len, digest);
        {
            let guard = self
                .supplied
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(SuppliedValue::Code(existing)) = guard.get(&key) {
                return Some((existing, true));
            }
        }
        let ts_lang = crate::lang::outline::outline_language(lang)?;
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&ts_lang).ok()?;
        let tree = parser.parse(source, None)?;
        let file = Arc::new(ParsedFile {
            content: Arc::new(source.to_string()),
            tree,
            lang,
        });
        let mut guard = self
            .supplied
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(key, SuppliedValue::Code(Arc::clone(&file)), len);
        Some((file, false))
    }

    /// Parse caller-supplied Markdown source and cache by `(len, sha256)` under a 32 MiB byte bound.
    pub(crate) fn get_or_parse_markdown_supplied(
        &self,
        source: &str,
    ) -> Option<(Arc<ParsedMarkdown>, bool)> {
        let len = source.len();
        let digest = content_digest(source.as_bytes());
        let key = SuppliedKey::Markdown(len, digest);
        {
            let guard = self
                .supplied
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(SuppliedValue::Markdown(existing)) = guard.get(&key) {
                return Some((existing, true));
            }
        }
        let tree = crate::lang::outline::parse_markdown(source)?;
        let parsed = Arc::new(ParsedMarkdown {
            content: Arc::new(source.to_string()),
            tree,
        });
        let mut guard = self
            .supplied
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(key, SuppliedValue::Markdown(Arc::clone(&parsed)), len);
        Some((parsed, false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    #[test]
    fn evicts_stale_mtime_on_reinsert() {
        let cache = OutlineCache::new();
        let path = std::path::Path::new("fake/path.rs");
        let t0 = SystemTime::UNIX_EPOCH;
        let t1 = t0 + Duration::from_secs(1);

        // Insert with t0.
        cache.get_or_compute(path, t0, || "outline v0".to_string());
        assert_eq!(cache.entries.len(), 1);

        // Re-insert with t1 — stale t0 entry must be evicted.
        cache.get_or_compute(path, t1, || "outline v1".to_string());
        assert_eq!(cache.entries.len(), 1, "stale entry was not evicted");

        // Confirm only the new entry survives.
        let hit = cache.get_or_compute(path, t1, || panic!("should hit cache"));
        assert_eq!(&*hit, "outline v1");
    }

    #[test]
    fn get_or_parse_source_hits_cache_for_distinct_arc_with_same_content() {
        let cache = OutlineCache::new();
        let path = std::path::Path::new("virtual/sample.rs");
        let mtime = SystemTime::UNIX_EPOCH + Duration::from_secs(42);
        let src1 = Arc::new("fn work() -> i32 { 1 }\n".to_string());
        let src2 = Arc::new("fn work() -> i32 { 1 }\n".to_string());
        assert!(!Arc::ptr_eq(&src1, &src2));

        let (first, hit1) = cache.get_or_parse_source_with_hit(path, mtime, src1).unwrap();
        let (second, hit2) = cache.get_or_parse_source_with_hit(path, mtime, src2).unwrap();
        assert!(!hit1, "first call must miss");
        assert!(hit2, "second call with distinct Arc but identical content must hit");
        assert!(Arc::ptr_eq(&first, &second), "must return the exact cached Arc<ParsedFile>");
    }

    #[test]
    fn get_or_parse_source_misses_when_content_changes_at_same_mtime() {
        let cache = OutlineCache::new();
        let path = std::path::Path::new("virtual/changed.rs");
        let mtime = SystemTime::UNIX_EPOCH + Duration::from_secs(42);
        let (first, hit1) = cache
            .get_or_parse_source_with_hit(path, mtime, Arc::new("fn work() -> i32 { 1 }\n".to_string()))
            .unwrap();
        let (second, hit2) = cache
            .get_or_parse_source_with_hit(path, mtime, Arc::new("fn work() -> i32 { 2 }\n".to_string()))
            .unwrap();
        assert!(!hit1);
        assert!(!hit2, "modified content at same mtime must invalidate cache");
        assert!(!Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn supplied_cache_enforces_fifo_byte_bound() {
        let mut bounded = BoundedSuppliedCache::new(64);
        let src_a = "fn a() { 1 }\n";
        let src_b = "fn b() { 2 }\n";
        let src_c = "fn c() { 3 }\n";
        let make = |s: &str| {
            let mut p = tree_sitter::Parser::new();
            p.set_language(&crate::lang::outline::outline_language(Lang::Rust).unwrap())
                .unwrap();
            let tree = p.parse(s, None).unwrap();
            Arc::new(ParsedFile {
                content: Arc::new(s.to_string()),
                tree,
                lang: Lang::Rust,
            })
        };
        let k1 = SuppliedKey::Code(Lang::Rust, 30, content_digest(src_a.as_bytes()));
        let k2 = SuppliedKey::Code(Lang::Rust, 30, content_digest(src_b.as_bytes()));
        let k3 = SuppliedKey::Code(Lang::Rust, 30, content_digest(src_c.as_bytes()));
        bounded.insert(k1, SuppliedValue::Code(make(src_a)), 30);
        bounded.insert(k2, SuppliedValue::Code(make(src_b)), 30);
        assert_eq!(bounded.total_bytes, 60);
        assert!(bounded.get(&k1).is_some());
        bounded.insert(k3, SuppliedValue::Code(make(src_c)), 30);
        assert!(bounded.total_bytes <= 64);
        assert!(bounded.get(&k1).is_none(), "oldest entry must be evicted");
        assert!(bounded.get(&k2).is_some());
        assert!(bounded.get(&k3).is_some());
    }
}
