import { createHash, randomBytes } from "node:crypto";
import { AdcClient } from "@adc/client";
import { ADC_ORIGIN } from "./index.ts";

export interface OAuthConnection {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  clientId: string;
}

export interface PendingConnection {
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  expiresAt: number;
  closeWorkspaces?: string[];
}

export interface OAuthState {
  generation?: number;
  connection?: OAuthConnection;
  pending?: PendingConnection;
  selectedNodeId?: string;
  tasks?: unknown[];
  workspaces?: {
    sessions?: Record<string, { expiresAt: number; terminal?: boolean; target?: { connectionGeneration?: number } }>;
    terminals?: Record<string, { workspaceSessionId: string }>;
  };
  serviceDelegations?: Array<{ id: string; resourceBindingId: string; revision: number;
    connectionGeneration: number; createdAt: number; revoked?: boolean }>;
}

export interface PrivateState {
  read(): Promise<OAuthState>;
  write(state: OAuthState): Promise<void>;
}

class ConnectionError extends Error {
  constructor(readonly status: number, readonly unsupportedWorkspaceScope = false) {
    super(`ADC connection request failed (${status}). Reconnect ADC.`);
  }
}

function activeWorkspaces(state: OAuthState, now: number) {
  return Object.entries(state.workspaces?.sessions ?? {}).filter(([id, session]) =>
    /^wss_[a-z0-9][a-z0-9_-]{15,127}$/.test(id) && session.expiresAt > now
      && session.target?.connectionGeneration === (state.generation ?? 1));
}

export function workspaceConnectionImpact(state: OAuthState, now = Date.now()) {
  const sessions = activeWorkspaces(state, now);
  const terminals = new Set(Object.values(state.workspaces?.terminals ?? {}).map(t => t.workspaceSessionId));
  return {
    terminals: sessions.filter(([id, value]) => terminals.has(id) || value.terminal).length,
    files: sessions.filter(([id, value]) => !terminals.has(id) && !value.terminal).length
  };
}

export function principalKey(principal: any): string {
  const user =
    principal?.kind === "account"
      ? principal.user?.id
      : principal?.version === 1 &&
          ["user", "service"].includes(principal.kind) &&
          principal.grantId
        ? principal.userId
        : undefined;
  const space = principal?.kind === "account" ? principal.space?.id : principal?.spaceId;
  if (typeof user !== "string" || !user || typeof space !== "string" || !space)
    throw new Error("Sign in to Zion before connecting ADC.");
  // Base64url avoids namespace ambiguity and preserves the complete identity.
  return Buffer.from(JSON.stringify([space, user])).toString("base64url");
}

export class ScopedOAuthConnection {
  private readonly origin: string;
  constructor(
    private readonly store: PrivateState,
    origin = ADC_ORIGIN,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {
    const url = new URL(origin);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
    )
      throw new Error("Configure an HTTPS ADC service origin.");
    this.origin = url.origin;
  }

  private async post(path: string, body: object | URLSearchParams) {
    const response = await this.fetcher(`${this.origin}${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type":
          body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json"
      },
      body: body instanceof URLSearchParams ? body : JSON.stringify(body)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as any;
      throw new ConnectionError(response.status, response.status === 400 && error?.error === "invalid_scope"
        && error?.error_description === "cannot request scope adc:workspace");
    }
    return (await response.json()) as any;
  }

  private assertCanChange(current: OAuthState, closeWorkspaces: boolean, expectedGeneration?: number) {
    if (expectedGeneration !== undefined && expectedGeneration !== (current.generation ?? 1))
      throw new Error("ADC 连接已变化，请刷新后重试。");
    if (!current.connection) return;
    const statuses = (current.tasks ?? []).map(task => (task as { status?: string } | null)?.status);
    if (statuses.includes("unknown_outcome")) throw new Error("有任务的结果待确认，请先检查任务记录。");
    if (statuses.some(s => s === "queued" || s === "running" || s === "approval_required"))
      throw new Error("请先完成或取消未结束的任务。");
    if (!closeWorkspaces && activeWorkspaces(current, this.now()).length)
      throw new Error("当前连接还有打开的终端或文件，请确认后重试。");
  }

  async begin(redirectUri: string, allowedOrigins: string[], closeWorkspaces = false, expectedGeneration?: number) {
    const redirect = new URL(redirectUri);
    const returnKeys = [...redirect.searchParams.keys()];
    const validReturn = ["/", "/mobile/"].includes(redirect.pathname) && returnKeys.length <= 2
      && new Set(returnKeys).size === returnKeys.length
      && returnKeys.every(key => ["space", "zionSession"].includes(key)
        && /^[A-Za-z0-9_.:%-]{1,768}$/.test(redirect.searchParams.get(key) ?? ""));
    if (
      !allowedOrigins.includes(redirect.origin) ||
      redirect.username ||
      redirect.password ||
      redirect.hash ||
      (redirect.search && !validReturn) ||
      (redirect.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(redirect.hostname))
    )
      throw new Error("The ADC callback must use the authenticated Zion Workbench origin.");
    const current = await this.store.read();
    this.assertCanChange(current, closeWorkspaces, expectedGeneration);
    const registrationInput = {
      client_name: "ADC for Zion",
      redirect_uris: [redirect.href],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "adc:tools adc:workspace offline_access"
    };
    let registration;
    try {
      registration = await this.post("/api/auth/oauth2/register", registrationInput);
    } catch (error) {
      // Older ADC services support model/tool execution but do not expose
      // Workspace yet. Retry only this explicit, non-mutating scope rejection.
      if (!(error instanceof ConnectionError) || !error.unsupportedWorkspaceScope) throw error;
      registrationInput.scope = "adc:tools offline_access";
      registration = await this.post("/api/auth/oauth2/register", registrationInput);
    }
    if (typeof registration.client_id !== "string")
      throw new Error("Invalid ADC client registration.");
    const verifier = randomBytes(32).toString("base64url");
    const pending: PendingConnection = {
      state: `adc_${randomBytes(32).toString("base64url")}`,
      verifier,
      redirectUri: redirect.href,
      clientId: registration.client_id,
      expiresAt: this.now() + 10 * 60_000,
      ...(closeWorkspaces ? { closeWorkspaces: activeWorkspaces(current, this.now()).map(([id]) => id) } : {})
    };
    await this.store.write({ ...(await this.store.read()), pending });
    const url = new URL(`${this.origin}/api/auth/oauth2/authorize`);
    url.search = new URLSearchParams({
      client_id: pending.clientId,
      redirect_uri: pending.redirectUri,
      response_type: "code",
      scope: registrationInput.scope,
      resource: `${this.origin}/mcp`,
      state: pending.state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256"
    }).toString();
    return { authorizeUrl: url.href, expiresAt: pending.expiresAt };
  }

  async finish(code: string, state: string) {
    const current = await this.store.read();
    const pending = current.pending;
    if (!pending || pending.expiresAt <= this.now() || pending.state !== state || !code)
      throw new Error("This ADC sign-in has expired or belongs to a different Zion user.");
    const approved = Array.isArray(pending.closeWorkspaces) ? pending.closeWorkspaces : [];
    this.assertCanChange(current, approved.length > 0);
    if (activeWorkspaces(current, this.now()).some(([id]) => !approved.includes(id)))
      throw new Error("登录期间又打开了终端或文件，请返回后重新确认。");
    // Consume state before exchanging the one-use code, including failure paths.
    const rest = { ...current };
    delete rest.pending;
    await this.store.write(rest);
    const token = await this.post(
      "/api/auth/oauth2/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
        resource: `${this.origin}/mcp`
      })
    );
    const next = this.parseToken(token, pending.clientId);
    const { workspaces: _workspaces, tasks: _tasks, selectedNodeId: _device, ...retained } = rest;
    await this.store.write({
      ...retained,
      generation: (current.generation ?? 1) + 1,
      connection: next
    });
    return { connected: true, ...await this.releasePrevious(current, next.clientId) };
  }

  private parseToken(token: any, clientId: string): OAuthConnection {
    if (
      typeof token.access_token !== "string" ||
      token.token_type?.toLowerCase() !== "bearer" ||
      !Number.isFinite(token.expires_in) ||
      token.expires_in <= 0
    )
      throw new Error("ADC returned an invalid scoped connection.");
    return {
      accessToken: token.access_token,
      clientId,
      expiresAt: this.now() + token.expires_in * 1000,
      ...(typeof token.refresh_token === "string" ? { refreshToken: token.refresh_token } : {})
    };
  }

  async token(): Promise<string> {
    const current = await this.store.read();
    const connection = current.connection;
    if (!connection) throw new Error("Connect ADC from the Zion sidebar.");
    if (connection.expiresAt > this.now() + 30_000) return connection.accessToken;
    if (!connection.refreshToken) throw new Error("ADC authorization has expired. Reconnect ADC.");
    try {
      const token = await this.post(
        "/api/auth/oauth2/token",
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: connection.refreshToken,
          client_id: connection.clientId,
          resource: `${this.origin}/mcp`
        })
      );
      const next = this.parseToken(token, connection.clientId);
      await this.store.write({
        ...current,
        connection: {
          ...next,
          ...(next.refreshToken ? {} : { refreshToken: connection.refreshToken })
        }
      });
      return next.accessToken;
    } catch (error) {
      if (error instanceof ConnectionError && [400, 401, 403].includes(error.status)) {
        const rest = { ...current };
        delete rest.connection;
        await this.store.write(rest);
      }
      throw error;
    }
  }

  // Cut over local state first; cleanup uses only the previous credential.
  // A failed OAuth exchange therefore never closes the current workspace.
  private async releasePrevious(previous: OAuthState, currentClientId?: string) {
    const old = previous.connection;
    if (!old) return {};
    const sessions = activeWorkspaces(previous, this.now());
    const deadline = AbortSignal.timeout(12_000);
    const limitedFetch: typeof fetch = (input, options) => this.fetcher(input, {
      ...options, redirect: "error", signal: AbortSignal.any([deadline, ...(options?.signal ? [options.signal] : [])])
    });
    let oldState: OAuthState = { connection: old };
    const cleanup = new ScopedOAuthConnection({
      read: async () => oldState, write: async state => { oldState = state; }
    }, this.origin, limitedFetch, this.now);
    let unclosedWorkspaces = sessions.length;
    if (sessions.length) {
      try {
        const client = new AdcClient(this.origin, await cleanup.token(), limitedFetch);
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(4, sessions.length) }, async () => {
          while (!deadline.aborted && cursor < sessions.length) {
            const [id] = sessions[cursor++]!;
            try { await client.closeWorkspaceSession(id); unclosedWorkspaces--; }
            catch { /* Keep the uncertain closure count; the ticket will expire. */ }
          }
        }));
      } catch { /* Revoked or unreachable old connection. */ }
    }
    const credential = oldState.connection ?? old;
    if (credential.clientId !== currentClientId) {
      await cleanup.post(
        "/api/auth/oauth2/revoke",
        new URLSearchParams({
          token: credential.refreshToken ?? credential.accessToken,
          client_id: credential.clientId,
          token_type_hint: credential.refreshToken ? "refresh_token" : "access_token"
        })
      ).catch(() => {});
    }
    return unclosedWorkspaces ? { unclosedWorkspaces } : {};
  }

  async disconnect(closeWorkspaces = false, expectedGeneration?: number) {
    const current = await this.store.read();
    this.assertCanChange(current, closeWorkspaces, expectedGeneration);
    await this.store.write({ generation: (current.generation ?? 1) + 1 });
    return { connected: false, ...await this.releasePrevious(current) };
  }
}
