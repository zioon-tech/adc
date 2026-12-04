import {
  WorkspaceEntrySchema,
  WorkspaceFileStatSchema,
  WorkspaceRequestSchema,
  WorkspaceResponseSchema,
  WorkspaceSessionCreatedSchema,
  type WorkspaceEntry,
  type WorkspaceFeature,
  type WorkspaceFileStat,
  type WorkspaceRequest,
  type WorkspaceSessionCreated
} from "../../protocol/src/workspace.ts";

interface WebSocketEventMap {
  open: Event;
  message: MessageEvent;
  close: CloseEvent;
  error: Event;
}

export interface WorkspaceWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: AddEventListenerOptions
  ): void;
}

export interface WorkspaceWebSocketConstructor {
  new (url: string, protocols?: string | string[]): WorkspaceWebSocket;
}

export class WorkspaceClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false
  ) {
    super(message);
    this.name = "WorkspaceClientError";
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

function requestId(): string {
  const id =
    globalThis.crypto?.randomUUID?.().toLowerCase() ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `wrq_${id}`;
}

function websocketUrl(baseUrl: string, path: string): string {
  const url = new URL(path, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function encodeBase64(data: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < data.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) output[index] = binary.charCodeAt(index);
  return output;
}

function concat(chunks: Uint8Array[], bytes: number): Uint8Array {
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export interface WorkspaceTerminalOutput {
  terminalId: string;
  sequence: number;
  stream: "stdout" | "stderr";
  data: Uint8Array;
}

export interface WorkspaceTerminalExit {
  terminalId: string;
  sequence: number;
  exitCode: number | null;
  signal: string | null;
}

export class WorkspaceConnection {
  private socket: WorkspaceWebSocket | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly outputListeners = new Set<(event: WorkspaceTerminalOutput) => void>();
  private readonly exitListeners = new Set<(event: WorkspaceTerminalExit) => void>();
  private readonly closeListeners = new Set<(error: WorkspaceClientError) => void>();
  private readyResolve: ((feature: WorkspaceFeature) => void) | undefined;
  private readyReject: ((error: unknown) => void) | undefined;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private featureValue: WorkspaceFeature | undefined;

  constructor(
    private readonly baseUrl: string,
    readonly session: WorkspaceSessionCreated,
    private readonly WebSocketImpl: WorkspaceWebSocketConstructor
  ) {
    WorkspaceSessionCreatedSchema.parse(session);
  }

  get feature(): WorkspaceFeature {
    if (!this.featureValue) throw new WorkspaceClientError("unavailable", "Workspace is not open.");
    return this.featureValue;
  }

  async connect(timeoutMs = 15_000): Promise<WorkspaceFeature> {
    if (this.featureValue) return this.featureValue;
    if (this.socket) throw new WorkspaceClientError("conflict", "Workspace is already connecting.");
    const socket = new this.WebSocketImpl(websocketUrl(this.baseUrl, this.session.websocketPath), [
      this.session.protocol,
      `adc.ticket.${this.session.ticket}`
    ]);
    this.socket = socket;
    socket.addEventListener("message", (event) => this.onMessage(event));
    socket.addEventListener("close", (event) => this.handleClose(event));
    socket.addEventListener("error", () => {
      if (!this.featureValue)
        this.readyReject?.(
          new WorkspaceClientError("unavailable", "Workspace WebSocket connection failed.", true)
        );
    });
    const ready = new Promise<WorkspaceFeature>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.readyTimer = setTimeout(
        () =>
          reject(new WorkspaceClientError("unavailable", "Workspace connection timed out.", true)),
        timeoutMs
      );
    });
    return ready;
  }

  close(): void {
    this.socket?.close(1000, "client closed");
    this.failPending(new WorkspaceClientError("unavailable", "Workspace connection closed."));
  }

  onTerminalOutput(listener: (event: WorkspaceTerminalOutput) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  onTerminalExit(listener: (event: WorkspaceTerminalExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onClose(listener: (error: WorkspaceClientError) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async readChunk(path: string, offset = 0, length = this.feature.maxFileChunkBytes): Promise<{
    data: Uint8Array; bytes: number; eof: boolean; version: string
  }> {
    const value = await this.request({ type: "file.read", requestId: requestId(), path, offset, length }) as {
      dataBase64: string; bytes: number; eof: boolean; version: string
    };
    return { data: decodeBase64(value.dataBase64), bytes: value.bytes, eof: value.eof, version: value.version };
  }

  async list(
    path = "",
    options: { cursor?: string; limit?: number } = {}
  ): Promise<{ entries: WorkspaceEntry[]; nextCursor: string | null }> {
    const result = (await this.request({
      type: "file.list",
      requestId: requestId(),
      path,
      ...(options.cursor ? { cursor: options.cursor } : {}),
      limit: options.limit ?? 100
    })) as { entries: unknown[]; nextCursor: string | null };
    return {
      entries: result.entries.map((entry) => WorkspaceEntrySchema.parse(entry)),
      nextCursor: result.nextCursor
    };
  }

  async stat(path: string): Promise<WorkspaceFileStat> {
    return WorkspaceFileStatSchema.parse(
      await this.request({ type: "file.stat", requestId: requestId(), path })
    );
  }

  async readBytes(path: string, maxBytes = 16 * 1024 * 1024): Promise<{ data: Uint8Array; version: string }> {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let offset = 0;
    let version = "";
    while (true) {
      const result = (await this.request({
        type: "file.read",
        requestId: requestId(),
        path,
        offset,
        length: this.feature.maxFileChunkBytes
      })) as {
        dataBase64: string;
        bytes: number;
        eof: boolean;
        version: string;
      };
      if (version && result.version !== version)
        throw new WorkspaceClientError("conflict", "File changed while it was being read.", true);
      version = result.version;
      const chunk = decodeBase64(result.dataBase64);
      chunks.push(chunk);
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new WorkspaceClientError("invalid_request", "File exceeds this client's bounded read limit.");
      offset += result.bytes;
      if (result.eof) return { data: concat(chunks, bytes), version };
      if (result.bytes === 0)
        throw new WorkspaceClientError("internal", "File read made no progress.", true);
    }
  }

  async readText(path: string): Promise<{ text: string; version: string }> {
    const result = await this.readBytes(path);
    return { text: new TextDecoder().decode(result.data), version: result.version };
  }

  async writeBytes(
    path: string,
    data: Uint8Array,
    options: { ifMatch?: string; createOnly?: boolean } = {}
  ): Promise<{ bytesWritten: number; version: string }> {
    if (data.byteLength > this.feature.maxFileChunkBytes)
      return this.writeBlob(path, new Blob([new Uint8Array(data)]), options);
    return (await this.request({
      type: "file.write",
      requestId: requestId(),
      path,
      dataBase64: encodeBase64(data),
      ...(options.ifMatch ? { ifMatch: options.ifMatch } : {}),
      createOnly: options.createOnly ?? false
    })) as { bytesWritten: number; version: string };
  }

  async writeBlob(path: string, data: Blob, options: {
    ifMatch?: string; createOnly?: boolean; signal?: AbortSignal;
    onProgress?: (bytes: number, total: number) => void
  } = {}): Promise<{ bytesWritten: number; version: string }> {
    if (!this.feature.maxFileUploadBytes || data.size > this.feature.maxFileUploadBytes)
      throw new WorkspaceClientError("invalid_request", "File exceeds this Node's upload limit.");
    const assertActive = () => {
      if (options.signal?.aborted) throw new WorkspaceClientError("unavailable", "Upload cancelled.");
    };
    assertActive();
    const upload = await this.request({
      type: "file.upload.begin", requestId: requestId(), path, size: data.size,
      ...(options.ifMatch ? { ifMatch: options.ifMatch } : {}), createOnly: options.createOnly ?? false
    }) as { uploadId: string; maxChunkBytes: number };
    try {
      const chunkBytes = Math.min(this.feature.maxFileChunkBytes, upload.maxChunkBytes);
      if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1)
        throw new WorkspaceClientError("invalid_request", "Invalid Node upload chunk limit.");
      for (let offset = 0; offset < data.size;) {
        assertActive();
        const bytes = new Uint8Array(await data.slice(offset, offset + chunkBytes).arrayBuffer());
        const result = await this.request({
          type: "file.upload.chunk", requestId: requestId(), uploadId: upload.uploadId,
          offset, dataBase64: encodeBase64(bytes)
        }) as { offset: number };
        if (result.offset !== offset + bytes.length)
          throw new WorkspaceClientError("conflict", "Upload offset was not acknowledged.");
        offset = result.offset;
        options.onProgress?.(offset, data.size);
      }
      assertActive();
      return await this.request({
        type: "file.upload.commit", requestId: requestId(), uploadId: upload.uploadId
      }) as { bytesWritten: number; version: string };
    } catch (error) {
      await this.request({ type: "file.upload.abort", requestId: requestId(), uploadId: upload.uploadId }).catch(() => {});
      throw error;
    }
  }

  async writeText(
    path: string,
    text: string,
    options: { ifMatch?: string; createOnly?: boolean } = {}
  ): Promise<{ bytesWritten: number; version: string }> {
    return this.writeBytes(path, new TextEncoder().encode(text), options);
  }

  async createTerminal(options: { cwd?: string; columns?: number; rows?: number; backend?: "local" | "managed-ssh" } = {}): Promise<{
    terminalId: string;
    mode: WorkspaceFeature["terminal"];
    resizeSupported: boolean;
    cwd: string;
    generation?: string;
  }> {
    return (await this.request({
      type: "terminal.create",
      requestId: requestId(),
      cwd: options.cwd ?? "",
      columns: options.columns ?? 120,
      rows: options.rows ?? 32,
      ...(options.backend ? { backend: options.backend } : {})
    })) as {
      terminalId: string;
      mode: WorkspaceFeature["terminal"];
      resizeSupported: boolean;
      cwd: string;
    };
  }

  async attachTerminal(terminalId: string, afterSequence = 0): Promise<unknown> {
    return this.request({
      type: "terminal.attach",
      requestId: requestId(),
      terminalId,
      afterSequence
    });
  }

  async terminalInput(terminalId: string, data: Uint8Array | string): Promise<unknown> {
    return this.request({
      type: "terminal.input",
      requestId: requestId(),
      terminalId,
      dataBase64: encodeBase64(typeof data === "string" ? new TextEncoder().encode(data) : data)
    });
  }

  async resizeTerminal(terminalId: string, columns: number, rows: number): Promise<unknown> {
    return this.request({
      type: "terminal.resize",
      requestId: requestId(),
      terminalId,
      columns,
      rows
    });
  }

  async closeTerminal(terminalId: string): Promise<unknown> {
    return this.request({
      type: "terminal.close",
      requestId: requestId(),
      terminalId
    });
  }

  private request(input: WorkspaceRequest, timeoutMs = 30_000): Promise<unknown> {
    const request = WorkspaceRequestSchema.parse(input);
    if (!this.socket || this.socket.readyState !== 1)
      return Promise.reject(
        new WorkspaceClientError("unavailable", "Workspace connection is not open.", true)
      );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        reject(new WorkspaceClientError("unavailable", "Workspace request timed out.", true));
      }, timeoutMs);
      this.pending.set(request.requestId, { resolve, reject, timer });
      this.socket!.send(JSON.stringify(request));
    });
  }

  private onMessage(event: MessageEvent): void {
    try {
      const raw =
        typeof event.data === "string"
          ? event.data
          : event.data instanceof ArrayBuffer
            ? new TextDecoder().decode(event.data)
            : ArrayBuffer.isView(event.data)
              ? new TextDecoder().decode(event.data)
              : "";
      if (!raw) throw new Error("Workspace frame must be text.");
      const frame = WorkspaceResponseSchema.parse(JSON.parse(raw));
      if (frame.type === "session.ready") {
        this.featureValue = frame.feature;
        if (this.readyTimer) clearTimeout(this.readyTimer);
        this.readyResolve?.(frame.feature);
        return;
      }
      if (frame.type === "session.closed") {
        this.failPending(new WorkspaceClientError("unavailable", frame.reason));
        return;
      }
      if (frame.type === "terminal.output") {
        const output = {
          terminalId: frame.terminalId,
          sequence: frame.sequence,
          stream: frame.stream,
          data: decodeBase64(frame.dataBase64)
        };
        for (const listener of this.outputListeners) listener(output);
        return;
      }
      if (frame.type === "terminal.exit") {
        for (const listener of this.exitListeners) listener(frame);
        return;
      }
      const pending = this.pending.get(frame.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(frame.requestId);
      if (frame.ok) pending.resolve(frame.result);
      else
        pending.reject(
          new WorkspaceClientError(frame.error.code, frame.error.message, frame.error.retryable)
        );
    } catch (error) {
      this.failPending(error);
      this.socket?.close(1008, "invalid workspace response");
    }
  }

  private handleClose(event: CloseEvent): void {
    this.socket = undefined;
    this.featureValue = undefined;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    const error = new WorkspaceClientError(
      "unavailable",
      event.reason || "Workspace connection closed.",
      event.code === 1013
    );
    this.readyReject?.(error);
    this.failPending(error);
    for (const listener of this.closeListeners) listener(error);
  }

  private failPending(error: unknown): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export function createWorkspaceConnection(
  baseUrl: string,
  session: WorkspaceSessionCreated,
  WebSocketImpl: WorkspaceWebSocketConstructor = globalThis.WebSocket
): WorkspaceConnection {
  if (!WebSocketImpl)
    throw new WorkspaceClientError(
      "unavailable",
      "Provide a WebSocket implementation in this environment."
    );
  return new WorkspaceConnection(baseUrl, session, WebSocketImpl);
}
