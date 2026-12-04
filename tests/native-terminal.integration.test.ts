import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { NativeTerminalFactory } from "../apps/node/src/native-terminal.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function eventually(check: () => boolean | Promise<boolean>, label: string) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await new Promise(done => setTimeout(done, 20));
  }
  throw new Error(`Timed out: ${label}`);
}
async function open() {
  const cwd = await mkdtemp(join(tmpdir(), "adc-native-pty-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const output: Buffer[] = [], exits: Array<{ code: number | null; signal: string | null }> = [];
  const terminal = await new NativeTerminalFactory().create({
    terminalId: "native-test", cwd, columns: 93, rows: 31, rootId: "root_test", backend: "local",
    onOutput: (_stream, data) => output.push(data),
    onExit: (code, signal) => exits.push({ code, signal })
  });
  cleanups.push(async () => {
    terminal.close();
    await eventually(() => exits.length === 1, "terminal cleanup");
  });
  return { cwd, terminal, text: () => Buffer.concat(output).toString("utf8"), exits };
}
const posix = it.skipIf(process.platform === "win32");
posix("supports real TTY, resize, split UTF-8 input and interrupt in an independent helper", async () => {
  const { terminal, text, cwd } = await open();
  terminal.write(Buffer.from("test -t 0 && printf '\\n%s%s\\n' NATIVE_ TTY; stty size\n"));
  await eventually(() => /\r?\nNATIVE_TTY\r?\n/.test(text()) && /\r?\n31 93\r?\n/.test(text()), "real TTY");
  terminal.resize(117, 42);
  terminal.write(Buffer.from("stty size\n"));
  await eventually(() => /\r?\n42 117\r?\n/.test(text()), "PTY resize");
  const command = Buffer.from("printf '%s' '中文终端🧪' > unicode.txt\n");
  const split = command.indexOf(Buffer.from("中")) + 1;
  terminal.write(command.subarray(0, split));
  terminal.write(command.subarray(split));
  await eventually(async () => await readFile(join(cwd, "unicode.txt"), "utf8").catch(() => "") === "中文终端🧪", "split UTF-8");
  terminal.write(Buffer.from("printf '\\n%s%s\\n' INTERRUPT_ READY; sleep 60\n"));
  await eventually(() => /\r?\nINTERRUPT_READY\r?\n/.test(text()), "running foreground job");
  terminal.write(Buffer.from("\x03"));
  terminal.write(Buffer.from("printf '\\n%s%s\\n' INTERRUPT_ OK\n"));
  await eventually(() => /\r?\nINTERRUPT_OK\r?\n/.test(text()), "Ctrl+C returns to shell");
});
posix("closes shell and foreground job and rejects input after close", async () => {
  const { terminal, cwd, exits } = await open();
  terminal.write(Buffer.from("printf '%s' $$ > shell.pid; sleep 60 & printf '%s' $! > job.pid; wait\n"));
  const pid = async (file: string) => Number(await readFile(join(cwd, file), "utf8").catch(() => ""));
  await eventually(async () => await pid("shell.pid") > 1 && await pid("job.pid") > 1, "job started");
  const shell = await pid("shell.pid"), job = await pid("job.pid");
  const alive = (value: number) => { try { process.kill(value, 0); return true; } catch { return false; } };
  terminal.close();
  expect(() => terminal.write(Buffer.from("echo no\n"))).toThrow(/exited/i);
  await eventually(() => !alive(shell) && !alive(job), "shell and job reaped");
  await eventually(() => exits.length === 1, "one exit event");
});
posix("helper startup failure leaves another terminal operational", async () => {
  const { terminal, cwd, text } = await open();
  const worker = join(cwd, "failing-worker.mjs");
  await writeFile(worker, "process.exit(17);\n");
  await expect(new NativeTerminalFactory({ worker }).create({
    terminalId: "failure", cwd, rootId: "root_test", backend: "local", columns: 80, rows: 24,
    onOutput() {}, onExit() {}
  })).rejects.toThrow(/could not start/);
  terminal.write(Buffer.from("printf '\\n%s%s\\n' OTHER_ HEALTHY\n"));
  await eventually(() => /\r?\nOTHER_HEALTHY\r?\n/.test(text()), "unrelated terminal survives");
});
it("does not reinterpret a managed SSH root as the local filesystem", async () => {
  await expect(new NativeTerminalFactory().create({
    terminalId: "ssh", cwd: tmpdir(), rootId: "root_test", backend: "managed-ssh",
    columns: 80, rows: 24, onOutput() {}, onExit() {}
  })).rejects.toMatchObject({ workspaceCode: "unavailable" });
});
it.skipIf(process.platform !== "win32")("starts the Windows console with native ConPTY", async () => {
  const { terminal, text } = await open();
  terminal.resize(100, 40);
  terminal.write(Buffer.from("echo ADC_CONPTY_READY\r"));
  await eventually(() => /\r?\nADC_CONPTY_READY\r?\n/.test(text()), "ConPTY console output");
});
