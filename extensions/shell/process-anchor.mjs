// Internal process-group lifetime anchor. No tools, model calls or persistent state.
import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

const [recordsPath, groupText, token] = process.argv.slice(2);
const group = Number(groupText);
const socketPath = `${recordsPath}.${group}.sock`;
const readyPath = `${socketPath}.ready`;
const server = createServer(socket => {
  socket.write(JSON.stringify({ group, pid: process.pid, token }) + "\n");
  socket.on("error", () => {});
  let command = "";
  socket.on("data", bytes => {
    command += bytes.toString("utf8");
    if (command.length > 64) { socket.destroy(); return; }
    if (command.includes("\n") && command.trim() === "release") stop();
  });
});
// Remain alive through TERM so this numeric group cannot be reused before KILL.
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
process.on("SIGHUP", () => {});
function stop(code = 0) {
  try { unlinkSync(readyPath); } catch {}
  try { unlinkSync(socketPath); } catch {}
  process.exit(code);
}
server.on("error", () => stop(125));
server.listen(socketPath, () => {
  try {
    appendFileSync(recordsPath, JSON.stringify({ group, pid: process.pid, token, socketPath }) + "\n");
    // Publishing inventory happens-before the launcher may run user code.
    writeFileSync(readyPath, token, { mode: 0o600, flag: "wx" });
  } catch { stop(125); }
});

// Owner death must not leave an invisible anchor/command behind. The anchor
// itself keeps its group identity alive, so signalling that group is safe.
const ownerPid = Number(process.env.JEITO_SHELL_OWNER_PID);
const sessionDir = dirname(recordsPath);
setInterval(() => {
  if (!existsSync(sessionDir)) {
    try { process.kill(-group, "SIGKILL"); } catch {}
    stop(0);
    return;
  }
  if (ownerPid > 0) {
    try { process.kill(ownerPid, 0); }
    catch (error) { if (error.code === "ESRCH") process.kill(-group, "SIGKILL"); }
  }
}, 1000).unref();
