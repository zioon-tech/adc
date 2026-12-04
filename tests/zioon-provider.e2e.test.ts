import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdcClient } from "../packages/client/src/index.ts";
import { NodeApiClient, generateNodeKeyPair } from "../packages/client/src/node.ts";
import { MemoryStore } from "../packages/db/src/index.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";
import { createControlPlane } from "../apps/control-plane/src/app.ts";
import { accessFixture } from "./helpers/access-fixture.ts";
import { createSdkTransport } from "../packages/harness-core/src/index.ts";
import { sha256 } from "../packages/policy/src/index.ts";
import { createScopedConnectionService } from "../packages/harness-core/src/connection.ts";

const zioonRoot = process.env.ZIOON_MIGRATION_TEST_ROOT;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!zioonRoot)("Zioon registered ADC Provider", () => {
  it("runs the packaged host and Skills through scoped ADC invocations, with response-loss reconciliation and stream isolation", async () => {
    const root = await realpath(await mkdtemp(resolve(tmpdir(), "zioon-provider-")));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const store = new MemoryStore();
    const access = accessFixture({ cookie: "test-session", agents: {
      scoped: { accountId: "acct_primary", grantId: "grant_provider" },
      "scoped-user-oauth-fixture": { accountId: "acct_primary", grantId: "grant_provider" },
      bob: { accountId: "acct_primary", grantId: "grant_bob" },
      "service-credential-fixture": { accountId: "acct_primary", grantId: "grant_service", credentialId: "cred_service" }
    } });
    const app = await createControlPlane({ store, access });
    cleanup.push(() => app.close());
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    access.origin = address;
    const owner = new AdcClient(address, { cookie: "test-session" });
    const keys = generateNodeKeyPair();
    const paired = await new NodeApiClient(address, undefined, keys.privateKey).pair({
      code: (await owner.createPairingCode()).code, label: "Zioon provider test",
      platform: process.platform as any, publicKey: keys.publicKey
    });
    const manifestPath = resolve(root, "roots.json");
    await writeFile(manifestPath, JSON.stringify({ roots: [{ rootId: "root_workspace", path: root, writable: true }] }));
    const daemon = new NodeDaemon({
      controlPlaneUrl: address, nodeId: paired.nodeId, accountId: paired.accountId,
      privateKey: keys.privateKey, roots: [{ rootId: "root_workspace", path: root, writable: true }],
      accessMode: "full", stateDirectory: resolve(root, "state"), pollIntervalMs: 25,
      mcpProviders: [{ providerId: "zioon", name: "Zioon", transport: "stdio",
        command: process.execPath, args: [resolve(zioonRoot!, ".migration-build/adc-provider/src/provider.mjs"),
          "--roots-manifest", manifestPath], env: {}, executionContext: "adc-v1" }]
    });
    await daemon.runOnce();
    const tools = daemon.providers.capabilities().map(tool => tool.name);
    expect(tools).toHaveLength(17);
    for (const [grantId, actorId] of [["grant_provider", "actor_alice"], ["grant_bob", "actor_bob"]]) {
      await store.putGrant({ grantId: grantId!, actorId: actorId!, accountId: paired.accountId,
        profile: "workspace-write", nodeIds: [paired.nodeId], rootIds: ["root_workspace"],
        rootAccess: "selected", allowedTools: ["device.list", "task.status", "task.result", "task.wait", "task.cancel", ...tools],
        approvalPolicy: "never", createdAt: new Date().toISOString() });
    }
    const lifecycle = new AbortController(), task = daemon.run(lifecycle.signal);
    cleanup.push(async () => { lifecycle.abort(); await task; });
    const transport = createSdkTransport(address, "scoped");
    cleanup.push(async () => transport.dispose());
    const load = (path: string) => import(pathToFileURL(resolve(zioonRoot!, path)).href);
    const { AdcExtensionHostAdapter } = await load("apps/runtime/src/adc-extension-host-adapter.mjs");
    const { ExtensionHostBridge } = await load("apps/runtime/src/marketplace/host-bridge.mjs");
    const { normalizeExtensionPackage } = await load("packages/runtime-client/src/extension-package.mjs");
    const { CancellationController } = await load("packages/runtime/dist/index.js");
    const { AdcInvocationStore } = await load("apps/runtime/src/adc-invocation-store.mjs");
    const { createPostgresTestDatabase } = await load("apps/runtime/tests/helpers/postgres-test-database.mjs");
    const database = await createPostgresTestDatabase("adc_provider");
    cleanup.push(() => database.close());
    const bindingId = "erb_" + "a".repeat(32), nodeId = `adc:${bindingId}`;
    const target = { provider: "adc", resourceBindingId: bindingId, revision: 1,
      providerNodeId: paired.nodeId, rootId: "root_workspace", connectionGeneration: 1 };
    const bindingRecord = { id: bindingId, ...target, rootPath: root };
    let loseResponse = true;
    const connection = {
      discover: () => transport.discover(),
      normalizeArgs: (_tool: any, args: any) => ({ args, argsHash: sha256(args) }),
      withTransport: async (_call: any, operation: any) => operation({
        ...transport,
        invoke: async (...args: any[]) => {
          const value = await (transport.invoke as any)(...args);
          if (loseResponse && args[0].tool.includes("extension_invoke")) {
            loseResponse = false; throw new Error("injected response loss");
          }
          return value;
        }
      })
    };
    const adapter = new AdcExtensionHostAdapter({
      router: { resolveTarget: async () => target, store: { get: async () => bindingRecord } },
      connection, invocations: new AdcInvocationStore(database.pool)
    });
    const bridge = new ExtensionHostBridge({ tools: () => { throw new Error("Legacy must not be used"); },
      adcAdapter: adapter, hasNativeHost: () => true, resolveResourceEpoch: (...args: any[]) => adapter.epoch(...args) });
    cleanup.push(() => bridge.close());
    const context = { runId: "run_provider", invocationId: "invocation_provider", target,
      principal: { version: 1, kind: "user", userId: "alice", spaceId: database.nextSpaceId(), grantId: "grant_run" },
      policy: { preset: "trusted-automation", allowedTools: ["write", "Bash"], fileRoots: [root] },
      signal: new CancellationController().signal };
    const artifact = normalizeExtensionPackage({ schemaVersion: 1, kind: "plugin",
      manifest: { slug: "adc-fixture", name: "ADC fixture", summary: "Fixture", version: "0.1.0", category: "开发", license: "MIT" },
      plugin: { id: "adc-fixture", version: "0.1.0", entries: { runtime: "./runtime.mjs" }, runtime: { apiVersion: 2 } },
      files: { "runtime.mjs": `export function activateRuntimePlugin(ctx) {
        const state = ctx.state.namespace();
        ctx.tools.registerTool({ name: "count", async invoke(_input, operation) {
          const value = (await state.read("value") || 0) + 1; await state.put("value", value);
          operation.recordUsage({ inputTokens: 3, outputTokens: 2 });
          ctx.events.emit("fixture.count", { value });
          return { value };
        }});
        ctx.tools.registerTool({ name: "slow", async invoke(_input, operation) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 10000);
            operation.signal.onCancel(() => { clearTimeout(timer); reject(new Error("cancelled")); });
          });
          await state.put("value", 999); return { value: 999 };
        }});
        ctx.models.registerProvider({ id: "stream", models: [{ id: "fixture", supportsStreaming: true }],
          request() { return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\\n\\n',
            { status: 200, headers: { "content-type": "text/event-stream" } }); }
        }); return {};
      }` } });
    const binding = { accountId: "alice", listingId: "fixture", epoch: "version:1", digest: artifact.digest,
      config: { nodeId, workspaceRoot: root } };
    const description = await bridge.ensure(binding, artifact, context);
    const input = { protocolVersion: 1, binding, hostEpoch: description.hostEpoch, action: "invoke",
      invocationId: "host_invocation_once", handle: description.handlers[0].handle, input: {}, context: {} };
    await expect(adapter.transport(input, context)).rejects.toMatchObject({ code: "adc_provider_submission_unconfirmed" });
    await adapter.transport(input, context);
    const page = await adapter.transport({ ...input, action: "poll" }, context);
    expect(page.result).toEqual({ value: 1 });
    let usage: any, notifications: any;
    expect(await bridge.invoke(binding, description, description.handlers[0], {}, {
      ...context, invocationId: "next_count", recordUsage: (value: any) => { usage = value; },
      publishEvents: (value: any) => { notifications = value; }
    })).toEqual({ value: 2 });
    expect(usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(notifications).toMatchObject([{ type: "fixture.count", payload: { value: 2 } }]);
    const chunks: any[] = [];
    for await (const event of bridge.invokeStream(binding, description,
      description.handlers.find((handler: any) => handler.kind === "model"), {}, { ...context, invocationId: "model_stream" }))
      chunks.push(event);
    expect(chunks.some(event => event.type === "headers")).toBe(true);
    expect(chunks.filter(event => event.type === "chunk").map(event => Buffer.from(event.payload, "base64").toString()).join(""))
      .toContain("hello");
    const slowInput = { ...input, invocationId: "host_slow_cancel",
      handle: description.handlers.find((handler: any) => handler.id === "slow")!.handle };
    await adapter.transport(slowInput, { ...context, invocationId: "start_slow" });
    const cancelledHost = await adapter.transport({ ...slowInput, action: "cancel" },
      { ...context, invocationId: "cancel_slow" });
    expect(cancelledHost).toMatchObject({ cancelled: true, done: true });
    const cancelledPage = await adapter.transport({ ...slowInput, action: "poll" }, context);
    expect(cancelledPage.done).toBe(true);
    expect(cancelledPage.result).not.toEqual({ value: 999 });
    // A second ADC actor cannot attach to the first actor's host even when
    // presenting the same application account/binding and epoch.
    const bob = createSdkTransport(address, "bob");
    cleanup.push(async () => bob.dispose());
    const pollTool = daemon.providers.capabilities().find(tool => tool.provider?.sourceToolName === "extension_poll")!;
    const rejected = await bob.invoke({ tool: pollTool.name, nodeId: paired.nodeId,
      args: { rootId: "root_workspace", path: "", request: { ...input, action: "poll" } },
      idempotencyKey: "bob-cannot-attach", waitMs: 4000 });
    expect(rejected.status).toBe("failed");
    expect(JSON.stringify(rejected.output)).toContain("extension_host_stale");
    await expect(adapter.transport({ ...input, binding: { ...binding, resourceEpoch: "provider:obsolete" } }, context))
      .rejects.toBeDefined();
    const { SkillExecutionService } = await load("apps/runtime/src/skill-execution-service.mjs");
    const files = { "SKILL.md": "# ADC Skill", "scripts/prepare.mjs": "console.log('ready')" };
    const contentHash = hash(JSON.stringify(files));
    const skill = { id: "skill_fixture", sourceNodeId: "source", sourcePath: "/skills/fixture", contentHash, files: Object.keys(files) };
    const skills = new SkillExecutionService({
      bundles: {
        manifest: async () => ({ files: Object.entries(files).map(([path, data]) => ({ path, bytes: Buffer.byteLength(data), digest: hash(data) })) }),
        files: async () => files
      }, tools: () => { throw new Error("Legacy must not be used"); },
      resolveTarget: async () => ({ nodeId, root, adcTarget: target }),
      authorizeHost: async () => {}
    });
    skills.adcAdapter = adapter;
    const args = { node_id: nodeId, workspace_root: root, content_hash: contentHash };
    const prepared = JSON.parse((await skills.prepare(skill, args, { ...context, invocationId: "skill_prepare" })).content);
    expect(await readFile(resolve(prepared.directory, "SKILL.md"), "utf8")).toBe(files["SKILL.md"]);
    const reused = JSON.parse((await skills.prepare(skill, args, { ...context, invocationId: "skill_reuse" })).content);
    expect(reused.reused).toBe(true);
    const outside = await mkdtemp(resolve(tmpdir(), "provider-outside-"));
    cleanup.push(() => rm(outside, { recursive: true, force: true }));
    await symlink(outside, resolve(root, "escape"));
    await expect(adapter.operation(nodeId, context, "skill_probe", root,
      { directory: resolve(root, "escape", "skill"), stageId: hash("stage"), manifest: [] }))
      .rejects.toBeDefined();
    const rows = await database.pool.query("SELECT payload_json FROM runtime_adc_invocations");
    expect(rows.rows.some((row: any) => row.payload_json.status === "succeeded")).toBe(true);
    const mcpArtifact = normalizeExtensionPackage({ schemaVersion: 1, kind: "mcp",
      manifest: { slug: "adc-mcp", name: "ADC MCP", summary: "Fixture", version: "0.1.0", category: "开发", license: "MIT" },
      mcp: { transport: "stdio", command: "node", args: ["server.mjs"], envKeys: [] },
      files: { "server.mjs": `import {createInterface} from "node:readline";
        for await (const line of createInterface({input:process.stdin})) {
          const r=JSON.parse(line); if(r.id===undefined)continue;
          const result=r.method==="initialize"?{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:
            r.method==="tools/list"?{tools:[{name:"echo",inputSchema:{type:"object"}}]}:{content:[{type:"text",text:"mcp-ok"}]};
          process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:r.id,result})+"\\n");
        }` } });
    const mcpBinding = { ...binding, listingId: "fixture-mcp", digest: mcpArtifact.digest };
    const mcpDescription = await bridge.ensure(mcpBinding, mcpArtifact, { ...context, invocationId: "mcp_ensure" });
    expect(await bridge.invoke(mcpBinding, mcpDescription, mcpDescription.handlers[0], {},
      { ...context, invocationId: "mcp_call" })).toMatchObject({ content: [{ text: "mcp-ok" }] });
    const developmentRoot = resolve(root, "development");
    await mkdir(developmentRoot);
    await writeFile(resolve(developmentRoot, "manifest.json"), JSON.stringify({
      id: "dev.fixture", name: "Fixture", version: "0.1.0", entries: { workbench: "./workbench.mjs" }
    }));
    await writeFile(resolve(developmentRoot, "workbench.mjs"), "export const value = 1;");
    const snapshot = await adapter.operation(nodeId, context, "development_snapshot", developmentRoot, {}, { nonce: "initial" });
    expect(snapshot.build.files["workbench.mjs"]).toContain("1");
    const watch = await adapter.operation(nodeId, context, "development_watch_start", developmentRoot, {});
    await writeFile(resolve(developmentRoot, "workbench.mjs"), "export const value = 2;");
    await vi.waitFor(async () => {
      const next = await adapter.operation(nodeId, context, "development_watch_next", developmentRoot, {}, { nonce: Date.now() });
      expect(next.sequence).toBeGreaterThan(watch.sequence);
    });
    const rebuilt = await adapter.operation(nodeId, context, "development_snapshot", developmentRoot, {}, { nonce: "updated" });
    expect(rebuilt.hash).not.toBe(snapshot.hash);
    await adapter.operation(nodeId, context, "development_watch_stop", developmentRoot, {});
    await expect(adapter.operation(nodeId, context, "development_watch_next", developmentRoot, {}, { nonce: "after-stop" }))
      .rejects.toMatchObject({ code: "provider_watcher_unavailable" });
    const installationDirectory = resolve(root, "installation");
    const initialFiles = { "manifest.json": JSON.stringify(snapshot.build.manifest), ...snapshot.build.files };
    const initial = await adapter.operation(nodeId, context, "installation_read", root,
      { directory: installationDirectory, initialFiles });
    const edited = await adapter.operation(nodeId, context, "installation_write", root,
      { directory: installationDirectory, initialFiles, path: "workbench.mjs", content: "export const value = 3;",
        expectedHash: initial.hash });
    expect(edited.hash).not.toBe(initial.hash);
    await expect(adapter.operation(nodeId, context, "installation_write", root,
      { directory: installationDirectory, initialFiles, path: "workbench.mjs", content: "export const value = 4;",
        expectedHash: initial.hash })).rejects.toMatchObject({ code: "installation_source_changed" });
    // A real scheduled command uses a separately registered Agent credential,
    // survives worker reconstruction and never enters the personal OAuth store.
    await store.putGrant({ grantId: "grant_service", actorId: "actor_service", accountId: paired.accountId,
      profile: "workspace-write", nodeIds: [paired.nodeId], rootIds: ["root_workspace"], rootAccess: "selected",
      allowedTools: ["device.list", "task.status", "task.result", "task.wait", "task.cancel", "shell.exec", "file.write"],
      approvalPolicy: "never", createdAt: new Date().toISOString() });
    const { PostgresWorkbenchStateStore } = await load("apps/runtime/src/postgres-workbench-state-store.mjs");
    const { ExecutionResourceStore } = await load("apps/runtime/src/execution-resource-store.mjs");
    const { ExecutionResourceRouter } = await load("apps/runtime/src/execution-resource-router.mjs");
    const { AdcToolProvider } = await load("apps/runtime/src/adc-tool-provider.mjs");
    const { RuntimeToolBroker } = await load("apps/runtime/src/runtime-tool-broker.mjs");
    const { PostgresRunStore } = await load("apps/runtime/src/postgres-run-store.mjs");
    const { PostgresSchedulerStore } = await load("apps/runtime/src/postgres-scheduler-store.mjs");
    const { RuntimeSchedulerWorker } = await load("apps/runtime/src/scheduler-worker.mjs");
    const { createAdcExecutionController } = await load("apps/runtime/src/adc-execution-controller.mjs");
    const { createAgentExecutor, normalizeCapabilityPolicy } = await load("packages/runtime/dist/index.js");
    const spaceId = database.nextSpaceId();
    const workbench = await new PostgresWorkbenchStateStore(database.pool, { spaceId }).initialize();
    const namespace = (name: string) => ({
      read: async (key: string) => (await workbench.readKV(`${name}.${key}`))?.value,
      put: (key: string, value: any) => workbench.writeKV(`${name}.${key}`, value)
    });
    const official = createScopedConnectionService({ config: { serviceUrl: address }, state: { namespace } });
    const human = { kind: "account", space: { id: spaceId }, user: { id: "alice" } };
    const service = { version: 1, kind: "service", spaceId, userId: "alice", grantId: "grant_scheduler" };
    const resources = new ExecutionResourceStore(database.pool);
    const scheduledBinding = await resources.create(human, { provider: "adc", providerNodeId: paired.nodeId,
      rootId: "root_workspace", rootPath: root, platform: process.platform, adcAccountId: paired.accountId,
      connectionGeneration: 1 });
    const frozen = { ...target, resourceBindingId: scheduledBinding.id };
    await expect(official.delegate({ principal: human }, frozen, "scoped-user-oauth-fixture", paired.accountId))
      .rejects.toThrow("agent_credential_required");
    const delegated = await official.delegate({ principal: human }, frozen, "service-credential-fixture", paired.accountId);
    expect(await official.listDelegations({ principal: human })).toEqual([expect.objectContaining({
      id: delegated.serviceDelegationId, resourceBindingId: frozen.resourceBindingId, revoked: false, stale: false
    })]);
    expect(JSON.stringify(await official.listDelegations({ principal: human }))).not.toContain("service-credential-fixture");
    const scheduledTarget = delegated.target;
    await expect(official.read({ principal: service })).rejects.toThrow("delegation_required");
    const restarted = createScopedConnectionService({ config: { serviceUrl: address }, state: { namespace } });
    let lostServiceResponse = false;
    const schedulerConnection = { ...restarted, discover: (call: any) => restarted.withTransport(call, t => t.discover()),
      rememberTask: restarted.rememberTask,
      withTransport: (call: any, work: any) => restarted.withTransport(call, (transport, signal) => work({
        ...transport, invoke: async (input: any, abort: any) => {
          const result = await transport.invoke(input, abort);
          if (input.tool === "shell.exec" && !lostServiceResponse) {
            lostServiceResponse = true; throw new Error("injected service submission response loss");
          }
          return result;
        }
      }, signal)) };
    const fallback = { supportedToolNames: ["Bash", "write"], getToolDefinitions: () => [] };
    const scheduledRouter = new ExecutionResourceRouter({ store: resources, connection: schedulerConnection,
      delegated: fallback, enabled: true, authorize: (call: any) => restarted.validateDelegation(call) });
    const scheduledProvider = new AdcToolProvider({ router: scheduledRouter, connection: schedulerConnection,
      invocations: new AdcInvocationStore(database.pool) });
    scheduledRouter.adcTools = scheduledProvider;
    const scheduledRuns = new PostgresRunStore(database.pool, { spaceId });
    const scheduler = new PostgresSchedulerStore(database.pool, { spaceId });
    cleanup.push(async () => { await scheduler.close(); await scheduledRuns.close(); });
    const broker = new RuntimeToolBroker({ localTools: scheduledRouter, receipts: scheduledRuns,
      authorizeInvocation: async (call: any) => { await scheduledRouter.resolveTarget(call); return call; } });
    const policy = normalizeCapabilityPolicy({ preset: "trusted-automation", allowedTools: ["Bash", "write"],
      fileRoots: [root], allowedCommandPrefixes: ["node"] });
    const command = "node -e \"require('fs').appendFileSync('scheduled.txt','once');console.log('scheduled-ok')\"";
    scheduler.setAvailableTools(["Bash", "write"]);
    const scheduledTask = await scheduler.createTask({ taskType: "command", title: "ADC background fixture", command,
      cwd: root, target: scheduledTarget, executionPrincipal: service, enabled: false,
      schedule: { kind: "daily", time: "09:00" }, capability: policy });
    const queued = await scheduler.runNow(scheduledTask.id);
    const executor = createAgentExecutor({ engine: { id: "scheduler-adc", async *streamTurn() {} }, tools: broker,
      runs: scheduledRuns, controllers: [createAdcExecutionController({ provider: scheduledProvider,
        withBroker: (_call: any, work: any) => work(broker) })] });
    const worker = new RuntimeSchedulerWorker({ executor, scheduler, tools: broker,
      resources: scheduledRouter, adcTools: scheduledProvider, availableTools: ["Bash", "write"] });
    await worker.pollOnce();
    expect(await scheduler.getRun(queued.id)).toMatchObject({ status: "success", output: expect.stringContaining("scheduled-ok"),
      task: { target: scheduledTarget } });
    expect(await readFile(resolve(root, "scheduled.txt"), "utf8")).toBe("once");
    expect(lostServiceResponse).toBe(true);
    // Agent waiting must resume the same fixed target, rather than treating
    // an asynchronous ADC submission as a failed Scheduler run.
    const agentTask = await scheduler.createTask({ taskType: "agent", title: "ADC agent fixture", prompt: "Write a file",
      target: scheduledTarget, executionPrincipal: service, enabled: false,
      schedule: { kind: "daily", time: "09:00" }, capability: policy });
    const agentQueued = await scheduler.runNow(agentTask.id);
    const agentExecutor = createAgentExecutor({ engine: { id: "scheduler-adc-agent", async *streamTurn(request: any) {
      if (request.turn === 1) yield { type: "tool.call", call: { id: "file", name: "write",
        arguments: { path: resolve(root, "scheduled-agent.txt"), content: "done" } } };
      else yield { type: "message.delta", delta: "agent-ok" };
    } }, tools: broker, runs: scheduledRuns,
      scheduleTimeout: (callback: any, timeoutMs: number) => {
        const timer = setTimeout(callback, timeoutMs); return { dispose: () => clearTimeout(timer) };
      }, controllers: [createAdcExecutionController({ provider: scheduledProvider,
      withBroker: (_call: any, work: any) => work(broker) })] });
    await new RuntimeSchedulerWorker({ executor: agentExecutor, scheduler, tools: broker, adcTools: scheduledProvider,
      resources: scheduledRouter, availableTools: ["Bash", "write"] }).pollOnce();
    const agentCompleted = await scheduler.getRun(agentQueued.id);
    expect(agentCompleted.error).toBeNull();
    expect(agentCompleted).toMatchObject({ status: "success", output: "agent-ok" });
    const { createAgentRunnerPluginService } = await load("apps/runtime/src/agent-runner-plugin-service.mjs");
    const runner = createAgentRunnerPluginService({ getExecutor: () => agentExecutor, resolveModel: () => undefined,
      interactionProfiles: { get: () => ({ id: "interactive.default", policy }) },
      cancelAdc: (call: any) => scheduledProvider.cancel(call) });
    const child = runner.startTaskRun({ id: "adc_child", prompt: "Write", tools: ["write"], maxTurns: 3 },
      { principal: service, target: scheduledTarget, policy, parentRunId: agentCompleted.chatRunId });
    const childEvents = (async () => { for await (const _event of child.events) {} })();
    expect((await child.completion).status).toBe("completed"); await childEvents;
    expect((await scheduledRuns.get(child.runId)).target).toEqual(scheduledTarget);
    // New source HTTP/client paths actually use the registered Provider and
    // immutable build store; the device-service route is absent.
    await restarted.mutate({ principal: human }, async state => state.write({
      generation: 1, connection: { accessToken: "scoped", clientId: "fixture", expiresAt: Date.now() + 3600000 }
    }));
    const devRouter = new ExecutionResourceRouter({ store: resources, connection: schedulerConnection,
      delegated: fallback, enabled: true });
    const devAdapter = new AdcExtensionHostAdapter({ router: devRouter, connection: schedulerConnection,
      invocations: new AdcInvocationStore(database.pool) });
    const { createPluginDevelopmentHttpHandler } = await load("apps/runtime/src/plugin-development-http-handler.mjs");
    const { createPluginDevelopmentClient } = await load("packages/runtime-client/src/plugin-development.mjs");
    const { createMemoryArtifactStore } = await load("apps/runtime/src/marketplace/artifact-store.mjs");
    const handler = createPluginDevelopmentHttpHandler({ store: workbench, artifactStore: createMemoryArtifactStore(),
      adcAdapter: devAdapter });
    const server = createServer(async (req: any, res) => {
      req.zionPrincipal = req.headers.authorization === "Bearer bob"
        ? { ...human, user: { id: "bob" } } : human;
      if (!await handler(req, res, new URL(req.url, "http://runtime"))) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const runtimeOrigin = `http://127.0.0.1:${(server.address() as any).port}`;
    const development = createPluginDevelopmentClient({ baseUrl: runtimeOrigin });
    const started = await development.start(developmentRoot, `adc:${scheduledBinding.id}`);
    expect(started).toMatchObject({ registration: "account", buildStatus: "available" });
    const firstBuild = started.build;
    await writeFile(resolve(developmentRoot, "workbench.mjs"), "export const value = 5;");
    const updated = await development.publish("dev.fixture");
    expect(updated.build.generation).toBe(firstBuild.generation + 1);
    const sourceResponse = await fetch(`${updated.baseUrl}/workbench.mjs`);
    expect(await sourceResponse.text()).toContain("5");
    const unchanged = await development.publish("dev.fixture");
    expect(unchanged.build.digest).toBe(updated.build.digest);
    expect((await createPluginDevelopmentClient({ baseUrl: runtimeOrigin,
      headers: { authorization: "Bearer bob" } }).snapshot()).entries).toEqual([]);
    await writeFile(resolve(developmentRoot, "workbench.mjs"), "import './missing.mjs';");
    await expect(development.publish("dev.fixture")).rejects.toBeDefined();
    expect((await development.snapshot()).entries[0].build.digest).toBe(updated.build.digest);
    await writeFile(resolve(developmentRoot, "workbench.mjs"), "export const value = 6;");
    expect((await development.stop("dev.fixture", { stopSource: true })).sourceStopped).toBe(true);
    expect((await development.snapshot()).entries).toEqual([]);
    const epochBefore = await adapter.epoch(binding, context);
    await daemon.providers.close();
    await daemon.runOnce();
    const epochAfter = await adapter.epoch(binding, context);
    expect(epochAfter).not.toBe(epochBefore);
    await expect(adapter.transport({ ...input, action: "poll" }, { ...context, invocationId: "poll_after_restart" }))
      .rejects.toMatchObject({ code: "extension_resource_stale" });
    const restartedDescription = await bridge.ensure(binding, artifact, { ...context, invocationId: "ensure_after_restart" });
    expect(restartedDescription.hostEpoch).not.toBe(description.hostEpoch);
    expect(await bridge.invoke(binding, restartedDescription, restartedDescription.handlers.find((handler: any) => handler.id === "count"),
      {}, { ...context, invocationId: "count_after_restart" })).toEqual({ value: 3 });
    await restarted.revokeDelegation({ principal: human }, delegated.serviceDelegationId);
    await expect(scheduledRouter.resolveTarget({ principal: service, target: scheduledTarget })).rejects.toThrow("unavailable");
    await expect(restarted.withTransport({ principal: { ...service, userId: "bob" }, target: scheduledTarget }, t => t.status()))
      .rejects.toThrow("unavailable");
  }, 90000);
});
