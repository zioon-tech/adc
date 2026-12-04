import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { spawn, type IPty } from "node-pty";

let terminal: IPty | undefined, closing = false, pendingOutput = 0;
let forceTimer: NodeJS.Timeout | undefined;
const decoder = new StringDecoder("utf8");
const send = (value: object, done?: () => void) => {
  if (!process.connected || !process.send) { stop(); return; }
  process.send(value, error => { if (error) stop(); else done?.(); });
};
function stop() {
  if (closing) return;
  closing = true;
  if (!terminal) { process.exit(0); return; }
  try { terminal.kill(); } catch { /* The PTY may have just exited. */ }
  forceTimer = setTimeout(() => {
    try { terminal?.kill("SIGKILL"); } catch { /* Already gone. */ }
    process.exit(0);
  }, 1500);
}
function fail(error: unknown) {
  send({ type: "error", message: error instanceof Error ? error.message : String(error) }, stop);
}
process.on("disconnect", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("message", (value: unknown) => {
  if (closing) return;
  try {
    if (!value || typeof value !== "object" || !("type" in value)) throw new Error("Invalid terminal request.");
    const frame = value as { type: string; cwd?: string; columns?: number; rows?: number; data?: string };
    if (frame.type === "close") { stop(); return; }
    if (frame.type === "start" && !terminal) {
      if (typeof frame.cwd !== "string" || !Number.isInteger(frame.columns) || !Number.isInteger(frame.rows))
        throw new Error("Invalid terminal start parameters.");
      const windows = process.platform === "win32";
      const shell = windows ? process.env.ComSpec ?? "cmd.exe" : process.env.SHELL ?? "/bin/sh";
      terminal = spawn(shell, windows ? [] : ["-l"], {
        name: "xterm-256color", cwd: frame.cwd, cols: frame.columns!, rows: frame.rows!,
        env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        encoding: windows ? "utf8" : null
      });
      terminal.onData(data => {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        pendingOutput += bytes.length;
        if (pendingOutput >= 256 * 1024) terminal!.pause();
        send({ type: "output", data: bytes.toString("base64") }, () => {
          pendingOutput -= bytes.length;
          if (!closing && pendingOutput < 128 * 1024) terminal!.resume();
        });
      });
      terminal.onExit(({ exitCode, signal }) => {
        closing = true;
        clearTimeout(forceTimer);
        const signalName = signal ? Object.entries(constants.signals).find(([, number]) => number === signal)?.[0] : null;
        send({ type: "exit", exitCode, signal: signalName ?? null }, () => process.exit(0));
        if (!process.connected) process.exit(0);
      });
      send({ type: "ready" });
    } else if (frame.type === "input" && terminal && typeof frame.data === "string") {
      if (frame.data.length > 90_000) throw new Error("Terminal input exceeds the frame limit.");
      const bytes = Buffer.from(frame.data, "base64");
      terminal.write(process.platform === "win32" ? decoder.write(bytes) : bytes);
    } else if (frame.type === "resize" && terminal) {
      if (!Number.isInteger(frame.columns) || !Number.isInteger(frame.rows)
        || frame.columns! < 1 || frame.columns! > 1000 || frame.rows! < 1 || frame.rows! > 1000)
        throw new Error("Invalid terminal dimensions.");
      terminal.resize(frame.columns!, frame.rows!);
    } else throw new Error("Unexpected terminal request.");
  } catch (error) { fail(error); }
});
