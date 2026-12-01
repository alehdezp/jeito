//! Pinned local encoding shared by maintenance and admitted discovery.
//! No model acquisition, index mutation, or alternate provider lives here.
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use model2vec_rs::model::StaticModel;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[cfg(feature = "napi-addon")]
use crate::dispatch::NativeError;
use crate::dispatch::OperationContext;
#[cfg(feature = "napi-addon")]
use crate::output::ToolOutput;

pub(crate) const REPRESENTATION: &str = "codeweave-pi-code-input-v1";
const ASSETS: [(&str, u64, &str); 3] = [
    ("config.json", 59, "148e5691a6fcc553437156859701fba017a1ba5d340b170f17e0f3668fb861a7"),
    ("tokenizer.json", 1_024_340, "107bbdcbad4bff1d299b7a4c3a2fb17c52890688b7dd0e4c9deab79d3c4f3d45"),
    ("model.safetensors", 32_490_072, "75cf7a6c2171b230ad19b1e7d8e0b1aee86da5a02af8e7cacedd9921d227623c"),
];

fn recipe_descriptor() -> Value {
    json!(["codeweave-pi-semantic-recipe-v1", ["model2vec-rs", "0.2.1"], ASSETS,
        ["tokenizer", "padding-disabled", "truncation-disabled", "special-tokens-disabled"],
        ["encode", null, 1, "normalization-explicit-true", "model2vec-0.2.1-pooling-and-unknown-token-filter"],
        ["output", DIMENSIONS, "f32-le", "finite", "abs(sum-squares-1)<0.001"],
        ["representation", REPRESENTATION, "compact-serde-json-seven-string-array", "verbatim-source-fields",
         "tsjs-named-body-class-interface-namespace-subtraction", "legacy-unique-outline-child-subtraction"],
        ["query", "verbatim-utf8"]])
}

pub(crate) fn recipe() -> &'static str {
    static DIGEST: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DIGEST.get_or_init(|| format!("{:x}", Sha256::digest(recipe_descriptor().to_string().as_bytes())))
}
pub(crate) const DIMENSIONS: usize = 256;
pub(crate) const MAX_TEXT_BYTES: usize = 64 * 1024;
const MAX_ENCODE_BATCH: usize = 128;
#[cfg(feature = "napi-addon")]
const MAX_PROJECTION_BATCH: usize = 16;
const MAX_CACHED_MODELS: usize = 4;

type ModelCacheKey = (PathBuf, u64, u128);
static MODEL_CACHE: OnceLock<Mutex<HashMap<ModelCacheKey, Arc<StaticModel>>>> = OnceLock::new();

fn model_cache() -> &'static Mutex<HashMap<ModelCacheKey, Arc<StaticModel>>> {
    MODEL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}
#[cfg(any(feature = "napi-addon", test))]
const HF_MODEL_REPO_DIR: &str = "models--minishlab--potion-code-16M-v2";

#[cfg(feature = "napi-addon")]
type DiscoveryEnvKey = (Option<String>, Option<String>, Option<String>, Option<String>);
#[cfg(feature = "napi-addon")]
static DISCOVERED_MODEL_CACHE: OnceLock<Mutex<Option<(DiscoveryEnvKey, Option<PathBuf>)>>> = OnceLock::new();

#[cfg(any(feature = "napi-addon", test))]
fn verify_model_dir_fast_then_sha256(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    // Fast metadata size check first (follows HuggingFace snapshot symlinks to blobs).
    let sizes_ok = ASSETS.iter().all(|(name, size, _)| {
        std::fs::metadata(dir.join(name))
            .is_ok_and(|meta| meta.is_file() && meta.len() == *size)
    });
    if !sizes_ok {
        return false;
    }
    // Full pinned SHA-256 verification — zero network, zero unverified weights.
    ASSETS.iter().all(|(name, size, digest)| asset(dir, name, *size, digest).is_ok())
}

/// Zero-config local HuggingFace `potion-code-16M-v2` snapshot auto-discovery.
/// Checks `PI_NAV_SEMANTIC_MODEL_DIR` first; when unset, scans `$HF_HOME/hub`,
/// `$XDG_CACHE_HOME/huggingface/hub`, and `~/.cache/huggingface/hub` for a
/// snapshot whose `config.json`, `tokenizer.json`, and `model.safetensors`
/// match the exact pinned SHA-256 digests in `ASSETS`.
#[cfg(feature = "napi-addon")]
pub(crate) fn discover_local_model_dir() -> Option<PathBuf> {
    let env_explicit = std::env::var("PI_NAV_SEMANTIC_MODEL_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_hf = std::env::var("HF_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_xdg = std::env::var("XDG_CACHE_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_home = std::env::var("HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let key: DiscoveryEnvKey = (env_explicit.clone(), env_hf.clone(), env_xdg.clone(), env_home.clone());

    let cache = DISCOVERED_MODEL_CACHE.get_or_init(|| Mutex::new(None));
    {
        let guard = cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((cached_key, cached_dir)) = guard.as_ref() {
            if cached_key == &key {
                return cached_dir.clone();
            }
        }
    }

    let found = discover_local_model_dir_uncached(
        env_explicit.as_deref(),
        env_hf.as_deref(),
        env_xdg.as_deref(),
        env_home.as_deref(),
    );
    let mut guard = cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some((key, found.clone()));
    found
}

#[cfg(any(feature = "napi-addon", test))]
fn discover_local_model_dir_uncached(
    explicit: Option<&str>,
    hf_home: Option<&str>,
    xdg_cache: Option<&str>,
    home_env: Option<&str>,
) -> Option<PathBuf> {
    if let Some(dir) = explicit {
        let path = PathBuf::from(dir);
        if verify_model_dir_fast_then_sha256(&path) {
            return Some(path);
        }
        return None;
    }

    let mut hub_roots: Vec<PathBuf> = Vec::new();
    if let Some(hf) = hf_home {
        hub_roots.push(PathBuf::from(hf).join("hub"));
    }
    if let Some(xdg) = xdg_cache {
        hub_roots.push(PathBuf::from(xdg).join("huggingface").join("hub"));
    }
    let home_dir = home_env.map(PathBuf::from).or_else(home::home_dir);
    if let Some(home) = home_dir {
        let candidate = home.join(".cache").join("huggingface").join("hub");
        if !hub_roots.contains(&candidate) {
            hub_roots.push(candidate);
        }
    }

    for hub in hub_roots {
        let snapshots_dir = hub.join(HF_MODEL_REPO_DIR).join("snapshots");
        let Ok(entries) = std::fs::read_dir(&snapshots_dir) else {
            continue;
        };
        let mut candidates: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        candidates.sort();
        for candidate in candidates {
            if verify_model_dir_fast_then_sha256(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn asset(directory: &Path, name: &str, size: u64, digest: &str) -> Result<Vec<u8>, String> {
    let file = File::open(directory.join(name)).map_err(|error| format!("local model {name}: {error}"))?;
    if !file.metadata().map_err(|error| error.to_string())?.is_file() {
        return Err(format!("local model {name} is not a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(size + 1).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() as u64 != size || format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err(format!("local model {name} does not match the selected recipe"));
    }
    Ok(bytes)
}

fn load_or_get_model(directory: &Path, context: &OperationContext) -> Result<Arc<StaticModel>, String> {
    let weights_path = directory.join(ASSETS[2].0);
    let weights_canonical = std::fs::canonicalize(&weights_path)
        .map_err(|error| format!("local model {}: {error}", ASSETS[2].0))?;
    let weights_meta = std::fs::metadata(&weights_canonical)
        .map_err(|error| format!("local model {}: {error}", ASSETS[2].0))?;
    if !weights_meta.is_file() {
        return Err(format!("local model {} is not a regular file", ASSETS[2].0));
    }
    let weights_mtime_ns = weights_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let cache_key: ModelCacheKey = (weights_canonical, weights_meta.len(), weights_mtime_ns);

    // Fast path: check cached Arc<StaticModel> after verifying sibling asset sizes match recipe.
    if weights_meta.len() == ASSETS[2].1 {
        let siblings_ok = ASSETS[..2].iter().all(|(name, size, _)| {
            std::fs::metadata(directory.join(name))
                .is_ok_and(|meta| meta.is_file() && meta.len() == *size)
        });
        if siblings_ok {
            let guard = model_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(model) = guard.get(&cache_key) {
                return Ok(Arc::clone(model));
            }
        }
    }

    let load = |index: usize| { let (name, size, digest) = ASSETS[index]; asset(directory, name, size, digest) };
    let config = load(0)?;
    let tokenizer = load(1)?;
    let weights = load(2)?;
    context.check().map_err(|error| error.to_string())?;
    let mut tokenizer: Value = serde_json::from_slice(&tokenizer).map_err(|error| error.to_string())?;
    // Pooling includes padding IDs and has a second independent length default.
    // Clear both tokenizer settings AND pass None to encode_with_args.
    tokenizer["padding"] = Value::Null;
    tokenizer["truncation"] = Value::Null;
    let model = Arc::new(
        StaticModel::from_bytes(serde_json::to_vec(&tokenizer).map_err(|error| error.to_string())?, weights, config, Some(true))
            .map_err(|error| error.to_string())?,
    );
    let mut guard = model_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.len() >= MAX_CACHED_MODELS && !guard.contains_key(&cache_key) {
        guard.clear();
    }
    guard.insert(cache_key, Arc::clone(&model));
    Ok(model)
}

pub(crate) fn encode(directory: &Path, texts: &[String], context: &OperationContext) -> Result<Vec<Vec<f32>>, String> {
    context.check().map_err(|error| error.to_string())?;
    if !directory.is_absolute() || texts.is_empty() || texts.len() > MAX_ENCODE_BATCH
        || texts.iter().any(|text| text.len() > MAX_TEXT_BYTES)
    {
        return Err("local encoding requires an absolute asset directory, 1-128 inputs and at most 64 KiB per input".into());
    }
    let model = load_or_get_model(directory, context)?;
    let mut vectors = Vec::with_capacity(texts.len());
    for text in texts {
        context.check().map_err(|error| error.to_string())?;
        let vector = model.encode_with_args(std::slice::from_ref(text), None, 1)
            .pop().ok_or("encoder returned no vector")?;
        if !valid_vector(&vector) {
            return Err("encoder returned an empty, nonfinite, or incompatible vector".into());
        }
        vectors.push(vector);
    }
    context.check().map_err(|error| error.to_string())?;
    Ok(vectors)
}

pub(crate) fn valid_vector(vector: &[f32]) -> bool {
    if vector.len() != DIMENSIONS || vector.iter().any(|value| !value.is_finite()) {
        return false;
    }
    let norm: f64 = vector.iter().map(|value| f64::from(*value).powi(2)).sum();
    (norm - 1.0).abs() < 0.001
}

pub(crate) fn decode_vector(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.len() != DIMENSIONS * 4 {
        return Err("semantic vector has incompatible dimensions".into());
    }
    let vector = bytes.chunks_exact(4).map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])).collect::<Vec<_>>();
    if !valid_vector(&vector) {
        return Err("semantic vector is not finite and normalized".into());
    }
    Ok(vector)
}

#[cfg(feature = "napi-addon")]
pub(crate) fn encode_operation(arguments: &Value, context: &OperationContext) -> Result<ToolOutput, NativeError> {
    let explicit_dir = arguments
        .get("modelDirectory")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let directory = match explicit_dir {
        Some(dir) if dir.is_dir() => dir,
        Some(dir) => {
            // If explicit dir doesn't contain assets, try zero-config HF auto-discovery before failing.
            if verify_model_dir_fast_then_sha256(&dir) {
                dir
            } else {
                discover_local_model_dir().unwrap_or(dir)
            }
        }
        None => discover_local_model_dir().ok_or_else(|| {
            NativeError::invalid_argument("modelDirectory is required (and no verified local potion-code-16M-v2 snapshot was found)")
        })?,
    };
    let texts: Vec<String> = serde_json::from_value(arguments["texts"].clone())
        .map_err(|error| NativeError::invalid_argument(error.to_string()))?;
    let vectors = encode(&directory, &texts, context).map_err(NativeError::Domain)?;
    Ok(ToolOutput::complete("pi_nav_semantic_encode", String::new(),
        json!({"recipe":recipe(),"dimensions":DIMENSIONS,"vectors":vectors}), texts.len(), texts.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{NativeSession, ReadFormat};

    #[test]
    fn invalid_vectors_and_resource_requests_fail_before_model_loading() {
        assert!(decode_vector(&[0; 4]).is_err());
        assert!(decode_vector(&[0; DIMENSIONS * 4]).is_err());
        let mut vector = vec![0.0_f32; DIMENSIONS];
        vector[0] = 1.0;
        let bytes = vector.iter().flat_map(|value| value.to_le_bytes()).collect::<Vec<_>>();
        assert_eq!(decode_vector(&bytes).unwrap(), vector);
        vector[0] = f32::NAN;
        assert!(!valid_vector(&vector));
        let temp = tempfile::tempdir().unwrap();
        let session = NativeSession::new(temp.path(), false).unwrap();
        let context = OperationContext::for_session(&session, ReadFormat::Plain, true);
        assert!(encode(temp.path(), &["x".repeat(MAX_TEXT_BYTES + 1)], &context).unwrap_err().contains("64 KiB"));
        assert!(encode(temp.path(), &vec!["x".into(); MAX_ENCODE_BATCH + 1], &context).unwrap_err().contains("1-128"));
    }

    #[test]
    fn discover_local_model_dir_rejects_tampered_hf_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let snap = temp.path().join("hub").join(HF_MODEL_REPO_DIR).join("snapshots").join("rev1");
        std::fs::create_dir_all(&snap).unwrap();
        std::fs::write(snap.join("config.json"), b"tampered").unwrap();
        std::fs::write(snap.join("tokenizer.json"), b"tampered").unwrap();
        std::fs::write(snap.join("model.safetensors"), b"tampered").unwrap();
        let found = discover_local_model_dir_uncached(None, Some(temp.path().to_str().unwrap()), None, Some(temp.path().to_str().unwrap()));
        assert!(found.is_none(), "tampered snapshot must never pass SHA-256 verification");
    }
}

#[cfg(feature = "napi-addon")]
pub(crate) struct InputOwner {
    pub(crate) id: String,
    pub(crate) kind: String,
    start_line: u32,
    start_column: u32,
    end_line: u32,
    end_column: u32,
}

#[cfg(feature = "napi-addon")]
impl InputOwner {
    pub(crate) fn span(&self, text: &str) -> Option<std::ops::Range<usize>> {
        let start = crate::search::prepared::byte_at(text, self.start_line, self.start_column).ok()?;
        let end = crate::search::prepared::byte_at(text, self.end_line, self.end_column).ok()?;
        (start < end).then_some(start..end)
    }
}

/// The closed owner-kind vocabulary for indexed semantic projection.
///
/// One declaration generates the enum, the published slice and the exhaustive
/// name mapping, so `search::fuzzy::semantic_source_kind` cannot classify an
/// owner as a kind that `napi::get_build_info` omits from the metadata the
/// producer prunes with, and the two cannot drift by hand. The producer may
/// treat a stored graph kind outside the published list as unable to reach `ok`
/// — a necessary, not sufficient, condition. `unsupported` is the absence of a
/// kind, so it is deliberately not a variant and can never be published.
#[cfg(feature = "napi-addon")]
macro_rules! owner_kinds {
    ($($variant:ident => $name:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug)]
        pub(crate) enum OwnerKind {
            $($variant),+
        }

        impl OwnerKind {
            pub(crate) const ALL: &'static [OwnerKind] = &[$(OwnerKind::$variant),+];

            pub(crate) const fn name(self) -> &'static str {
                match self {
                    $(OwnerKind::$variant => $name),+
                }
            }
        }
    };
}

#[cfg(feature = "napi-addon")]
owner_kinds! {
    Class => "class",
    Constant => "constant",
    Enum => "enum",
    Function => "function",
    Interface => "interface",
    Method => "method",
    Module => "module",
    Namespace => "namespace",
    Property => "property",
    Struct => "struct",
    TypeAlias => "type_alias",
    Variable => "variable",
}

#[cfg(feature = "napi-addon")]
pub(crate) fn input_projection(arguments: &Value, path: &str, text: &str, context: &OperationContext) -> Result<Value, String> {
    let raw = arguments["owners"].as_array().ok_or("owners must be an array")?;
    if raw.len() > MAX_PROJECTION_BATCH { return Err("at most 16 owners per projection".into()); }
    let mut owners = Vec::with_capacity(raw.len());
    let mut seen = std::collections::HashSet::new();
    // Validate before cloning/deserializing: malformed values must not be echoed
    // into an unbounded error or allocate a second copy of arbitrary payloads.
    for owner in raw {
        let fields = owner.as_object().ok_or("owner must be an object")?;
        if fields.len() != 6 || fields.keys().any(|key| !["id", "kind", "startLine", "startColumn", "endLine", "endColumn"].contains(&key.as_str())) {
            return Err("owner requires exactly id, kind and four source coordinates".into());
        }
        let id = owner["id"].as_str().ok_or("owner ID must be a string")?;
        let kind = owner["kind"].as_str().ok_or("owner kind must be a string")?;
        if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control)
            || kind.is_empty() || kind.len() > 64 || kind.chars().any(char::is_control) || !seen.insert(id) {
            return Err("owner IDs must be unique nonempty bounded strings (256 bytes); kinds at most 64 bytes".into());
        }
        let coordinate = |key: &str| owner[key].as_u64().and_then(|value| u32::try_from(value).ok())
            .ok_or("owner coordinates must be unsigned 32-bit integers");
        owners.push(InputOwner { id: id.into(), kind: kind.into(), start_line: coordinate("startLine")?,
            start_column: coordinate("startColumn")?, end_line: coordinate("endLine")?, end_column: coordinate("endColumn")? });
    }
    let projected = crate::search::fuzzy::project_semantic_inputs(path, text, &owners, context)?;
    Ok(json!({"recipe":recipe(),"dimensions":DIMENSIONS,"representation":REPRESENTATION,"owners":projected}))
}
