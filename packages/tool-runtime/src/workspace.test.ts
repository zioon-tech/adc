import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceResponse, WorkspaceSessionBinding } from "@adc/protocol";
import {
  WorkspaceRuntime,
  type WorkspaceTerminal,
  type WorkspaceTerminalFactory
} from "./workspace.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

function binding(mode: "read-only" | "read-write" = "read-write"): WorkspaceSessionBinding {
  return {
    sessionId: "wss_0123456789abcdef0123456789abcdef",
    accountId: "acct_workspace",
    nodeId: "node_workspace",
    rootId: "root_workspace",
    mode,
    terminal: false,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
}

function requestId(index: number): string {
  return `wrq_0123456789abcdef${index}`;
}

describe("WorkspaceRuntime", () => {
  it("lists one directory level, reads chunks and enforces optimistic writes", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "adc-workspace-"));
    directories.push(root);
    await mkdir(resolve(root, "src"));
    await writeFile(resolve(root, "README.md"), "hello workspace\n");
    await writeFile(resolve(root, "src/index.ts"), "export {};\n");
    const runtime = new WorkspaceRuntime({
      roots: [{ rootId: "root_workspace", path: root, writable: true }]
    });
    runtime.openSession(binding(), () => {});

    const first = await runtime.handle(
      binding().sessionId,
      { type: "file.list", requestId: requestId(1), path: "", limit: 1 },
      () => {}
    );
    expect(first).toMatchObject({
      ok: true,
      result: { entries: [{ name: "README.md", kind: "file" }] }
    });
    const cursor = (first as any).result.nextCursor as string;
    const second = await runtime.handle(
      binding().sessionId,
      { type: "file.list", requestId: requestId(2), path: "", cursor, limit: 10 },
      () => {}
    );
    expect(second).toMatchObject({
      ok: true,
      result: { entries: [{ name: "src", kind: "directory" }], nextCursor: null }
    });

    const read = await runtime.handle(
      binding().sessionId,
      {
        type: "file.read",
        requestId: requestId(3),
        path: "README.md",
        offset: 6,
        length: 9
      },
      () => {}
    );
    expect(read).toMatchObject({
      ok: true,
      result: { offset: 6, bytes: 9, eof: false }
    });
    expect(Buffer.from((read as any).result.dataBase64, "base64").toString()).toBe("workspace");

    const stat = await runtime.handle(
      binding().sessionId,
      { type: "file.stat", requestId: requestId(4), path: "README.md" },
      () => {}
    );
    const version = (stat as any).result.version as string;
    const write = await runtime.handle(
      binding().sessionId,
      {
        type: "file.write",
        requestId: requestId(5),
        path: "README.md",
        dataBase64: Buffer.from("updated\n").toString("base64"),
        ifMatch: version,
        createOnly: false
      },
      () => {}
    );
    expect(write).toMatchObject({ ok: true, result: { bytesWritten: 8 } });
    const stale = await runtime.handle(
      binding().sessionId,
      {
        type: "file.write",
        requestId: requestId(6),
        path: "README.md",
        dataBase64: Buffer.from("stale\n").toString("base64"),
        ifMatch: version,
        createOnly: false
      },
      () => {}
    );
    expect(stale).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("keeps read-only and path boundaries enforced on the Node", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "adc-workspace-boundary-"));
    directories.push(root);
    await writeFile(resolve(root, "visible.txt"), "visible\n");
    const runtime = new WorkspaceRuntime({
      roots: [{ rootId: "root_workspace", path: root, writable: true }]
    });
    runtime.openSession(binding("read-only"), () => {});

    const deniedWrite = await runtime.handle(
      binding().sessionId,
      {
        type: "file.write",
        requestId: requestId(7),
        path: "visible.txt",
        dataBase64: Buffer.from("changed").toString("base64"),
        createOnly: false
      },
      () => {}
    );
    expect(deniedWrite).toMatchObject({ ok: false, error: { code: "denied" } });
    await expect(
      runtime.handle(
        binding().sessionId,
        {
          type: "file.read",
          requestId: requestId(8),
          path: "../outside.txt",
          offset: 0,
          length: 10
        },
        () => {}
      )
    ).resolves.toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("replays bounded terminal output after reconnect", async () => {
    class FakeTerminal implements WorkspaceTerminal {
      readonly resizeSupported = true;
      writes: Buffer[] = [];
      constructor(readonly terminalId: string) {}
      write(data: Buffer) {
        this.writes.push(data);
      }
      resize() {}
      close() {}
    }
    let output: ((stream: "stdout" | "stderr", data: Buffer) => void) | undefined;
    let terminal: FakeTerminal | undefined;
    const factory: WorkspaceTerminalFactory = {
      mode: "pty",
      create(input) {
        output = input.onOutput;
        terminal = new FakeTerminal(input.terminalId);
        return terminal;
      }
    };
    const root = await mkdtemp(resolve(tmpdir(), "adc-workspace-terminal-"));
    directories.push(root);
    const runtime = new WorkspaceRuntime({
      roots: [{ rootId: "root_workspace", path: root, writable: true }],
      terminalFactory: factory
    });
    const events: WorkspaceResponse[] = [];
    runtime.openSession({ ...binding(), terminal: true }, (event) => events.push(event));
    const created = await runtime.handle(
      binding().sessionId,
      {
        type: "terminal.create",
        requestId: requestId(9),
        cwd: "",
        columns: 100,
        rows: 30
      },
      (event) => events.push(event)
    );
    expect(created).toMatchObject({
      ok: true,
      result: { mode: "pty", resizeSupported: true }
    });
    const terminalId = (created as any).result.terminalId as string;
    output!("stdout", Buffer.from("first\n"));
    output!("stdout", Buffer.from("second\n"));
    const replayed: WorkspaceResponse[] = [];
    const attached = await runtime.handle(
      binding().sessionId,
      {
        type: "terminal.attach",
        requestId: requestId(10),
        terminalId,
        afterSequence: 1
      },
      (event) => replayed.push(event)
    );
    expect(attached).toMatchObject({
      ok: true,
      result: { replayedFrames: 1, latestSequence: 2 }
    });
    expect(replayed).toMatchObject([{ type: "terminal.output", sequence: 2, terminalId }]);
  });
});
