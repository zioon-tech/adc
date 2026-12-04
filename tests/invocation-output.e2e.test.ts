import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../packages/db/src/index.ts";
import { AdcClient } from "../packages/client/src/index.ts";
import { NodeApiClient, generateNodeKeyPair } from "../packages/client/src/node.ts";
import { createSdkTransport } from "../packages/harness-core/src/index.ts";
import { createControlPlane } from "../apps/control-plane/src/app.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";
import { accessFixture } from "./helpers/access-fixture.ts";
import { InvocationOutputHub } from "../apps/control-plane/src/invocation-output.ts";
import { createId, InvocationSchema } from "../packages/protocol/src/index.ts";
import { readInvocationOutput } from "../packages/client/src/invocation-output.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function setup(fetcher: typeof fetch = fetch) {
  const root = await mkdtemp(resolve(tmpdir(), "adc-output-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore();
  const access = accessFixture({ cookie: "test-session", agents: {
    scoped: { accountId: "acct_primary", grantId: "grant_output" },
    other: { accountId: "acct_primary", grantId: "grant_other" }
  } });
  const app = await createControlPlane({ store, access });
  cleanup.push(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 }); access.origin = origin;
  const owner = new AdcClient(origin, { cookie: "test-session" }), keys = generateNodeKeyPair();
  const node = await new NodeApiClient(origin, undefined, keys.privateKey).pair({
    code: (await owner.createPairingCode()).code, label: "Output test", platform: "darwin", publicKey: keys.publicKey
  });
  const daemon = new NodeDaemon({ controlPlaneUrl: origin, nodeId: node.nodeId, accountId: node.accountId,
    privateKey: keys.privateKey, roots: [{ rootId: "root_output", path: root, writable: true }],
    stateDirectory: resolve(root, "state"), accessMode: "full", pollIntervalMs: 25,
    mcpProviders: [{ providerId: "fixture", name: "Fixture", transport: "stdio",
      command: process.execPath, args: [resolve("tests/fixtures/output-provider.mjs")], env: {} }]
  });
  await daemon.providers.update([{ providerId: "fixture", name: "Fixture", transport: "stdio",
    command: process.execPath, args: [resolve("tests/fixtures/output-provider.mjs")], env: {} }]);
  cleanup.push(() => daemon.providers.close());
  await daemon.runOnce();
  const tool = daemon.providers.capabilities()[0]!;
  expect(tool.outputStreaming).toBe(true);
  for (const [grantId, actorId] of [["grant_output", "actor_output"], ["grant_other", "actor_other"]]) {
    await store.putGrant({ grantId: grantId!, actorId: actorId!, accountId: node.accountId,
      nodeIds: [node.nodeId], rootIds: ["root_output"], rootAccess: "selected",
      allowedTools: [tool.name, "device.list", "task.status", "task.result", "task.wait", "task.cancel"],
      profile: "workspace-write", approvalPolicy: "never", createdAt: new Date().toISOString() });
  }
  const lifecycle = new AbortController(), task = daemon.run(lifecycle.signal);
  cleanup.push(async () => { lifecycle.abort(); await task; });
  const transport = createSdkTransport(origin, "scoped", fetcher);
  cleanup.push(async () => transport.dispose());
  const client = new AdcClient(origin, "scoped");
  const invoke = async (count = 30, interval = 20, size = 0) => client.invoke(InvocationSchema.parse({
    schemaVersion: "0.1", invocationId: createId("inv"), attemptId: createId("att"),
    accountId: node.accountId, actor: { type: "agent", id: "actor_output" },
    target: { nodeId: node.nodeId }, authorization: { grantId: "grant_output", rootIds: ["root_output"] },
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tool: tool.name, args: { rootId: "root_output", count, interval, size },
    idempotencyKey: `output-${count}-${interval}`, executionTimeoutMs: 30000, metadata: { source: "sdk" }
  }));
  return { app, store, origin, transport, invoke, node };
}

describe("continuous invocation output", () => {
  it("reattaches a half-open reader at its existing cursor after missing heartbeats", async () => {
    let opens = 0;
    const cursors: number[] = [], indices: number[] = [];
    const controller = new AbortController();
    for await (const event of readInvocationOutput(async (after, _epoch, signal) => {
      cursors.push(after);
      const sequence = opens++;
      return new Response(new ReadableStream({ start(stream) {
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          type: "output", epoch: "epoch", sequence, payload: sequence
        })}\n\n`));
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
      } }), { headers: { "content-type": "text/event-stream" } });
    }, controller.signal, { idleTimeoutMs: 25 })) {
      if (event.type === "output") indices.push(event.sequence);
      if (indices.length === 2) break;
    }
    expect(indices).toEqual([0, 1]);
    expect(cursors).toEqual([-1, 0]);
  });
  it("streams through a real MCP process, signed device socket and HTTP reader without paging", async () => {
    const { transport, invoke } = await setup();
    expect(await transport.outputProtocol!()).toBe(true);
    const accepted = await invoke(), events: any[] = [], delays: number[] = [];
    for await (const event of transport.output!(accepted.invocationId)) {
      events.push(event);
      if (event.type === "output") delays.push(Date.now() - (event.payload as any).emittedAt);
    }
    expect(events.filter(event => event.type === "output").map(event => event.payload.index))
      .toEqual(Array.from({ length: 30 }, (_, index) => index));
    expect(events.at(-1)).toMatchObject({ type: "result", result: {
      invocationId: accepted.invocationId, status: "succeeded", receipt: { terminalStatus: "succeeded" }
    } });
    expect(delays.sort((a, b) => a - b)[27]).toBeLessThan(200);
    await writeFile("/tmp/adc-continuous-delay-20261128.json", JSON.stringify({
      samples: delays.length, medianMs: delays[15], p95Ms: delays[28], maximumMs: delays.at(-1)
    }, null, 2));
  });
  it("delivers batched frames above the wake-channel size limit with workspace disabled", async () => {
    const { transport, invoke } = await setup();
    const accepted = await invoke(3, 0, 30_000), events: any[] = [];
    for await (const event of transport.output!(accepted.invocationId)) events.push(event);
    expect(events.filter(event => event.type === "output").map(event => event.payload.index)).toEqual([0, 1, 2]);
    expect(events.at(-1)).toMatchObject({ type: "result", result: { status: "succeeded" } });
  });
  it("reattaches both transports to the same invocation without duplicating output", async () => {
    let truncated = false;
    const fetcher: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (!String(url).includes("/output?") || truncated) return response;
      truncated = true;
      const reader = response.body!.getReader();
      return new Response(new ReadableStream({
        async start(controller) {
          const first = await reader.read();
          if (first.value) controller.enqueue(first.value);
          controller.close(); await reader.cancel();
        }
      }), { status: response.status, headers: response.headers });
    };
    const { app, invoke, transport } = await setup(fetcher);
    const accepted = await invoke(40), indices: number[] = [];
    for await (const event of transport.output!(accepted.invocationId)) {
      if (event.type === "output") {
        indices.push((event.payload as any).index);
        if (indices.length === 5) for (const socket of app.websocketServer.clients) socket.terminate();
      } else expect(event.result.status).toBe("succeeded");
    }
    expect(indices).toEqual(Array.from({ length: 40 }, (_, index) => index));
  });
  it("rejects a different actor and closes an active stream when its root grant is revoked", async () => {
    const { origin, store, invoke, transport } = await setup();
    const accepted = await invoke(200);
    const wrong = await fetch(`${origin}/api/v1/invocations/${accepted.invocationId}/output`, {
      headers: { authorization: "Bearer other" }
    });
    expect(wrong.status).toBe(403);
    let outputs = 0;
    await expect((async () => {
      for await (const event of transport.output!(accepted.invocationId)) {
        if (event.type !== "output") continue;
        if (++outputs === 3) {
          const grant = (await store.getGrant("grant_output"))!;
          await store.putGrant({ ...grant, rootIds: [] });
        }
      }
    })()).rejects.toThrow(/authorization|root/i);
    expect(outputs).toBeLessThan(10);
  });
  it("rejects gaps, altered retransmissions and evicted cursors instead of dropping data silently", () => {
    const hub = new InvocationOutputHub();
    try {
      hub.append("inv_test", 0, "first");
      hub.append("inv_test", 0, "first");
      expect(() => hub.append("inv_test", 0, "changed")).toThrow(/replay/);
      expect(() => hub.append("inv_test", 2, "gap")).toThrow(/gap/);
      const epoch = (hub.read("inv_test", -1)[0] as any).epoch;
      for (let index = 1; index < 40; index++) hub.append("inv_test", index, "x".repeat(50_000));
      expect(() => hub.read("inv_test", 0, epoch)).toThrow(/cursor/);
      expect(() => hub.read("inv_test", 39, "old-epoch")).toThrow(/cursor/);
    } finally { hub.close(); }
  });
  it("cancels the same accepted execution and reports a terminal cancelled receipt", async () => {
    const { origin, invoke, transport } = await setup();
    const accepted = await invoke(400);
    let outputs = 0, terminal: any;
    for await (const event of transport.output!(accepted.invocationId)) {
      if (event.type === "output" && ++outputs === 3)
        await new AdcClient(origin, "scoped").cancelTask(accepted.jobId!);
      if (event.type === "result") terminal = event.result;
    }
    expect(terminal).toMatchObject({ invocationId: accepted.invocationId, status: "cancelled",
      receipt: { terminalStatus: "cancelled" } });
    expect(outputs).toBeLessThan(20);
  });
});
