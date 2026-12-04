import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PostgresStore } from "@adc/db";
import { createAuthentication, type Authentication } from "./auth.ts";
import { registrationSourceResolver } from "./zioon-registration-source.mjs";

describe.skipIf(!process.env.ADC_TEST_DATABASE_URL)(
  "First registration source on real authentication flows",
  () => {
    const schema = `registration_source_${randomBytes(6).toString("hex")}`;
    const control = new pg.Pool({ connectionString: process.env.ADC_TEST_DATABASE_URL });
    const origin = "http://localhost:8787",
      secret = randomBytes(48).toString("base64url");
    const client = {
      id: "memory",
      redirectUris: ["https://memory.zioon.tech/account/callback"],
      scopes: ["openid", "profile", "email"],
      registrationSource: "memory"
    };
    const callback = `${origin}/api/v1/zioon/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client.id,
      redirect_uri: client.redirectUris[0]!,
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "s".repeat(20),
      nonce: "n".repeat(20),
      scope: "openid profile email"
    })}`;
    let pool: pg.Pool,
      auth: Authentication,
      ip = 1;
    const call = (path: string, body?: object, cookie = "") =>
      auth.handle(
        new Request(`${origin}/api/auth${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            origin,
            cookie,
            "content-type": "application/json",
            "x-adc-client-ip": `127.0.0.${++ip}`
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
      );
    beforeAll(async () => {
      await control.query(`CREATE SCHEMA ${schema}`);
      pool = new pg.Pool({
        connectionString: process.env.ADC_TEST_DATABASE_URL,
        options: `-c search_path=${schema}`
      });
      await new PostgresStore(pool).migrate();
      auth = createAuthentication({
        pool,
        baseURL: origin,
        secret,
        github: { clientId: "test-github", clientSecret: "test-secret" },
        registrationSource: registrationSourceResolver({ origin, clients: [client] })
      });
      await auth.migrate();
    });
    afterEach(() => vi.unstubAllGlobals());
    afterAll(async () => {
      await pool?.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await control.end();
    });
    const source = async (email: string) =>
      (await pool.query('SELECT "registrationSource" FROM adc_auth_users WHERE email=$1', [email]))
        .rows[0]?.registrationSource;
    it("records email source through verification return links and ignores client-written attribution", async () => {
      const email = "memory-email@example.invalid";
      const rejected = await call("/sign-up/email", {
        name: "Memory user",
        email,
        password: "long secret password",
        callbackURL: `${origin}/login?verification=1&return_to=${encodeURIComponent(callback.replace(origin, ""))}`,
        registrationSource: "adc"
      });
      expect(rejected.status).toBe(400);
      expect(await source(email)).toBeUndefined();
      const response = await call("/sign-up/email", {
        name: "Memory user",
        email,
        password: "long secret password",
        callbackURL: `${origin}/login?verification=1&return_to=${encodeURIComponent(callback.replace(origin, ""))}`
      });
      expect(response.status).toBe(200);
      expect(await source(email)).toBe("memory");
      expect(JSON.stringify(await response.json())).not.toContain("registrationSource");
      const login = await call("/sign-in/email", {
        email,
        password: "long secret password",
        callbackURL: `${origin}/api/v1/zioon/product-return?product=adc&path=/app`
      });
      expect(login.status).toBe(200);
      expect(await source(email)).toBe("memory");
    });
    it("preserves verified OAuth callback source on first creation and leaves it unchanged on subsequent sign-in", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === "https://github.com/login/oauth/access_token")
            return Response.json({
              access_token: "provider-token",
              token_type: "bearer",
              scope: "read:user user:email"
            });
          if (url === "https://api.github.com/user")
            return Response.json({ id: 567, login: "memory-social", email: null });
          if (url === "https://api.github.com/user/emails")
            return Response.json([
              { email: "memory-social@example.invalid", primary: true, verified: true }
            ]);
          throw new Error(`Unexpected provider request: ${url}`);
        })
      );
      const flow = async (callbackURL: string) => {
        const start = await call("/sign-in/social", {
          provider: "github",
          callbackURL,
          additionalData: { registrationSource: "adc" }
        });
        expect(start.status).toBe(200);
        const url = new URL((await start.json()).url);
        const cookie = start.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        return call(
          `/callback/github?code=test-code&state=${url.searchParams.get("state")}`,
          undefined,
          cookie
        );
      };
      expect((await flow(callback)).status).toBe(302);
      expect(await source("memory-social@example.invalid")).toBe("memory");
      expect(
        (await flow(`${origin}/api/v1/zioon/product-return?product=adc&path=/app`)).status
      ).toBe(302);
      expect(await source("memory-social@example.invalid")).toBe("memory");
    });
    it("marks invalid product callbacks unknown and direct registration explicitly", async () => {
      const resolver = registrationSourceResolver({ origin, clients: [client] });
      expect(
        resolver(callback.replace("code_challenge_method=S256", "code_challenge_method=plain"))
      ).toBe("unknown");
      expect(resolver(callback.replace("client_id=memory", "client_id=unregistered"))).toBe(
        "unknown"
      );
      expect(resolver(`${origin}/account`)).toBe("direct");
      const compatibleResolver = registrationSourceResolver({
        origin,
        clients: [{ ...client, registrationSource: "" }]
      });
      expect(
        compatibleResolver(
          `${origin}/api/v1/zioon/restart?client_id=memory&redirect_uri=https://runtime.zioon.tech/account/callback`
        )
      ).toBe("memory");
      expect(
        resolver(
          `${origin}/login?return_to=${encodeURIComponent("/api/v1/zioon/restart?client_id=memory")}`
        )
      ).toBe("memory");
      expect(resolver("https://external.invalid/")).toBe("unknown");
      expect(resolver(`${origin}/api/v1/zioon/product-return?product=adc`)).toBe("adc");
    });
  }
);
