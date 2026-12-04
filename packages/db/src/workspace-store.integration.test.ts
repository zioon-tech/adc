import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkspaceStore } from "./workspace-store.ts";
const url = process.env.ADC_TEST_DATABASE_URL;
describe.skipIf(!url)("persistent Workspace metadata", () => {
  const schema = `adc_workspace_${randomBytes(8).toString("hex")}`;
  let root: Pool, first: Pool, second: Pool;
  beforeAll(async () => {
    root = new Pool({ connectionString: url! });
    await root.query(`CREATE SCHEMA "${schema}"`);
    first = new Pool({ connectionString: url!, options: `-c search_path=${schema}` });
    second = new Pool({ connectionString: url!, options: `-c search_path=${schema}` });
    await first.query(await readFile(new URL("../migrations/2026112601_workspace_metadata.sql", import.meta.url), "utf8"));
  });
  afterAll(async () => {
    await first?.end(); await second?.end();
    if (root) { await root.query(`DROP SCHEMA "${schema}" CASCADE`); await root.end(); }
  });
  it("enforces a single router and allows a replacement after release", async () => {
    const a = new WorkspaceStore(first), b = new WorkspaceStore(second);
    const release = await a.acquireRouter();
    try { await expect(b.acquireRouter()).rejects.toThrow("one active session router"); }
    finally { await release(); }
    const releaseNext = await b.acquireRouter();
    await releaseNext();
  });
  it("persists hashes across instances and exchanges one consent exactly once", async () => {
    const a = new WorkspaceStore(first), b = new WorkspaceStore(second);
    const record = { id: "consent-example", kind: "consent", accountId: "account-example",
      expiresAt: new Date(Date.now() + 60000).toISOString(), state: "approved", ticketHash: "hash-only" };
    await a.put(record.id, record);
    expect(await b.get(record.id)).toEqual(record);
    const exchange = (current: any) => {
      if (current.state !== "approved") throw new Error("already exchanged");
      return { ...current, state: "exchanged" };
    };
    const outcomes = await Promise.allSettled([a.update(record.id, exchange), b.update(record.id, exchange)]);
    expect(outcomes.map(value => value.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await a.get(record.id)).state).toBe("exchanged");
  });
});
