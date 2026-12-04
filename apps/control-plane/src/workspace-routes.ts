import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { WorkspaceStore, type Store } from "@adc/db";
import { ProtocolError, WorkspaceFeatureSchema, WorkspaceSessionCreateSchema,
  type WorkspaceSessionBinding } from "@adc/protocol";
import { effectiveCapability, defaultNodeAccessPolicy } from "./resource-management.ts";
import { assertSameOrigin, type AccessService, type Principal } from "./access.ts";
import { WorkspaceHub, workspaceTicketFromProtocols } from "./workspace.ts";

const fail = (message: string) => { throw new ProtocolError("denied", message, false); };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const consentError = (state: "pending" | "denied" | "expired" | "identity_changed", expiresAt?: string): never => {
  throw new ProtocolError("denied", `Workspace consent ${state}.`, false, {
    reason: `adc_workspace_consent_${state}`, state, ...(expiresAt ? { expiresAt } : {})
  });
};

/** Workspace is a separate audience. First-party owner access needs no second
 * consent; delegated applications retain the explicit consent exchange. */
export async function registerWorkspaceRoutes(app: FastifyInstance, options: {
  access: AccessService; store: Store; metadata: WorkspaceStore;
  origins?: string[];
  directOrigins?: string[];
  requireNode: (request: FastifyRequest, reply: any) => Promise<any>;
}) {
  const { access, store, metadata } = options;
  let routerActive = true;
  const release = await metadata.acquireRouter(error => {
    routerActive = false;
    app.log.error({ error: String(error) }, "Workspace router lease lost");
    void app.close();
  });
  const routerId = randomBytes(24).toString("hex");
  async function oauth(request: FastifyRequest) {
    const principal = await access.authenticate(request);
    if (principal?.kind !== "agent" || !principal.clientId || !principal.userId
      || !principal.oauthBindingGeneration || !principal.oauthScopes?.includes("adc:workspace"))
      return fail("Workspace requires a user-bound OAuth connection with adc:workspace.");
    return principal;
  }
  async function human(request: FastifyRequest) {
    const principal = await access.authenticate(request);
    if (principal?.kind !== "session") return fail("Workspace consent requires the user's signed-in session.");
    assertSameOrigin(request, access.origin);
    return principal;
  }
  async function nodeFor(input: any) {
    if (input.userId && await access.identity.userForAccount(input.accountId) !== input.userId)
      return fail("Workspace requires the personal device owner.");
    const node = await store.getNode(input.nodeId);
    if (!node || node.status !== "active" || node.accountId !== input.accountId)
      return fail("Workspace device is unavailable.");
    const cap = effectiveCapability(node);
    const root = cap?.roots.find(root => root.rootId === input.rootId);
    if (!root || !cap?.workspace?.generation || (input.mode === "read-write" && !root.writable)
      || (input.terminal && (cap.workspace.terminal !== "pty"
        || !(node.accessPolicy ?? defaultNodeAccessPolicy()).allowExecution)))
      return fail("Workspace permission or PTY capability is unavailable.");
    return { node, feature: cap.workspace, root };
  }
  async function valid(binding: WorkspaceSessionBinding): Promise<boolean> {
    try {
      if (!routerActive) return false;
      const record = await metadata.get(binding.sessionId);
      if (!record || record.state !== "active" || record.routerId !== routerId
        || Date.parse(record.expiresAt) <= Date.now()) return false;
      const authority = await access.identity.oauthBinding(record.userId, record.clientId, record.oauthBindingGeneration);
      if (!authority || authority.accountId !== record.accountId || authority.grantId !== record.grantId) return false;
      if (record.authorization === "owner" && !await access.authentication.workspaceDirectClient(
        record.clientId, options.directOrigins ?? [])) return false;
      const { node, feature, root } = await nodeFor(record);
      return feature.generation === binding.generation && node.revision === record.nodeRevision
        && root.path === record.rootPath && root.writable === record.rootWritable;
    } catch { return false; }
  }
  const hub = new WorkspaceHub({
    validate: valid,
    onError: error => app.log.warn({ error: String(error) }, "Workspace transport error"),
    onSessionClosed: binding => {
      void metadata.update(binding.sessionId, current => ({ ...current, state: "closed" })).catch(() => {});
    }
  });
  // The single router lease permits reconstruction after a control-plane restart.
  // Node boot identity still has to match before the next attachment.
  for (const record of await metadata.list("session")) {
    if (record.state !== "active" || !record.feature || !record.ticketHash) continue;
    await metadata.update(record.id, current => ({ ...current, routerId }));
    if (await valid(record.binding)) hub.restore(record.binding, record.feature, record.ticketHash);
    else await metadata.update(record.id, current => ({ ...current, state: "closed" }));
  }
  let reconciling: Promise<void> | undefined, stopping = false;
  const timer = setInterval(() => {
    if (stopping || reconciling) return;
    reconciling = (async () => {
      for (const record of await metadata.list("session"))
        if (record.routerId === routerId && record.state === "active" && !await valid(record.binding))
          hub.closeSession(record.id, "workspace authorization expired or revoked");
      await metadata.sweep();
    })().catch(error => app.log.warn({ error: String(error) }, "Workspace reconciliation failed"))
      .finally(() => { reconciling = undefined; });
  }, 2000);
  timer.unref();
  // Close upgraded sockets and release the borrowed PG lease before Fastify
  // waits for connections and before the store's onClose ends its pool.
  app.addHook("preClose", async () => {
    stopping = true;
    clearInterval(timer);
    hub.close(true);
    await reconciling;
    await release();
  });

  app.post("/api/v1/workspace/consents", async request => {
    if (!routerActive) return fail("Workspace router is unavailable.");
    const principal = await oauth(request);
    const input = WorkspaceSessionCreateSchema.parse(request.body);
    const { node, feature, root } = await nodeFor({ ...input, accountId: principal.accountId, userId: principal.userId });
    if (!hub.hasNode(node.nodeId)) throw new ProtocolError("offline", "Device Workspace is offline.", true);
    if ((await metadata.list("consent")).filter(record => record.accountId === principal.accountId
      && record.state === "pending").length >= 16) return fail("Too many pending Workspace consent requests.");
    const id = `wsc_${randomBytes(24).toString("hex")}`;
    const record = {
      kind: "consent", id, state: "pending", ...input,
      accountId: principal.accountId, userId: principal.userId, clientId: principal.clientId,
      grantId: principal.grantId, oauthBindingGeneration: principal.oauthBindingGeneration,
      nodeRevision: node.revision, generation: feature.generation,
      nodeLabel: node.label,
      rootPath: root.path, rootWritable: root.writable,
      expiresAt: new Date(Date.now() + 300000).toISOString()
    };
    await metadata.put(id, record);
    return { consentId: id, state: "pending", expiresAt: record.expiresAt,
      consentUrl: new URL(`/workspace-consent/${id}`, access.origin).href };
  });
  async function consentFor(id: string, principal: Principal) {
    const record = await metadata.get(id);
    const userId = principal.kind === "session" ? principal.user.id : principal.kind === "agent" ? principal.userId : undefined;
    if (!record || record.kind !== "consent") return consentError("expired");
    if (record.accountId !== principal.accountId || record.userId !== userId) return consentError("identity_changed");
    if (Date.parse(record.expiresAt) <= Date.now()) return consentError("expired", record.expiresAt);
    return record;
  }
  app.get("/api/v1/workspace/consents/:id", async request => {
    const principal = await human(request);
    const record = await consentFor((request.params as any).id, principal);
    return { consentId: record.id, state: record.state, nodeId: record.nodeId, rootId: record.rootId,
      mode: record.mode, terminal: record.terminal, ttlSeconds: record.ttlSeconds, clientId: record.clientId,
      nodeLabel: record.nodeLabel, rootPath: record.rootPath, expiresAt: record.expiresAt };
  });
  app.post("/api/v1/workspace/consents/:id/decision", async request => {
    const principal = await human(request), id = (request.params as any).id;
    const record = await consentFor(id, principal);
    const body = request.body as any;
    if (!body || Object.keys(body).length !== 1 || typeof body.approve !== "boolean") return fail("Invalid Workspace decision.");
    await nodeFor(record);
    await metadata.update(id, current => {
      if (current.state !== "pending") return fail("Workspace consent was already decided.");
      return { ...current, state: body.approve ? "approved" : "denied" };
    });
    return { state: body.approve ? "approved" : "denied" };
  });
  app.post("/api/v1/workspace/sessions", async request => {
    if (!routerActive) return fail("Workspace router is unavailable.");
    const principal = await oauth(request), body = request.body as any;
    if (body && !Object.hasOwn(body, "consentId")) {
      if (!await access.authentication.workspaceDirectClient(principal.clientId!, options.directOrigins ?? []))
        return fail("This application requires explicit Workspace consent.");
      const input = WorkspaceSessionCreateSchema.parse(body);
      const { node, feature, root } = await nodeFor({ ...input,
        accountId: principal.accountId, userId: principal.userId });
      if (!hub.hasNode(node.nodeId)) throw new ProtocolError("offline", "Device Workspace is offline.", true);
      return issueSession({
        ...input, authorization: "owner", accountId: principal.accountId, userId: principal.userId,
        clientId: principal.clientId, grantId: principal.grantId,
        oauthBindingGeneration: principal.oauthBindingGeneration,
        nodeRevision: node.revision, generation: feature.generation,
        rootPath: root.path, rootWritable: root.writable
      }, feature);
    }
    if (!body || Object.keys(body).length !== 1 || typeof body.consentId !== "string") return fail("Workspace consent is required.");
    const record = await consentFor(body.consentId, principal);
    if (record.clientId !== principal.clientId || record.grantId !== principal.grantId
      || record.oauthBindingGeneration !== principal.oauthBindingGeneration) return consentError("identity_changed");
    const { node, feature, root } = await nodeFor(record);
    if (!hub.hasNode(record.nodeId) || feature.generation !== record.generation
      || node.revision !== record.nodeRevision || root.path !== record.rootPath) return fail("Workspace device changed; request new consent.");
    await metadata.update(record.id, current => {
      if (current.state === "pending") return consentError("pending", current.expiresAt);
      if (current.state === "denied") return consentError("denied", current.expiresAt);
      if (current.state !== "approved") return consentError("expired", current.expiresAt);
      return { ...current, state: "exchanged" };
    });
    return issueSession(record, feature);
  });
  async function issueSession(record: any, feature: any) {
    const binding: WorkspaceSessionBinding = {
      sessionId: `wss_${randomBytes(24).toString("hex")}`, accountId: record.accountId,
      userId: record.userId, nodeId: record.nodeId, rootId: record.rootId,
      mode: record.mode, terminal: record.terminal, generation: record.generation,
      authorizationVersion: 1, audience: "adc:workspace",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + record.ttlSeconds * 1000).toISOString()
    };
    const created = hub.issue(binding, feature);
    await metadata.put(binding.sessionId, {
      ...record, kind: "session", id: binding.sessionId, state: "active", routerId,
      binding, feature, expiresAt: binding.expiresAt, ticketHash: digest(created.ticket)
    });
    return created;
  }
  app.delete("/api/v1/workspace/sessions/:id", async request => {
    const principal = await oauth(request), id = (request.params as any).id;
    const record = await metadata.get(id);
    if (!record || record.accountId !== principal.accountId || record.userId !== principal.userId
      || record.clientId !== principal.clientId) return fail("Workspace session is unavailable.");
    await metadata.update(id, current => ({ ...current, state: "revoked" }));
    hub.closeSession(id, "revoked by user");
    return { closed: true };
  });
  app.post("/api/v1/workspace/sessions/:id/ticket", async request => {
    const principal = await oauth(request), id = (request.params as any).id;
    const record = await metadata.get(id);
    if (!record || record.accountId !== principal.accountId || record.userId !== principal.userId
      || record.clientId !== principal.clientId || record.grantId !== principal.grantId
      || record.oauthBindingGeneration !== principal.oauthBindingGeneration || !await valid(record.binding))
      return fail("Workspace session is unavailable or expired.");
    const created = hub.issue(record.binding, record.feature);
    await metadata.update(id, current => ({ ...current, ticketHash: digest(created.ticket) }));
    return created;
  });
  app.route({
    method: "GET", url: "/api/v1/workspace/nodes/:nodeId", preValidation: options.requireNode,
    handler: (_request, reply) => reply.code(426).send({ error: "WebSocket required" }),
    wsHandler: async (socket, request) => {
      const node = await store.getNode((request.params as any).nodeId);
      const feature = node?.capability?.workspace;
      if (!feature?.generation) { socket.close(4003, "Workspace capability unavailable"); return; }
      hub.connectNode(node!.nodeId, WorkspaceFeatureSchema.parse(feature), socket);
    }
  });
  app.route({
    method: "GET", url: "/api/v1/workspace/connect",
    handler: (_request, reply) => reply.code(426).send({ error: "WebSocket required" }),
    wsHandler: async (socket, request) => {
      if (request.headers.origin && ![access.origin, ...(options.origins ?? [])].includes(request.headers.origin)) {
        socket.close(4003, "Invalid origin"); return;
      }
      await hub.connectBrowser(workspaceTicketFromProtocols(request.headers["sec-websocket-protocol"]), socket);
    }
  });
  return hub;
}
