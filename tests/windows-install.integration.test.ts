import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { windowsInstallCommand } from "../packages/client/src/install-command.ts";

// This exercises Windows executable sharing and cmd launchers, not a POSIX emulation.
describe.runIf(process.platform === "win32")("Windows release installation", () => {
  it("installs once, survives an occupied runtime and repairs an incomplete release", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "adc-windows-install-"));
    const program = resolve(directory, "Owner's 中文 $data", "program");
    const bin = resolve(directory, "bin");
    const config = resolve(directory, "config", "node.json");
    const calls = resolve(directory, "calls.jsonl");
    const childPid = resolve(directory, "runtime-holder.pid");
    const name = "adc-test-win32-x64";
    const fixture = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
if (process.argv[2] === "setup") {
  appendFileSync(process.env.ADC_TEST_CALLS, JSON.stringify({
    runtime: process.execPath, args: process.argv.slice(2)
  }) + "\\n");
  mkdirSync(dirname(process.env.ADC_NODE_CONFIG), { recursive: true });
  if (!existsSync(process.env.ADC_NODE_CONFIG))
    writeFileSync(process.env.ADC_NODE_CONFIG, '{"nodeId":"test-device"}');
  if (process.env.ADC_TEST_FAIL_SETUP === "1") process.exit(7);
  if (!existsSync(process.env.ADC_TEST_HOLDER_PID)) {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, stdio: "ignore", windowsHide: true
    });
    writeFileSync(process.env.ADC_TEST_HOLDER_PID, String(holder.pid));
    holder.unref();
  }
} else {
  console.log("test-cli");
}
`;
    const archive = zipSync({
      "runtime/bin/node.exe": new Uint8Array(await readFile(process.execPath)),
      "lib/adc-node.mjs": new TextEncoder().encode(fixture),
      "lib/adc.mjs": new TextEncoder().encode(fixture),
      "release.json": new TextEncoder().encode('{"version":"test"}')
    });
    const template = await readFile(resolve(import.meta.dirname, "../deploy/install.ps1"), "utf8");
    const installer = template
      .replace("@ADC_DOWNLOAD_URL@", "''")
      .replace("@ADC_ARCHIVES@", `'win32-x64' = @{ File = '${name}.zip'; Sha256 = '${createHash("sha256").update(archive).digest("hex")}' }`);
    const server = createServer((request, response) => {
      if (request.url === "/install.ps1") {
        response.setHeader("Content-Type", "text/plain");
        response.end(installer);
      } else if (request.url === `/${name}.zip`) response.end(archive);
      else { response.statusCode = 404; response.end(); }
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const origin = `http://127.0.0.1:${address.port}`;
    const powershell = resolve(process.env.SystemRoot ?? "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe");
    const command = windowsInstallCommand(`${origin}/install.ps1`, {
      url: "https://devices.example.com", downloadUrl: origin, code: "test-code", noService: true
    });
    const run = (body: string, extraEnv: Record<string, string> = {}) => new Promise<{ code: number | null; output: string }>((done, reject) => {
      const child = spawn(powershell, [
        "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(body, "utf16le").toString("base64")
      ], {
        env: {
          ...process.env, ADC_INSTALL_DIR: program, ADC_BIN_DIR: bin, ADC_NODE_CONFIG: config,
          ADC_TEST_CALLS: calls, ADC_TEST_HOLDER_PID: childPid, ...extraEnv
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let output = "";
      child.stdout.on("data", data => { output += data; });
      child.stderr.on("data", data => { output += data; });
      child.once("error", reject);
      child.once("close", code => done({ code, output }));
    });
    try {
      // Keep the test from altering the machine's permanent user PATH.
      const body = `$ErrorActionPreference='Stop'; $old=[Environment]::GetEnvironmentVariable('Path','User'); try { ${command}; adc --version; adc-node status } finally { [Environment]::SetEnvironmentVariable('Path',$old,'User') }`;
      const installed = await run(body);
      expect(installed.code, installed.output).toBe(0);
      expect(installed.output).toContain("Commands are ready");
      const first = JSON.parse((await readFile(calls, "utf8")).trim());
      expect(first.runtime).toBe(resolve(program, "releases", name, "runtime/bin/node.exe"));
      expect(first.args).toContain("--no-service");
      const identity = await readFile(config, "utf8");
      const repeated = await run(body);
      expect(repeated.code, repeated.output).toBe(0);
      expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
      expect(await readFile(config, "utf8")).toBe(identity);
      expect((await readdir(program)).filter(file => file.startsWith(".current."))).toEqual([]);

      // A failed older Move-Item can leave a release directory with only some files.
      await rm(resolve(program, "releases", name, "lib/adc.mjs"));
      const repaired = await run(body);
      expect(repaired.code, repaired.output).toBe(0);
      const selected = (await readFile(resolve(program, "current.txt"), "utf8")).trim();
      expect(selected).not.toBe(name);
      expect(await readFile(resolve(program, "releases", selected, "lib/adc.mjs"), "utf8")).toBe(fixture);
      expect(await readFile(config, "utf8")).toBe(identity);

      // Leave a valid older pointer and force setup to fail after selecting the
      // complete release. Both activation and rollback must work under PS 5.1.
      await writeFile(resolve(program, "current.txt"), name);
      const failed = await run(body, { ADC_TEST_FAIL_SETUP: "1" });
      expect(failed.code, failed.output).not.toBe(0);
      expect(failed.output).toContain("The previous release was restored");
      expect((await readFile(resolve(program, "current.txt"), "utf8")).trim()).toBe(name);
      expect(await readFile(config, "utf8")).toBe(identity);
      expect((await readdir(program)).filter(file => file.startsWith(".current."))).toEqual([]);
    } finally {
      try { process.kill(Number(await readFile(childPid, "utf8"))); } catch { /* Already exited. */ }
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
      await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }, 90_000);
});
