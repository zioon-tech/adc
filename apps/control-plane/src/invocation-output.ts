import { randomUUID } from "node:crypto";
import { z } from "zod";
import WebSocket from "ws";
import { ErrorCodes, InvocationIdSchema, ProtocolError } from "@adc/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { InvocationOutput } from "../../../packages/client/src/invocation-output.ts";

const MAX_FRAME = 64 * 1024, MAX_BUFFER = 1024 * 1024, MAX_TOTAL = 16 * 1024 * 1024;
const progress = z.object({ sequence: z.number().int().nonnegative(), payload: z.unknown() }).strict();
type Entry = {
  epoch: string; next: number; bytes: number; touched: number;
  root?: string;
  events: Array<{ event: InvocationOutput & { type: "output" }; bytes: number; wire: string }>;
  listeners: Set<() => void>;
};

/** A bounded relay, not a second durable execution store. Lost cursors fail explicitly. */
export class InvocationOutputHub {
  private entries = new Map<string, Entry>();
  private bytes = 0;
  private readonly timer = setInterval(() => this.sweep(), 30_000);
  constructor() { this.timer.unref(); }
  private entry(id: string): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      this.sweep();
      if (this.entries.size >= 128) throw new ProtocolError(ErrorCodes.OFFLINE, "Output relay is full.", true);
      entry = { epoch: randomUUID(), next: 0, bytes: 0, touched: Date.now(), events: [], listeners: new Set() };
      this.entries.set(id, entry);
    }
    entry.touched = Date.now();
    return entry;
  }
  append(id: string, sequence: number, payload: unknown): void {
    const entry = this.entry(id), wire = JSON.stringify(payload);
    const bytes = Buffer.byteLength(wire);
    if (bytes > MAX_FRAME) throw new Error("Output frame too large.");
    if (sequence < entry.next) {
      const prior = entry.events.find(item => item.event.sequence === sequence);
      if (!prior || prior.wire !== wire) throw new Error("Output replay mismatch or cursor expired.");
      return;
    }
    if (sequence !== entry.next) throw new Error("Output sequence gap.");
    while (entry.bytes + bytes > MAX_BUFFER && entry.events.length) {
      const prior = entry.events.shift()!;
      entry.bytes -= prior.bytes; this.bytes -= prior.bytes;
    }
    if (this.bytes + bytes > MAX_TOTAL) throw new Error("Output relay capacity exceeded.");
    entry.events.push({ event: { type: "output", epoch: entry.epoch, sequence, payload }, bytes, wire });
    entry.next++; entry.bytes += bytes; this.bytes += bytes;
    this.notify(id);
  }
  bindRoot(id: string, root: string): void {
    const entry = this.entry(id);
    if (entry.root && entry.root !== root) throw new Error("Output root changed.");
    entry.root = root;
  }
  assertRoot(id: string, root: string): void {
    if (this.entries.get(id)?.root !== root)
      throw new ProtocolError(ErrorCodes.DENIED, "Original output root is no longer authorized.", false);
  }
  read(id: string, after: number, epoch?: string): InvocationOutput[] {
    const entry = this.entry(id);
    if ((epoch && epoch !== entry.epoch) || after >= entry.next
      || after < (entry.events[0]?.event.sequence ?? entry.next) - 1)
      throw Object.assign(new Error("Output cursor expired; reconcile the existing invocation."), { statusCode: 410 });
    return entry.events.filter(item => item.event.sequence > after).map(item => item.event);
  }
  subscribe(id: string, listener: () => void): () => void {
    const entry = this.entry(id); entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }
  notify(id: string): void { for (const listener of this.entries.get(id)?.listeners ?? []) listener(); }
  private sweep(): void {
    for (const [id, entry] of this.entries) {
      if (!entry.listeners.size && Date.now() - entry.touched > 300_000) {
        this.bytes -= entry.bytes; this.entries.delete(id);
      }
    }
  }
  close(): void { clearInterval(this.timer); this.entries.clear(); this.bytes = 0; }
}

export async function registerInvocationOutput(app: FastifyInstance, options: {
  hub: InvocationOutputHub;
  requireNode: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  requireAuthenticated: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  authorizePublisher: (request: FastifyRequest, invocationId: string, lease: {
    dispatchId: string; leaseToken: string
  }, expectedKey?: string) => Promise<string>;
  readResult: (request: FastifyRequest, invocationId: string) => Promise<any>;
}) {
  app.get("/api/v1/output/protocol", { preHandler: options.requireAuthenticated }, async () => ({ version: 1 }));
  app.route({
    method: "GET", url: "/api/v1/nodes/:nodeId/invocations/:invocationId/output",
    preValidation: options.requireNode,
    handler: (_request, reply) => reply.code(426).send({ error: { code: "invalid_request", message: "WebSocket required." } }),
    wsHandler: (socket, request) => {
      const { invocationId } = z.object({ invocationId: InvocationIdSchema }).parse(request.params);
      let lease: { dispatchId: string; leaseToken: string } | undefined, key: string | undefined;
      let queue = Promise.resolve(), queuedBytes = 0;
      const fail = () => socket.close(4003, "output authorization or sequence changed");
      const heartbeat = setInterval(() => {
        if (!lease) return fail();
        queue = queue.then(async () => {
          key = await options.authorizePublisher(request, invocationId, lease!, key);
          if (socket.readyState === WebSocket.OPEN) socket.ping();
        }).catch(fail);
      }, 1000);
      heartbeat.unref();
      socket.on("close", () => clearInterval(heartbeat));
      socket.on("error", fail);
      socket.on("message", data => {
        const buffer = Array.isArray(data) ? Buffer.concat(data)
          : data instanceof ArrayBuffer ? Buffer.from(data) : data;
        queuedBytes += buffer.length;
        if (buffer.length > 100_000 || queuedBytes > MAX_BUFFER) { fail(); return; }
        queue = queue.then(async () => {
          if (socket.readyState !== WebSocket.OPEN) return;
          const message = JSON.parse(buffer.toString());
          if (!lease) {
            lease = z.object({ dispatchId: z.string(), leaseToken: z.string() }).strict().parse(message);
            key = await options.authorizePublisher(request, invocationId, lease);
            socket.send(JSON.stringify({ type: "ready" }));
          } else {
            key = await options.authorizePublisher(request, invocationId, lease, key);
            const frame = progress.parse(message);
            options.hub.append(invocationId, frame.sequence, frame.payload);
            if (socket.bufferedAmount > MAX_BUFFER) throw new Error("Output subscriber is slow.");
            socket.send(JSON.stringify({ type: "ack", sequence: frame.sequence }));
          }
        }).catch(fail).finally(() => { queuedBytes -= buffer.length; });
      });
    }
  });
  app.get("/api/v1/invocations/:invocationId/output", { preHandler: options.requireAuthenticated },
    async (request, reply) => {
      const { invocationId } = z.object({ invocationId: InvocationIdSchema }).parse(request.params);
      const query = z.object({ after: z.coerce.number().int().min(-1).default(-1),
        epoch: z.string().max(128).optional() }).parse(request.query);
      await options.readResult(request, invocationId);
      options.hub.read(invocationId, query.after, query.epoch);
      reply.hijack();
      for (const [name, value] of Object.entries(reply.getHeaders()))
        if (value !== undefined) reply.raw.setHeader(name, value);
      reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store",
        "x-accel-buffering": "no" });
      reply.raw.flushHeaders();
      let after = query.after, epoch = query.epoch, changed = true, wake: (() => void) | undefined;
      const notify = () => { changed = true; wake?.(); };
      const detach = options.hub.subscribe(invocationId, notify);
      request.raw.on("close", notify);
      reply.raw.on("close", notify);
      const send = async (event: unknown) => {
        if (!reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)) {
          await new Promise<void>((resolve, reject) => {
            const finish = () => { cleanup(); resolve(); };
            const timeout = setTimeout(() => { cleanup(); reject(new Error("Output subscriber is slow.")); }, 5000);
            const cleanup = () => {
              clearTimeout(timeout); reply.raw.off("drain", finish); reply.raw.off("close", finish);
            };
            reply.raw.once("drain", finish); reply.raw.once("close", finish);
          });
        }
      };
      try {
        while (!reply.raw.destroyed) {
          changed = false;
          // Recheck account, actor, grant, tool and original root; notifications
          // only wake this loop and never confer authority.
          const result = await options.readResult(request, invocationId);
          for (const event of options.hub.read(invocationId, after, epoch)) {
            if (event.type !== "output") continue;
            await send(event); after = event.sequence; epoch = event.epoch;
          }
          if (!["queued", "running"].includes(result.status)) {
            await send({ type: "result", result }); break;
          }
          if (changed) continue;
          reply.raw.write(": heartbeat\n\n");
          await new Promise<void>(resolve => {
            const finish = () => { clearTimeout(timer); wake = undefined; resolve(); };
            const timer = setTimeout(finish, 1000);
            wake = finish;
            if (changed || reply.raw.destroyed) finish();
          });
        }
      } catch (error: any) {
        if (!reply.raw.destroyed) await send({ type: "error", code: error.code || "output_unavailable",
          statusCode: error.statusCode || 403, message: error.message }).catch(() => {});
      } finally {
        detach(); request.raw.off("close", notify); reply.raw.off("close", notify); reply.raw.end();
      }
    });
}
