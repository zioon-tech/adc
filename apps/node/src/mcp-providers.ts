import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import {
  CustomToolIdSchema,
  ErrorCodes,
  ProtocolError,
  ToolCapabilitySchema,
  type Invocation,
  type ToolCapability
} from "@adc/protocol";
import type { ExternalToolExecutor, LocalRoot } from "@adc/tool-runtime";
import type { McpProviderConfig } from "./config.ts";

interface ProviderClient {
  listTools(params?: {
    cursor?: string;
  }): Promise<{ tools: Tool[]; nextCursor?: string | undefined }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal; onprogress?: (progress: { progress: number; message?: string | undefined }) => void }
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export type McpProviderConnector = (
  config: McpProviderConfig,
  signal?: AbortSignal
) => Promise<ProviderClient>;

interface ProviderConnection {
  fingerprint: string;
  client: ProviderClient;
  tools: RegisteredMcpTool[];
  refreshedAt: number;
  executionContext?: "adc-v1";
}

interface RegisteredMcpTool {
  capability: ToolCapability;
  providerId: string;
  sourceToolName: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function sourceSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 64);
  return slug || "tool";
}

export function mcpToolId(
  providerId: string,
  sourceToolName: string,
  inputSchema: Record<string, unknown>,
  outputSchema?: Record<string, unknown>
): string {
  const schemaHash = fingerprint({
    sourceToolName,
    inputSchema,
    outputSchema: outputSchema ?? null
  }).slice(0, 8);
  return CustomToolIdSchema.parse(`mcp.${providerId}.${sourceSlug(sourceToolName)}.${schemaHash}`);
}

async function connectProvider(
  config: McpProviderConfig,
  signal?: AbortSignal
): Promise<ProviderClient> {
  const client = new Client({
    name: `adc-node-${config.providerId}`,
    version: "0.1.0"
  });
  const transport =
    config.transport === "stdio"
      ? new StdioClientTransport({
          command: config.package ? process.execPath : config.command,
          args: config.args,
          env: { ...getDefaultEnvironment(), ...config.env },
          ...(config.cwd ? { cwd: config.cwd } : {}),
          stderr: "inherit"
        })
      : new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: { headers: config.headers }
        });
  const abort = () => {
    void transport.close().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    await client.connect(transport as unknown as Transport);
    // MCP SDK 1.30 dispatches notifications in a microtask but handles results
    // synchronously. When both arrive in one read, the result removes the
    // progress handler before the last notification runs. Preserve wire order
    // through the public transport callback, without changing SDK internals.
    const wire = transport as unknown as Transport;
    const receive = wire.onmessage;
    wire.onmessage = (message, extra) => {
      if ("result" in message || "error" in message)
        queueMicrotask(() => receive?.(message, extra));
      else receive?.(message, extra);
    };
    signal?.throwIfAborted();
  } catch (error) {
    await bounded(transport.close(), 1_000).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  return {
    listTools: (params) => client.listTools(params),
    callTool: async (params, options) =>
      (await client.callTool(params, undefined, { ...options,
        ...(options?.onprogress ? { timeout: 30000, resetTimeoutOnProgress: true, maxTotalTimeout: 650000 } : {})
      })) as Record<string, unknown>,
    close: () => client.close()
  };
}

async function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("MCP Provider operation timed out.")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class McpProviderManager {
  onOutput?: (invocation: Invocation, payload: unknown) => void;
  private readonly connections = new Map<string, ProviderConnection>();
  private readonly tools = new Map<string, RegisteredMcpTool>();
  private readonly desired = new Map<string, string>();
  private readonly pending = new Map<
    string,
    { fingerprint: string; promise: Promise<void>; abort: AbortController }
  >();
  private readonly attempts = new Map<string, number>();
  private readonly closing = new Set<Promise<void>>();
  private readonly disposed = new WeakSet<ProviderClient>();
  private stopped = false;

  constructor(
    private readonly connector: McpProviderConnector = connectProvider,
    private readonly refreshIntervalMs = 30_000,
    private readonly discoveryTimeoutMs = 5_000
  ) {}

  // Scheduling never waits for third-party code; native access reload and heartbeats
  // continue even when an MCP server hangs during its handshake or tool discovery.
  schedule(configs: McpProviderConfig[], force = false): void {
    if (this.stopped) return;
    const next = new Map(configs.map((config) => [config.providerId, config]));
    this.desired.clear();
    for (const config of configs) this.desired.set(config.providerId, fingerprint(config));
    for (const [id, pending] of this.pending) {
      if (this.desired.get(id) !== pending.fingerprint) pending.abort.abort();
    }
    for (const [providerId, connection] of this.connections) {
      const config = next.get(providerId);
      if (!config || connection.fingerprint !== fingerprint(config)) {
        this.connections.delete(providerId);
        this.dispose(connection.client);
      }
    }
    this.rebuildTools();
    for (const config of configs) {
      const existing = this.connections.get(config.providerId);
      const key = fingerprint(config);
      if (this.pending.has(config.providerId)) continue;
      if (!force && Date.now() - (this.attempts.get(key) ?? 0) < this.refreshIntervalMs) {
        continue;
      }
      this.attempts.set(key, Date.now());
      const abort = new AbortController();
      const promise = this.discover(config, existing, abort).finally(() => {
        this.pending.delete(config.providerId);
      });
      this.pending.set(config.providerId, { fingerprint: key, promise, abort });
    }
    for (const key of this.attempts.keys()) {
      if (![...this.desired.values()].includes(key)) this.attempts.delete(key);
    }
  }

  async update(configs: McpProviderConfig[], force = false): Promise<void> {
    this.schedule(configs, force);
    await Promise.all([...this.pending.values()].map((entry) => entry.promise));
    await Promise.all(this.closing);
  }

  private async discover(
    config: McpProviderConfig,
    existing: ProviderConnection | undefined,
    abort: AbortController
  ): Promise<void> {
    let client: ProviderClient | undefined;
    let expired = false;
    const timer = setTimeout(() => abort.abort(), this.discoveryTimeoutMs);
    let rejectAbort: () => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new Error("MCP Provider discovery cancelled or timed out."));
      abort.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    try {
      const operation = (async () => {
        client = existing?.client ?? (await this.connector(config, abort.signal));
        if (expired || abort.signal.aborted) {
          this.dispose(client);
          throw new Error("Provider discovery expired.");
        }
        const discovered: Tool[] = [];
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          abort.signal.throwIfAborted();
          const page = await client.listTools(cursor ? { cursor } : undefined);
          discovered.push(...page.tools);
          cursor = page.nextCursor;
          if (discovered.length > 512 || cursors.size >= 32 || (cursor && cursors.has(cursor))) {
            throw new Error("MCP Provider tool discovery limit exceeded.");
          }
          if (cursor) cursors.add(cursor);
        } while (cursor);
        const tools = discovered.flatMap((tool) => {
          const inputSchema = tool.inputSchema as Record<string, unknown>;
          const outputSchema = tool.outputSchema as Record<string, unknown> | undefined;
          try {
            new AjvJsonSchemaValidator().getValidator(inputSchema as JsonSchemaType);
          } catch {
            return [];
          }
          const capability = ToolCapabilitySchema.safeParse({
            name: mcpToolId(config.providerId, tool.name, inputSchema, outputSchema),
            version: "1.0.0",
            risk: "execute",
            sandboxProfiles: ["full-trust"],
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema,
            ...(outputSchema ? { outputSchema } : {}),
            ...(tool._meta?.["adc/output"] === 1 ? { outputStreaming: true } : {}),
            provider: {
              kind: "mcp",
              providerId: config.providerId,
              providerName: config.name,
              sourceToolName: tool.name
            }
          });
          return capability.success
            ? [
                {
                  capability: capability.data,
                  providerId: config.providerId,
                  sourceToolName: tool.name
                }
              ]
            : [];
        });
        return {
          fingerprint: fingerprint(config),
          client,
          tools,
          refreshedAt: Date.now(),
          ...(config.executionContext ? { executionContext: config.executionContext } : {})
        };
      })();
      const connection = await Promise.race([operation, cancelled]);
      if (this.stopped || this.desired.get(config.providerId) !== connection.fingerprint) {
        this.dispose(connection.client);
        return;
      }
      this.connections.set(config.providerId, connection);
    } catch (error) {
      if (this.connections.get(config.providerId) === existing)
        this.connections.delete(config.providerId);
      if (client) this.dispose(client);
      console.error(
        JSON.stringify({
          level: "warn",
          component: "adc-node",
          providerId: config.providerId,
          message: "MCP Provider discovery failed",
          error: error instanceof Error ? error.message : String(error)
        })
      );
    } finally {
      expired = true;
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", rejectAbort);
      this.rebuildTools();
    }
  }

  capabilities(): ToolCapability[] {
    return [...this.tools.values()]
      .map((tool) => tool.capability)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  supportsOutput(toolId: string): boolean {
    return this.tools.get(toolId)?.capability.outputStreaming === true;
  }

  readonly execute: ExternalToolExecutor = async (toolId, args, signal, invocation, roots) => {
    const tool = this.tools.get(toolId);
    if (!tool) {
      throw new ProtocolError(
        ErrorCodes.DENIED,
        "MCP tool is not currently registered on this device",
        false,
        { toolId }
      );
    }
    const connection = this.connections.get(tool.providerId);
    if (!connection) {
      throw new ProtocolError(ErrorCodes.OFFLINE, "MCP Provider is unavailable", true, {
        providerId: tool.providerId
      });
    }
    if (connection.executionContext && !invocation)
      throw new ProtocolError(
        ErrorCodes.DENIED,
        "Validated ADC invocation context is required.",
        false
      );
    const root = roots?.find((root) => root.rootId === args.rootId);
    if (connection.executionContext && (!root || !root.writable))
      throw new ProtocolError(ErrorCodes.DENIED, "A current writable ADC root is required.", false);
    const result = await connection.client.callTool(
      {
        name: tool.sourceToolName,
        arguments: connection.executionContext
          ? { ...args, _adcContext: providerExecutionContext(invocation!, root!) }
          : args
      },
      tool.capability.outputStreaming && invocation ? {
          ...(signal ? { signal } : {}),
          onprogress: (progress: { progress: number; message?: string | undefined }) => {
            if (progress.message) this.onOutput?.(invocation, JSON.parse(progress.message));
          }
        } : signal ? { signal } : undefined
    );
    return {
      output: result as Record<string, unknown>,
      artifactRefs: [],
      succeeded: result.isError !== true
    };
  };

  async close(): Promise<void> {
    this.stopped = true;
    for (const entry of this.pending.values()) entry.abort.abort();
    await Promise.all([...this.pending.values()].map((entry) => entry.promise));
    const connections = [...this.connections.values()];
    this.connections.clear();
    this.tools.clear();
    for (const connection of connections) this.dispose(connection.client);
    await Promise.all(this.closing);
  }

  private dispose(client: ProviderClient): void {
    if (this.disposed.has(client)) return;
    this.disposed.add(client);
    const operation = bounded(
      Promise.resolve().then(() => client.close()),
      1_000
    ).catch(() => {});
    this.closing.add(operation);
    void operation.finally(() => this.closing.delete(operation));
  }

  private rebuildTools(): void {
    this.tools.clear();
    for (const connection of this.connections.values()) {
      for (const tool of connection.tools) this.tools.set(tool.capability.name, tool);
    }
  }
}

function providerExecutionContext(
  invocation: Invocation,
  root: LocalRoot
): Record<string, unknown> {
  return {
    version: 1,
    accountId: invocation.accountId,
    actor: invocation.actor,
    invocationId: invocation.invocationId,
    target: invocation.target,
    root: { rootId: root.rootId, path: root.path, writable: root.writable },
    ...(invocation.delegation ? { delegation: invocation.delegation } : {})
  };
}
