import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { generateNodeKeyPair } from "../packages/client/src/node.ts";
import { WorkspaceRuntime } from "../packages/tool-runtime/src/workspace.ts";
import { WorkspaceNodeTransport } from "../apps/node/src/workspace.ts";

function eventually(check: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 3000) {
        clearInterval(timer);
        reject(new Error("Workspace did not recover."));
      }
    }, 10);
  });
}

describe("Workspace connection recovery", () => {
  it("replaces a silent connection, keeps the replacement healthy, and stops on abort", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port.");
    let connections = 0;
    let pongs = 0;
    let firstSocket: WebSocket | undefined;
    let blackhole = false;
    const errors: string[] = [];
    server.on("connection", (socket) => {
      connections++;
      firstSocket ??= socket;
      socket.on("ping", (data) => {
        if (socket === firstSocket && blackhole) return;
        socket.pong(data);
        pongs++;
      });
    });
    const signal = new AbortController();
    const transport = new WorkspaceNodeTransport({
      controlPlaneUrl: `http://127.0.0.1:${address.port}`,
      nodeId: "node_recovery",
      privateKey: generateNodeKeyPair().privateKey,
      runtime: new WorkspaceRuntime({ roots: [], generation: "recovery-test" }),
      heartbeatIntervalMs: 25,
      heartbeatTimeoutMs: 60,
      reconnectInitialMs: 10,
      reconnectMaximumMs: 20,
      onError: (error) => errors.push(String(error))
    });
    const running = transport.run(signal.signal);
    try {
      await eventually(() => pongs >= 3);
      expect(connections).toBe(1);
      blackhole = true;
      await eventually(() => connections === 2 && transport.connected);
      expect(errors.some((error) => error.includes("heartbeat timed out"))).toBe(true);
      const recoveredPongs = pongs;
      await eventually(() => pongs >= recoveredPongs + 3);
      expect(connections).toBe(2);
      expect(firstSocket?.readyState).toBe(3);
      signal.abort();
      await running;
      expect(transport.connected).toBe(false);
      expect(connections).toBe(2);
    } finally {
      signal.abort();
      await running;
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
