import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, opendir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  WorkspaceRequestSchema,
  type WorkspaceEntry,
  type WorkspaceFeature,
  type WorkspaceFileStat,
  type WorkspaceRequest,
  type WorkspaceResponse,
  type WorkspaceSessionBinding
} from "@adc/protocol";
import { resolveResourcePath, syncDirectory, type LocalRoot } from "./path-security.ts";
import { terminateProcessTree } from "./process.ts";

const DEFAULT_MAX_FILE_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_TERMINAL_FRAME_BYTES = 64 * 1024;
const MAX_TERMINAL_BUFFER_BYTES = 512 * 1024;
const MAX_FILE_UPLOAD_BYTES = 64 * 1024 * 1024;
type FileUpload = { sessionId: string; path: string; size: number; offset: number;
  ifMatch: string | undefined; createOnly: boolean; directory: string; file: string; timer: NodeJS.Timeout };

function workspaceError(
  code: "invalid_request" | "denied" | "not_found" | "conflict" | "unavailable" | "internal",
  message: string,
  retryable = false
): Error & { workspaceCode: typeof code; retryable: boolean } {
  return Object.assign(new Error(message), { workspaceCode: code, retryable });
}

function versionFor(metadata: {
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}): string {
  return `v1:${createHash("sha256")
    .update(
      `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`
    )
    .digest("base64url")}`;
}

function cursorAfter(name: string): string {
  return Buffer.from(JSON.stringify({ after: name })).toString("base64url");
}

function parseCursor(value: string | undefined): string {
  if (!value) return "";
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed?.after !== "string") throw new Error();
    return parsed.after;
  } catch {
    throw workspaceError("invalid_request", "Directory cursor is invalid.");
  }
}

function relativeChild(parent: string, name: string): string {
  return [parent, name].filter(Boolean).join("/");
}

async function entryFor(root: LocalRoot, path: string, name?: string): Promise<WorkspaceEntry> {
  const target = await resolveResourcePath(root, path, "read");
  const metadata = await lstat(target);
  return {
    name: name ?? basename(target),
    path,
    kind: metadata.isFile()
      ? "file"
      : metadata.isDirectory()
        ? "directory"
        : metadata.isSymbolicLink()
          ? "symlink"
          : "other",
    size: metadata.size,
    modifiedAt: metadata.mtime.toISOString(),
    writable: root.writable
  };
}

export interface WorkspaceTerminal {
  readonly terminalId: string;
  readonly resizeSupported: boolean;
  readonly generation?: string;
  write(data: Buffer): void;
  resize(columns: number, rows: number): void;
  close(): void;
}

export interface WorkspaceTerminalFactory {
  readonly mode: WorkspaceFeature["terminal"];
  create(input: {
    terminalId: string;
    cwd: string;
    columns: number;
    rows: number;
    rootId: string;
    backend: "local" | "managed-ssh";
    onOutput: (stream: "stdout" | "stderr", data: Buffer) => void;
    onExit: (exitCode: number | null, signal: string | null) => void;
  }): WorkspaceTerminal | Promise<WorkspaceTerminal>;
}

export class DisabledTerminalFactory implements WorkspaceTerminalFactory {
  readonly mode = "none" as const;

  create(): WorkspaceTerminal {
    throw workspaceError("unavailable", "Interactive terminal is disabled on this Node.");
  }
}

export class ProcessTerminalFactory implements WorkspaceTerminalFactory {
  readonly mode = "pipe" as const;

  create(input: Parameters<WorkspaceTerminalFactory["create"]>[0]): WorkspaceTerminal {
    const invocation =
      process.platform === "win32"
        ? {
            executable: process.env.ComSpec ?? "powershell.exe",
            args: process.env.ComSpec ? [] : ["-NoLogo", "-NoProfile"]
          }
        : {
            executable: process.env.SHELL ?? "/bin/sh",
            args: ["-l"]
          };
    const child = spawn(invocation.executable, invocation.args, {
      cwd: input.cwd,
      detached: process.platform !== "win32",
      windowsHide: true,
      env: {
        ...process.env,
        COLUMNS: String(input.columns),
        LINES: String(input.rows),
        TERM: process.env.TERM ?? "xterm-256color"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdout.on("data", (data: Buffer) => input.onOutput("stdout", data));
    child.stderr.on("data", (data: Buffer) => input.onOutput("stderr", data));
    child.once("close", (code, signal) => input.onExit(code, signal));
    return new ProcessTerminal(input.terminalId, child);
  }
}

class ProcessTerminal implements WorkspaceTerminal {
  readonly resizeSupported = false;
  private closed = false;

  constructor(
    readonly terminalId: string,
    private readonly child: ChildProcess
  ) {}

  write(data: Buffer): void {
    if (this.closed || !this.child.stdin?.writable)
      throw workspaceError("conflict", "Terminal is no longer writable.");
    this.child.stdin.write(data);
  }

  resize(): void {
    // Pipe mode preserves the protocol surface; a PTY adapter can implement resize.
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    terminateProcessTree(this.child, false);
    setTimeout(() => terminateProcessTree(this.child, true), 1000).unref();
  }
}

interface BufferedTerminal {
  sessionId: string;
  terminal: WorkspaceTerminal;
  sequence: number;
  frames: Array<Extract<WorkspaceResponse, { type: "terminal.output" | "terminal.exit" }>>;
  bufferedBytes: number;
  emit: (event: WorkspaceResponse) => void;
}

export interface WorkspaceRuntimeOptions {
  roots: LocalRoot[];
  terminalFactory?: WorkspaceTerminalFactory;
  maxFileChunkBytes?: number;
  maxTerminalFrameBytes?: number;
  generation?: string;
  nodeId?: string;
  accountId?: string;
  maxSessions?: number;
  maxTerminals?: number;
}

export class WorkspaceRuntime {
  private readonly roots = new Map<string, LocalRoot>();
  private readonly sessions = new Map<string, WorkspaceSessionBinding>();
  private readonly terminals = new Map<string, BufferedTerminal>();
  private readonly terminalFactory: WorkspaceTerminalFactory;
  readonly feature: WorkspaceFeature;
  private readonly options: WorkspaceRuntimeOptions;
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly fileQueues = new Map<string, Promise<unknown>>();
  private readonly pendingCounts = new Map<string, number>();
  private readonly uploads = new Map<string, FileUpload>();
  private uploadBase: Promise<string> | undefined;
  private uploadJanitor: NodeJS.Timeout | undefined;

  constructor(options: WorkspaceRuntimeOptions) {
    this.options = options;
    this.terminalFactory = options.terminalFactory ?? new DisabledTerminalFactory();
    this.updateRoots(options.roots);
    this.feature = {
      protocolVersion: "0.1",
      files: true,
      terminal: this.terminalFactory.mode,
      maxFileChunkBytes: options.maxFileChunkBytes ?? DEFAULT_MAX_FILE_CHUNK_BYTES,
      maxTerminalFrameBytes: options.maxTerminalFrameBytes ?? DEFAULT_MAX_TERMINAL_FRAME_BYTES,
      maxFileUploadBytes: MAX_FILE_UPLOAD_BYTES,
      ...(options.generation ? { generation: options.generation } : {})
    };
  }

  updateRoots(roots: LocalRoot[]): void {
    const previous = new Map(this.roots);
    this.roots.clear();
    for (const root of roots) this.roots.set(root.rootId, { ...root });
    for (const session of this.sessions.values()) {
      const before = previous.get(session.rootId), after = this.roots.get(session.rootId);
      if (!after || (before && (before.path !== after.path || before.writable !== after.writable)))
        this.closeSession(session.sessionId, "root changed");
    }
  }

  openSession(binding: WorkspaceSessionBinding, emit: (event: WorkspaceResponse) => void): void {
    if (this.options.generation && (binding.generation !== this.options.generation
      || binding.nodeId !== this.options.nodeId || binding.accountId !== this.options.accountId
      || !binding.userId || binding.audience !== "adc:workspace" || !binding.authorizationVersion))
      throw workspaceError("denied", "Workspace identity or Node generation is invalid.");
    if (!this.sessions.has(binding.sessionId) && this.sessions.size >= (this.options.maxSessions ?? 16))
      throw workspaceError("unavailable", "Workspace session limit reached.");
    const previous = this.sessions.get(binding.sessionId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(binding))
      throw workspaceError("conflict", "Workspace session identity changed.");
    if (Date.parse(binding.expiresAt) <= Date.now())
      throw workspaceError("denied", "Workspace session has expired.");
    const root = this.roots.get(binding.rootId);
    if (!root) throw workspaceError("denied", "Workspace root is not locally available.");
    if (binding.mode === "read-write" && !root.writable)
      throw workspaceError("denied", "Workspace root is read-only.");
    if (binding.terminal && this.terminalFactory.mode === "none")
      throw workspaceError("unavailable", "Interactive terminal is not available.");
    this.sessions.set(binding.sessionId, binding);
    if (!this.expiryTimers.has(binding.sessionId)) {
      const timer = setTimeout(() => this.closeSession(binding.sessionId, "expired"),
        Math.max(0, Date.parse(binding.expiresAt) - Date.now()));
      timer.unref();
      this.expiryTimers.set(binding.sessionId, timer);
    }
    for (const terminal of this.terminals.values()) {
      if (terminal.sessionId === binding.sessionId) terminal.emit = emit;
    }
  }

  closeSession(sessionId: string, reason = "session closed"): void {
    void reason;
    this.sessions.delete(sessionId);
    clearTimeout(this.expiryTimers.get(sessionId));
    this.expiryTimers.delete(sessionId);
    for (const [id, upload] of this.uploads) {
      if (upload.sessionId === sessionId) void this.abortUpload(id);
    }
    for (const [terminalId, terminal] of this.terminals) {
      if (terminal.sessionId !== sessionId) continue;
      terminal.terminal.close();
      this.terminals.delete(terminalId);
    }
  }

  close(): void {
    clearInterval(this.uploadJanitor);
    for (const sessionId of [...this.sessions.keys()])
      this.closeSession(sessionId, "workspace runtime closing");
  }

  async handle(
    sessionId: string,
    input: WorkspaceRequest,
    emit: (event: WorkspaceResponse) => void
  ): Promise<Extract<WorkspaceResponse, { type: "response" }>> {
    const count = this.pendingCounts.get(sessionId) ?? 0;
    if (count >= 32) return { type: "response", requestId: input.requestId, ok: false,
      error: { code: "unavailable", message: "Workspace request queue is full.", retryable: true } };
    this.pendingCounts.set(sessionId, count + 1);
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(() => this.handleSerial(sessionId, input, emit));
    this.queues.set(sessionId, operation);
    try { return await operation; }
    finally {
      this.pendingCounts.set(sessionId, (this.pendingCounts.get(sessionId) ?? 1) - 1);
      if (this.queues.get(sessionId) === operation) {
        this.queues.delete(sessionId);
        this.pendingCounts.delete(sessionId);
      }
    }
  }

  private async handleSerial(
    sessionId: string, input: WorkspaceRequest, emit: (event: WorkspaceResponse) => void
  ): Promise<Extract<WorkspaceResponse, { type: "response" }>> {
    const request = WorkspaceRequestSchema.parse(input);
    try {
      const result = await this.execute(sessionId, request, emit);
      return { type: "response", requestId: request.requestId, ok: true, result };
    } catch (error: any) {
      const code =
        error?.workspaceCode ??
        (error?.name === "ZodError"
          ? "invalid_request"
          : error?.code === "ENOENT"
            ? "not_found"
            : ["EACCES", "EPERM"].includes(error?.code)
              ? "denied"
              : "internal");
      return {
        type: "response",
        requestId: request.requestId,
        ok: false,
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
          retryable: error?.retryable === true
        }
      };
    }
  }

  private binding(sessionId: string): { binding: WorkspaceSessionBinding; root: LocalRoot } {
    const binding = this.sessions.get(sessionId);
    if (!binding) throw workspaceError("denied", "Workspace session is not open.");
    if (Date.parse(binding.expiresAt) <= Date.now()) {
      this.closeSession(sessionId, "expired");
      throw workspaceError("denied", "Workspace session has expired.");
    }
    const root = this.roots.get(binding.rootId);
    if (!root) throw workspaceError("denied", "Workspace root is no longer available.");
    return { binding, root };
  }

  private async execute(
    sessionId: string,
    request: WorkspaceRequest,
    emit: (event: WorkspaceResponse) => void
  ): Promise<unknown> {
    const { binding, root } = this.binding(sessionId);
    if (request.type.startsWith("file.upload.") && binding.mode !== "read-write")
      throw workspaceError("denied", "Workspace session is read-only.");
    switch (request.type) {
      case "file.upload.begin":
        return this.beginUpload(sessionId, root, request);
      case "file.upload.chunk": {
        const upload = this.upload(sessionId, request.uploadId);
        const data = Buffer.from(request.dataBase64, "base64");
        if (!data.length || data.length > this.feature.maxFileChunkBytes
          || request.offset !== upload.offset || upload.offset + data.length > upload.size)
          throw workspaceError("invalid_request", "Upload chunk or offset is invalid.");
        const handle = await open(upload.file, constants.O_WRONLY | constants.O_NOFOLLOW);
        try {
          let written = 0;
          while (written < data.length) {
            const part = await handle.write(data, written, data.length - written, upload.offset + written);
            if (!part.bytesWritten) throw workspaceError("internal", "Upload made no progress.");
            written += part.bytesWritten;
          }
          upload.offset += data.length;
        } finally { await handle.close(); }
        return { offset: upload.offset };
      }
      case "file.upload.abort":
        this.upload(sessionId, request.uploadId);
        await this.abortUpload(request.uploadId);
        return { aborted: true };
      case "file.upload.commit": {
        const upload = this.upload(sessionId, request.uploadId);
        if (upload.offset !== upload.size) throw workspaceError("conflict", "Upload is incomplete.");
        try {
          return await this.write(root, upload.path, upload.file, upload.ifMatch, upload.createOnly, sessionId, request.uploadId);
        } finally { await this.abortUpload(request.uploadId); }
      }
      case "file.list":
        return this.list(root, request.path, request.cursor, request.limit);
      case "file.stat":
        return this.stat(root, request.path);
      case "file.read":
        return this.read(root, request.path, request.offset, request.length);
      case "file.write":
        if (binding.mode !== "read-write")
          throw workspaceError("denied", "Workspace session is read-only.");
        return this.write(
          root,
          request.path,
          request.dataBase64,
          request.ifMatch,
          request.createOnly,
          sessionId
        );
      case "terminal.create":
        if (!binding.terminal)
          throw workspaceError("denied", "Terminal access was not granted to this session.");
        return this.createTerminal(
          sessionId,
          root,
          request.cwd,
          request.columns,
          request.rows,
          request.backend ?? "local",
          emit
        );
      case "terminal.attach":
        return this.attachTerminal(sessionId, request.terminalId, request.afterSequence, emit);
      case "terminal.input":
        return this.inputTerminal(sessionId, request.terminalId, request.dataBase64);
      case "terminal.resize":
        return this.resizeTerminal(sessionId, request.terminalId, request.columns, request.rows);
      case "terminal.close":
        return this.closeTerminal(sessionId, request.terminalId);
    }
  }

  private async list(root: LocalRoot, path: string, cursor: string | undefined, limit: number) {
    const directory = await resolveResourcePath(root, path, "read");
    if (!(await stat(directory)).isDirectory())
      throw workspaceError("invalid_request", "Workspace path is not a directory.");
    const after = parseCursor(cursor);
    const names: string[] = [];
    for await (const entry of await opendir(directory)) {
      if (names.length >= 10000)
        throw workspaceError("unavailable", "Directory exceeds the bounded Workspace listing limit.");
      names.push(entry.name);
    }
    names.sort();
    const start = after ? names.findIndex((name) => name > after) : 0;
    const selected = names.slice(
      start < 0 ? names.length : start,
      (start < 0 ? names.length : start) + limit
    );
    const entries: WorkspaceEntry[] = [];
    for (const name of selected) {
      const child = relativeChild(path, name);
      try {
        entries.push(await entryFor(root, child, name));
      } catch {
        // Protected paths and escaping symlinks stay invisible to workspace clients.
      }
    }
    const last = selected.at(-1);
    return {
      entries,
      nextCursor: last && names.some((name) => name > last) ? cursorAfter(last) : null
    };
  }

  private async stat(root: LocalRoot, path: string): Promise<WorkspaceFileStat> {
    const entry = await entryFor(root, path);
    const target = await resolveResourcePath(root, path, "read");
    const metadata = await lstat(target);
    return { ...entry, version: versionFor(metadata) };
  }

  private async read(root: LocalRoot, path: string, offset: number, length: number) {
    if (length > this.feature.maxFileChunkBytes)
      throw workspaceError("invalid_request", "Requested file chunk exceeds the Node limit.");
    const target = await resolveResourcePath(root, path, "read");
    const handle = await open(
      target,
      process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile())
        throw workspaceError("invalid_request", "Workspace path is not a regular file.");
      const bytes = Math.max(0, Math.min(length, metadata.size - offset));
      const buffer = Buffer.alloc(bytes);
      const result = bytes ? await handle.read(buffer, 0, bytes, offset) : { bytesRead: 0 };
      return {
        path,
        offset,
        bytes: result.bytesRead,
        totalBytes: metadata.size,
        eof: offset + result.bytesRead >= metadata.size,
        version: versionFor(metadata),
        dataBase64: buffer.subarray(0, result.bytesRead).toString("base64")
      };
    } finally {
      await handle.close();
    }
  }

  private async write(
    root: LocalRoot,
    path: string,
    dataBase64: string,
    ifMatch: string | undefined,
    createOnly: boolean,
    writeSessionId?: string,
    uploadId?: string
  ) {
    const key = resolve(root.path, path);
    const work = (this.fileQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(
      () => this.writeSerial(root, path, dataBase64, ifMatch, createOnly, writeSessionId, uploadId));
    this.fileQueues.set(key, work);
    try { return await work; }
    finally { if (this.fileQueues.get(key) === work) this.fileQueues.delete(key); }
  }

  private async writeSerial(
    root: LocalRoot, path: string, dataBase64: string, ifMatch: string | undefined, createOnly: boolean,
    writeSessionId?: string,
    uploadId?: string
  ) {
    const data = uploadId ? null : Buffer.from(dataBase64, "base64");
    if (data && data.byteLength > this.feature.maxFileChunkBytes)
      throw workspaceError("invalid_request", "File write exceeds the Node chunk limit.");
    const target = await resolveResourcePath(root, path, "write");
    const parentBefore = await lstat(dirname(target));
    let currentVersion: string | undefined;
    try {
      currentVersion = versionFor(await lstat(target));
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (createOnly && currentVersion)
      throw workspaceError("conflict", "Workspace file already exists.");
    if (ifMatch !== undefined && ifMatch !== currentVersion)
      throw workspaceError("conflict", "Workspace file changed since it was read.");
    const temporary = resolve(
      dirname(target),
      `.${basename(target)}.${randomBytes(16).toString("hex")}.workspace.tmp`
    );
    try {
      const handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      );
      try {
        if (data) await handle.writeFile(data);
        else {
          const source = await open(dataBase64, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const chunk = Buffer.alloc(this.feature.maxFileChunkBytes);
            let offset = 0;
            while (true) {
              const read = await source.read(chunk, 0, chunk.length, offset);
              if (!read.bytesRead) break;
              if (offset + read.bytesRead > MAX_FILE_UPLOAD_BYTES)
                throw workspaceError("invalid_request", "Upload exceeds the Node limit.");
              let written = 0;
              while (written < read.bytesRead) {
                const part = await handle.write(chunk, written, read.bytesRead - written, offset + written);
                if (!part.bytesWritten) throw workspaceError("internal", "Upload commit made no progress.");
                written += part.bytesWritten;
              }
              offset += read.bytesRead;
            }
            if (offset !== this.upload(writeSessionId!, uploadId!).size)
              throw workspaceError("conflict", "Upload bytes changed before commit.");
          } finally { await source.close(); }
        }
        // Preserve permissions of an existing file (including executable bits).
        const mode = await lstat(target).then(value => value.mode & 0o777).catch(() => 0o600);
        await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const checked = await resolveResourcePath(root, path, "write");
      const parentAfter = await lstat(dirname(checked));
      if (
        checked !== target ||
        parentBefore.dev !== parentAfter.dev ||
        parentBefore.ino !== parentAfter.ino
      )
        throw workspaceError("conflict", "Workspace parent changed during write.", true);
      const latestVersion = await lstat(target)
        .then(versionFor)
        .catch((error: any) => {
          if (error?.code === "ENOENT") return undefined;
          throw error;
        });
      if (latestVersion !== currentVersion)
        throw workspaceError("conflict", "Workspace file changed during write.", true);
      if (writeSessionId) this.binding(writeSessionId);
      if (uploadId) this.upload(writeSessionId!, uploadId);
      if (createOnly) {
        await link(temporary, target);
      } else {
        await rename(temporary, target);
      }
      await syncDirectory(dirname(target));
      const metadata = await lstat(target);
      return { bytesWritten: metadata.size, version: versionFor(metadata) };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  private upload(sessionId: string, id: string): FileUpload {
    const upload = this.uploads.get(id);
    if (!upload || upload.sessionId !== sessionId)
      throw workspaceError("not_found", "Upload is unavailable or expired.");
    return upload;
  }

  private async abortUpload(id: string): Promise<void> {
    const upload = this.uploads.get(id);
    if (!upload) return;
    this.uploads.delete(id);
    clearTimeout(upload.timer);
    await rm(upload.directory, { recursive: true, force: true }).catch(() => {});
  }

  private async beginUpload(sessionId: string, root: LocalRoot,
    request: Extract<WorkspaceRequest, { type: "file.upload.begin" }>) {
    if (!request.ifMatch && !request.createOnly)
      throw workspaceError("invalid_request", "Upload requires an original version or createOnly.");
    const reserved = [...this.uploads.values()].reduce((sum, value) => sum + value.size, 0);
    if (this.uploads.size >= 4 || reserved + request.size > 128 * 1024 * 1024)
      throw workspaceError("unavailable", "Workspace upload capacity reached.");
    await resolveResourcePath(root, request.path, "write");
    const base = await this.uploadDirectory();
    const directory = await mkdtemp(resolve(base, "stage-"));
    const file = resolve(directory, "body");
    try {
      const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await handle.close();
      this.binding(sessionId);
      // Other sessions can create uploads while filesystem calls are pending.
      const bytes = [...this.uploads.values()].reduce((sum, value) => sum + value.size, 0);
      if (this.uploads.size >= 4 || bytes + request.size > 128 * 1024 * 1024)
        throw workspaceError("unavailable", "Workspace upload capacity reached.");
      const id = `upl_${randomBytes(16).toString("hex")}`;
      const timer = setTimeout(() => { void this.abortUpload(id); }, 300_000);
      timer.unref();
      this.uploads.set(id, { sessionId, path: request.path, size: request.size, offset: 0,
        ifMatch: request.ifMatch, createOnly: request.createOnly, directory, file, timer });
      return { uploadId: id, maxChunkBytes: this.feature.maxFileChunkBytes, expiresInSeconds: 300 };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private uploadDirectory(): Promise<string> {
    this.uploadBase ??= (async () => {
      const base = resolve(tmpdir(), `adc-workspace-uploads-${process.getuid?.() ?? "user"}`);
      await mkdir(base, { mode: 0o700 }).catch((error: any) => { if (error.code !== "EEXIST") throw error; });
      const metadata = await lstat(base);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()
        || (process.getuid && (metadata.uid !== process.getuid() || (metadata.mode & 0o077) !== 0)))
        throw workspaceError("denied", "Workspace upload directory is not private.");
      const sweep = async () => {
        const directory = await opendir(base);
        let scanned = 0;
        for await (const entry of directory) {
          if (++scanned > 1024) break;
          if (!entry.isDirectory() || !/^stage-[A-Za-z0-9]+$/.test(entry.name)) continue;
          const path = resolve(base, entry.name);
          const age = await lstat(path).then(value => Date.now() - value.mtimeMs).catch(() => 0);
          if (age > 300_000) await rm(path, { recursive: true, force: true }).catch(() => {});
        }
      };
      await sweep();
      this.uploadJanitor = setInterval(() => { void sweep().catch(() => {}); }, 60_000);
      this.uploadJanitor.unref();
      return base;
    })();
    return this.uploadBase;
  }

  private async createTerminal(
    sessionId: string,
    root: LocalRoot,
    cwdPath: string,
    columns: number,
    rows: number,
    backend: "local" | "managed-ssh",
    emit: (event: WorkspaceResponse) => void
  ) {
    if (this.terminals.size >= (this.options.maxTerminals ?? 16))
      throw workspaceError("unavailable", "Terminal limit reached.");
    const cwd = await resolveResourcePath(root, cwdPath, "read");
    if (!(await stat(cwd)).isDirectory())
      throw workspaceError("invalid_request", "Terminal cwd is not a directory.");
    const terminalId = `term_t${randomBytes(18).toString("base64url").toLowerCase()}`;
    const record: BufferedTerminal = {
      sessionId,
      terminal: undefined as unknown as WorkspaceTerminal,
      sequence: 0,
      frames: [],
      bufferedBytes: 0,
      emit
    };
    const append = (
      frame: Extract<WorkspaceResponse, { type: "terminal.output" | "terminal.exit" }>
    ) => {
      record.frames.push(frame);
      record.bufferedBytes +=
        frame.type === "terminal.output" ? Buffer.byteLength(frame.dataBase64, "base64") : 0;
      while (record.frames.length > 1 && (record.bufferedBytes > MAX_TERMINAL_BUFFER_BYTES || record.frames.length > 1024)) {
        const removed = record.frames.shift()!;
        if (removed.type === "terminal.output")
          record.bufferedBytes -= Buffer.byteLength(removed.dataBase64, "base64");
      }
      record.emit(frame);
    };
    record.terminal = await this.terminalFactory.create({
      terminalId,
      cwd,
      columns,
      rows,
      rootId: root.rootId,
      backend,
      onOutput: (stream, data) => {
        for (
          let offset = 0;
          offset < data.byteLength;
          offset += this.feature.maxTerminalFrameBytes
        ) {
          append({
            type: "terminal.output",
            terminalId,
            sequence: ++record.sequence,
            stream,
            dataBase64: data
              .subarray(offset, offset + this.feature.maxTerminalFrameBytes)
              .toString("base64")
          });
        }
      },
      onExit: (exitCode, signal) => {
        append({
          type: "terminal.exit",
          terminalId,
          sequence: ++record.sequence,
          exitCode,
          signal
        });
      }
    });
    if (!this.sessions.has(sessionId)) {
      record.terminal.close();
      throw workspaceError("denied", "Workspace expired while opening terminal.");
    }
    this.terminals.set(terminalId, record);
    return {
      terminalId,
      mode: this.terminalFactory.mode,
      resizeSupported: record.terminal.resizeSupported,
      cwd,
      generation: record.terminal.generation ?? this.options.generation
    };
  }

  private terminal(sessionId: string, terminalId: string): BufferedTerminal {
    const terminal = this.terminals.get(terminalId);
    if (!terminal || terminal.sessionId !== sessionId)
      throw workspaceError("not_found", "Terminal session was not found.");
    return terminal;
  }

  private attachTerminal(
    sessionId: string,
    terminalId: string,
    afterSequence: number,
    emit: (event: WorkspaceResponse) => void
  ) {
    const terminal = this.terminal(sessionId, terminalId);
    terminal.emit = emit;
    const frames = terminal.frames.filter((frame) => frame.sequence > afterSequence);
    for (const frame of frames) emit(frame);
    return {
      terminalId,
      replayedFrames: frames.length,
      latestSequence: terminal.sequence,
      resizeSupported: terminal.terminal.resizeSupported,
      generation: terminal.terminal.generation ?? this.options.generation,
      outputGap: !!terminal.frames.length && afterSequence < terminal.frames[0]!.sequence - 1
    };
  }

  private inputTerminal(sessionId: string, terminalId: string, dataBase64: string) {
    const data = Buffer.from(dataBase64, "base64");
    if (data.byteLength > this.feature.maxTerminalFrameBytes)
      throw workspaceError("invalid_request", "Terminal input frame exceeds the Node limit.");
    this.terminal(sessionId, terminalId).terminal.write(data);
    return { accepted: true, bytes: data.byteLength };
  }

  private resizeTerminal(sessionId: string, terminalId: string, columns: number, rows: number) {
    const terminal = this.terminal(sessionId, terminalId).terminal;
    if (!terminal.resizeSupported)
      throw workspaceError("unavailable", "This backend cannot resize a PTY.");
    terminal.resize(columns, rows);
    return { resized: terminal.resizeSupported, columns, rows };
  }

  private closeTerminal(sessionId: string, terminalId: string) {
    const terminal = this.terminal(sessionId, terminalId);
    terminal.terminal.close();
    this.terminals.delete(terminalId);
    return { closed: true };
  }
}
