import { createHash, randomBytes } from "node:crypto";
import type WebSocket from "ws";
import {
  WorkspaceNodeFrameSchema,
  WorkspaceRequestSchema,
  WorkspaceResponseSchema,
  type WorkspaceFeature,
  type WorkspaceNodeFrame,
  type WorkspaceSessionBinding,
  type WorkspaceSessionCreated
} from "@adc/protocol";

interface WorkspaceSessionState {
  binding: WorkspaceSessionBinding;
  feature: WorkspaceFeature;
  ticketHash: string;
  browser?: WebSocket;
  closeTimer?: NodeJS.Timeout;
  expiryTimer: NodeJS.Timeout;
}

interface NodeConnection {
  feature: WorkspaceFeature;
  socket: WebSocket;
}

export interface WorkspaceHubOptions {
  reconnectGraceMs?: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
  onSessionClosed?: (binding: WorkspaceSessionBinding, reason: string) => void;
  validate?: (binding: WorkspaceSessionBinding) => Promise<boolean>;
  maxSessions?: number;
}

function ticketHash(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

function socketOpen(socket: WebSocket | undefined): socket is WebSocket {
  return socket?.readyState === 1;
}

function send(socket: WebSocket, value: unknown): void {
  if (socket.bufferedAmount > 1024 * 1024) {
    socket.close(1013, "workspace output buffer full");
    return;
  }
  socket.send(JSON.stringify(value));
}

export function workspaceTicketProtocol(ticket: string): string {
  return `adc.ticket.${ticket}`;
}

export function workspaceTicketFromProtocols(value: string | string[] | undefined): string {
  const protocols = (Array.isArray(value) ? value.join(",") : (value ?? ""))
    .split(",")
    .map((item) => item.trim());
  const encoded = protocols.find((protocol) => protocol.startsWith("adc.ticket."));
  return encoded ? encoded.slice("adc.ticket.".length) : "";
}

export class WorkspaceHub {
  private readonly sessions = new Map<string, WorkspaceSessionState>();
  private readonly tickets = new Map<string, string>();
  private readonly nodes = new Map<string, NodeConnection>();
  private readonly reconnectGraceMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: WorkspaceHubOptions = {}) {
    this.reconnectGraceMs = options.reconnectGraceMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
  }

  issue(binding: WorkspaceSessionBinding, feature: WorkspaceFeature): WorkspaceSessionCreated {
    if (!this.sessions.has(binding.sessionId) && this.sessions.size >= (this.options.maxSessions ?? 256))
      throw new Error("Workspace router session limit reached.");
    const ticket = `wst_${randomBytes(32).toString("base64url")}`;
    const digest = ticketHash(ticket);
    this.restore(binding, feature, digest);
    return {
      session: binding,
      ticket,
      websocketPath: "/api/v1/workspace/connect",
      protocol: "adc.workspace.v1"
    };
  }

  restore(binding: WorkspaceSessionBinding, feature: WorkspaceFeature, digest: string): void {
    const previous = this.sessions.get(binding.sessionId);
    if (previous) {
      clearTimeout(previous.expiryTimer);
      if (previous.closeTimer) clearTimeout(previous.closeTimer);
      this.tickets.delete(previous.ticketHash);
      previous.browser?.close(4001, "workspace ticket rotated");
    }
    const expiresIn = Math.max(0, Date.parse(binding.expiresAt) - this.now().getTime());
    const state: WorkspaceSessionState = {
      binding,
      feature,
      ticketHash: digest,
      expiryTimer: setTimeout(() => this.closeSession(binding.sessionId, "expired"), expiresIn)
    };
    state.expiryTimer.unref();
    this.sessions.set(binding.sessionId, state);
    this.tickets.set(digest, binding.sessionId);
  }

  connectNode(nodeId: string, feature: WorkspaceFeature, socket: WebSocket): void {
    const previous = this.nodes.get(nodeId);
    this.nodes.set(nodeId, { feature, socket });
    if (previous && previous.socket !== socket) previous.socket.close(4001, "replaced");
    for (const state of [...this.sessions.values()]) {
      if (state.binding.nodeId === nodeId && state.binding.generation !== feature.generation)
        this.closeSession(state.binding.sessionId, "device generation changed");
    }
    let messages = Promise.resolve(), pending = 0;
    socket.on("message", (data) => {
      if (++pending > 64) { socket.close(1013, "workspace event queue full"); return; }
      messages = messages.then(() => this.onNodeMessage(nodeId, data.toString()))
        .catch(error => this.options.onError?.(error)).finally(() => { pending--; });
    });
    socket.on("close", () => {
      if (this.nodes.get(nodeId)?.socket !== socket) return;
      this.nodes.delete(nodeId);
      for (const state of this.sessions.values()) {
        if (state.binding.nodeId !== nodeId || !socketOpen(state.browser)) continue;
        state.browser.close(1013, "device workspace transport disconnected");
      }
    });
    socket.on("error", (error) => this.options.onError?.(error));
    for (const state of this.sessions.values()) {
      if (state.binding.nodeId !== nodeId || !socketOpen(state.browser)) continue;
      this.openOnNode(state);
    }
  }

  async connectBrowser(ticket: string, socket: WebSocket): Promise<WorkspaceSessionBinding | undefined> {
    const state = this.sessionForTicket(ticket);
    if (!state || (this.options.validate && !await this.options.validate(state.binding))) {
      socket.close(4003, "invalid or expired workspace ticket");
      return;
    }
    if (!socketOpen(this.nodes.get(state.binding.nodeId)?.socket)) {
      socket.close(1013, "device workspace transport is offline");
      return;
    }
    if (state.closeTimer) clearTimeout(state.closeTimer);
    delete state.closeTimer;
    if (socketOpen(state.browser) && state.browser !== socket)
      state.browser.close(4001, "workspace attached elsewhere");
    state.browser = socket;
    let messages = Promise.resolve(), pending = 0;
    socket.on("message", (data) => {
      if (state.browser !== socket) return;
      if (++pending > 32) { socket.close(1013, "workspace request queue full"); return; }
      messages = messages.then(async () => {
        if (state.browser === socket) await this.onBrowserMessage(state, data.toString());
      }).catch(error => this.options.onError?.(error)).finally(() => { pending--; });
    });
    socket.on("close", () => {
      if (state.browser !== socket) return;
      delete state.browser;
      // The expiry timer owns the backend; detaching only removes this browser.
    });
    socket.on("error", (error) => this.options.onError?.(error));
    send(
      socket,
      WorkspaceResponseSchema.parse({
        type: "session.ready",
        session: state.binding,
        feature: state.feature
      })
    );
    this.openOnNode(state);
    return state.binding;
  }

  hasNode(nodeId: string): boolean {
    return socketOpen(this.nodes.get(nodeId)?.socket);
  }

  disconnectNode(nodeId: string, reason: string): void {
    const connection = this.nodes.get(nodeId);
    this.nodes.delete(nodeId);
    connection?.socket.close(4001, reason.slice(0, 123));
    for (const state of [...this.sessions.values()]) {
      if (state.binding.nodeId === nodeId) this.closeSession(state.binding.sessionId, reason);
    }
  }

  close(preserveSessions = false): void {
    for (const state of [...this.sessions.values()]) {
      if (!preserveSessions) this.closeSession(state.binding.sessionId, "control plane closing");
      else {
        clearTimeout(state.expiryTimer);
        if (state.closeTimer) clearTimeout(state.closeTimer);
        state.browser?.close(1013, "workspace router restarting");
      }
    }
    if (preserveSessions) { this.sessions.clear(); this.tickets.clear(); }
    for (const connection of this.nodes.values()) connection.socket.terminate();
    this.nodes.clear();
  }

  private sessionForTicket(ticket: string): WorkspaceSessionState | undefined {
    if (!ticket.startsWith("wst_")) return;
    const digest = ticketHash(ticket);
    const sessionId = this.tickets.get(digest);
    const state = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!state || state.ticketHash !== digest) return;
    if (Date.parse(state.binding.expiresAt) <= this.now().getTime()) {
      this.closeSession(state.binding.sessionId, "expired");
      return;
    }
    return state;
  }

  private openOnNode(state: WorkspaceSessionState): void {
    const connection = this.nodes.get(state.binding.nodeId);
    if (!socketOpen(connection?.socket)) return;
    send(
      connection.socket,
      WorkspaceNodeFrameSchema.parse({
        type: "session.open",
        session: state.binding
      })
    );
  }

  private async onBrowserMessage(state: WorkspaceSessionState, raw: string): Promise<void> {
    try {
      if (this.options.validate && !await this.options.validate(state.binding)) {
        this.closeSession(state.binding.sessionId, "workspace authorization revoked"); return;
      }
      const request = WorkspaceRequestSchema.parse(JSON.parse(raw));
      const connection = this.nodes.get(state.binding.nodeId);
      if (!socketOpen(connection?.socket)) {
        send(state.browser!, {
          type: "response",
          requestId: request.requestId,
          ok: false,
          error: {
            code: "unavailable",
            message: "Device workspace transport is offline.",
            retryable: true
          }
        });
        return;
      }
      send(
        connection.socket,
        WorkspaceNodeFrameSchema.parse({
          type: "request",
          sessionId: state.binding.sessionId,
          request
        })
      );
    } catch (error) {
      this.options.onError?.(error);
      state.browser?.close(1008, "invalid workspace request");
    }
  }

  private async onNodeMessage(nodeId: string, raw: string): Promise<void> {
    try {
      const frame = WorkspaceNodeFrameSchema.parse(JSON.parse(raw));
      if (frame.type !== "event")
        throw new Error("Node sent an invalid workspace frame direction.");
      const state = this.sessions.get(frame.sessionId);
      if (!state || state.binding.nodeId !== nodeId || !socketOpen(state.browser)) return;
      if (this.options.validate && !await this.options.validate(state.binding)) {
        this.closeSession(state.binding.sessionId, "workspace authorization revoked"); return;
      }
      if (!socketOpen(state.browser)) return;
      send(state.browser, frame.event);
    } catch (error) {
      this.options.onError?.(error);
      this.nodes.get(nodeId)?.socket.close(1008, "invalid workspace event");
    }
  }

  closeSession(sessionId: string, reason: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.sessions.delete(sessionId);
    this.tickets.delete(state.ticketHash);
    clearTimeout(state.expiryTimer);
    if (state.closeTimer) clearTimeout(state.closeTimer);
    const connection = this.nodes.get(state.binding.nodeId);
    if (socketOpen(connection?.socket)) {
      const frame: WorkspaceNodeFrame = {
        type: "session.close",
        sessionId,
        reason
      };
      send(connection.socket, WorkspaceNodeFrameSchema.parse(frame));
    }
    if (socketOpen(state.browser)) {
      send(state.browser, WorkspaceResponseSchema.parse({ type: "session.closed", reason }));
      state.browser.close(1000, reason.slice(0, 123));
    }
    this.options.onSessionClosed?.(state.binding, reason);
  }
}
