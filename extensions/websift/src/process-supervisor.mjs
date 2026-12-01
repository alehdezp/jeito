// One invocation owns one private POSIX process group. Only this live group leader
// signals the group; callers never retain a group ID for later signalling.
import { spawn } from "node:child_process";

let child;
let stopping = false;
let settled = false;
let escalation;
process.on("SIGTERM", () => stop());
process.on("disconnect", () => stop());

function signalGroup(signal) {
  try { process.kill(-process.pid, signal); } catch { process.exit(1); }
}
function stop() {
  if (stopping || settled) return;
  stopping = true;
  signalGroup("SIGTERM"); // Our handler keeps the group leader alive through escalation.
  escalation = setTimeout(() => finish({ code: "SIGNAL", outputIncomplete: true }), 250);
}
function finish(result) {
  if (settled) return;
  settled = true;
  clearTimeout(escalation);
  // Flush the target result before killing ourselves and any residual group members.
  if (process.connected) process.send({ kind: "terminal", ...result }, () => signalGroup("SIGKILL"));
  else signalGroup("SIGKILL");
}
process.once("message", request => {
  if (request?.kind !== "start" || stopping) return stop();
  // The target writes directly to the parent's capture descriptors. There is no
  // supervisor forwarding buffer to lose when the owned group is killed.
  child = spawn(request.command, request.args, { stdio: ["ignore", 1, 2] });
  child.on("error", error => finish({ code: error.code ?? "SPAWN_ERROR", error: error.message }));
  child.on("exit", (code, signal) => finish({ code: code ?? "SIGNAL", outputIncomplete: stopping || Boolean(signal) }));
});
process.on("message", request => { if (request?.kind === "stop") stop(); });
