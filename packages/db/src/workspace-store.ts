import type { Pool, PoolClient } from "pg";
import { ProtocolError } from "@adc/protocol";

/** Metadata only. Ticket plaintext is never written to this store. */
export class WorkspaceStore {
  private readonly memory = new Map<string, any>();
  constructor(readonly pool?: Pool) {}
  async acquireRouter(onLost?: (error: Error) => void): Promise<() => Promise<void>> {
    if (!this.pool) return async () => {};
    const client = await this.pool.connect();
    let result;
    try { result = await client.query("SELECT pg_try_advisory_lock(173226, 2601) AS acquired"); }
    catch (error) { client.release(true); throw error; }
    if (!result.rows[0]?.acquired) {
      client.release();
      throw new Error("Workspace requires one active session router; another router holds the lease.");
    }
    let lost = false, released = false;
    const handleLoss = (error: Error) => { lost = true; onLost?.(error); };
    client.on("error", handleLoss);
    return async () => {
      if (released) return;
      released = true;
      if (lost) { client.release(true); return; }
      await client.query("SELECT pg_advisory_unlock(173226, 2601)").finally(() => {
        client.off("error", handleLoss); client.release();
      });
    };
  }
  async get(id: string): Promise<any | undefined> {
    if (!this.pool) return structuredClone(this.memory.get(id));
    const result = await this.pool.query("SELECT metadata FROM adc_workspace_metadata WHERE id=$1", [id]);
    return result.rows[0]?.metadata;
  }
  async list(kind: string): Promise<any[]> {
    if (!this.pool) return [...this.memory.values()].filter(value => value.kind === kind
      && Date.parse(value.expiresAt) > Date.now()).map(value => structuredClone(value));
    const result = await this.pool.query(
      "SELECT metadata FROM adc_workspace_metadata WHERE kind=$1 AND expires_at>NOW() ORDER BY id LIMIT 1000", [kind]);
    return result.rows.map(row => row.metadata);
  }
  async put(id: string, metadata: any): Promise<void> {
    if (!this.pool) { this.memory.set(id, structuredClone(metadata)); return; }
    await this.pool.query(
      `INSERT INTO adc_workspace_metadata (id, kind, account_id, expires_at, metadata)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET metadata=EXCLUDED.metadata,
       expires_at=EXCLUDED.expires_at`,
      [id, metadata.kind, metadata.accountId, metadata.expiresAt, metadata]);
  }
  async update(id: string, change: (current: any) => any): Promise<any> {
    if (!this.pool) {
      const current = structuredClone(this.memory.get(id));
      if (!current) throw new ProtocolError("not_found", "Workspace metadata not found.", false);
      const value = change(current);
      this.memory.set(id, structuredClone(value));
      return value;
    }
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("SELECT metadata FROM adc_workspace_metadata WHERE id=$1 FOR UPDATE", [id]);
      if (!result.rows[0]) throw new ProtocolError("not_found", "Workspace metadata not found.", false);
      const value = change(result.rows[0].metadata);
      await client.query("UPDATE adc_workspace_metadata SET metadata=$2 WHERE id=$1", [id, value]);
      await client.query("COMMIT");
      return value;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async sweep(): Promise<void> {
    if (!this.pool) {
      for (const [id, value] of this.memory) if (Date.parse(value.expiresAt) < Date.now() - 86400000) this.memory.delete(id);
      return;
    }
    await this.pool.query(
      "DELETE FROM adc_workspace_metadata WHERE id IN (SELECT id FROM adc_workspace_metadata WHERE expires_at<NOW()-INTERVAL '1 day' LIMIT 500)");
  }
}
