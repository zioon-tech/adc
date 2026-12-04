import { randomBytes } from "node:crypto";
import { signNodeRequest } from "@adc/client/node";
import type { NodeDispatch } from "@adc/client/node";
import WebSocket from "ws";

/** One bounded, signed publisher per invocation; reconnect only resends unacked output. */
export class InvocationOutputPublisher {
  private socket: WebSocket | undefined;
  private pending = new Map<number, string>();
  private bytes = 0;
  private next = 0;
  private acknowledged = -1;
  private flushTimer: NodeJS.Timeout | undefined;
  private waiters = new Set<() => void>();
  private stopping = false;
  private error?: Error;
  private readonly shutdown = new AbortController();
  private task?: Promise<void>;
  constructor(private readonly options: {
    controlPlaneUrl: string; nodeId: string; privateKey: string; dispatch: NodeDispatch;
    onFailure: (error: Error) => void;
  }) {}
  async start(signal: AbortSignal): Promise<void> {
    const lifecycle = AbortSignal.any([signal, this.shutdown.signal]);
    this.task = this.run(lifecycle).catch(error => {
      if (!this.stopping && !lifecycle.aborted) {
        this.error = error; this.options.onFailure(error); this.notify();
      }
    });
    await this.wait(() => !!this.socket || !!this.error, lifecycle, 5000);
    if (this.error) throw this.error;
    if (!this.socket) throw new Error("Invocation output connection unavailable.");
  }
  append(payload: unknown): void {
    if (this.error) throw this.error;
    const wire = JSON.stringify({ sequence: this.next, payload });
    const bytes = Buffer.byteLength(wire);
    if (bytes > 100_000 || this.bytes + bytes > 1024 * 1024) {
      this.error = new Error("Invocation output buffer exceeded.");
      this.options.onFailure(this.error); this.shutdown.abort(); this.notify();
      throw this.error;
    }
    this.pending.set(this.next++, wire); this.bytes += bytes;
    this.scheduleFlush();
  }
  async finish(signal: AbortSignal): Promise<void> {
    await this.wait(() => this.pending.size === 0 || !!this.error, signal, 10_000);
    if (this.error) throw this.error;
    if (this.pending.size) throw new Error("Invocation output acknowledgement timed out.");
  }
  async close(): Promise<void> {
    this.stopping = true; this.shutdown.abort();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.socket?.terminate();
    await this.task;
    this.pending.clear(); this.bytes = 0;
  }
  private notify(): void { for (const waiter of this.waiters) waiter(); }
  private async wait(ready: () => boolean, signal: AbortSignal, timeoutMs: number): Promise<void> {
    signal.throwIfAborted();
    if (ready()) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        if (!ready() && !signal.aborted) return;
        cleanup(); signal.aborted ? reject(signal.reason) : resolve();
      };
      const timer = setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer); this.waiters.delete(finish); signal.removeEventListener("abort", finish);
      };
      this.waiters.add(finish); signal.addEventListener("abort", finish, { once: true });
      finish();
    });
  }
  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      // The socket's sent cursor is reset on reconnection. Cloud ACKs are
      // cumulative; pending bytes remain bounded while transport is offline.
      const state = socket as WebSocket & { outputSent?: number };
      let sent = state.outputSent ?? this.acknowledged;
      for (const [sequence, wire] of this.pending) {
        if (sequence <= sent) continue;
        if (sequence > this.acknowledged + 64 || socket.bufferedAmount > 256 * 1024) break;
        socket.send(wire); state.outputSent = sent = sequence;
      }
      if (sent < this.next - 1) this.scheduleFlush();
    }, 16);
  }
  private async run(signal: AbortSignal): Promise<void> {
    let attempts = 0;
    while (!signal.aborted) {
      const opened = await this.connect(signal);
      if (signal.aborted) return;
      if (++attempts > 3) throw new Error("Invocation output reconnect limit exceeded.");
      if (opened) attempts = 1;
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
        const timer = setTimeout(finish, 250 * attempts);
        signal.addEventListener("abort", finish, { once: true });
        if (signal.aborted) finish();
      });
    }
  }
  private connect(signal: AbortSignal): Promise<boolean> {
    const path = `/api/v1/nodes/${encodeURIComponent(this.options.nodeId)}/invocations/${encodeURIComponent(this.options.dispatch.invocation.invocationId)}/output`;
    const url = new URL(this.options.controlPlaneUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`; url.search = ""; url.hash = "";
    const timestamp = new Date().toISOString(), nonce = randomBytes(18).toString("base64url");
    const socket = new WebSocket(url, {
      followRedirects: false, handshakeTimeout: 5000, maxPayload: 2048,
      headers: { "x-adc-node-id": this.options.nodeId, "x-adc-timestamp": timestamp,
        "x-adc-nonce": nonce, "x-adc-signature": signNodeRequest(this.options.privateKey,
          { method: "GET", path, timestamp, nonce }) }
    });
    return new Promise(resolve => {
      let opened = false;
      const abort = () => socket.terminate();
      let activity = setTimeout(abort, 5000);
      const touch = () => { clearTimeout(activity); activity = setTimeout(abort, 15_000); activity.unref(); };
      signal.addEventListener("abort", abort, { once: true });
      socket.once("open", () => socket.send(JSON.stringify({
        dispatchId: this.options.dispatch.dispatchId, leaseToken: this.options.dispatch.leaseToken
      })));
      socket.on("ping", touch);
      socket.on("message", data => {
        try {
          const message = JSON.parse(data.toString());
          touch();
          if (message.type === "ready") {
            opened = true; this.socket = socket; this.notify(); this.scheduleFlush();
          } else if (message.type === "ack" && Number.isSafeInteger(message.sequence)
            && message.sequence >= this.acknowledged && message.sequence < this.next) {
            this.acknowledged = message.sequence;
            for (const [sequence, wire] of this.pending) if (sequence <= this.acknowledged) {
              this.bytes -= Buffer.byteLength(wire); this.pending.delete(sequence);
            }
            this.notify(); this.scheduleFlush();
          } else abort();
        } catch { abort(); }
      });
      socket.on("error", () => {});
      socket.once("close", code => {
        clearTimeout(activity); signal.removeEventListener("abort", abort);
        if (this.socket === socket) this.socket = undefined;
        if ([4003, 1009].includes(code) && !signal.aborted) {
          this.error = new Error(code === 1009
            ? "Invocation output frame exceeded the server limit." : "Invocation output authorization changed.");
          this.options.onFailure(this.error); this.shutdown.abort(); this.notify();
        }
        resolve(opened);
      });
      if (signal.aborted) abort();
    });
  }
}
