import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isAPIError } from "better-auth/api";
import {
  IdentityStore,
  CollaborationStore,
  type AgentGrantRecord,
  type NodeRecord,
  type PersonalAccount,
  type TeamAccount
} from "@adc/db";
import { ProtocolError, type ToolCapability, type ToolId } from "@adc/protocol";
import type { Authentication } from "./auth.ts";
import { effectiveCapability } from "./resource-management.ts";
import { registerAccountOidcLogin } from "./account-oidc-login.ts";
import { registerLoopbackLoginOrigin } from "./loopback-login-origin.ts";

export type Principal =
  | {
      kind: "session";
      accountId: string;
      user: { id: string; name: string; email: string; emailVerified?: boolean };
      account: PersonalAccount | TeamAccount;
      personalAccountId?: string;
      team?: TeamAccount;
    }
  | { kind: "agent"; accountId: string; grantId: string; credentialId?: string; clientId?: string;
      userId?: string; oauthBindingGeneration?: string; oauthScopes?: string[] }
  | { kind: "pat"; accountId: string; patId: string; readOnly: boolean;
      userId?: string; personalAccountId?: string; team?: TeamAccount };

export interface AccessService {
  origin: string;
  identity: IdentityStore;
  authentication: Authentication;
  accountAuthentication?: Authentication;
  collaboration?: CollaborationStore;
  authenticate(request: FastifyRequest): Promise<Principal | undefined>;
}

function headersFor(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value !== undefined &&
      name !== "x-adc-client-ip" &&
      name !== "host" &&
      !name.startsWith("x-forwarded-") &&
      name !== "forwarded"
    ) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  headers.set("x-adc-client-ip", request.ip);
  return headers;
}

async function forwardResponse(response: Response, reply: FastifyReply) {
  reply.code(response.status);
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie" && name !== "content-length") reply.header(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header("set-cookie", cookies);
  return reply.send(Buffer.from(await response.arrayBuffer()));
}

export function createAccessService(
  authentication: Authentication,
  identity: IdentityStore,
  accountAuthentication?: Authentication
): AccessService {
  const collaboration = identity.pool ? new CollaborationStore(identity.pool) : undefined;
  const selectedAccount = async (request: FastifyRequest, userId: string, personalAccountId: string) => {
    const requested = request.headers["x-adc-account"];
    if (requested === undefined || requested === personalAccountId) return undefined;
    if (typeof requested !== "string" || !collaboration) throw new ProtocolError("denied", "Account selection is unavailable.", false);
    const team = (await collaboration.listTeams(userId)).find((entry) => entry.accountId === requested);
    if (!team) throw new ProtocolError("denied", "Team membership is unavailable.", false);
    return team;
  };
  const activeAgent = async (accountId: string, grantId: string) => {
    if (!collaboration || await collaboration.accountKind(accountId) !== "team") return true;
    const result = await identity.pool.query(
      `SELECT responsible_user_id FROM adc_agent_grants WHERE grant_id = $1 AND account_id = $2
       AND revoked_at IS NULL AND deleted_at IS NULL`, [grantId, accountId]
    );
    const userId = result.rows[0]?.responsible_user_id;
    return !!userId && !!await collaboration.member(accountId, userId);
  };
  return {
    authentication,
    ...(accountAuthentication ? { accountAuthentication } : {}),
    identity,
    ...(collaboration ? { collaboration } : {}),
    origin: authentication.origin,
    async authenticate(request) {
      const authorization = request.headers.authorization;
      if (authorization !== undefined) {
        if (!authorization.startsWith("Bearer ")) return;
        const token = authorization.slice(7);
        if (token.startsWith("adc_pat_")) {
          const pat = await identity.authenticatePat(token);
          const userId = pat && collaboration ? await identity.userForAccount(pat.accountId) : undefined;
          const team = pat && userId ? await selectedAccount(request, userId, pat.accountId) : undefined;
          return pat
            ? {
                kind: "pat",
                accountId: team?.accountId ?? pat.accountId,
                patId: pat.patId,
                readOnly: pat.readOnly,
                ...(userId ? { userId, personalAccountId: pat.accountId } : {}),
                ...(team ? { team } : {})
              }
            : undefined;
        }
        if (token.startsWith("adc_oat_")) {
          let claims;
          try {
            claims = await authentication.verifyAccessToken(token);
          } catch (error) {
            if (
              isAPIError(error) &&
              [401, 400, 403, "UNAUTHORIZED", "BAD_REQUEST", "FORBIDDEN"].includes(error.status)
            )
              return;
            throw error;
          }
          const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
          if (
            !audiences.includes(authentication.resource) ||
            claims.iss !== authentication.issuer ||
            typeof claims.scope !== "string" ||
            !claims.scope.split(" ").includes("adc:tools") ||
            typeof claims.sub !== "string" ||
            typeof claims.client_id !== "string" ||
            typeof claims.adc_binding !== "string"
          )
            return;
          const binding = await identity.oauthBinding(
            claims.sub,
            claims.client_id,
            claims.adc_binding
          );
          return binding && await activeAgent(binding.accountId, binding.grantId)
            ? { kind: "agent", ...binding, clientId: claims.client_id, userId: claims.sub,
                 oauthBindingGeneration: claims.adc_binding, oauthScopes: claims.scope.split(" ") } : undefined;
        }
        const credential = await identity.authenticateCredential(token);
        if (credential && await activeAgent(credential.accountId, credential.grantId))
          return {
            kind: "agent",
            accountId: credential.accountId,
            grantId: credential.grantId,
            credentialId: credential.credentialId
          };
      }
      const session = await authentication.auth.api.getSession!({ headers: headersFor(request) });
      if (!session) return;
      const account = await identity.accountForUser(session.user.id, session.user.name);
      const team = await selectedAccount(request, session.user.id, account.accountId);
      return {
        kind: "session",
        accountId: team?.accountId ?? account.accountId,
        account: team ?? account,
        personalAccountId: account.accountId,
        ...(team ? { team } : {}),
        user: { id: session.user.id, name: session.user.name, email: session.user.email,
          emailVerified: session.user.emailVerified === true }
      };
    }
  };
}

export function registerAuthenticationRoutes(app: FastifyInstance, access: AccessService) {
  const { authentication } = access;
  registerLoopbackLoginOrigin(app, authentication.origin);
  registerAccountOidcLogin(app, authentication);
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, body);
    }
  );
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    bodyLimit: 64 * 1024,
    async handler(request, reply) {
      const headers = headersFor(request);
      const selected = access.accountAuthentication &&
        request.headers.host === new URL(access.accountAuthentication.origin).host &&
        !request.url.startsWith("/api/auth/oauth2/")
        ? access.accountAuthentication : authentication;
      const url = new URL(request.url, selected.origin);
      // Never construct password-reset or OAuth links from an untrusted Host.
      url.protocol = new URL(selected.origin).protocol;
      url.host = new URL(selected.origin).host;
      const body =
        request.method === "GET"
          ? undefined
          : typeof request.body === "string"
            ? request.body
            : JSON.stringify(request.body ?? {});
      const response = await selected.handle(
        new Request(url, {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body })
        })
      );
      return forwardResponse(response, reply);
    }
  });
  app.get("/api/v1/auth/config", async () => ({
    appName: authentication.appName,
    registrationEnabled: authentication.registrationEnabled,
    passwordResetEnabled: authentication.passwordResetEnabled,
    githubEnabled: authentication.githubEnabled,
    requireEmailVerification: authentication.requireEmailVerification
  }));
  const metadata = async (request: FastifyRequest, reply: FastifyReply) =>
    forwardResponse(
      await authentication.metadata(
        new Request(new URL(request.url, access.origin), { headers: headersFor(request) })
      ),
      reply
    );
  app.get("/.well-known/oauth-authorization-server", metadata);
  app.get("/.well-known/oauth-authorization-server/api/auth", metadata);
  app.get("/.well-known/oauth-protected-resource/mcp", async () => ({
    resource: authentication.resource,
    authorization_servers: [authentication.issuer],
    scopes_supported: ["adc:tools", "adc:workspace", "offline_access"],
    bearer_methods_supported: ["header"],
    resource_name: "Agent Device Cloud"
  }));
}

export function grantContext(grant: AgentGrantRecord, nodes: NodeRecord[] = []) {
  const grantedNodes = nodes.filter(
    (node) =>
      (node.accountId === grant.accountId || (node.resourceAuthorization?.requesterAccountId === grant.accountId &&
        grant.resourceBindings?.some((binding) => binding.nodeId === node.nodeId && binding.bindingId === node.resourceAuthorization?.bindingId))) &&
      grant.nodeIds.includes(node.nodeId) &&
      node.status === "active"
  );
  const effectiveCapabilities = new Map(
    grantedNodes.map((node) => [node.nodeId, effectiveCapability(node)] as const)
  );
  const resourcesByNode = Object.fromEntries(
    grantedNodes.map((node) => [
      node.nodeId,
      (effectiveCapabilities.get(node.nodeId)?.roots ?? [])
        .filter((root) => grant.rootAccess === "all" || grant.rootIds.includes(root.rootId))
        .map((root) => ({
          rootId: root.rootId,
          ...(root.path ? { path: root.path } : {})
        }))
    ])
  );
  const rootsByNode = Object.fromEntries(
    Object.entries(resourcesByNode).map(([nodeId, resources]) => [
      nodeId,
      resources.map((resource) => resource.rootId)
    ])
  );
  const toolNodeIds = Object.fromEntries(
    grant.allowedTools.map((tool) => [
      tool,
      grantedNodes
        .filter((node) =>
          effectiveCapabilities
            .get(node.nodeId)
            ?.tools.some((advertised) => advertised.name === tool)
        )
        .map((node) => node.nodeId)
        .sort()
    ])
  ) as Partial<Record<ToolId, string[]>>;
  const toolDefinitions = Object.fromEntries(
    grant.allowedTools.flatMap((tool) => {
      const definition = grantedNodes
        .flatMap((node) => effectiveCapabilities.get(node.nodeId)?.tools ?? [])
        .find((advertised) => advertised.name === tool);
      return definition ? [[tool, definition]] : [];
    })
  ) as Partial<Record<ToolId, ToolCapability>>;
  return {
    accountId: grant.accountId,
    actorId: grant.actorId,
    grantId: grant.grantId,
    ...(grant.projectId ? { projectId: grant.projectId } : {}),
    nodeIds: grantedNodes.map((node) => node.nodeId),
    nodes: grantedNodes.map((node) => ({
      nodeId: node.nodeId,
      label: node.label,
      ...(node.description ? { description: node.description } : {}),
      platform: node.platform,
      ...(node.resourceAuthorization ? { access: {
        kind: node.resourceAuthorization.bindingId ? "shared" as const : "team" as const,
        ...(node.resourceAuthorization.bindingId ? { bindingId: node.resourceAuthorization.bindingId } : {}),
        execution: node.resourceAuthorization.scope.execution
      } } : {}),
      ...(node.lastSeenAt ? { lastSeenAt: node.lastSeenAt } : {})
    })),
    allowedTools: grant.allowedTools,
    toolNodeIds,
    toolDefinitions,
    rootAccess: grant.rootAccess ?? ("selected" as const),
    rootsByNode,
    resourcesByNode,
    rootIds:
      grant.rootAccess === "all" ? [...new Set(Object.values(rootsByNode).flat())] : grant.rootIds
  };
}

export function assertSameOrigin(request: FastifyRequest, origin: string) {
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && request.headers.origin !== origin) {
    throw new ProtocolError("denied", "A same-origin request is required.", false);
  }
}
