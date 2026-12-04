import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { WorkspaceTerminal, WorkspaceTerminalFactory } from "@adc/tool-runtime";

const unavailable = (message: string) => Object.assign(new Error(message), {
  workspaceCode: "unavailable", retryable: false
});

/** One helper per PTY keeps native-addon failure out of the device daemon. */
export class NativeTerminalFactory implements WorkspaceTerminalFactory {
  readonly mode = "pty" as const;

  constructor(private readonly options: { worker?: string; startupTimeoutMs?: number } = {}) {}

  async create(input: Parameters<WorkspaceTerminalFactory["create"]>[0]): Promise<WorkspaceTerminal> {
    if (input.backend !== "local")
      throw unavailable("Managed SSH terminals require a remote ADC Node. Select its directory instead.");
    const worker = this.options.worker ?? fileURLToPath(new URL(
      import.meta.url.endsWith(".ts") ? "./native-terminal-worker.ts" : "./native-terminal-worker.mjs",
      import.meta.url
    ));
    const child = fork(worker, [], {
      execArgv: worker.endsWith(".ts") ? ["--import", "tsx"] : [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true
    });
    let closed = false, exited = false, ready = false, queuedBytes = 0, diagnostics = "";
    let startupTimer: NodeJS.Timeout, closeTimer: NodeJS.Timeout | undefined;
    let resolveReady: () => void, rejectReady: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      resolveReady = resolve; rejectReady = reject;
    });
    const exit = (code: number | null, signal: string | null) => {
      if (exited) return;
      exited = true;
      clearTimeout(startupTimer);
      if (!ready) rejectReady(unavailable(`Native terminal could not start.${diagnostics ? ` ${diagnostics}` : ""}`));
      else input.onExit(code, signal);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      if (child.connected) child.send({ type: "close" }, () => {});
      closeTimer = setTimeout(() => child.kill("SIGKILL"), 2500);
      closeTimer.unref();
    };
    const fail = (message: string) => {
      diagnostics = message.slice(-4096);
      close();
      exit(null, null);
    };
    child.stderr?.on("data", bytes => { diagnostics = (diagnostics + bytes.toString()).slice(-4096); });
    child.on("error", error => fail(error.message));
    child.on("message", (value: unknown) => {
      if (!value || typeof value !== "object" || !("type" in value)) return fail("Invalid terminal helper response.");
      const frame = value as { type: string; data?: string; exitCode?: number; signal?: string; message?: string };
      if (frame.type === "ready" && !ready && !exited) {
        ready = true; clearTimeout(startupTimer); resolveReady();
      } else if (frame.type === "output" && ready && !exited && typeof frame.data === "string") {
        input.onOutput("stdout", Buffer.from(frame.data, "base64"));
      } else if (frame.type === "exit") {
        exit(frame.exitCode ?? null, frame.signal ?? null);
      } else if (frame.type === "error") {
        fail(frame.message ?? "Native terminal failed.");
      } else {
        fail("Unexpected terminal helper response.");
      }
    });
    child.once("close", (code, signal) => { clearTimeout(closeTimer); exit(code, signal); });
    startupTimer = setTimeout(() => fail("Native terminal startup timed out."), this.options.startupTimeoutMs ?? 10000);
    child.send({ type: "start", cwd: input.cwd, columns: input.columns, rows: input.rows },
      error => { if (error) fail(error.message); });
    await started;
    const send = (frame: object, bytes = 0) => {
      if (closed || exited || !child.connected)
        throw unavailable("Terminal has exited. Create a new terminal explicitly.");
      if (queuedBytes + bytes > 256 * 1024) {
        fail("Terminal input buffer is full.");
        throw unavailable("Terminal input buffer is full.");
      }
      queuedBytes += bytes;
      child.send(frame, error => {
        queuedBytes -= bytes;
        if (error) fail(error.message);
      });
    };
    return {
      terminalId: input.terminalId,
      generation: randomBytes(24).toString("hex"),
      resizeSupported: true,
      write: data => send({ type: "input", data: data.toString("base64") }, data.length),
      resize: (columns, rows) => send({ type: "resize", columns, rows }, 32),
      close
    };
  }
}
