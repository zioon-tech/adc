import { describe, expect, it, vi } from "vitest";
import { principalKey, ScopedOAuthConnection, workspaceConnectionImpact, type OAuthState } from "./oauth.ts";

function memory() {
  let state: OAuthState = {};
  return {
    async read() {
      return structuredClone(state);
    },
    async write(next: OAuthState) {
      state = structuredClone(next);
    }
  };
}
function oauthFixture() {
  let now = 1000;
  const store = memory();
  const fetcher = vi.fn(async (input: any, init: any) => {
    if (String(input).endsWith("/register")) return Response.json({ client_id: "client_example" });
    expect(init.redirect).toBe("error");
    return Response.json({
      access_token: "scoped-test-token",
      refresh_token: "scoped-refresh",
      token_type: "Bearer",
      expires_in: 3600
    });
  });
  const oauth = new ScopedOAuthConnection(store, "https://adc.example", fetcher, () => now);
  return {
    store,
    fetcher,
    oauth,
    advance() {
      now += 3_600_000;
    }
  };
}

describe("account-scoped plugin OAuth", () => {
  it("uses unambiguous trusted user identities and maps Run grants to the same user", () => {
    const user = { kind: "account", user: { id: "user-a" }, space: { id: "space-a" } };
    const key = principalKey(user);
    expect(key).not.toBe(principalKey({ ...user, user: { id: "user-b" } }));
    expect(key).toBe(
      principalKey({
        version: 1,
        kind: "user",
        userId: "user-a",
        spaceId: "space-a",
        grantId: "grant-a"
      })
    );
    expect(() => principalKey({ accountId: "user-a" })).toThrow("Sign in");
    expect(() => principalKey({ userId: "user-a", spaceId: "space-a", kind: "user" })).toThrow();
  });

  it("binds callback origin/state/expiry and PKCE, requests scoped access, and consumes codes once", async () => {
    const { oauth, store, fetcher } = oauthFixture();
    await expect(oauth.begin("https://evil.example/", ["https://zion.example"])).rejects.toThrow(
      "origin"
    );
    const begin = await oauth.begin("https://zion.example/", ["https://zion.example"]);
    const url = new URL(begin.authorizeUrl);
    expect(url.searchParams.get("scope")).toBe("adc:tools adc:workspace offline_access");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).not.toBe((await store.read()).pending?.verifier);
    const state = url.searchParams.get("state")!;
    await expect(oauth.finish("code", "wrong-user-state")).rejects.toThrow("different Zion user");
    expect(await oauth.finish("one-use-code", state)).toEqual({ connected: true });
    const tokenCall = fetcher.mock.calls.at(-1)!;
    expect(tokenCall[1].body.get("code_verifier")).toBeTruthy();
    expect(tokenCall[1].body.get("redirect_uri")).toBe("https://zion.example/");
    expect(await oauth.token()).toBe("scoped-test-token");
    await expect(oauth.finish("one-use-code", state)).rejects.toThrow();
    expect((await store.read()).pending).toBeUndefined();
  });

  it("rejects expired and cross-user callbacks without exchanging a code", async () => {
    const first = oauthFixture(),
      other = oauthFixture();
    const result = await first.oauth.begin("https://zion.example/", ["https://zion.example"]);
    const state = new URL(result.authorizeUrl).searchParams.get("state")!;
    await expect(other.oauth.finish("code", state)).rejects.toThrow();
    first.advance();
    await expect(first.oauth.finish("code", state)).rejects.toThrow("expired");
    expect(first.fetcher).toHaveBeenCalledTimes(1);
    expect(other.fetcher).not.toHaveBeenCalled();
  });

  it("keeps model/tool authorization usable when the service explicitly lacks Workspace", async () => {
    const { oauth, store, fetcher } = oauthFixture();
    fetcher.mockResolvedValueOnce(Response.json({
      error: "invalid_scope", error_description: "cannot request scope adc:workspace"
    }, { status: 400 }));
    const result = await oauth.begin("https://zion.example/", ["https://zion.example"]);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body).scope).toContain("adc:workspace");
    expect(JSON.parse(fetcher.mock.calls[1]![1].body).scope).toBe("adc:tools offline_access");
    const url = new URL(result.authorizeUrl);
    expect(url.searchParams.get("scope")).toBe("adc:tools offline_access");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect((await store.read()).pending?.state).toBe(url.searchParams.get("state"));
    await expect(oauth.finish("one-use-code", url.searchParams.get("state")!))
      .resolves.toEqual({ connected: true });
  });

  it("does not retry other authorization or registration failures with fewer scopes", async () => {
    for (const rejection of [
      { status: 400, error: "invalid_scope", error_description: "cannot request scope adc:tools" },
      { status: 403, error: "access_denied", error_description: "cannot request scope adc:workspace" },
      { status: 503, error: "invalid_scope", error_description: "cannot request scope adc:workspace" }
    ]) {
      const { oauth, store, fetcher } = oauthFixture();
      const { status, ...body } = rejection;
      fetcher.mockResolvedValueOnce(Response.json(body, { status }));
      await expect(oauth.begin("https://zion.example/", ["https://zion.example"])).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect((await store.read()).pending).toBeUndefined();
    }
  });

  it("refreshes scoped tokens, preserves recoverable outages and clears revoked authorization", async () => {
    const fixture = oauthFixture();
    const result = await fixture.oauth.begin("https://zion.example/", ["https://zion.example"]);
    await fixture.oauth.finish("code", new URL(result.authorizeUrl).searchParams.get("state")!);
    fixture.advance();
    fixture.fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(fixture.oauth.token()).rejects.toThrow("503");
    expect((await fixture.store.read()).connection).toBeDefined();
    expect(await fixture.oauth.token()).toBe("scoped-test-token");
    expect(fixture.fetcher.mock.calls.at(-1)![1].body.get("grant_type")).toBe("refresh_token");
    fixture.advance();
    fixture.fetcher.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await expect(fixture.oauth.token()).rejects.toThrow("400");
    expect((await fixture.store.read()).connection).toBeUndefined();
  });

  it("revokes only the connected token and clears all local connection state", async () => {
    const { oauth, store, fetcher } = oauthFixture();
    const result = await oauth.begin("https://zion.example/", ["https://zion.example"]);
    await oauth.finish("code", new URL(result.authorizeUrl).searchParams.get("state")!);
    await oauth.disconnect();
    expect(fetcher.mock.calls.at(-1)![0]).toContain("/oauth2/revoke");
    expect(await store.read()).toEqual({ generation: 3 });
  });

  const callback = "https://zion.example/?space=space%3Acurrent&zionSession=conversation";
  const origins = ["https://zion.example"];
  const sessionId = "wss_active_workspace_01", oldSession = "wss_previous_generation";
  async function activeFixture() {
    const f = oauthFixture();
    const start = await f.oauth.begin("https://zion.example/", origins);
    await f.oauth.finish("initial_code", new URL(start.authorizeUrl).searchParams.get("state")!);
    const current = await f.store.read();
    const generation = current.generation!;
    await f.store.write({ ...current, workspaces: {
      sessions: {
        [sessionId]: { terminal: true, expiresAt: 200000, target: { connectionGeneration: generation } },
        [oldSession]: { terminal: false, expiresAt: 200000, target: { connectionGeneration: generation - 1 } }
      }
    } });
    f.fetcher.mockClear();
    return { ...f, generation };
  }

  it("warns only about current workspaces and keeps them through a failed account change", async () => {
    const { oauth, store, fetcher, generation } = await activeFixture();
    expect(workspaceConnectionImpact(await store.read(), 1000)).toEqual({ terminals: 1, files: 0 });
    await expect(oauth.begin(callback, origins)).rejects.toThrow("请确认后重试");
    await expect(oauth.begin(callback, origins, true, generation - 1)).rejects.toThrow("连接已变化");
    await expect(oauth.begin("https://zion.example/?next=https://other.example", origins, true)).rejects.toThrow("origin");
    const replacement = await oauth.begin(callback, origins, true, generation);
    expect((await store.read()).workspaces?.sessions?.[sessionId]).toBeDefined();
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await expect(oauth.finish("rejected_code", new URL(replacement.authorizeUrl).searchParams.get("state")!)).rejects.toThrow("400");
    expect((await store.read()).generation).toBe(generation);
    expect((await store.read()).workspaces?.sessions?.[sessionId]).toBeDefined();
    expect(fetcher.mock.calls.some(([, opts]) => opts.method === "DELETE")).toBe(false);
  });
  it("closes only the previous generation with its credential after a successful OAuth exchange", async () => {
    const { oauth, store, fetcher, generation } = await activeFixture();
    fetcher.mockResolvedValueOnce(Response.json({ client_id: "new_client" }));
    const replacement = await oauth.begin(callback, origins, true, generation);
    fetcher.mockResolvedValueOnce(Response.json({ access_token: "new_token", token_type: "Bearer", expires_in: 3600 }));
    expect(await oauth.finish("new_code", new URL(replacement.authorizeUrl).searchParams.get("state")!)).toEqual({ connected: true });
    const calls = fetcher.mock.calls;
    expect(calls[1]![1].body.get("redirect_uri")).toBe(callback);
    expect(calls[2]![0]).toBe(`https://adc.example/api/v1/workspace/sessions/${sessionId}`);
    expect(calls[2]![1].headers.authorization).toBe("Bearer scoped-test-token");
    expect(calls[3]![0]).toBe("https://adc.example/api/auth/oauth2/revoke");
    expect((await store.read()).workspaces).toBeUndefined();
    expect(await oauth.token()).toBe("new_token");
  });
  it("preserves new sessions opened during OAuth and blocks stale or unconfirmed disconnects", async () => {
    const { oauth, store, fetcher, generation } = await activeFixture();
    const replacement = await oauth.begin(callback, origins, true, generation);
    const state = await store.read();
    state.workspaces!.sessions!.wss_added_while_signing_in = { expiresAt: 200000, target: { connectionGeneration: generation } };
    await store.write(state);
    await expect(oauth.finish("new_code", new URL(replacement.authorizeUrl).searchParams.get("state")!)).rejects.toThrow("登录期间又打开");
    await expect(oauth.disconnect()).rejects.toThrow("请确认后重试");
    await expect(oauth.disconnect(true, generation - 1)).rejects.toThrow("连接已变化");
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect(await oauth.disconnect(true, generation)).toEqual({ connected: false, unclosedWorkspaces: 1 });
    expect(await store.read()).toEqual({ generation: generation + 1 });
  });
});
