import { ResultSchema, type InvocationResult } from "../../protocol/src/index.ts";

/** Output is provisional until the existing invocation's durable result arrives. */
export type InvocationOutput =
  | { type: "output"; epoch: string; sequence: number; payload: unknown }
  | { type: "result"; result: InvocationResult };

export async function* readInvocationOutput(
  open: (after: number, epoch: string | undefined, connectionSignal: AbortSignal) => Promise<Response>,
  signal?: AbortSignal,
  { idleTimeoutMs = 15_000 } = {}
): AsyncGenerator<InvocationOutput> {
  let after = -1, epoch: string | undefined, failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const connection = new AbortController();
    const abort = () => connection.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => connection.abort(new Error("Invocation output heartbeat timed out.")), idleTimeoutMs);
    };
    try {
      arm();
      const response = await open(after, epoch, connection.signal);
      if (!response.ok) {
        const error = await response.json().catch(() => ({})) as any;
        throw Object.assign(new Error(error.error?.message || "Invocation output unavailable."), {
          statusCode: response.status, code: error.error?.code
        });
      }
      if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body)
        throw Object.assign(new Error("Invalid invocation output response."), { statusCode: 502 });
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        arm();
        const { value, done } = await reader.read();
        if (idle) clearTimeout(idle);
        if (done) throw new Error("Invocation output disconnected.");
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split("\n").filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue; // heartbeat
          if (data.length > 100_000) throw Object.assign(new Error("Output frame too large."), { statusCode: 502 });
          const event = JSON.parse(data);
          if (event.type === "error")
            throw Object.assign(new Error(event.message), { statusCode: event.statusCode || 409, code: event.code });
          if (event.type === "result") {
            yield { type: "result", result: ResultSchema.parse(event.result) }; return;
          }
          if (event.type !== "output" || !Number.isSafeInteger(event.sequence)
            || typeof event.epoch !== "string" || (epoch && event.epoch !== epoch))
            throw Object.assign(new Error("Invocation output epoch changed."), { statusCode: 409 });
          epoch = event.epoch;
          if (event.sequence <= after) continue;
          if (event.sequence !== after + 1)
            throw Object.assign(new Error("Invocation output cursor expired."), { statusCode: 410 });
          after = event.sequence;
          failures = 0;
          yield event;
        }
        if (buffer.length > 100_000) throw Object.assign(new Error("Output frame too large."), { statusCode: 502 });
      }
    } catch (error: any) {
      signal?.throwIfAborted();
      // Only reattach; never submit or re-run an accepted invocation.
      if (error.statusCode || ++failures > 3) throw error;
    } finally {
      if (idle) clearTimeout(idle);
      signal?.removeEventListener("abort", abort);
      connection.abort();
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}
