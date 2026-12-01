/**
 * Leaf constants for provider/model fallbacks. No imports.
 *
 * Single source of truth so a provider model rename touches one place.
 * Extracted as a leaf module to avoid circular imports between
 * navigation-automation-config.ts and navigation-friendly-yaml.ts.
 *
 * QMD provider/model fallbacks; the retired Graphify runtime has no defaults.
 * Historical defaults coupled prepared lanes to one provider and generated
 * documentation summaries. QMD has no summary aliases.
 */

export const DEFAULT_LLM_PROVIDER = "openai";
export const DEFAULT_LLM_MODEL_OPENAI = "gpt-4o";
export const DEFAULT_EMBEDDING_PROVIDER = "openai";
export const DEFAULT_EMBEDDING_MODEL_OPENAI = "text-embedding-3-small";
export const DEFAULT_EMBEDDING_MODEL_VOYAGE = "voyage-4-large";
