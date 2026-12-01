import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FffAtAutocompleteProvider } from "./src/editor.ts";
import { FffRuntime } from "./src/fff.ts";

// Scoped fork of ShpetimA/pi-fff: @-file autocomplete only.
// No tools, no commands, no built-in read/grep overrides (see README.md).
export default function fffSearchExtension(pi: ExtensionAPI) {
	let runtime: FffRuntime | null = null;

	pi.on("session_start", async (_event, ctx) => {
		runtime?.dispose();
		runtime = null;
		if (!ctx.hasUI) return;
		if (typeof ctx.ui.addAutocompleteProvider !== "function") {
			ctx.ui.notify("fff-search needs Pi's composable autocomplete API; stock completion remains active", "warning");
			return;
		}
		try {
			const created = new FffRuntime(ctx.cwd);
			runtime = created;
			ctx.ui.addAutocompleteProvider((current) => new FffAtAutocompleteProvider(current, created));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn("fff-search runtime unavailable, stock autocomplete stays active:", message);
			return;
		}

		// Defer libfff_c initialization until the user actually triggers `@` completion,
		// saving ~42 MB of native memory + file watchers in idle/unfocused panes.
	});

	pi.on("session_shutdown", async () => {
		runtime?.dispose();
		runtime = null;
	});
}
