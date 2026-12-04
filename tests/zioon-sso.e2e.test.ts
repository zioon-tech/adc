import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdentityStore, PostgresStore } from "../packages/db/src/index.ts";
import { createAuthentication, type Authentication } from "../apps/control-plane/src/auth.ts";
import { createAccessService, registerAuthenticationRoutes } from "../apps/control-plane/src/access.ts";
import { createPostgresFixture } from "./helpers/postgres-fixture.ts";

const zioonRoot = process.env.ZIOON_MIGRATION_TEST_ROOT;
async function freePort() {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(done => server.close(() => done()));
  return port;
}
const cookieFrom = (response: Response) =>
  response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
function injectedCookies(response: { headers: Record<string, unknown> }) {
  const values = response.headers["set-cookie"];
  return (Array.isArray(values) ? values : values ? [values] : [])
    .map(value => String(value).split(";")[0]).join("; ");
}

describe.skipIf(!zioonRoot).each([
  { providerId: "zioon", appName: "Zioon Account" },
  { providerId: "account", appName: "Independent identity" }
])("$appName browser session reused by ADC", ({ providerId, appName }) => {
  let database: Awaited<ReturnType<typeof createPostgresFixture>>;
  let store: PostgresStore, authentication: Authentication;
  let idp: { issuer: string; close(): Promise<void> };
  let app: ReturnType<typeof Fastify>;
  let origin: string, idpCookie: string, nativeUserId: string, adcCookie: string;
  let clientIp = 10;
  const email = "sso-existing@example.test";
  const password = "isolated sso fixture password";

  beforeAll(async () => {
    database = await createPostgresFixture("zioon_sso");
    store = new PostgresStore(database.databaseUrl);
    await store.migrate();
    const { createLocalDevOidc, seedLocalIdentityUser } = await import(pathToFileURL(
      resolve(zioonRoot!, "apps/runtime/src/accounts/local-dev-oidc.mjs")).href);
    origin = `http://127.0.0.1:${await freePort()}`;
    idp = await createLocalDevOidc({
      pool: store.pool, port: await freePort(), runtimeOrigin: "http://127.0.0.1:18866",
      additionalClients: [{ id: "adc-sso-test", redirectUri: `${origin}/api/auth/callback/${providerId}` }]
    });
    await seedLocalIdentityUser({ pool: store.pool, email, password, verified: true, name: "SSO fixture" });
    // Sign in to the account authority once, as when opening Workbench.
    const signedIn = await fetch(`${idp.issuer}/login`, {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email, password })
    });
    expect(signedIn.status).toBe(303);
    idpCookie = cookieFrom(signedIn);
    authentication = createAuthentication({
      pool: store.pool, baseURL: origin, secret: randomBytes(48).toString("base64url"),
      allowDynamicClientRegistration: true,
      appName,
      accountOidc: { issuer: idp.issuer, clientId: "adc-sso-test",
        ...(providerId === "account" ? {} : { providerId }), name: appName }
    });
    await authentication.migrate();
    // Existing verified ADC users retain their devices and account ID.
    const native = await authentication.handle(new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST", headers: { origin, "content-type": "application/json", "x-adc-client-ip": "127.0.0.2" },
      body: JSON.stringify({ name: "Existing ADC user", email, password })
    }));
    expect(native.status).toBe(200);
    nativeUserId = (await native.json()).user.id;
    await store.pool.query('UPDATE adc_auth_users SET "emailVerified"=true WHERE id=$1', [nativeUserId]);
    app = Fastify();
    registerAuthenticationRoutes(app, createAccessService(authentication, new IdentityStore(store.pool)));
    // A shell route allows the onRequest hook to run just as in the console.
    app.get("/login", () => "native login page");
    await app.listen({ host: "127.0.0.1", port: Number(new URL(origin).port) });
    expect((await app.inject({ url: "/api/v1/auth/config" })).json().appName).toBe(appName);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await idp?.close();
    await store?.close();
    await database?.stop();
  });

  async function begin() {
    const registered = await authentication.handle(new Request(`${origin}/api/auth/oauth2/register`, {
      method: "POST", headers: { origin, "content-type": "application/json", "x-adc-client-ip": `127.0.0.${++clientIp}` },
      body: JSON.stringify({
        client_name: "Workbench", redirect_uris: ["http://127.0.0.1:18866/"],
        application_type: "native", token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        scope: "adc:tools offline_access"
      })
    }));
    expect(registered.status, await registered.clone().text()).toBe(201);
    const clientId = (await registered.json()).client_id;
    const query = new URLSearchParams({
      client_id: clientId, response_type: "code", redirect_uri: "http://127.0.0.1:18866/",
      scope: "adc:tools offline_access", resource: `${origin}/mcp`, state: "current-workbench-state",
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(randomBytes(48)).digest("base64url")
    });
    const response = await authentication.handle(new Request(`${origin}/api/auth/oauth2/authorize?${query}`));
    const login = new URL(response.headers.get("location")!, origin);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.has("sig")).toBe(true);
    const started = await app.inject({ url: login.pathname + login.search, remoteAddress: `127.0.0.${++clientIp}`,
      headers: { host: new URL(origin).host } });
    expect(started.statusCode).toBe(302);
    const destination = new URL(String(started.headers.location));
    expect(destination.origin).toBe(idp.issuer);
    expect(destination.searchParams.get("client_id")).toBe("adc-sso-test");
    return { login, destination, cookie: injectedCookies(started), clientId };
  }

  it("reuses the existing IdP cookie, keeps the existing ADC identity and resumes Workbench OAuth without password entry", async () => {
    const flow = await begin();
    const authorized = await fetch(flow.destination, { redirect: "manual", headers: { cookie: idpCookie } });
    expect(authorized.status).toBe(303);
    const callback = new URL(authorized.headers.get("location")!);
    const finished = await app.inject({
      url: callback.pathname + callback.search, headers: { host: new URL(origin).host, cookie: flow.cookie }
    });
    expect(finished.statusCode).toBe(302);
    const sessionCookie = injectedCookies(finished);
    adcCookie = sessionCookie;
    const session = await authentication.auth.api.getSession!({ headers: new Headers({ cookie: sessionCookie }) });
    expect(session?.user.id).toBe(nativeUserId);
    const resumed = await app.inject({
      url: flow.login.pathname + flow.login.search, headers: { host: new URL(origin).host, cookie: sessionCookie }
    });
    expect(resumed.statusCode, resumed.body).toBe(302);
    const consent = new URL(String(resumed.headers.location));
    expect(consent.pathname).toBe("/authorize");
    expect(consent.searchParams.get("client_id")).toBe(flow.clientId);
    expect(consent.searchParams.get("state")).toBe("current-workbench-state");
    expect(consent.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:18866/");
    // The native session's user is retained; no parallel email account was provisioned.
    expect((await store.pool.query("SELECT id FROM adc_auth_users WHERE email=$1", [email])).rows).toHaveLength(1);
  });

  it("reconnects after ADC sign-out using the still active unified account without another password", async () => {
    const loggedOut = await authentication.handle(new Request(`${origin}/api/auth/sign-out`, {
      method: "POST", headers: { origin, cookie: adcCookie, "content-type": "application/json" }, body: "{}"
    }));
    expect(loggedOut.status).toBe(200);
    expect(await authentication.auth.api.getSession!({ headers: new Headers({ cookie: adcCookie }) })).toBeNull();
    const flow = await begin();
    const authorized = await fetch(flow.destination, { redirect: "manual", headers: { cookie: idpCookie } });
    expect(authorized.status).toBe(303);
    const callback = new URL(authorized.headers.get("location")!);
    const finished = await app.inject({ url: callback.pathname + callback.search,
      headers: { host: new URL(origin).host, cookie: flow.cookie } });
    const session = await authentication.auth.api.getSession!({
      headers: new Headers({ cookie: injectedCookies(finished) })
    });
    expect(session?.user.id).toBe(nativeUserId);
  });

  it("requires normal IdP authentication when no IdP session exists", async () => {
    const flow = await begin();
    const response = await fetch(flow.destination, { redirect: "manual" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('name="password"');
  });

  it("starts on localhost and completes real HTTP SSO with browser cookie host and SameSite rules", async () => {
    const { CookieJar } = createRequire(resolve(zioonRoot!, "package.json"))("tough-cookie");
    const jar = new CookieJar();
    async function browserRequest(input: string | URL, options: RequestInit = {}) {
      const url = new URL(input);
      const headers = new Headers(options.headers);
      const cookies = await jar.getCookieString(url.href, { sameSiteContext: "lax" });
      if (cookies) headers.set("cookie", cookies);
      const response = await fetch(url, { ...options, headers, redirect: "manual" });
      for (const cookie of response.headers.getSetCookie()) await jar.setCookie(cookie, url.href);
      return response;
    }
    const login = await browserRequest(`${idp.issuer}/login`, {
      method: "POST", headers: { origin: idp.issuer, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email, password })
    });
    expect(login.status).toBe(303);
    const flow = await begin();
    const alias = new URL(flow.login);
    alias.hostname = "localhost";
    // Browser cookies on 127.0.0.1 must never be copied onto localhost.
    expect(await jar.getCookieString(alias.href)).toBe("");
    let response = await browserRequest(alias);
    expect(response.status).toBe(307);
    expect(response.headers.getSetCookie()).toEqual([]);
    const canonical = new URL(response.headers.get("location")!);
    expect(canonical.href).toBe(flow.login.href);
    response = await browserRequest(canonical);
    expect(response.status).toBe(302);
    const authorization = new URL(response.headers.get("location")!);
    expect(authorization.origin).toBe(idp.issuer);
    response = await browserRequest(authorization);
    // The authority's already signed-in browser proceeds without a password form.
    expect(response.status).toBe(303);
    const callback = new URL(response.headers.get("location")!);
    expect(callback.origin).toBe(origin);
    response = await browserRequest(callback);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).href).toBe(flow.login.href);
    response = await browserRequest(flow.login);
    const consent = new URL(response.headers.get("location")!);
    expect(response.status).toBe(302);
    expect(consent.pathname).toBe("/authorize");
    expect(consent.searchParams.get("state")).toBe("current-workbench-state");
    const session = await authentication.auth.api.getSession!({
      headers: new Headers({ cookie: await jar.getCookieString(origin) })
    });
    expect(session?.user.id).toBe(nativeUserId);
  });

  it("forces IdP authentication only for explicit account switching", async () => {
    const switched = await app.inject({
      url: "/login?switch_account=1&return_to=%2Fapp", headers: { host: new URL(origin).host }
    });
    const destination = new URL(String(switched.headers.location));
    expect(destination.searchParams.get("prompt")).toBe("login");
    const response = await fetch(destination, { redirect: "manual", headers: { cookie: idpCookie } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('name="password"');
  });

  it("does not repeat failed provider callbacks or accept a forged browser state", async () => {
    const failed = await app.inject({
      url: "/login?error=unified_login_failed", headers: { host: new URL(origin).host }
    });
    expect(failed.statusCode).toBe(200);
    const flow = await begin();
    const authorized = await fetch(flow.destination, { redirect: "manual", headers: { cookie: idpCookie } });
    const callback = new URL(authorized.headers.get("location")!);
    const rejected = await app.inject({
      url: callback.pathname + callback.search, headers: { host: new URL(origin).host }
    });
    expect(injectedCookies(rejected)).not.toContain("adc.session_token=");
    expect(rejected.headers.location).not.toBe(flow.login.href);
  });

  it("reproduces the refusal to link an existing unverified ADC account despite a verified IdP session", async () => {
    const unverifiedEmail = "unverified-adc-sso@example.test";
    const { seedLocalIdentityUser } = await import(pathToFileURL(
      resolve(zioonRoot!, "apps/runtime/src/accounts/local-dev-oidc.mjs")).href);
    await seedLocalIdentityUser({ pool: store.pool, email: unverifiedEmail, password, verified: true });
    const native = await authentication.handle(new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST", headers: { origin, "content-type": "application/json", "x-adc-client-ip": "127.0.0.99" },
      body: JSON.stringify({ name: "Unverified ADC fixture", email: unverifiedEmail, password })
    }));
    expect(native.status).toBe(200);
    expect((await native.json()).user.emailVerified).toBe(false);
    const signedIn = await fetch(`${idp.issuer}/login`, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: unverifiedEmail, password })
    });
    const flow = await begin();
    const authorized = await fetch(flow.destination, {
      redirect: "manual", headers: { cookie: cookieFrom(signedIn) }
    });
    expect(authorized.status).toBe(303);
    const callback = new URL(authorized.headers.get("location")!);
    const rejected = await app.inject({ url: callback.pathname + callback.search,
      headers: { host: new URL(origin).host, cookie: flow.cookie } });
    expect(injectedCookies(rejected)).not.toContain("adc.session_token=");
    expect(String(rejected.headers.location)).toContain("account_not_linked");
    const existing = await store.pool.query('SELECT "emailVerified" FROM adc_auth_users WHERE email=$1', [unverifiedEmail]);
    expect(existing.rows[0].emailVerified).toBe(false);
  });
});
