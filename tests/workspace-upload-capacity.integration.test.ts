import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { WorkspaceRuntime } from "../packages/tool-runtime/src/workspace.ts";

it("isolates uploads by session, bounds capacity and leaves existing bytes intact until a complete CAS commit", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "adc-upload-capacity-"));
  const runtime = new WorkspaceRuntime({ roots: [{ rootId: "root", path: root, writable: true }] });
  const binding = (suffix: string, mode: "read-only" | "read-write" = "read-write") => ({
    sessionId: `wss_0123456789abcdef${suffix}`, accountId: "account", nodeId: "node", rootId: "root",
    mode, terminal: false, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString()
  });
  for (const session of [binding("one"), binding("two"), binding("readonly", "read-only")]) runtime.openSession(session, () => {});
  let counter = 0;
  const call = (request: any, sessionId = binding("one").sessionId): Promise<any> =>
    runtime.handle(sessionId, { requestId: `wrq_0123456789abcdef${counter++}`, ...request }, () => {});
  try {
    await writeFile(resolve(root, "script.sh"), "original");
    await chmod(resolve(root, "script.sh"), 0o750);
    const original = (await call({ type: "file.stat", path: "script.sh" })).result.version;
    const begun = await call({ type: "file.upload.begin", path: "script.sh", size: 8, ifMatch: original });
    expect(begun.ok).toBe(true);
    const uploadId = begun.result.uploadId;
    expect(await call({ type: "file.upload.chunk", uploadId, offset: 0, dataBase64: Buffer.from("replaced").toString("base64") },
      binding("two").sessionId)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await call({ type: "file.upload.commit", uploadId })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await readFile(resolve(root, "script.sh"), "utf8")).toBe("original");
    expect(await call({ type: "file.upload.chunk", uploadId, offset: 1, dataBase64: "YQ==" }))
      .toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(await call({ type: "file.upload.chunk", uploadId, offset: 0, dataBase64: Buffer.from("replaced").toString("base64") }))
      .toMatchObject({ ok: true, result: { offset: 8 } });
    expect(await readFile(resolve(root, "script.sh"), "utf8")).toBe("original");
    expect(await call({ type: "file.upload.commit", uploadId })).toMatchObject({ ok: true, result: { bytesWritten: 8 } });
    expect(await readFile(resolve(root, "script.sh"), "utf8")).toBe("replaced");
    expect((await stat(resolve(root, "script.sh"))).mode & 0o777).toBe(0o750);
    expect(await call({ type: "file.upload.begin", path: "denied", size: 1, createOnly: true },
      binding("readonly", "read-only").sessionId)).toMatchObject({ ok: false, error: { code: "denied" } });
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const result = await call({ type: "file.upload.begin", path: `pending${i}`, size: 32 * 1024 * 1024, createOnly: true });
      expect(result.ok).toBe(true); ids.push(result.result.uploadId);
    }
    expect(await call({ type: "file.upload.begin", path: "overflow", size: 1, createOnly: true }))
      .toMatchObject({ ok: false, error: { code: "unavailable" } });
    runtime.closeSession(binding("one").sessionId);
    runtime.openSession(binding("one"), () => {});
    expect(await call({ type: "file.upload.commit", uploadId: ids[0] }))
      .toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await call({ type: "file.upload.begin", path: "released", size: 64 * 1024 * 1024, createOnly: true }))
      .toMatchObject({ ok: true });
  } finally { runtime.close(); await rm(root, { recursive: true, force: true }); }
});
