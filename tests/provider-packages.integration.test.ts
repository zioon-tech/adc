import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { zipSync } from "fflate";
import { generateNodeKeyPair } from "../packages/client/src/node.ts";
import { ConfigSchema, type McpProviderConfig } from "../apps/node/src/config.ts";
import {
  installProviderPackage,
  activateProviderPackage,
  listProviderVersions
} from "../apps/node/src/provider-packages.ts";
import { McpProviderManager } from "../apps/node/src/mcp-providers.ts";
import { NativeTerminalFactory } from "../apps/node/src/native-terminal.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error("Expected real process response did not arrive.");
}
async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "adc-provider-package-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const config = ConfigSchema.parse({
    controlPlaneUrl: "http://127.0.0.1:8787",
    nodeId: "node_test",
    accountId: "acct_test",
    ...generateNodeKeyPair(),
    stateDirectory: directory,
    roots: []
  });
  return { directory, config };
}
async function archive(directory: string, version: string, mode = "echo", providerId = "fixture") {
  // Minimal wire-level MCP server, with no dependency on this source tree.
  const source = Buffer.from(`
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)}, version = ${JSON.stringify(version)};
for await (const line of createInterface({ input: process.stdin })) {
 const r = JSON.parse(line); if (r.id === undefined || mode === "hang") continue;
 let result;
 if (r.method === "initialize") result = { protocolVersion: r.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version } };
 else if (r.method === "tools/list") result = { tools: [{ name: "echo", inputSchema: { type: "object", properties: { message: { type: "string" } } } }], ...(mode === "cursor" ? { nextCursor: "same" } : {}) };
 else if (r.method === "tools/call") result = { content: [{ type: "text", text: version + ":" + r.params.arguments.message }], structuredContent: { pid: process.pid } };
 else result = {};
 process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }) + "\\n");
}
`);
  const manifest = {
    formatVersion: 1,
    adcApi: 1,
    providerId,
    name: "Independent fixture",
    version,
    runtime: "node",
    entry: "server.mjs",
    files: { "server.mjs": { size: source.length, sha256: digest(source) } }
  };
  const files = { "server.mjs": source, "provider.json": Buffer.from(JSON.stringify(manifest)) };
  const bytes = zipSync(files);
  const path = join(directory, `${providerId}-${version}.zip`);
  await writeFile(path, bytes);
  return { path, sha256: digest(bytes), files };
}
function manager(timeout = 5000) {
  const value = new McpProviderManager(undefined, 30_000, timeout);
  cleanups.push(() => value.close());
  return value;
}
const currentHash = (config: McpProviderConfig) =>
  config.transport === "stdio" ? config.package?.sha256 : undefined;

it("installs, upgrades and rolls back real MCP releases without restarting an unrelated provider or PTY", async () => {
  const { directory, config } = await fixture();
  const one = await archive(directory, "1.0.0"),
    two = await archive(directory, "2.0.0");
  const other = await archive(directory, "1.0.0", "echo", "other");
  const first = await installProviderPackage(config, one.path, one.sha256);
  config.mcpProviders = [first, await installProviderPackage(config, other.path, other.sha256)];
  const providers = manager();
  await providers.update(config.mcpProviders);
  const originalOther = providers
    .capabilities()
    .find((tool) => tool.provider?.providerId === "other")!;
  const otherProcess = (await providers.execute(originalOther.name, { message: "before" })).output
    .structuredContent;
  const output: Buffer[] = [];
  let exited = false;
  const terminal = await new NativeTerminalFactory().create({
    terminalId: "upgrade-isolation",
    cwd: directory,
    rootId: "root_test",
    backend: "local",
    columns: 80,
    rows: 24,
    onOutput: (_, data) => output.push(data),
    onExit: () => {
      exited = true;
    }
  });
  cleanups.push(async () => {
    terminal.close();
    await eventually(() => exited);
  });
  const upgraded = await installProviderPackage(config, two.path, two.sha256);
  expect(upgraded.transport === "stdio" && upgraded.package?.previousSha256).toBe(one.sha256);
  config.mcpProviders[0] = upgraded;
  await providers.update(config.mcpProviders);
  const tool = providers.capabilities().find((tool) => tool.provider?.providerId === "fixture")!;
  expect((await providers.execute(tool.name, { message: "new" })).output).toMatchObject({
    content: [{ text: "2.0.0:new" }]
  });
  expect(
    (await providers.execute(originalOther.name, { message: "still-running" })).output
  ).toMatchObject({ content: [{ text: "1.0.0:still-running" }], structuredContent: otherProcess });
  const rolledBack = await activateProviderPackage(config, "fixture", one.sha256);
  config.mcpProviders[0] = rolledBack;
  await providers.update(config.mcpProviders);
  expect((await providers.execute(tool.name, { message: "restored" })).output).toMatchObject({
    content: [{ text: "1.0.0:restored" }]
  });
  expect(currentHash(rolledBack)).toBe(one.sha256);
  expect(await listProviderVersions(config, "fixture")).toHaveLength(2);
  if (process.platform === "win32") terminal.write(Buffer.from("echo PROVIDER_ISOLATION_OK\r"));
  else terminal.write(Buffer.from("printf '\\n%s%s\\n' PROVIDER_ ISOLATION_OK\n"));
  await eventually(() => /\r?\nPROVIDER_ISOLATION_OK\r?\n/.test(Buffer.concat(output).toString()));
  expect(exited).toBe(false);
}, 20_000);

it("supports owner CLI installation, idempotent preparation, rollback and removal with preserved roots", async () => {
  const { directory, config } = await fixture();
  config.roots = [{ rootId: "root_owner", path: directory, writable: true }];
  const configFile = join(directory, "test-node.json");
  await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  const one = await archive(directory, "1.0.0"),
    two = await archive(directory, "2.0.0");
  const cli = async (args: string[]) => {
    const entry =
      process.env.ADC_PROVIDER_TEST_CLI ||
      fileURLToPath(new URL("../apps/node/src/main.ts", import.meta.url));
    const result = await promisify(execFile)(
      process.env.ADC_PROVIDER_TEST_NODE || process.execPath,
      [...(entry.endsWith(".ts") ? ["--import", "tsx"] : []), entry, "mcp", ...args],
      { env: { ...process.env, ADC_NODE_CONFIG: configFile }, timeout: 15_000 }
    );
    return JSON.parse(result.stdout);
  };
  await cli(["install", one.path, "--sha256", one.sha256]);
  await cli(["install", two.path, "--sha256", two.sha256]);
  await cli(["install", two.path, "--sha256", two.sha256]);
  expect((await cli(["list"])).providers[0].package.previousSha256).toBe(one.sha256);
  expect((await cli(["rollback", "fixture"])).package.sha256).toBe(one.sha256);
  expect((await cli(["versions", "fixture"])).versions).toHaveLength(2);
  await cli(["remove", "fixture"]);
  expect((await cli(["list"])).providers).toEqual([]);
  expect(JSON.parse(await readFile(configFile, "utf8")).roots).toEqual(config.roots);
}, 20_000);

it("rejects archive tampering, traversal and modified installed files before activation", async () => {
  const { directory, config } = await fixture();
  const good = await archive(directory, "1.0.0");
  await expect(installProviderPackage(config, good.path, "0".repeat(64))).rejects.toThrow(/SHA256/);
  const bad = zipSync({ ...good.files, "../outside": Buffer.from("escape") });
  const badPath = join(directory, "invalid.zip");
  await writeFile(badPath, bad);
  await expect(installProviderPackage(config, badPath, digest(bad))).rejects.toThrow(/path/);
  const installed = await installProviderPackage(config, good.path, good.sha256);
  if (installed.transport !== "stdio") throw new Error("Expected stdio provider.");
  await writeFile(installed.args[0]!, "process.exit(1);");
  await expect(activateProviderPackage(config, "fixture", good.sha256)).rejects.toThrow(
    /file changed/
  );
  expect(config.mcpProviders).toEqual([]);
});

it("rejects unhealthy upgrades while the active provider continues serving tools", async () => {
  const { directory, config } = await fixture();
  const good = await archive(directory, "1.0.0"),
    bad = await archive(directory, "2.0.0", "cursor");
  config.mcpProviders = [await installProviderPackage(config, good.path, good.sha256)];
  const providers = manager();
  await providers.update(config.mcpProviders);
  await expect(installProviderPackage(config, bad.path, bad.sha256)).rejects.toThrow(
    /health check failed/
  );
  expect(currentHash(config.mcpProviders[0]!)).toBe(good.sha256);
  expect(
    (await providers.execute(providers.capabilities()[0]!.name, { message: "ok" })).succeeded
  ).toBe(true);
});

it("keeps native device polling responsive while a real provider never answers initialization", async () => {
  const { directory, config } = await fixture();
  const hung = await archive(directory, "1.0.0", "hang");
  const path = join(directory, "hung.mjs");
  await writeFile(path, hung.files["server.mjs"]);
  const providers = manager(250);
  const hanging: McpProviderConfig = {
    providerId: "hung",
    name: "Hung fixture",
    transport: "stdio",
    command: process.execPath,
    args: [path],
    env: {}
  };
  const daemon = new NodeDaemon({
    ...config,
    mcpProviders: [hanging],
    mcpProviderManager: providers
  });
  const poll = vi.spyOn(daemon.api, "poll").mockResolvedValue({ dispatch: null });
  const started = Date.now();
  await daemon.runOnce();
  expect(Date.now() - started).toBeLessThan(200);
  expect(poll).toHaveBeenCalledOnce();
  expect(daemon.capability().tools.some((tool) => tool.name === "shell.exec")).toBe(true);
  await providers.update([hanging]);
  expect(providers.capabilities()).toEqual([]);
});

it.runIf(Boolean(process.env.ZIOON_PROVIDER_PACKAGE_RECEIPT))(
  "runs the independent Zioon package with current ADC roots and bundled worker dependencies",
  async () => {
    const { directory, config } = await fixture();
    const receipt = JSON.parse(await readFile(process.env.ZIOON_PROVIDER_PACKAGE_RECEIPT!, "utf8"));
    const provider = await installProviderPackage(config, receipt.archivePath, receipt.sha256);
    expect(provider.transport === "stdio" && provider.args).toEqual(
      expect.arrayContaining(["--stdio"])
    );
    const providers = manager();
    await providers.update([provider]);
    const tool = providers
      .capabilities()
      .find((tool) => tool.provider?.sourceToolName === "resource_epoch")!;
    const invocation = {
      accountId: "acct_test",
      actor: { id: "owner", kind: "user" },
      invocationId: "inv_test",
      target: { nodeId: "node_test" }
    } as never;
    const args = { rootId: "root_current", path: ".", request: {} };
    const result = await providers.execute(tool.name, args, undefined, invocation, [
      { rootId: "root_current", path: directory, writable: true }
    ]);
    expect(result).toMatchObject({
      succeeded: true,
      output: { structuredContent: { generation: expect.stringMatching(/^provider:/) } }
    });
    await expect(providers.execute(tool.name, args, undefined, invocation, [])).rejects.toThrow(
      /writable ADC root/
    );
    if (provider.transport !== "stdio") throw new Error("Expected stdio.");
    const sdk = JSON.parse(
      await readFile(
        join(
          dirname(dirname(provider.args[0]!)),
          "support/node_modules/@modelcontextprotocol/sdk/package.json"
        ),
        "utf8"
      )
    );
    expect(sdk.version).toBe("1.32.2");
  },
  20_000
);
