import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AdcClient } from "../packages/client/src/index.ts";
import { NodeApiClient, generateNodeKeyPair } from "../packages/client/src/node.ts";
import { createWorkspaceConnection, type WorkspaceWebSocketConstructor } from "../packages/client/src/workspace.ts";
import { MemoryStore, WorkspaceStore } from "../packages/db/src/index.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";
import { createControlPlane } from "../apps/control-plane/src/app.ts";
import { accessFixture } from "./helpers/access-fixture.ts";
import { createSdkTransport } from "../packages/harness-core/src/index.ts";
import { createScopedConnectionService } from "../packages/harness-core/src/connection.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
function eventually(check: () => boolean, timeout = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (check()) { clearInterval(timer); resolve(); }
      else if (Date.now() - started > timeout) { clearInterval(timer); reject(new Error("Condition timed out")); }
    }, 20);
  });
}
describe("formal Workspace", () => {
  it("keeps Workspace absent when disabled and denies a tools credential without human consent", async () => {
    const access = accessFixture({ cookie: "test-session", agents: { scoped: { accountId: "acct_primary", grantId: "grant_example" } } });
    const app = await createControlPlane({ store: new MemoryStore(), access });
    cleanup.push(() => app.close());
    expect((await app.inject({ method: "POST", url: "/api/v1/workspace/sessions",
      headers: { authorization: "Bearer scoped" }, payload: {} })).statusCode).toBe(404);
    const enabled = await createControlPlane({ store: new MemoryStore(), access,
      workspaceEnabled: true, workspaceMetadata: new WorkspaceStore() });
    cleanup.push(() => enabled.close());
    expect((await enabled.inject({ method: "POST", url: "/api/v1/workspace/sessions",
      headers: { authorization: "Bearer scoped" }, payload: { consentId: "none" } })).statusCode).toBe(403);
    const authenticate = access.authenticate;
    access.authenticate = async request => {
      const principal = await authenticate(request);
      return principal?.kind === "agent" ? { ...principal, clientId: "old-tools-client",
        userId: "test-user", oauthBindingGeneration: "old-tools-binding", oauthScopes: ["adc:tools"] } : principal;
    };
    expect((await enabled.inject({ method: "POST", url: "/api/v1/workspace/consents",
      headers: { authorization: "Bearer scoped" }, payload: { nodeId: "unused", rootId: "unused" } })).statusCode).toBe(403);
  });

  it.skipIf(process.platform === "win32")("runs scoped tools and a bundled native PTY without application providers", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "adc-formal-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(resolve(root, "hello.bin"), Buffer.from([0, 255, 42, 10]));
    const store = new MemoryStore(), metadata = new WorkspaceStore();
    const access = accessFixture({ cookie: "test-session",
      agents: { scoped: { accountId: "acct_primary", grantId: "grant_example" } } });
    const authenticate = access.authenticate;
    let revoked = false;
    access.authenticate = async request => {
      const principal = await authenticate(request);
      return principal?.kind === "agent" ? { ...principal, clientId: "zioon-test",
        userId: "test-user", oauthBindingGeneration: "binding_test", oauthScopes: ["adc:tools", "adc:workspace"] } : principal;
    };
    access.identity = {
      async takeRateLimit() { return true; },
      async userForAccount() { return "test-user"; },
      async oauthBinding() { return revoked ? undefined : { accountId: "acct_primary", grantId: "grant_example" }; }
    } as any;
    let app = await createControlPlane({ store, access, workspaceEnabled: true, workspaceMetadata: metadata });
    cleanup.push(() => app.close());
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    access.origin = address;
    const owner = new AdcClient(address, { cookie: "test-session" });
    const keys = generateNodeKeyPair(), pairing = await owner.createPairingCode();
    const nodeApi = new NodeApiClient(address, undefined, keys.privateKey);
    const paired = await nodeApi.pair({ code: pairing.code, label: "PTY test", platform: process.platform as any, publicKey: keys.publicKey });
    await store.putGrant({
      grantId: "grant_example", accountId: paired.accountId, actorId: "actor_testagent", profile: "workspace-write",
      nodeIds: [paired.nodeId], rootIds: ["root_workspace"], rootAccess: "selected",
      allowedTools: ["device.list", "file.read", "file.write", "shell.exec"], createdAt: new Date().toISOString()
    });
    const daemon = new NodeDaemon({
      controlPlaneUrl: address, nodeId: paired.nodeId, accountId: paired.accountId, privateKey: keys.privateKey,
      roots: [{ rootId: "root_workspace", path: root, writable: true }], stateDirectory: resolve(root, "state"),
      pollIntervalMs: 50, workspace: { enabled: true },
      nodeVersion: "workspace-e2e"
    });
    const lifecycle = new AbortController(), nodeTask = daemon.run(lifecycle.signal);
    cleanup.push(async () => { lifecycle.abort(); await nodeTask; });
    await eventually(() => (daemon as any).workspaceTransport?.connected);
    // The Node transport waits until its signed capability poll is available.
    const scoped = createSdkTransport(address, "scoped");
    cleanup.push(async () => scoped.dispose());
    const discovery = await scoped.discover();
    expect(discovery.devices.some(device => device.nodeId === paired.nodeId)).toBe(true);
    const write = await scoped.invoke({ tool: "file.write", nodeId: paired.nodeId,
      args: { rootId: "root_workspace", path: "scoped.txt", content: "written once" },
      idempotencyKey: "formal-workspace-write", waitMs: 4000 });
    expect(write.status, JSON.stringify(write.error)).toBe("succeeded");
    expect(write.receipt?.nodeId).toBe(paired.nodeId);
    const headers = { authorization: "Bearer scoped" };
    const request = async (method: any, url: string, payload?: any) => app.inject({ method, url, headers,
      ...(payload ? { payload } : {}) });
    let consent: any;
    for (let attempt = 0; attempt < 10; attempt++) {
      consent = await request("POST", "/api/v1/workspace/consents", { nodeId: paired.nodeId,
        rootId: "root_workspace", mode: "read-write", terminal: true, ttlSeconds: 60 });
      if (consent.statusCode === 200) break;
      await new Promise(done => setTimeout(done, 50));
    }
    expect(consent.statusCode, consent.body).toBe(200);
    const consentId = consent.json().consentId;
    expect((await request("POST", "/api/v1/workspace/sessions", { consentId })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/api/v1/workspace/consents/${consentId}/decision`,
      headers: { cookie: "test-session", origin: address }, payload: { approve: true } })).statusCode).toBe(200);
    const exchanged = await request("POST", "/api/v1/workspace/sessions", { consentId });
    expect(exchanged.statusCode, exchanged.body).toBe(200);
    let session = exchanged.json();
    expect(JSON.stringify(await metadata.get(session.session.sessionId))).not.toContain(session.ticket);
    expect((await request("POST", "/api/v1/workspace/sessions", { consentId })).statusCode).toBe(403);
    let connection = createWorkspaceConnection(address, session, WebSocket as unknown as WorkspaceWebSocketConstructor);
    cleanup.push(async () => connection.close());
    await connection.connect();
    expect((await connection.readBytes("hello.bin")).data).toEqual(new Uint8Array([0, 255, 42, 10]));
    const read = await connection.readText("hello.bin");
    await connection.writeText("hello.bin", "updated", { ifMatch: read.version });
    await expect(connection.writeText("hello.bin", "stale", { ifMatch: read.version })).rejects.toMatchObject({ code: "conflict" });
    // A real SDK → router → Node upload exceeds a single frame and commits atomically.
    const large = new Uint8Array(768 * 1024 + 17).map((_, index) => index % 251);
    const progress: number[] = [];
    await connection.writeBlob("large.bin", new Blob([large]), { createOnly: true,
      onProgress: bytes => progress.push(bytes) });
    expect(progress.length).toBeGreaterThan(1);
    expect(progress.at(-1)).toBe(large.length);
    expect((await connection.readBytes("large.bin")).data).toEqual(large);
    const largeVersion = (await connection.stat("large.bin")).version;
    await connection.writeText("large.bin", "external change", { ifMatch: largeVersion });
    await expect(connection.writeBlob("large.bin", new Blob([large]), { ifMatch: largeVersion }))
      .rejects.toMatchObject({ code: "conflict" });
    expect((await connection.readText("large.bin")).text).toBe("external change");
    const cancelled = new AbortController();
    await expect(connection.writeBlob("cancelled.bin", new Blob([large]), { createOnly: true,
      signal: cancelled.signal, onProgress: () => cancelled.abort() })).rejects.toMatchObject({ code: "unavailable" });
    await expect(connection.stat("cancelled.bin")).rejects.toMatchObject({ code: "not_found" });
    let output = "", sequence = 0;
    connection.onTerminalOutput(event => { output += new TextDecoder().decode(event.data); sequence = event.sequence; });
    const terminal = await connection.createTerminal({ columns: 133, rows: 43 });
    expect(terminal).toMatchObject({ mode: "pty", resizeSupported: true });
    await connection.terminalInput(terminal.terminalId, "test -t 0 && printf '\\n%s%s\\n' ADC_ TTY_OK; stty size\n");
    await eventually(() => /\r?\nADC_TTY_OK\r?\n/.test(output) && /\r?\n43 133\r?\n/.test(output));
    await connection.resizeTerminal(terminal.terminalId, 147, 51);
    await connection.terminalInput(terminal.terminalId, "stty size\n");
    await eventually(() => /\r?\n51 147\r?\n/.test(output));
    await connection.terminalInput(terminal.terminalId, "sleep 30\n");
    await new Promise(done => setTimeout(done, 100));
    await connection.terminalInput(terminal.terminalId, "\x03");
    await connection.terminalInput(terminal.terminalId, "printf '\\n%s%s\\n' ADC_ CTRL_C_OK\n");
    await eventually(() => /\r?\nADC_CTRL_C_OK\r?\n/.test(output));
    connection.close();
    const oldSession = session;
    session = (await request("POST", `/api/v1/workspace/sessions/${session.session.sessionId}/ticket`, {})).json();
    const staleConnection = createWorkspaceConnection(address, oldSession, WebSocket as unknown as WorkspaceWebSocketConstructor);
    await expect(staleConnection.connect()).rejects.toMatchObject({ code: "unavailable" });
    connection = createWorkspaceConnection(address, session, WebSocket as unknown as WorkspaceWebSocketConstructor);
    await connection.connect();
    connection.onTerminalOutput(event => { output += new TextDecoder().decode(event.data); });
    const attached = await connection.attachTerminal(terminal.terminalId, sequence);
    expect(attached).toMatchObject({ terminalId: terminal.terminalId, generation: terminal.generation });
    await connection.terminalInput(terminal.terminalId, "printf '\\n%s%s\\n' ADC_ REATTACH_OK\n");
    await eventually(() => /\r?\nADC_REATTACH_OK\r?\n/.test(output));
    connection.close();
    await app.close();
    app = await createControlPlane({ store, access, workspaceEnabled: true, workspaceMetadata: metadata });
    await app.listen({ host: "127.0.0.1", port: Number(new URL(address).port) });
    await eventually(() => (daemon as any).workspaceTransport?.connected);
    connection = createWorkspaceConnection(address, session, WebSocket as unknown as WorkspaceWebSocketConstructor);
    await connection.connect();
    connection.onTerminalOutput(event => { output += new TextDecoder().decode(event.data); });
    await connection.attachTerminal(terminal.terminalId, sequence);
    await connection.terminalInput(terminal.terminalId, "printf '\\n%s%s\\n' ADC_ ROUTER_RESTART_OK\n");
    await eventually(() => /\r?\nADC_ROUTER_RESTART_OK\r?\n/.test(output));
    if (process.env.ZIOON_MIGRATION_TEST_ROOT) {
      const load = (path: string) => import(pathToFileURL(resolve(process.env.ZIOON_MIGRATION_TEST_ROOT!, path)).href);
      const { createAdcWorkspaceService } = await load("apps/runtime/src/adc-workspace-service.mjs");
      const { createAdcWorkspaceHttpHandler } = await load("apps/runtime/src/adc-workspace-http-handler.mjs");
      const { ExecutionResourceRouter } = await load("apps/runtime/src/execution-resource-router.mjs");
      const { createRuntimeServer } = await load("apps/runtime/src/server.mjs");
      const { createAdcWorkspaceBrowser } = await load("src/runtime/adc-workspace-client.mjs");
      const { createAdcFileProvider } = await load("src/runtime/adc-file-provider.mjs");
      const state = new Map<string, any>();
      const namespace = (name: string) => ({
        read: async () => structuredClone(state.get(name) || { generation: 1,
          connection: { accessToken: "scoped", clientId: "zioon-test", expiresAt: Date.now() + 3_600_000 } }),
        put: async (_key: string, value: any) => { state.set(name, structuredClone(value)); }
      });
      const official = createScopedConnectionService({ config: { serviceUrl: address }, state: { namespace } });
      const resource = { id: "erb_01234567890123456789012345678901", provider: "adc", revision: 1, state: "active",
        providerNodeId: paired.nodeId, rootId: "root_workspace", rootPath: root,
        platform: process.platform, adcAccountId: paired.accountId, connectionGeneration: 1, label: "Real local PTY" };
      const resourceStore = { get: async (principal: any, id: string) => principal.user.id === "test-user" && id === resource.id ? resource : null,
        list: async (principal: any) => principal.user.id === "test-user" ? [resource] : [] };
      const router = new ExecutionResourceRouter({ connection: official, store: resourceStore, delegated: {}, enabled: true });
      const workspaces = createAdcWorkspaceService({ connection: official, router, store: resourceStore, enabled: true, authorize: async () => {} });
      const unavailable = async () => { throw new Error("Fixture store method was unexpectedly used"); };
      const runStore = Object.fromEntries(["get", "getEvents", "listSessions", "createSession", "forkSession", "getSession",
        "getSessionMessages", "getSessionTranscript", "appendSessionMessages"].map(name => [name, unavailable]));
      const runtime = createRuntimeServer({ executor: { execute: unavailable }, runs: runStore,
        accessControl: { authorizeRuntimeRequest: async (request: any) => ({
          kind: "account", user: { id: request.headers["x-test-user"] || "test-user" }, space: { id: "workspace-test" }
        }) }, serviceHttpHandlers: [createAdcWorkspaceHttpHandler({ service: workspaces })] });
      cleanup.push(() => runtime.close());
      const runtimeAddress = await runtime.start();
      const browser = createAdcWorkspaceBrowser({ runtimeBaseUrl: runtimeAddress.url, WebSocketImpl: WebSocket });
      cleanup.push(async () => browser.dispose());
      const zioonConsent = await browser.consent({ resourceBindingId: resource.id, mode: "read-write", terminal: true });
      await expect(browser.exchange(zioonConsent.consentId)).rejects.toMatchObject({ status: 403 });
      expect((await app.inject({ method: "POST", url: `/api/v1/workspace/consents/${zioonConsent.consentId}/decision`,
        headers: { cookie: "test-session", origin: address }, payload: { approve: true } })).statusCode).toBe(200);
      // Simulate a lost Runtime response after the one-time ADC exchange.
      const acceptedWorkspace = await browser.api(`/v1/adc-workspaces/consents/${zioonConsent.consentId}/exchange`, {});
      const workspace = await browser.exchange(zioonConsent.consentId);
      expect(workspace.metadata.id).toBe(acceptedWorkspace.session.sessionId);
      const zioonTerminal = await browser.createTerminal(workspace, { columns: 101, rows: 37 });
      expect(zioonTerminal.id).toMatch(/^adc-terminal-/);
      expect((await browser.api("/v1/adc-workspaces")).terminals).toHaveLength(1);
      const provider = createAdcFileProvider(workspace.metadata, `adc:${workspace.metadata.id}`, { browser });
      const roots = await provider.listRoots(), entries = await provider.listChildren(roots[0]);
      expect(entries.children.find((entry: any) => entry.name === "state").kind).toBe("directory");
      let zioonOutput = "";
      const transport = browser.connectTerminal(zioonTerminal, 101, 37);
      transport.onData((text: string) => { zioonOutput += text; });
      await transport.ready;
      // File browsing shares the same SDK connection and must not steal the PTY.
      expect((await provider.readFile(entries.children.find((entry: any) => entry.name === "scoped.txt"))).content).toBe("written once");
      transport.send("test -t 0 && printf '\\n%s%s\\n' ZIOON_ SDK_OK; stty size\n");
      await eventually(() => /\r?\nZIOON_SDK_OK\r?\n/.test(zioonOutput) && /\r?\n37 101\r?\n/.test(zioonOutput));
      const stolen = await fetch(`${runtimeAddress.url}/v1/adc-workspaces/terminals/${zioonTerminal.id}`, { headers: { "x-test-user": "other-user" } });
      expect(stolen.status).toBe(403);
      expect(JSON.stringify([...state.values()])).not.toContain(workspace.connection.session.ticket);
      transport.dispose();
      await browser.close(workspace.metadata.id);
      expect((await browser.api("/v1/adc-workspaces")).terminals).toHaveLength(0);
    }
    revoked = true;
    await expect(connection.terminalInput(terminal.terminalId, "echo forbidden\n")).rejects.toMatchObject({ code: "unavailable" });
    expect((await metadata.get(session.session.sessionId)).state).toBe("closed");
  }, 40000);
});
