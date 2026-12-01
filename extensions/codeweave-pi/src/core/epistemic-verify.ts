// Epistemic Truth Tools facade (PINNED entry point) registered on codemodeBridge:
//   - "docs.matrix"     -> epistemic-matrix.ts
//   - "verify.claims"   -> epistemic-claims.ts
//   - "verify.closeout" -> verify-closeout.ts
//   - dirty overlay & slug helpers -> docs-dirty-overlay.ts / docs-primitives.ts
//   - S1 epistemic cache reset -> s1-client.ts
export {
  listDirtyDocPaths,
  parseDirtyDocSections,
  type DirtyDocSection,
  type QuoteSpan,
} from "./docs-dirty-overlay.ts";
export { slugifyMarkdownHeading } from "./docs-primitives.ts";
export {
  runDocsMatrix,
  type DocsMatrixHit,
  type DocsMatrixResult,
  type NormativeContradiction,
  type S1BoolEvaluator,
} from "./epistemic-matrix.ts";
export {
  runVerifyClaims,
  type ClaimEvidenceItem,
  type DeterministicClaimCheck,
  type S1ClaimGrounder,
  type VerifiedClaimOutcome,
  type VerifyClaimsResult,
} from "./epistemic-claims.ts";
export { clearEpistemicCaches } from "./s1-client.ts";
export {
  detectDeadLocalSymbols,
  runVerifyCloseout,
  type DeadLocalSymbolFinding,
  type UnmodifiedCallerFinding,
  type VerifyCloseoutResult,
} from "./verify-closeout.ts";
export {
  evaluateArchitecturalPromises,
  VACUOUS_PROMISE_BADGE,
  type ArchitecturalPromiseRule,
  type ArchitecturalPromisesResult,
  type ArchitecturalPromiseViolation,
  type EvaluatedPromiseStatus,
} from "./architectural-promises.ts";
export {
  runDiffMutants,
  type DiffMutantsResult,
  type SurvivingMutant,
} from "./diff-mutants.ts";
