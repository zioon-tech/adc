import { randomBytes } from "node:crypto";
import { signNodeRequest } from "@adc/client/node";
import {
  WorkspaceNodeFrameSchema,
  type WorkspaceNodeFrame,
  type WorkspaceResponse
} from "@adc/protocol";
import { WorkspaceRuntime } from "@adc/tool-runtime";
import WebSocket from "ws";

export interface WorkspaceNodeTransportOptions {
  controlPlaneUrl: string;
  nodeId: string;
  privateKey: string;
  runtime: WorkspaceRuntime;
  reconnectInitialMs?: number;
  reconnectMaximumMs?: number;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  onError?: (error: unknown) => void;
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export class WorkspaceNodeTransport {
  private socket: WebSocket | undefined;

  constructor(private readonly options: WorkspaceNodeTransportOptions) {}

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  async run(signal: AbortSignal): Promise<void> {
    const initial = this.options.reconnectInitialMs ?? 1_000;
    const maximum = this.options.reconnectMaximumMs ?? 30_000;
    let delay = initial;
    while (!signal.aborted) {
      try {
        const stable = await this.connect(signal);
        delay = stable ? initial : Math.min(delay * 2, maximum);
      } catch (error) {
        this.options.onError?.(error);
        delay = Math.min(delay * 2, maximum);
      }
      if (!signal.aborted) await wait(delay, signal);
    }
  }

  private connect(signal: AbortSignal): Promise<boolean> {
    const path = `/api/v1/workspace/nodes/${encodeURIComponent(this.options.nodeId)}`;
    const url = new URL(this.options.controlPlaneUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
    url.search = "";
    url.hash = "";
    const timestamp = new Date().toISOString();
    const nonce = randomBytes(18).toString("base64url");
    const signature = signNodeRequest(this.options.privateKey, {
      method: "GET",
      path,
      timestamp,
      nonce
    });
    const socket = new WebSocket(url, {
      followRedirects: false,
      handshakeTimeout: this.options.handshakeTimeoutMs ?? 15_000,
      maxPayload: 1024 * 1024,
      headers: {
        "x-adc-node-id": this.options.nodeId,
        "x-adc-timestamp": timestamp,
        "x-adc-nonce": nonce,
        "x-adc-signature": signature,
        "x-adc-workspace-feature": Buffer.from(
          JSON.stringify(this.options.runtime.feature)
        ).toString("base64url")
      }
    });
    return new Promise((resolve) => {
      let openedAt: number | undefined;
      let settled = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let pendingPing: Buffer | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        clearTimeout(deadline);
        signal.removeEventListener("abort", abort);
        if (this.socket === socket) this.socket = undefined;
        resolve(openedAt !== undefined && Date.now() - openedAt >= 60_000);
      };
      const abort = () => socket.terminate();
      const ping = () => {
        if (socket.readyState !== WebSocket.OPEN || pendingPing) return;
        pendingPing = randomBytes(8);
        deadline = setTimeout(() => {
          if (!signal.aborted) {
            this.options.onError?.(new Error("Workspace heartbeat timed out; reconnecting."));
          }
          socket.terminate();
        }, this.options.heartbeatTimeoutMs ?? 15_000);
        socket.ping(pendingPing, undefined, (error) => {
          if (error) socket.terminate();
        });
      };
      socket.on("pong", (data) => {
        if (!pendingPing?.equals(data)) return;
        clearTimeout(deadline);
        deadline = undefined;
        pendingPing = undefined;
      });
      socket.once("open", () => {
        openedAt = Date.now();
        this.socket = socket;
        heartbeat = setInterval(ping, this.options.heartbeatIntervalMs ?? 20_000);
        ping();
      });
      socket.on("message", (data) => {
        void this.onMessage(socket, data.toString());
      });
      socket.once("error", (error) => {
        if (!signal.aborted) this.options.onError?.(error);
      });
      socket.once("close", finish);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  private async onMessage(socket: WebSocket, raw: string): Promise<void> {
    try {
      const frame = WorkspaceNodeFrameSchema.parse(JSON.parse(raw));
      if (frame.type === "session.open") {
        this.options.runtime.openSession(frame.session, (event) =>
          this.sendEvent(socket, frame.session.sessionId, event)
        );
        return;
      }
      if (frame.type === "session.close") {
        this.options.runtime.closeSession(frame.sessionId, frame.reason);
        return;
      }
      if (frame.type !== "request")
        throw new Error("Control Plane sent an invalid workspace frame direction.");
      const response = await this.options.runtime.handle(frame.sessionId, frame.request, (event) =>
        this.sendEvent(socket, frame.sessionId, event)
      );
      this.sendEvent(socket, frame.sessionId, response);
    } catch (error) {
      this.options.onError?.(error);
      socket.close(1008, "invalid workspace frame");
    }
  }

  private sendEvent(socket: WebSocket, sessionId: string, event: WorkspaceResponse): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    const frame: WorkspaceNodeFrame = { type: "event", sessionId, event };
    socket.send(JSON.stringify(WorkspaceNodeFrameSchema.parse(frame)));
  }
}
