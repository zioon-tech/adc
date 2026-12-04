import { describe, expect, it } from "vitest";
import type { WorkspaceSessionCreated } from "@adc/protocol";
import {
  WorkspaceConnection,
  type WorkspaceWebSocket,
  type WorkspaceWebSocketConstructor
} from "./workspace.ts";

class FakeSocket implements WorkspaceWebSocket {
  static latest: FakeSocket;
  readyState = 1;
  sent: string[] = [];
  readonly listeners = new Map<string, Array<(event: any) => void>>();

  constructor(
    readonly url: string,
    readonly protocols?: string | string[]
  ) {
    FakeSocket.latest = this;
  }

  addEventListener(type: string, listener: (event: any) => void) {
    const values = this.listeners.get(type) ?? [];
    values.push(listener);
    this.listeners.set(type, values);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "closed" });
  }

  emit(type: string, event: any) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  message(value: unknown) {
    this.emit("message", { data: JSON.stringify(value) });
  }
}

const session: WorkspaceSessionCreated = {
  session: {
    sessionId: "wss_0123456789abcdef0123456789abcdef",
    accountId: "acct_workspace",
    nodeId: "node_workspace",
    rootId: "root_workspace",
    mode: "read-write",
    terminal: true,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  },
  ticket: `wst_${"a".repeat(43)}`,
  websocketPath: "/api/v1/workspace/connect",
  protocol: "adc.workspace.v1"
};

const feature = {
  protocolVersion: "0.1" as const,
  files: true,
  terminal: "pty" as const,
  maxFileChunkBytes: 4096,
  maxTerminalFrameBytes: 4096
};

describe("WorkspaceConnection", () => {
  it("uses a WebSocket subprotocol ticket and resolves typed file requests", async () => {
    const connection = new WorkspaceConnection(
      "https://adc.example",
      session,
      FakeSocket as unknown as WorkspaceWebSocketConstructor
    );
    const ready = connection.connect();
    const socket = FakeSocket.latest;
    expect(socket.url).toBe("wss://adc.example/api/v1/workspace/connect");
    expect(socket.protocols).toEqual(["adc.workspace.v1", `adc.ticket.${session.ticket}`]);
    socket.message({ type: "session.ready", session: session.session, feature });
    await expect(ready).resolves.toEqual(feature);

    const listed = connection.list("", { limit: 10 });
    const request = JSON.parse(socket.sent.at(-1)!);
    expect(request).toMatchObject({ type: "file.list", path: "", limit: 10 });
    socket.message({
      type: "response",
      requestId: request.requestId,
      ok: true,
      result: {
        entries: [
          {
            name: "README.md",
            path: "README.md",
            kind: "file",
            size: 12,
            modifiedAt: new Date().toISOString(),
            writable: true
          }
        ],
        nextCursor: null
      }
    });
    await expect(listed).resolves.toMatchObject({
      entries: [{ name: "README.md", kind: "file" }],
      nextCursor: null
    });
  });

  it("assembles range reads and emits decoded terminal output", async () => {
    const connection = new WorkspaceConnection(
      "https://adc.example",
      session,
      FakeSocket as unknown as WorkspaceWebSocketConstructor
    );
    const ready = connection.connect();
    const socket = FakeSocket.latest;
    socket.message({ type: "session.ready", session: session.session, feature });
    await ready;

    const read = connection.readText("note.txt");
    let request = JSON.parse(socket.sent.at(-1)!);
    socket.message({
      type: "response",
      requestId: request.requestId,
      ok: true,
      result: {
        dataBase64: Buffer.from("hell").toString("base64"),
        bytes: 4,
        eof: false,
        version: `v1:${"a".repeat(43)}`
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    request = JSON.parse(socket.sent.at(-1)!);
    expect(request.offset).toBe(4);
    socket.message({
      type: "response",
      requestId: request.requestId,
      ok: true,
      result: {
        dataBase64: Buffer.from("o").toString("base64"),
        bytes: 1,
        eof: true,
        version: `v1:${"a".repeat(43)}`
      }
    });
    await expect(read).resolves.toEqual({
      text: "hello",
      version: `v1:${"a".repeat(43)}`
    });

    const output: string[] = [];
    connection.onTerminalOutput((event) => output.push(new TextDecoder().decode(event.data)));
    socket.message({
      type: "terminal.output",
      terminalId: "term_0123456789abcdef0123456789abcdef",
      sequence: 1,
      stream: "stdout",
      dataBase64: Buffer.from("ready\n").toString("base64")
    });
    expect(output).toEqual(["ready\n"]);
  });
});
