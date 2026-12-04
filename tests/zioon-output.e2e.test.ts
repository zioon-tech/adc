import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AdcClient } from "../packages/client/src/index.ts";
import { NodeApiClient, generateNodeKeyPair } from "../packages/client/src/node.ts";
import { MemoryStore } from "../packages/db/src/index.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";
import { createControlPlane } from "../apps/control-plane/src/app.ts";
import { accessFixture } from "./helpers/access-fixture.ts";
import { createSdkTransport } from "../packages/harness-core/src/index.ts";
import { sha256 } from "../packages/policy/src/index.ts";

const zioonRoot = process.env.ZIOON_MIGRATION_TEST_ROOT;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const suite = zioonRoot && process.env.ZION_TEST_POSTGRES_URL ? describe : describe.skip;

async function fixture({ reconnect = false } = {}) {
  const load = (path: string) => import(pathToFileURL(resolve(zioonRoot!, path)).href);
  const { AdcExtensionHostAdapter } = await load("apps/runtime/src/adc-extension-host-adapter.mjs");
  const { ExtensionHostBridge } = await load("apps/runtime/src/marketplace/host-bridge.mjs");
  const { AccountExtensionModelEngine } = await load("apps/runtime/src/marketplace/model-engine.mjs");
  const { ExecutionResourceRouter } = await load("apps/runtime/src/execution-resource-router.mjs");
  const { ExecutionResourceStore } = await load("apps/runtime/src/execution-resource-store.mjs");
  const { AdcInvocationStore } = await load("apps/runtime/src/adc-invocation-store.mjs");
  const { createPostgresTestDatabase } = await load("apps/runtime/tests/helpers/postgres-test-database.mjs");
  const { normalizeExtensionPackage } = await load("packages/runtime-client/src/extension-package.mjs");
  const { CancellationController } = await load("packages/runtime/dist/index.js");
  const database = await createPostgresTestDatabase("continuous_provider");
  cleanup.push(() => database.close());
  const root = await realpath(await mkdtemp(resolve(tmpdir(), "zioon-output-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore();
  // Authentication itself is tested separately. This represents an already
  // authenticated Agent credential and permits the actual SDK /me path.
  const access = accessFixture({ cookie: "owner", agents: {
    scoped: { accountId: "acct_primary", grantId: "grant_provider", credentialId: "fixture_credential" }
  } });
  const app = await createControlPlane({ store, access });
  cleanup.push(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 }); access.origin = origin;
  const owner = new AdcClient(origin, { cookie: "owner" }), keys = generateNodeKeyPair();
  const node = await new NodeApiClient(origin, undefined, keys.privateKey).pair({
    code: (await owner.createPairingCode()).code, label: "Packaged stream test",
    platform: process.platform as any, publicKey: keys.publicKey
  });
  const daemon = new NodeDaemon({ controlPlaneUrl: origin, nodeId: node.nodeId,
    accountId: node.accountId, privateKey: keys.privateKey,
    roots: [{ rootId: "root_workspace", path: root, writable: true }], accessMode: "full",
    stateDirectory: resolve(root, "state"), pollIntervalMs: 25,
    mcpProviders: [{ providerId: "zioon", name: "Zioon", transport: "stdio",
      command: process.execPath, args: [resolve(zioonRoot!, ".migration-build/adc-provider/src/provider.mjs"), "--stdio"],
      env: {}, executionContext: "adc-v1" }]
  });
  await daemon.providers.update([{ providerId: "zioon", name: "Zioon", transport: "stdio",
    command: process.execPath, args: [resolve(zioonRoot!, ".migration-build/adc-provider/src/provider.mjs"), "--stdio"],
    env: {}, executionContext: "adc-v1" }]);
  cleanup.push(() => daemon.providers.close());
  await daemon.runOnce();
  await store.putGrant({ grantId: "grant_provider", actorId: "actor_test", accountId: node.accountId,
    nodeIds: [node.nodeId], rootIds: ["root_workspace"], rootAccess: "selected", profile: "workspace-write",
    allowedTools: ["device.list", "task.status", "task.result", "task.wait", "task.cancel",
      ...daemon.providers.capabilities().map(tool => tool.name)],
    approvalPolicy: "never", createdAt: new Date().toISOString() });
  const lifecycle = new AbortController(), running = daemon.run(lifecycle.signal);
  cleanup.push(async () => { lifecycle.abort(); await running; });
  let interrupted = false;
  const fetcher: typeof fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!reconnect || interrupted || !String(url).includes("/output?")) return response;
    interrupted = true;
    const reader = response.body!.getReader();
    return new Response(new ReadableStream({ async start(controller) {
      const first = await reader.read();
      if (first.value) controller.enqueue(first.value);
      controller.close(); await reader.cancel();
      for (const socket of app.websocketServer.clients) socket.terminate();
    } }), { status: response.status, headers: response.headers });
  };
  const transport = createSdkTransport(origin, "scoped", fetcher);
  cleanup.push(async () => transport.dispose());
  let protocol = true;
  const calls: string[] = [];
  const connection = {
    read: async () => ({ generation: 1 }),
    normalizeArgs: (_tool: unknown, args: unknown) => ({ argsHash: sha256(args) }),
    async withTransport(call: any, fn: any) {
      const abort = new AbortController();
      const subscription = call.signal?.onCancel((reason: string) => abort.abort(new Error(reason)));
      if (call.signal?.cancelled) abort.abort();
      try { return await fn({ ...transport,
        outputProtocol: async () => protocol,
        invoke: async (input: any, signal: AbortSignal) => {
          calls.push(daemon.providers.capabilities().find(tool => tool.name === input.tool)?.provider?.sourceToolName || input.tool);
          return transport.invoke(input, signal);
        }
      }, abort.signal); }
      finally { subscription?.dispose(); }
    }
  };
  const principal = { version: 1, kind: "user", userId: "alice",
    spaceId: database.nextSpaceId(), grantId: "run_grant" };
  const resources = new ExecutionResourceStore(database.pool);
  const record = await resources.create(principal, { provider: "adc", providerNodeId: node.nodeId,
    rootId: "root_workspace", rootPath: root, platform: process.platform,
    adcAccountId: node.accountId, connectionGeneration: 1 });
  const router = new ExecutionResourceRouter({ store: resources, connection, enabled: true, delegated: {} });
  const adapter = new AdcExtensionHostAdapter({ router, connection, invocations: new AdcInvocationStore(database.pool) });
  const bridge = new ExtensionHostBridge({ adcAdapter: adapter, hasNativeHost: () => true,
    tools: () => { throw new Error("legacy transport used"); },
    resolveResourceEpoch: (...args: any[]) => adapter.epoch(...args) });
  cleanup.push(() => bridge.close());
  let model: any = { id: "fixture", name: "Fixture", supportsStreaming: true, supportsTools: true };
  const artifact = normalizeExtensionPackage({ schemaVersion: 1, kind: "plugin",
    manifest: { slug: "output-fixture", name: "Output fixture", summary: "Protocol integration fixture",
      version: "1.0.0", category: "开发", license: "MIT" },
    plugin: { id: "output-fixture", version: "1.0.0", entries: { runtime: "./runtime.mjs" }, runtime: { apiVersion: 2 },
      capabilities: [{ id: "relay", kind: "model", host: "runtime", models: [model] }] },
    files: { "runtime.mjs": `export function activateRuntimePlugin(ctx) {
      const state = ctx.state.namespace();
      ctx.tools.registerTool({name:"inspect",async invoke(){return await state.read("requests") || [];}});
      ctx.models.registerProvider({id:"relay",models:[${JSON.stringify(model)}], async request(input) {
        const prior = await state.read("requests") || []; prior.push(input); await state.put("requests",prior);
        return {status:200,headers:{"content-type":"text/event-stream"},body:(async function*(){
          const frame = delta => "data: "+JSON.stringify({choices:[{delta}]})+"\\n\\n";
          yield frame({reasoning:{content:"检查约束。"}});
          yield frame({reasoning:{},thinking:"确认结果。"});
          if(input.messages.some(m=>m.content==="use tool") && !input.messages.some(m=>m.role==="tool")) {
            yield frame({tool_calls:[{index:0,id:"call_inspect",type:"function",
              function:{name:"inspect",arguments:"{}"}}]});
          } else {
            const count = input.messages.some(m=>m.content==="slow") ? 1000 : 30;
            for(let i=0;i<count;i++) {
              yield frame({content:"["+i+":"+Date.now()+"]"});
              await new Promise(r=>setTimeout(r,20));
            }
          }
          yield 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\\n\\n';
          yield "data: [DONE]\\n\\n";
        })()};
      }});return {};
    }` }
  });
  model = artifact.plugin.capabilities[0].models[0];
  const install = { listingId: "fixture", executionEpoch: "version:1",
    config: { nodeId: `adc:${record.id}`, workspaceRoot: root } };
  const runMap = new Map<string, any>();
  const execution = { bridge,
    marketplace: { assertExecution: async () => ({ install, artifactDigest: artifact.digest, configDigest: "fixture_config" }),
      recordValidation: async () => {} },
    resolveConfig: async (config: any) => config, authorizeHost: async () => {},
    executionFor: async () => ({ install, artifact, configDigest: "fixture_config" }) };
  const engine = new AccountExtensionModelEngine({ engine: { id: "unused", streamTurn: () => { throw new Error("fallback engine used"); } },
    runs: { get: (id: string) => runMap.get(id) }, execution });
  const context = (id: string, signal = new CancellationController().signal) => ({
    runId: id, invocationId: id, principal, signal, policy: { preset: "trusted-automation", fileRoots: [root] }
  });
  const turn = (id: string, messages = [{ role: "user", content: "hello" }], signal = new CancellationController().signal) => {
    const plan = { profileId: "extension.fixture", listingId: "fixture", providerId: "relay", model,
      epoch: "version:1", digest: artifact.digest, configDigest: "fixture_config", settings: { stream: true } };
    runMap.set(id, { ...context(id, signal), metadata: { extensionModelPlan: plan } });
    return { ...context(id, signal), attemptId: `attempt:${id}`, turn: 1, messages,
      tools: [{ name: "inspect", description: "Inspect", inputSchema: { type: "object" } }],
      model: { profileId: "extension.fixture", modelId: "fixture", providerId: "fixture" } };
  };
  const binding = bridge.binding(install, artifact, principal.userId);
  const inspect = async () => {
    const ctx = context(`inspect:${Date.now()}`), description = await bridge.ensure(binding, artifact, ctx, { warm: true });
    return bridge.invoke(binding, description, description.handlers.find((h: any) => h.id === "inspect"), {}, ctx);
  };
  return { engine, turn, inspect, calls, context, binding, bridge, artifact, adapter, resources,
    record, principal, database, protocol: (value: boolean) => { protocol = value; } };
}

suite("packaged Zioon Provider continuous model output", () => {
  it("parses thinking and tools, preserves multiple turns, and delivers source chunks promptly", async () => {
    const f = await fixture(), events: any[] = [], delays: number[] = [];
    for await (const event of f.engine.streamTurn(f.turn("text"))) {
      events.push(event);
      if (event.type === "message.delta") for (const match of event.delta.matchAll(/\[(\d+):(\d+)\]/g))
        delays.push(Date.now() - Number(match[2]));
    }
    expect(events.filter(event => event.type === "reasoning.delta").map(event => event.delta).join(""))
      .toBe("检查约束。确认结果。");
    expect(delays).toHaveLength(30);
    delays.sort((a, b) => a - b);
    expect(delays[28]).toBeLessThan(200);
    const toolEvents = [];
    for await (const event of f.engine.streamTurn(f.turn("tool", [{ role: "user", content: "use tool" }])))
      toolEvents.push(event);
    expect(toolEvents.find(event => event.type === "tool.call")).toMatchObject({ call: { name: "inspect" } });
    const requests = await f.inspect();
    expect(requests).toHaveLength(2);
    const messages = [{ role: "user", content: "use tool" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_inspect", name: "inspect", arguments: {} }] },
      { role: "tool", content: JSON.stringify(requests), toolCallId: "call_inspect" }];
    const followup = [];
    for await (const event of f.engine.streamTurn(f.turn("followup", messages as any))) followup.push(event);
    expect(followup.some(event => event.type === "message.delta")).toBe(true);
    expect((await f.inspect()).at(-1).messages.some((m: any) => m.role === "tool")).toBe(true);
    expect(f.calls.filter(name => name.endsWith("extension_poll"))).toHaveLength(0);
    await writeFile("/tmp/zioon-continuous-delay-20261128.json", JSON.stringify({
      samples: delays.length, medianMs: delays[15], p95Ms: delays[28], maximumMs: delays.at(-1)
    }, null, 2));
  }, 30000);
  it("reattaches device and HTTP streams without reissuing the model request", async () => {
    const f = await fixture({ reconnect: true }), text: string[] = [];
    for await (const event of f.engine.streamTurn(f.turn("reconnect")))
      if (event.type === "message.delta") text.push(event.delta);
    expect([...text.join("").matchAll(/\[(\d+):\d+\]/g)].map(match => Number(match[1])))
      .toEqual(Array.from({ length: 30 }, (_, index) => index));
    expect(await f.inspect()).toHaveLength(1);
  }, 30000);
  it("stops an accepted model and recovers a usable conversation without replay", async () => {
    const f = await fixture(), cancellation = new (await import(pathToFileURL(resolve(zioonRoot!, "packages/runtime/dist/index.js")).href)).CancellationController();
    let deltas = 0;
    await expect((async () => {
      for await (const event of f.engine.streamTurn(f.turn("cancel", [{ role: "user", content: "slow" }], cancellation.signal)))
        if (event.type === "message.delta" && ++deltas === 3) cancellation.cancel("user");
    })()).rejects.toBeDefined();
    expect(deltas).toBeLessThan(10);
    const next = [];
    for await (const event of f.engine.streamTurn(f.turn("after-cancel"))) next.push(event);
    expect(next.some(event => event.type === "message.delta")).toBe(true);
    expect(await f.inspect()).toHaveLength(2);
  }, 30000);
  it("finishes admitted output while draining and falls back only when protocol is unavailable", async () => {
    const f = await fixture(), context = f.context("drain");
    const description = await f.bridge.ensure(f.binding, f.artifact, context);
    const input = { protocolVersion: 1, binding: f.binding, hostEpoch: description.hostEpoch, invocationId: "drain",
      action: "invoke", handle: description.handlers.find((h: any) => h.kind === "model").handle,
      input: { messages: [{ role: "user", content: "hello" }] }, context: {} };
    await f.adapter.transport(input, context);
    await f.resources.update(f.principal, f.record.id, 1, { state: "draining" });
    expect(await f.adapter.canStream(input, context)).toBe(true);
    const pages = [];
    for await (const page of f.adapter.stream(input, context)) pages.push(page);
    expect(pages.at(-1)).toMatchObject({ done: true, result: { complete: true } });
    await f.resources.update(f.principal, f.record.id, 2, { state: "active" });
    f.protocol(false);
    for await (const _ of f.engine.streamTurn(f.turn("fallback"))) { /* consume */ }
    expect(f.calls.some(name => name.endsWith("extension_poll"))).toBe(true);
  }, 30000);
});
