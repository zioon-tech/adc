import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import pg from "pg";
import { PostgresStore } from "@adc/db";
import { createAuthentication } from "./auth.ts";
import { DIRECTORY_PATH, registerZioonAdminDirectory } from "./zioon-admin-directory.mjs";

describe.skipIf(!process.env.ADC_TEST_DATABASE_URL)(
  "Unified registration directory on PostgreSQL",
  () => {
    const schema = `admin_directory_${randomBytes(6).toString("hex")}`;
    const token = randomBytes(32).toString("base64url");
    const app = Fastify(),
      control = new pg.Pool({ connectionString: process.env.ADC_TEST_DATABASE_URL });
    let pool: pg.Pool, temp: string;
    const call = (query = "", authorization = `Bearer ${token}`) =>
      app.inject({ method: "GET", url: DIRECTORY_PATH + query, headers: { authorization } });
    beforeAll(async () => {
      await control.query(`CREATE SCHEMA ${schema}`);
      pool = new pg.Pool({
        connectionString: process.env.ADC_TEST_DATABASE_URL,
        options: `-c search_path=${schema}`
      });
      const store = new PostgresStore(pool);
      // Use actual project migrations in an isolated schema.
      await store.migrate();
      await createAuthentication({
        pool,
        baseURL: "https://auth.example.invalid",
        secret: token
      }).migrate();
      await pool.query(`INSERT INTO adc_auth_users(id,name,email,"emailVerified","createdAt","updatedAt")
      SELECT 'auth-'||g,CASE WHEN g=1 THEN '含%_字样' ELSE '用户'||g END,
        'user'||g||'@example.invalid',g%2=0,'2026-11-01'::timestamptz+g*INTERVAL '1 minute',NOW()
      FROM generate_series(1,31) g`);
      await pool.query(`INSERT INTO adc_accounts(account_id,user_id,name,kind,created_at)
      VALUES('account-1','auth-1','sample','personal',NOW())`);
      await pool.query(`INSERT INTO adc_nodes(node_id,account_id,label,public_key,platform,status,created_at)
      VALUES('active-node','account-1','active','sample','linux','active',NOW()),
      ('revoked-node','account-1','revoked','sample','linux','revoked',NOW())`);
      temp = await mkdtemp(join(tmpdir(), "adc-admin-directory-"));
      const tokenFile = join(temp, "token");
      await writeFile(tokenFile, token, { mode: 0o600 });
      await registerZioonAdminDirectory(app, {
        pool,
        issuer: "https://auth.example.invalid/",
        tokenFile
      });
    });
    afterAll(async () => {
      await app.close();
      await pool?.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await control.end();
      if (temp) await rm(temp, { recursive: true, force: true });
    });
    it("requires its service credential, rejects session credentials and avoids caching", async () => {
      expect((await call("", "")).statusCode).toBe(401);
      expect((await call("", "Bearer user-session-token")).statusCode).toBe(401);
      const result = await call();
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
    });
    it("counts registrations and pages deterministically without provisioning any product account", async () => {
      const first = (await call("?pageSize=10")).json();
      const second = (await call("?pageSize=10&page=2")).json();
      expect(first.total).toBe(31);
      expect(first.data).toHaveLength(10);
      expect(second.data).toHaveLength(10);
      expect(first.issuer).toBe("https://auth.example.invalid");
      expect(new Set([...first.data, ...second.data].map((row) => row.id)).size).toBe(20);
      expect((await call("?page=100")).json().total).toBe(31);
      expect((await call("?page=100")).json().data).toHaveLength(0);
      expect((await pool.query("SELECT COUNT(*)::int AS n FROM adc_accounts")).rows[0].n).toBe(1);
    });
    it("treats SQL wildcard characters literally, counts only owned active devices and returns whitelisted fields", async () => {
      const result = (await call("?q=" + encodeURIComponent("%_"))).json();
      expect(result.total).toBe(1);
      expect(result.data[0].adc.ownedDeviceCount).toBe(1);
      expect(Object.keys(result.data[0]).sort()).toEqual([
        "adc",
        "createdAt",
        "email",
        "emailVerified",
        "id",
        "name",
        "registrationSource",
        "updatedAt"
      ]);
      const injection = await call("?q=" + encodeURIComponent("' OR 1=1 --"));
      expect(injection.json().total).toBe(0);
    });
    it.each([
      "?page=0",
      "?pageSize=101",
      "?page=1.5",
      "?sort=secret",
      "?order=drop",
      "?q=" + "a".repeat(201),
      "?source=other",
      "?verified=1",
      "?from=-1",
      "?from=200&to=100"
    ])("rejects invalid query %s", async (query) => {
      expect((await call(query)).statusCode).toBe(400);
    });
    it("does not expose an endpoint when configuration is absent", async () => {
      const disabled = Fastify();
      await registerZioonAdminDirectory(disabled, { pool, issuer: "https://auth.example.invalid" });
      expect((await disabled.inject({ method: "GET", url: DIRECTORY_PATH })).statusCode).toBe(404);
      await disabled.close();
    });
    it("filters historical unknown sources, verification and registration dates with stable totals", async () => {
      expect((await call("?source=unknown")).json().total).toBe(31);
      expect((await call("?source=memory")).json().total).toBe(0);
      expect((await call("?verified=true")).json().total).toBe(15);
      const first = (await call("?sort=createdAt&order=asc&pageSize=1")).json().data[0].createdAt;
      expect(
        (await call("?from=" + (first + 9 * 60000) + "&to=" + (first + 19 * 60000))).json().total
      ).toBe(10);
    });
  }
);
