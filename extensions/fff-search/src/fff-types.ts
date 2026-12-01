import type { FileItem as EngineFileItem, FileFinder, Result as EngineResult, Score } from "@ff-labs/fff-node";

export type FileItem = EngineFileItem & { path?: string };
export const DEFAULT_FILE_CANDIDATE_LIMIT = 8;
export type FffFileCandidate = { item: FileItem; score?: Score; insertionPath?: string };
export type RuntimeOptions = { finder?: FileFinder; projectRoot?: string };
export type { FileFinder, EngineResult, Score };
