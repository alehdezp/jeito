import { installResilientLoader } from "./codemode-resilient-loader.ts";

try {
  installResilientLoader(process.cwd());
} catch {
  // Best-effort resilient ESM loader registration for Node 24 probe test subprocesses.
}
