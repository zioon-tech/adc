import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import WebSocket from "ws";
import { IdentityStore, PostgresStore, WorkspaceStore } from "../packages/db/src/index.ts";
import { createAuthentication as repositoryAuthentication } from "../apps/control-plane/src/auth.ts";
import { createAccessService } from "../apps/control-plane/src/access.ts";
import { createControlPlane } from "../apps/control-plane/src/app.ts";
import { AdcClient } from "../packages/client/src/index.ts";
import { NodeApiClient, generateNodeKeyPair } from "../packages/client/src/node.ts";
import { createWorkspaceConnection, type WorkspaceWebSocketConstructor } from "../packages/client/src/workspace.ts";
import { NodeDaemon } from "../apps/node/src/daemon.ts";
import { createPostgresFixture } from "./helpers/postgres-fixture.ts";

const createAuthentication: typeof repositoryAuthentication = process.env.ADC_AUTH_TEST_SOURCE
  ? (await import(/* @vite-ignore */ pathToFileURL(resolve(process.env.ADC_AUTH_TEST_SOURCE)).href)).createAuthentication
  : repositoryAuthentication;
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }, 30000);
const cookieFrom = (response: Response) => response.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");

it("uses real login/OAuth and direct owner files and PTY while retaining delegated consent", async () => {
  const database = await createPostgresFixture("workspace_oauth");
  cleanups.push(() => database.stop());
  const store = new PostgresStore(database.databaseUrl);
  const root = await realpath(await mkdtemp(resolve(tmpdir(), "adc-real-oauth-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(resolve(root, "original.txt"), "real-login-file");
  // Reserve a local listener first so the actual auth issuer uses its bound port.
  const bootstrap = await import("node:net");
  const reservation = bootstrap.createServer();
  await new Promise<void>(done => reservation.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(reservation.address() as { port: number }).port}`;
  await new Promise<void>(done => reservation.close(() => done()));
  // An upgraded installation already has the original tools-only resource.
  // A fresh database hides the production scope truncation during token issuance.
  const secret = randomBytes(48).toString("base64url");
  const bootstrapAuth = createAuthentication({ pool: store.pool, baseURL: origin, secret });
  await bootstrapAuth.migrate();
  await bootstrapAuth.auth.$context;
  const resource = `${origin}/mcp`;
  await store.pool.query(`INSERT INTO "oauthResource"
    (id, identifier, "allowedScopes", name, "accessTokenTtl", "refreshTokenTtl",
     metadata, disabled, "policyVersion", "createdAt", "updatedAt")
    VALUES ($1, $2, $3::jsonb, 'Existing ADC resource', 600, 86400,
     '{"preserve":"existing-policy"}'::jsonb, false, 7, NOW(), NOW())
    ON CONFLICT (identifier) DO UPDATE SET "allowedScopes" = EXCLUDED."allowedScopes",
      name = EXCLUDED.name, "accessTokenTtl" = EXCLUDED."accessTokenTtl",
      "refreshTokenTtl" = EXCLUDED."refreshTokenTtl", metadata = EXCLUDED.metadata,
      "policyVersion" = EXCLUDED."policyVersion"`,
    ["existing-resource", resource, JSON.stringify(["adc:tools", "offline_access"])]);
  const resourcePolicy = async () => (await store.pool.query(
    `SELECT to_jsonb(r) - 'allowedScopes' - 'updatedAt' AS policy
     FROM "oauthResource" r WHERE identifier = $1`, [resource])).rows[0]!.policy;
  const previousPolicy = await resourcePolicy();
  const mails: Array<{ to: string; text: string }> = [];
  const directCallbacks = ["http://127.0.0.1:49321/"];
  const callbackUri = `${directCallbacks[0]}?space=space%3Aproduction&zionSession=acceptance`;
  const authentication = createAuthentication({ pool: store.pool, baseURL: origin,
    secret, requireEmailVerification: true,
    workspaceDirectRedirectUris: directCallbacks,
    workspaceDirectNavigationQueryKeys: ["space", "zionSession"],
    sendMail: async mail => { mails.push(mail); }, allowDynamicClientRegistration: true });
  const metadata = new WorkspaceStore(store.pool);
  const directOrigins: string[] = [];
  const app = await createControlPlane({ store, access: createAccessService(authentication, new IdentityStore(store.pool)),
    workspaceEnabled: true, workspaceMetadata: metadata, workspaceDirectOrigins: directOrigins });
  cleanups.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: Number(new URL(origin).port) });
  const request = async (path: string, body?: unknown, cookie?: string, token?: string) => fetch(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST", redirect: "manual",
    headers: { origin, ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const email = `workspace-${randomBytes(6).toString("hex")}@example.test`, password = "ADC workspace test password 2026";
  const signup = await request("/api/auth/sign-up/email", { name: "Workspace OAuth", email, password });
  expect(signup.status).toBe(200);
  const beforeVerification = await request("/api/auth/sign-in/email", { email, password });
  expect(beforeVerification.status).toBe(403);
  expect(mails).toHaveLength(1);
  expect(mails[0]!.text).toContain("Agent Device Cloud");
  expect(mails[0]!.text).not.toContain("Zioon");
  const verifyURL = mails[0]!.text.match(/https?:\/\/[^\s]+/)![0];
  const verification = await fetch(verifyURL, { redirect: "manual" });
  expect(verification.status).toBeLessThan(400);
  const login = await request("/api/auth/sign-in/email", { email, password });
  expect(login.status).toBe(200);
  const cookie = cookieFrom(login);
  expect(cookie).toContain("adc.session_token");
  const me = await request("/api/v1/me", undefined, cookie);
  expect(me.status).toBe(200);
  const owner = new AdcClient(origin, { cookie }), pairing = await owner.createPairingCode();
  const workbenchRoot = process.env.ZIOON_WORKBENCH_TEST_ROOT;
  let paired: { nodeId: string; accountId: string };
  const packaged = process.env.ADC_NODE_TEST_PACKAGE;
  if (packaged) {
    const binary = resolve(packaged, "runtime/bin/node"), entry = resolve(packaged, "lib/adc-node.mjs");
    const env = { ...process.env, ADC_NODE_CONFIG: resolve(root, "isolated-node/config.json") };
    const cli = (args: string[]) => promisify(execFile)(binary, [entry, ...args], { env, timeout: 15000 });
    await cli(["setup","--url",origin,"--code",pairing.code,"--label","Packaged OAuth Node",
      "--access","selected","--root-path",root,"--root-id","root_oauth","--no-service"]);
    const status = JSON.parse((await cli(["status"])).stdout);
    paired = { nodeId: status.nodeId, accountId: (await owner.listNodes()).find(n => n.nodeId === status.nodeId)!.accountId };
    await cli(["workspace","on"]);
    if (workbenchRoot && process.env.ZIOON_DEVICE_TEST_RECEIPT) {
      const { prepareZioonDevice } = await import(/* @vite-ignore */ pathToFileURL(resolve(workbenchRoot,
        "scripts/prepare-zioon-device.mjs")).href);
      const receipt = JSON.parse(await readFile(process.env.ZIOON_DEVICE_TEST_RECEIPT, "utf8"));
      expect(await prepareZioonDevice({ cli, receipt, expectedOrigin: origin })).toMatchObject({ installed: true, changed: true });
      expect(await prepareZioonDevice({ cli, receipt, expectedOrigin: origin })).toMatchObject({ installed: true, changed: false });
    }
    const child = spawn(binary, [entry, "run"], { env, stdio: ["ignore","ignore","pipe"] });
    let errors = "";
    child.stderr.on("data", data => { errors = (errors + data.toString()).slice(-4000); });
    cleanups.push(async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((done, reject) => {
        const timeout = setTimeout(() => reject(new Error("Packaged Node did not stop after SIGTERM")), 10000);
        child.once("exit", () => { clearTimeout(timeout); done(); });
      });
    });
    expect(child.pid).toBeGreaterThan(0);
  } else {
    const keys = generateNodeKeyPair(), api = new NodeApiClient(origin, undefined, keys.privateKey);
    paired = await api.pair({ code: pairing.code, label: "Real OAuth Node", platform: process.platform as any,
      publicKey: keys.publicKey });
    const daemon = new NodeDaemon({ controlPlaneUrl: origin, nodeId: paired.nodeId, accountId: paired.accountId,
      privateKey: keys.privateKey, roots: [{ rootId: "root_oauth", path: root, writable: true }],
      stateDirectory: resolve(root, "node-state"), pollIntervalMs: 50,
       workspace: { enabled: true }, nodeVersion: "oauth-acceptance" });
    const controller = new AbortController(), running = daemon.run(controller.signal);
    cleanups.push(async () => { controller.abort(); await running; });
  }
  const expectedProvider = process.env.ZIOON_DEVICE_TEST_RECEIPT
    ? JSON.parse(await readFile(process.env.ZIOON_DEVICE_TEST_RECEIPT, "utf8")).providerId : null;
  for (let attempt = 0; attempt < 200; attempt++) {
    const capability = (await store.getNode(paired.nodeId))?.capability;
    if (capability?.roots.some(r => r.rootId === "root_oauth")
      && (!expectedProvider || capability.tools.some(tool => tool.provider?.providerId === expectedProvider))) break;
    await new Promise(done => setTimeout(done, 50));
  }
  if (expectedProvider) expect((await store.getNode(paired.nodeId))?.capability?.tools
    .filter(tool => tool.provider?.providerId === expectedProvider).length).toBe(17);
  const registered = await request("/api/auth/oauth2/register", { client_name: "Zioon acceptance",
    redirect_uris: [callbackUri], application_type: "native",
    token_endpoint_auth_method: "none", grant_types: ["authorization_code","refresh_token"],
    response_types: ["code"], scope: "adc:tools adc:workspace offline_access" });
  expect(registered.status, await registered.clone().text()).toBe(201);
  const clientId = (await registered.json() as any).client_id;
  const grantResponse = await request("/api/v1/grants", { name: "Zioon user workspace",
    profile: "workspace-write", nodeIds: [paired.nodeId],
    rootIds: ["root_oauth"], rootAccess: "selected", allowedTools: ["device.list","file.read","file.write",
      "task.status", "task.result", "task.wait",
      ...((await store.getNode(paired.nodeId))?.capability?.tools || []).filter(tool => tool.provider).map(tool => tool.name)] }, cookie);
  expect(grantResponse.status, await grantResponse.clone().text()).toBe(200);
  const grant = await grantResponse.json() as any;
  const verifier = randomBytes(48).toString("base64url");
  const params = new URLSearchParams({ client_id: clientId, response_type: "code",
    redirect_uri: callbackUri, scope: "adc:tools adc:workspace offline_access",
    resource, state: "workspace-acceptance", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256" });
  const authorization = await request(`/api/auth/oauth2/authorize?${params}`, undefined, cookie);
  expect([200,302]).toContain(authorization.status);
  const consentURL = new URL(authorization.status === 302 ? authorization.headers.get("location")!
    : (await authorization.json() as any).url, origin);
  expect(consentURL.pathname).toBe("/authorize");
  expect((await request("/api/v1/oauth/bindings", { clientId, grantId: grant.grantId }, cookie)).status).toBe(200);
  const consent = await request("/api/auth/oauth2/consent", { accept: true, oauth_query: consentURL.search.slice(1) }, cookie);
  expect(consent.status).toBe(200);
  const callback = new URL((await consent.json() as any).url);
  expect(callback.searchParams.get("state")).toBe("workspace-acceptance");
  const tokenResponse = await fetch(`${origin}/api/auth/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId,
      code: callback.searchParams.get("code")!, redirect_uri: callbackUri,
      code_verifier: verifier, resource }) });
  expect(tokenResponse.status).toBe(200);
  const tokens = await tokenResponse.json() as any, token = tokens.access_token;
  expect(tokens.scope.split(" ")).toContain("adc:workspace");
  for (const table of ["oauthAccessToken", "oauthRefreshToken"]) {
    const issued = await store.pool.query(`SELECT scopes FROM "${table}" WHERE "clientId" = $1`, [clientId]);
    expect(issued.rows).toHaveLength(1);
    expect(issued.rows[0]!.scopes).toContain("adc:workspace");
  }
  expect(await resourcePolicy()).toEqual(previousPolicy);
  expect((await request("/api/v1/me", undefined, undefined, token)).status).toBe(200);
  expect((await new AdcClient(origin, token).me() as any).accountName).toBeTruthy();
  const directInput = { nodeId: paired.nodeId, rootId: "root_oauth", mode: "read-write",
    terminal: false, ttlSeconds: 120 };
  expect((await request("/api/v1/workspace/sessions", directInput, undefined, token)).status).toBe(403);
  let workspaceConsent: Response | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    workspaceConsent = await request("/api/v1/workspace/consents", { nodeId: paired.nodeId, rootId: "root_oauth",
      mode: "read-write", terminal: false, ttlSeconds: 120 }, undefined, token);
    if (workspaceConsent.status === 200) break;
    await new Promise(done => setTimeout(done, 50));
  }
  expect(workspaceConsent!.status).toBe(200);
  const createdConsent = await workspaceConsent!.json() as any;
  const consentId = createdConsent.consentId;
  expect(Date.parse(createdConsent.expiresAt)).toBeGreaterThan(Date.now());
  const pending = await request("/api/v1/workspace/sessions", { consentId }, undefined, token);
  expect(pending.status).toBe(403);
  expect((await pending.json() as any).error.details.reason).toBe("adc_workspace_consent_pending");
  const deniedConsent = await request("/api/v1/workspace/consents", { nodeId: paired.nodeId, rootId: "root_oauth",
    mode: "read-only", terminal: false, ttlSeconds: 120 }, undefined, token);
  expect(deniedConsent.status).toBe(200);
  const deniedId = (await deniedConsent.json() as any).consentId;
  expect((await request(`/api/v1/workspace/consents/${deniedId}/decision`, { approve: false }, cookie)).status).toBe(200);
  const denied = await request("/api/v1/workspace/sessions", { consentId: deniedId }, undefined, token);
  expect(denied.status).toBe(403);
  expect((await denied.json() as any).error.details.reason).toBe("adc_workspace_consent_denied");
  await metadata.update(deniedId, record => ({ ...record, expiresAt: new Date(Date.now() - 1).toISOString() }));
  const expired = await request("/api/v1/workspace/sessions", { consentId: deniedId }, undefined, token);
  expect(expired.status).toBe(403);
  expect((await expired.json() as any).error.details.reason).toBe("adc_workspace_consent_expired");
  expect((await request(`/api/v1/workspace/consents/${consentId}/decision`, { approve: true }, undefined, token)).status).toBe(403);
  expect((await request(`/api/v1/workspace/consents/${consentId}/decision`, { approve: true }, cookie)).status).toBe(200);
  const exchange = await request("/api/v1/workspace/sessions", { consentId }, undefined, token);
  expect(exchange.status).toBe(200);
  const session = await exchange.json() as any;
  const connection = createWorkspaceConnection(origin, session, WebSocket as unknown as WorkspaceWebSocketConstructor);
  cleanups.push(async () => connection.close());
  await connection.connect();
  expect((await connection.readText("original.txt")).text).toBe("real-login-file");
  await connection.writeText("oauth-created.txt", "approved-owner-write", { createOnly: true });
  expect(await readFile(resolve(root, "oauth-created.txt"), "utf8")).toBe("approved-owner-write");
  if (packaged) {
    const data = new Uint8Array(64 * 1024 * 1024).fill(173), progress: number[] = [];
    await connection.writeBlob("capacity.bin", new Blob([data]), { createOnly: true,
      onProgress: written => progress.push(written) });
    expect(progress.length).toBeGreaterThan(64);
    expect(progress.at(-1)).toBe(data.length);
    expect(createHash("sha256").update(await readFile(resolve(root, "capacity.bin"))).digest("hex"))
      .toBe(createHash("sha256").update(data).digest("hex"));
  }
  expect(JSON.stringify(await metadata.get(session.session.sessionId))).not.toContain(session.ticket);
  directOrigins.push("http://127.0.0.1:49321");
  expect(await authentication.workspaceDirectClient(clientId, directOrigins)).toBe(true);
  const direct = await request("/api/v1/workspace/sessions", directInput, undefined, token);
  expect(direct.status, await direct.clone().text()).toBe(200);
  const ownerSession = await direct.json() as any;
  expect((await metadata.get(ownerSession.session.sessionId)).authorization).toBe("owner");
  const ownerConnection = createWorkspaceConnection(origin, ownerSession, WebSocket as unknown as WorkspaceWebSocketConstructor);
  cleanups.push(async () => ownerConnection.close());
  await ownerConnection.connect();
  await ownerConnection.writeText("owner-direct.txt", "no-workspace-consent", { createOnly: true });
  expect(await readFile(resolve(root, "owner-direct.txt"), "utf8")).toBe("no-workspace-consent");
  // Removing first-party trust invalidates already-open owner sessions too.
  directOrigins.length = 0;
  await expect(ownerConnection.readText("original.txt")).rejects.toMatchObject({ code: "unavailable" });
  expect((await request(`/api/v1/workspace/sessions/${ownerSession.session.sessionId}/ticket`, {}, undefined, token)).status).toBe(403);
  directOrigins.push("http://127.0.0.1:49321");
  const foreignEmail = `foreign-${randomBytes(6).toString("hex")}@example.test`;
  const foreignSignup = await request("/api/auth/sign-up/email", { name: "Other owner", email: foreignEmail, password });
  expect(foreignSignup.status).toBe(200);
  const foreignVerify = mails.at(-1)!.text.match(/https?:\/\/[^\s]+/)![0];
  await fetch(foreignVerify, { redirect: "manual" });
  const foreignCookie = cookieFrom(await request("/api/auth/sign-in/email", { email: foreignEmail, password }));
  const foreignPairing = await new AdcClient(origin, { cookie: foreignCookie }).createPairingCode();
  const foreignKeys = generateNodeKeyPair();
  const foreignNode = await new NodeApiClient(origin, undefined, foreignKeys.privateKey).pair({
    code: foreignPairing.code, label: "Foreign device", platform: process.platform as any, publicKey: foreignKeys.publicKey });
  expect((await request("/api/v1/workspace/sessions", { ...directInput, nodeId: foreignNode.nodeId }, undefined, token)).status).toBe(403);
  const impersonation = await request("/api/auth/oauth2/register", { client_name: "ADC for Zion",
    redirect_uris: ["http://127.0.0.1:49322/", "http://127.0.0.1:49321/"], application_type: "native",
    token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] });
  expect(impersonation.status).toBe(201);
  expect(await authentication.workspaceDirectClient((await impersonation.json() as any).client_id, directOrigins)).toBe(false);
  const anotherApp = await request("/api/auth/oauth2/register", { client_name: "Independent application",
    redirect_uris: ["http://127.0.0.1:49321/oauth/device-return"], application_type: "native",
    token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] });
  expect(anotherApp.status).toBe(201);
  const anotherId = (await anotherApp.json() as any).client_id;
  expect(await authentication.workspaceDirectClient(anotherId, directOrigins)).toBe(false);
  const rejectedCallback = await request("/api/auth/oauth2/register", { client_name: "Untrusted redirect",
    redirect_uris: ["http://127.0.0.1:49321/?return_to=https%3A%2F%2Fevil.invalid"],
    application_type: "native", token_endpoint_auth_method: "none", grant_types: ["authorization_code"],
    response_types: ["code"], scope: "adc:workspace" });
  expect(rejectedCallback.status).toBe(201);
  expect(await authentication.workspaceDirectClient((await rejectedCallback.json() as any).client_id, directOrigins)).toBe(false);
  directCallbacks.push("http://127.0.0.1:49321/oauth/device-return");
  expect(await authentication.workspaceDirectClient(anotherId, directOrigins)).toBe(true);
  directCallbacks.pop();
  expect(await authentication.workspaceDirectClient(anotherId, directOrigins)).toBe(false);
  if (workbenchRoot) {
    // Start the independent Workbench scenario with a fresh fixture rate window.
    // The preceding callback negative cases register several clients in seconds.
    await store.pool.query("DELETE FROM adc_auth_rate_limits");
    const previousTestDatabase = process.env.ZION_TEST_POSTGRES_URL;
    process.env.ZION_TEST_POSTGRES_URL = database.databaseUrl;
    cleanups.push(async () => {
      if (previousTestDatabase === undefined) delete process.env.ZION_TEST_POSTGRES_URL;
      else process.env.ZION_TEST_POSTGRES_URL = previousTestDatabase;
    });
    const helper = await import(/* @vite-ignore */ pathToFileURL(resolve(workbenchRoot,
      "tests/helpers/adc-terminal-sidebar-real.mjs")).href);
    const result = await helper.verifyTerminalSidebar({ adcOrigin: origin, ownerCookie: cookie,
      grantId: grant.grantId, nodeId: paired.nodeId, rootId: "root_oauth", rootPath: await realpath(root),
      providerId: process.env.ZIOON_DEVICE_TEST_RECEIPT
        ? JSON.parse(await readFile(process.env.ZIOON_DEVICE_TEST_RECEIPT, "utf8")).providerId : undefined,
      enableDirectOrigin: (value: string) => { directOrigins.push(value); directCallbacks.push(`${value}/`); } });
    expect(result).toMatchObject({ realOAuth: true, realPty: true, inventoryWithoutDirectory: 1, sidebarEntries: 2, terminalsCreated: 2,
      directAdmissionVerified: true, legacyFallbacks: 0, nativeFileVerified: true, connectionChangeVerified: true, nativeSkillsScanVerified: true });
    if (process.env.ZIOON_DEVICE_TEST_RECEIPT) expect(result.packagedProviderVerified).toBe(true);
    console.log("SIDEBAR_ACCEPTANCE", JSON.stringify(result));
  }
  const refresh = await fetch(`${origin}/api/auth/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token, resource }) });
  expect(refresh.status).toBe(200);
  const refreshed = await refresh.json() as any;
  expect(refreshed.scope.split(" ")).toContain("adc:workspace");
  expect((await request(`/api/v1/workspace/sessions/${session.session.sessionId}/ticket`, {}, undefined, refreshed.access_token)).status).toBe(200);
  expect((await request(`/api/v1/grants/${grant.grantId}/revoke`, {}, cookie)).status).toBe(200);
  await expect(connection.readText("original.txt")).rejects.toMatchObject({ code: "unavailable" });
  expect((await request("/api/v1/me", undefined, undefined, refreshed.access_token)).status).toBe(401);
}, 90000);
