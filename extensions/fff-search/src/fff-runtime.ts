import { FileFinder } from "@ff-labs/fff-node";
import { Result } from "better-result";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { FinderOperationError, RuntimeInitializationError } from "./errors.ts";
import { getProjectDatabasePaths, resolveProjectRoot } from "./runtime-paths.ts";
import { completeOutsidePath, isAnchoredPathQuery } from "./outside-search.ts";
import { DEFAULT_FILE_CANDIDATE_LIMIT, type EngineResult, type FileItem, type FffFileCandidate, type RuntimeOptions, type Score } from "./fff-types.ts";
import { errResult, propagateError, toVoidResult, type AppResult } from "./result-utils.ts";

function normalizeSlashes(value: string): string {
	return value.replace(/\\/g, "/");
}

function stripQuotes(value: string): string {
	if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
		return value.slice(1, -1);
	}
	if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
		return value.slice(1, -1);
	}
	return value;
}

function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
	return value;
}

function normalizePathQuery(value: string): string {
	let normalized = value.trim();
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	return normalizeSlashes(expandHome(stripQuotes(normalized.trim())));
}

// expandHome collapses a trailing separator ("~/" resolves to the home dir
// itself), losing the "list this directory" shape; re-attach it when the raw
// query carried one so completeOutsidePath lists contents instead of
// matching the leaf name in the parent.
function preserveTrailingSeparator(rawQuery: string, normalizedQuery: string): string {
	let value = rawQuery.trim();
	if (value.startsWith("@")) value = value.slice(1);
	if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
	value = value.trimEnd();
	return !normalizedQuery.endsWith("/") && (value.endsWith("/") || value === "..") ? `${normalizedQuery}/` : normalizedQuery;
}

function normalizeCandidate(item: FileItem, score: Score | undefined, indexRoot: string, cwd: string): FffFileCandidate {
	return { item, score, insertionPath: normalizeSlashes(relative(cwd, resolve(indexRoot, item.relativePath))) };
}

function finderFailure(operation: string, reason: string, cause?: unknown): FinderOperationError {
	return new FinderOperationError({ operation, reason, cause });
}

function safeFinderCall<T>(operation: string, run: () => EngineResult<T>): AppResult<T, FinderOperationError> {
	const attempted = Result.try({
		try: run,
		catch: (cause) => finderFailure(operation, cause instanceof Error ? cause.message : String(cause), cause),
	});
	if (attempted.isErr()) return errResult(attempted.error);
	return attempted.value.ok ? Result.ok(attempted.value.value) : errResult(finderFailure(operation, attempted.value.error));
}

export class FffRuntime {
	public readonly cwd: string;
	private readonly options: RuntimeOptions;
	private basePath: string;
	private finder: FileFinder | null = null;
	private initPromise: Promise<AppResult<FileFinder, RuntimeInitializationError>> | null = null;
	private loadError: RuntimeInitializationError | null = null;
	private disposed = false;

	constructor(cwd: string, options: RuntimeOptions = {}) {
		this.cwd = cwd;
		this.options = options;
		this.basePath = options.projectRoot ?? cwd;
		if (options.finder) this.finder = options.finder;
	}

	private disposedError(): RuntimeInitializationError {
		return new RuntimeInitializationError({ cwd: this.cwd, step: "use disposed runtime", cause: "Session ended" });
	}

	private release(finder: FileFinder): void {
		if (finder === this.options.finder) return;
		void Result.try({ try: () => finder.destroy(), catch: (cause) => finderFailure("destroy", String(cause), cause) });
	}

	async ensure(): Promise<AppResult<FileFinder, RuntimeInitializationError>> {
		if (this.disposed) return errResult(this.disposedError());
		if (this.finder) return Result.ok(this.finder);
		if (this.loadError) return errResult(this.loadError);
		if (!this.initPromise) {
			// Commit or dispose the one initialization result here, once. Multiple
			// awaiting searches must never each adopt or destroy the same finder.
			this.initPromise = this.initialize()
				.catch((cause) => errResult<FileFinder, RuntimeInitializationError>(new RuntimeInitializationError({ cwd: this.cwd, step: "initialize", cause })))
				.then((initialized) => {
					if (this.disposed) {
						if (initialized.isOk()) this.release(initialized.value);
						return errResult<FileFinder, RuntimeInitializationError>(this.disposedError());
					}
					if (initialized.isErr()) this.loadError = initialized.error;
					else this.finder = initialized.value;
					return initialized;
				});
		}
		return this.initPromise;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.finder) this.release(this.finder);
		this.finder = null;
	}

	async warm(timeoutMs = 1000): Promise<AppResult<{ ready: boolean; indexedFiles?: number; error?: string }, RuntimeInitializationError | FinderOperationError>> {
		const finderResult = await this.ensure();
		if (this.disposed) return errResult(this.disposedError());
		if (finderResult.isErr()) return propagateError(finderResult);
		const waitedResult = await Result.tryPromise({
			try: () => finderResult.value.waitForScan(timeoutMs),
			catch: (cause) => finderFailure("waitForScan", cause instanceof Error ? cause.message : String(cause), cause),
		});
		if (this.disposed) return errResult(this.disposedError());
		if (waitedResult.isErr()) return propagateError(waitedResult);
		const health = finderResult.value.healthCheck();
		return Result.ok({
			ready: waitedResult.value.ok ? waitedResult.value.value : false,
			indexedFiles: health.ok ? health.value.filePicker.indexedFiles : undefined,
			error: waitedResult.value.ok ? undefined : waitedResult.value.error,
		});
	}

	async trackQuery(query: string, selectedPath: string): Promise<AppResult<void, RuntimeInitializationError | FinderOperationError>> {
		const finderResult = await this.ensure();
		if (this.disposed) return errResult(this.disposedError());
		if (finderResult.isErr()) return propagateError(finderResult);
		// Inserted references use the session cwd; engine display paths stay index-relative.
		const selectedAbsolutePath = resolve(this.cwd, normalizePathQuery(selectedPath));
		return toVoidResult(safeFinderCall("trackQuery", () => finderResult.value.trackQuery(normalizePathQuery(query), selectedAbsolutePath)));
	}

	async searchFileCandidates(query: string, limit = DEFAULT_FILE_CANDIDATE_LIMIT): Promise<AppResult<FffFileCandidate[], RuntimeInitializationError | FinderOperationError>> {
		if (this.disposed) return errResult(this.disposedError());
		const normalizedQuery = normalizePathQuery(query);
		if (!normalizedQuery) return Result.ok([]);
		// Anchored (`~`, `/`, `../`, `./`) queries point outside the project
		// index; serve them from the filesystem directly instead of spinning
		// up or querying the native finder for paths it can never hold.
		if (isAnchoredPathQuery(normalizedQuery)) {
			const candidates = await completeOutsidePath(this.cwd, preserveTrailingSeparator(query, normalizedQuery), limit);
			return this.disposed ? errResult(this.disposedError()) : Result.ok(candidates);
		}
		const finderResult = await this.ensure();
		if (this.disposed) return errResult(this.disposedError());
		if (finderResult.isErr()) return propagateError(finderResult);
		const search = safeFinderCall("fileSearch", () => finderResult.value.fileSearch(normalizedQuery, { pageSize: Math.max(limit, DEFAULT_FILE_CANDIDATE_LIMIT) }));
		if (search.isErr()) return propagateError(search);
		return Result.ok(search.value.items.slice(0, limit).map((item, index) => normalizeCandidate(item, search.value.scores[index], this.basePath, this.cwd)));
	}

	protected async initialize(): Promise<AppResult<FileFinder, RuntimeInitializationError>> {
		const root = resolve(getAgentDir(), "pi-fff");
		const rootResult = await Result.tryPromise({
			try: () => mkdir(root, { recursive: true }),
			catch: (cause) => new RuntimeInitializationError({ cwd: this.cwd, step: "create runtime directory", cause }),
		});
		if (rootResult.isErr()) return propagateError(rootResult);

		const projectRoot = this.options.projectRoot ?? await resolveProjectRoot(this.cwd);
		this.basePath = projectRoot;
		const paths = getProjectDatabasePaths(root, projectRoot);
		const dbDir = paths.dbDir;
		const dbResult = await Result.tryPromise({
			try: () => mkdir(dbDir, { recursive: true }),
			catch: (cause) => new RuntimeInitializationError({ cwd: this.cwd, step: "create database directory", cause }),
		});
		if (dbResult.isErr()) return propagateError(dbResult);

		const created = Result.try({
			try: () =>
				FileFinder.create({
					basePath: projectRoot,
					aiMode: true,
					frecencyDbPath: paths.frecencyDbPath,
					historyDbPath: paths.historyDbPath,
				}),
			catch: (cause) => new RuntimeInitializationError({ cwd: this.cwd, step: "create file finder", cause }),
		});
		if (created.isErr()) return propagateError(created);
		if (!created.value.ok) {
			return errResult(new RuntimeInitializationError({ cwd: this.cwd, step: "create file finder", cause: created.value.error }));
		}

		const finder = created.value.value;
		void await Result.tryPromise({
			try: () => finder.waitForScan(500),
			catch: (cause) => finderFailure("waitForScan", cause instanceof Error ? cause.message : String(cause), cause),
		});
		return Result.ok(finder);
	}
}
