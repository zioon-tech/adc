import type { FastifyInstance } from "fastify";

/** Keep browser state cookies on one hostname before starting authentication. */
export function registerLoopbackLoginOrigin(app: FastifyInstance, origin: string) {
  const canonical = new URL(origin);
  const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (canonical.protocol !== "http:" || !loopback.has(canonical.hostname)) return;
  app.addHook("onRequest", async (request, reply) => {
    if (!["GET", "HEAD"].includes(request.method) || request.headers.authorization) return;
    let incoming: URL;
    try { incoming = new URL(`http://${request.headers.host}`); }
    catch { return; }
    if (!loopback.has(incoming.hostname) || incoming.port !== canonical.port
      || incoming.host === canonical.host) return;
    return reply.code(307).header("cache-control", "no-store")
      .redirect(`${canonical.origin}${request.url}`);
  });
}
