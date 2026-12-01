// One isolated scan. The parent owns the deadline, cancellation, cursor and files.
import { parentPort, workerData } from "node:worker_threads";
import { scanFilteredLogSlice } from "./shell-output.mjs";

try {
  const { path, pattern, start, maxBytes, complete } = workerData;
  parentPort.postMessage({ view: scanFilteredLogSlice(path, pattern, start, maxBytes, { complete }) });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
} finally {
  parentPort.close();
}
