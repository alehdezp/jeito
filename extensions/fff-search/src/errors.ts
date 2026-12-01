import { TaggedError } from "better-result";

function messageFromCause(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause); }

export class RuntimeInitializationError extends TaggedError("RuntimeInitializationError")<{
	cwd: string;
	step: string;
	cause: unknown;
	message: string;
}>() {
	constructor(args: { cwd: string; step: string; cause: unknown }) {
		super({
			...args,
			message: `Failed to initialize FFF runtime (${args.step}) for ${args.cwd}: ${messageFromCause(args.cause)}`,
		});
	}
}

export class FinderOperationError extends TaggedError("FinderOperationError")<{
	operation: string;
	reason: string;
	cause?: unknown;
	message: string;
}>() {
	constructor(args: { operation: string; reason: string; cause?: unknown }) {
		super({
			...args,
			message: `FFF ${args.operation} failed: ${args.reason}`,
		});
	}
}
