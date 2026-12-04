import { createHash } from "node:crypto";
import { readInvocationOutput } from "./invocation-output.ts";
export type { InvocationOutput } from "./invocation-output.ts";
import type {
  Accounts,
  DeviceShare,
  Invitation,
  InvitationCreated,
  Team,
  TeamMember
} from "./collaboration.ts";
export type {
  Accounts,
  DeviceShare,
  Invitation,
  InvitationCreated,
  Team,
  TeamMember,
  TeamRole,
  CollaborationScope
} from "./collaboration.ts";
import {
  ControlPlaneTools,
  ErrorSchema,
  FileTransferArgsSchema,
  InvocationSchema,
  WaitMsSchema,
  ResultSchema,
  absolutePathForToolArgs,
  createId,
  isBuiltinTool,
  isSideEffectTool,
  rootForAbsolutePath,
  type AdcError,
  type CapabilityAdvertisement,
  type Invocation,
  type InvocationResult,
  type NodePlatform,
  type PolicyDecision,
  type ToolCapability,
  type ToolId
} from "../../protocol/src/index.ts";
import type { CollaborationScope, Delegation } from "../../protocol/src/index.ts";
import { WorkspaceSessionCreatedSchema, type WorkspaceSessionCreate,
  type WorkspaceSessionCreated } from "../../protocol/src/workspace.ts";

type Fetch = typeof globalThis.fetch;

export interface InvocationContext {
  accountId: string;
  actorId: string;
  grantId: string;
  projectId?: string;
  nodeIds?: string[];
  nodes?: Array<{
    nodeId: string;
    label: string;
    description?: string;
    platform: NodePlatform;
    lastSeenAt?: string;
    access?: {
      kind: "shared" | "team";
      bindingId?: string;
      execution: CollaborationScope["execution"];
    };
  }>;
  allowedTools?: ToolId[];
  toolNodeIds?: Partial<Record<ToolId, string[]>>;
  toolDefinitions?: Partial<Record<ToolId, ToolCapability>>;
  rootAccess?: "selected" | "all";
  rootsByNode?: Record<string, string[]>;
  resourcesByNode?: Record<string, Array<{ rootId: string; path?: string }>>;
  rootIds: string[];
}

export type AccessProfile = "read-only" | "workspace-write" | "approve-required" | "unattended";
export type ApprovalPolicy = "never" | "writes" | "execute" | "always";

export interface NodeAccessPolicy {
  rootAccess: "selected" | "all";
  rootIds: string[];
  readOnlyRootIds: string[];
  allowExecution: boolean;
  maxConcurrency: number;
}

export interface NodeDispatch {
  dispatchId: string;
  leaseToken: string;
  invocation: Invocation;
  policyDecision: PolicyDecision;
}

export interface NodePollResponse {
  dispatch: NodeDispatch | null;
  maxConcurrency?: number;
  longPoll?: boolean;
  inlineAckSupported?: boolean;
  acknowledgement?: {
    acknowledged: true;
    cancelRequested: boolean;
    leaseExpiresAt: string;
  };
  update?: NodeReleaseUpdate;
}

export interface NodeReleaseSummary {
  version: string;
  runtimeVersion: string;
  buildId: string;
}

export type NodeReleaseUpdate =
  | {
      state: "current" | "update_available" | "ahead";
      currentBuildId: string | null;
      currentVersion?: string;
      latest: NodeReleaseSummary;
    }
  | {
      state: "unknown";
      currentBuildId: string | null;
      currentVersion?: string;
      reason: "release_unavailable" | "version_unreported" | "build_unreported";
      latest?: NodeReleaseSummary;
    };

export interface ManagedNode {
  nodeId: string;
  accountId: string;
  label: string;
  /** Free-form owner note shown to harness plugins and consoles. */
  description?: string;
  platform: NodePlatform;
  status: "active" | "revoked";
  accessPolicy?: NodeAccessPolicy;
  revision?: number;
  capability?: CapabilityAdvertisement;
  effectiveCapability?: CapabilityAdvertisement;
  lastSeenAt?: string;
  createdAt: string;
  deletedAt?: string;
  online: boolean;
  update?: NodeReleaseUpdate;
  resourceClass?: "physical" | "managed" | "platform";
  resourceAuthorization?: Delegation;
}

export interface AccessSettings {
  name: string;
  projectId?: string;
  profile: AccessProfile;
  nodeIds: string[];
  rootAccess: "selected" | "all";
  rootIds: string[];
  approvalPolicy?: ApprovalPolicy;
  allowedTools: ToolId[];
  resourceBindings?: Array<{ nodeId: string; bindingId: string }>;
}

export interface AgentAccess extends AccessSettings {
  grantId: string;
  accountId: string;
  actorId: string;
  revision?: number;
  createdAt: string;
  revokedAt?: string;
  deletedAt?: string;
  resourcesByNode?: Record<string, Array<{ rootId: string; path?: string }>>;
}

export interface CliConnection {
  credentialId: string;
  accountId: string;
  grantId: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface OAuthConnection {
  clientId: string;
  grantId: string;
  createdAt: string;
  revokedAt: string | null;
}

/** Owner-level personal access token for headless management clients. */
export interface OwnerPat {
  patId: string;
  accountId: string;
  label: string;
  readOnly: boolean;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface Project {
  projectId: string;
  accountId: string;
  label: string;
  createdAt: string;
  revision?: number;
}

export interface ProjectRoot {
  rootId: string;
  projectId: string;
  nodeId: string;
  path?: string;
  label: string;
  writable: boolean;
  createdAt: string;
  revision?: number;
}

export interface PendingApproval {
  approvalId: string;
  accountId: string;
  invocation: Invocation;
  nodeId: string;
  path?: string;
  placementReason: string;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
}

export type AuditCategory =
  "dispatch" | "approval" | "task" | "node" | "grant" | "credential" | "oauth";

export interface AuditPage {
  events: unknown[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ApprovalPage {
  approvals: PendingApproval[];
  nextCursor: string | null;
  hasMore: boolean;
  pendingCount: number;
}

export interface NodeInstallation {
  available: boolean;
  controlPlaneUrl?: string;
  downloadUrl?: string;
  installerUrl?: string;
  windowsInstallerUrl?: string;
  androidPreviewUrl?: string;
  latest?: NodeReleaseSummary;
}

export function defaultTarget(context: InvocationContext, tool?: string): Invocation["target"] {
  if (context.projectId) return { projectId: context.projectId };
  const nodes = context.nodeIds ?? [];
  if (
    nodes.length === 1 ||
    (nodes.length > 0 && tool !== undefined && isBuiltinTool(tool) && ControlPlaneTools.has(tool))
  )
    return { nodeId: nodes[0]! };
  throw new Error(
    nodes.length
      ? "Multiple devices are authorized; specify a target node."
      : "No device is authorized."
  );
}

function absolutePathTarget(context: InvocationContext): Invocation["target"] {
  const nodes = context.nodeIds ?? [];
  if (nodes.length === 1) return { nodeId: nodes[0]! };
  throw new Error(
    nodes.length
      ? "Multiple devices are authorized; specify target.nodeId for an absolute path."
      : "No device is authorized."
  );
}

export function buildInvocation(input: {
  invocationId?: string;
  context: InvocationContext;
  tool: string;
  args: unknown;
  target?: { nodeId: string } | { projectId: string; affinity?: string };
  source: "http" | "cli" | "mcp" | "sdk" | "skill" | "internal";
  idempotencyKey?: string;
  timeoutMs?: number;
  executionTimeoutMs?: number;
  intent?: string;
  controlSessionId?: string;
}): Invocation {
  const issuedAt = new Date();
  const tool = input.tool;
  if (isSideEffectTool(tool) && !input.idempotencyKey) {
    throw new Error("idempotencyKey is required for side-effecting tools");
  }
  const args = (input.args ?? {}) as Record<string, unknown>;
  const absolutePath = absolutePathForToolArgs(tool, args);
  const transferTarget =
    tool === "file.transfer"
      ? (() => {
          const transfer = FileTransferArgsSchema.parse(input.args);
          return {
            nodeId:
              "nodeId" in transfer.source ? transfer.source.nodeId : transfer.destination.nodeId
          };
        })()
      : undefined;
  const target =
    input.target ??
    transferTarget ??
    (absolutePath ? absolutePathTarget(input.context) : defaultTarget(input.context, tool));
  if (
    tool === "file.transfer" &&
    (!("nodeId" in target) || target.nodeId !== transferTarget?.nodeId)
  ) {
    throw new Error("file.transfer target must be its source node");
  }
  if (absolutePath && !("nodeId" in target)) {
    throw new Error("Absolute paths require an explicit target.nodeId.");
  }
  const legacyRootId = typeof args.rootId === "string" ? args.rootId : undefined;
  const absoluteRoot =
    absolutePath && "nodeId" in target
      ? rootForAbsolutePath(absolutePath, input.context.resourcesByNode?.[target.nodeId] ?? [])
      : undefined;
  if (absolutePath && !absoluteRoot) {
    throw new Error("The absolute path is outside this agent's authorized device folders.");
  }
  const targetRootIds =
    "nodeId" in target
      ? (input.context.rootsByNode?.[target.nodeId] ??
        input.context.resourcesByNode?.[target.nodeId]?.map((root) => root.rootId))
      : undefined;
  const rootIds = legacyRootId
    ? input.context.rootAccess === "all"
      ? [legacyRootId]
      : input.context.rootIds
    : tool === "file.transfer"
      ? (() => {
          const transfer = FileTransferArgsSchema.parse(input.args);
          return "rootId" in transfer.source
            ? [transfer.source.rootId, transfer.destination.rootId]
            : [transfer.destination.rootId];
        })()
      : absoluteRoot
        ? [absoluteRoot.rootId]
        : input.context.rootAccess === "all"
          ? (targetRootIds ?? input.context.rootIds)
          : input.context.rootIds;
  return InvocationSchema.parse({
    schemaVersion: "0.1",
    invocationId: input.invocationId ?? createId("inv"),
    attemptId: createId("att"),
    accountId: input.context.accountId,
    actor: { type: "agent", id: input.context.actorId },
    target,
    authorization: {
      ...(input.context.projectId ? { projectId: input.context.projectId } : {}),
      rootIds,
      grantId: input.context.grantId
    },
    tool: input.tool,
    args: input.args,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(
      issuedAt.getTime() + (input.timeoutMs ?? input.executionTimeoutMs ?? 5 * 60_000)
    ).toISOString(),
    ...(input.executionTimeoutMs !== undefined
      ? { executionTimeoutMs: input.executionTimeoutMs }
      : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    metadata: {
      source: input.source,
      ...(input.intent !== undefined ? { intent: input.intent } : {}),
      ...(input.controlSessionId !== undefined ? { controlSessionId: input.controlSessionId } : {})
    }
  });
}

export class AdcClientError extends Error {
  constructor(
    readonly statusCode: number,
    readonly error: AdcError
  ) {
    super(error.message);
    this.name = "AdcClientError";
  }
}

/** A transport deadline does not establish whether a submitted write ran. */
export class AdcRequestTimeoutError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super(
      outcomeUnknown
        ? "ADC request deadline exceeded; reconcile the existing operation before retrying."
        : "ADC request deadline exceeded."
    );
    this.name = "AdcRequestTimeoutError";
  }
}

export class AdcClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly credential: string | { cookie: string } | { sessionToken: string },
    private readonly fetcher: Fetch = fetch,
    private readonly selectedAccountId?: string
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    const selection = this.selectedAccountId ? { "x-adc-account": this.selectedAccountId } : {};
    if (typeof this.credential === "string")
      return { authorization: `Bearer ${this.credential}`, ...selection };
    if ("sessionToken" in this.credential)
      return {
        authorization: `Bearer ${this.credential.sessionToken}`,
        origin: new URL(this.baseUrl).origin,
        ...selection
      };
    return { cookie: this.credential.cookie, origin: new URL(this.baseUrl).origin, ...selection };
  }

  async outputProtocol(signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await this.request("/api/v1/output/protocol", signal ? { signal } : {}) as { version?: number };
      return response.version === 1;
    } catch (error) {
      if (error instanceof AdcClientError && error.statusCode === 404) return false;
      throw error;
    }
  }
  invocationOutput(invocationId: string, signal?: AbortSignal) {
    return readInvocationOutput(async (after, epoch, connectionSignal) => {
      const query = new URLSearchParams({ after: String(after), ...(epoch ? { epoch } : {}) });
      return this.fetcher(`${this.baseUrl}/api/v1/invocations/${encodeURIComponent(invocationId)}/output?${query}`, {
        signal: connectionSignal, redirect: "error", headers: { ...this.headers(), accept: "text/event-stream" }
      });
    }, signal);
  }

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    // The maximum server wait is 30s. Leave 15s for connection and body transfer.
    // This also bounds startup/discovery requests which have no caller signal.
    const controller = new AbortController();
    const outcomeUnknown = !["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase());
    const timer = setTimeout(
      () => controller.abort(new AdcRequestTimeoutError(outcomeUnknown)),
      45_000
    );
    // Keep the published Node >=18 contract; older Node 18 has no AbortSignal.any.
    const callerSignal = init.signal;
    const propagateAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) propagateAbort();
    else callerSignal?.addEventListener("abort", propagateAbort, { once: true });
    const signal = controller.signal;
    try {
      signal.throwIfAborted();
      const response = await this.fetcher(`${this.baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          ...this.headers(),
          "content-type": "application/json",
          ...init.headers
        }
      });
      const body = await response.json().catch(() => {
        // Do not turn an aborted response body into an apparently successful {}.
        if (signal.aborted) throw signal.reason;
        return {};
      });
      signal.throwIfAborted();
      if (!response.ok) {
        const parsed = ErrorSchema.safeParse((body as any).error ?? body);
        throw new AdcClientError(
          response.status,
          parsed.success
            ? parsed.data
            : {
                code: "internal",
                message: `control plane returned HTTP ${response.status}`,
                retryable: response.status >= 500
              }
        );
      }
      return body;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", propagateAbort);
    }
  }

  /** Upload a bounded chunk directly; the ADC credential is only used to obtain its ticket. */
  async uploadTransferChunk(
    transferId: string,
    index: number,
    data: Buffer,
    signal?: AbortSignal
  ): Promise<void> {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      data.length < 1 ||
      data.length > 32 * 1024 * 1024
    ) {
      throw new Error("invalid transfer chunk");
    }
    const path = `/api/v1/transfers/${encodeURIComponent(transferId)}/chunks/${index}/ticket`;
    const body = JSON.stringify({
      sha256: `sha256:${createHash("sha256").update(data).digest("hex")}`,
      contentMd5: createHash("md5").update(data).digest("base64")
    });
    const timeout = AbortSignal.timeout(120_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const ticket = (await this.request(path, {
      method: "POST",
      body,
      signal: requestSignal,
      redirect: "error"
    })) as any;
    if (ticket?.alreadyUploaded === true) return;
    if (!ticket || typeof ticket.url !== "string") {
      throw new Error("invalid direct upload ticket");
    }
    const url = new URL(ticket.url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !ticket.headers ||
      typeof ticket.headers !== "object" ||
      Array.isArray(ticket.headers) ||
      Object.values(ticket.headers).some((value) => typeof value !== "string") ||
      Object.keys(ticket.headers).some((name) => /^(authorization|cookie|x-adc-)/i.test(name)) ||
      !Number.isFinite(Date.parse(ticket.expiresAt)) ||
      Date.parse(ticket.expiresAt) <= Date.now()
    ) {
      throw new Error("invalid direct upload ticket");
    }
    const response = await this.fetcher(ticket.url, {
      method: "PUT",
      headers: ticket.headers,
      body: data as BodyInit,
      signal: requestSignal,
      redirect: "error"
    });
    if (response.status === 409) {
      const retry = (await this.request(path, {
        method: "POST",
        body,
        signal: requestSignal,
        redirect: "error"
      })) as any;
      if (retry?.alreadyUploaded === true) return;
    }
    if (!response.ok) {
      throw new AdcClientError(response.status, {
        code: "execution_failed",
        message: `object upload returned HTTP ${response.status}`,
        retryable: response.status >= 500
      });
    }
  }

  async me(): Promise<
    | {
        kind: "session";
        user: { id: string; name: string; email: string };
        account: { accountId: string; name: string };
      }
    | {
        kind: "agent";
        credentialKind?: "agent" | "oauth";
        accountName?: string;
        context: InvocationContext;
        grant: { allowedTools: ToolId[]; name: string };
      }
  > {
    return (await this.request("/api/v1/me")) as Awaited<ReturnType<AdcClient["me"]>>;
  }

  async listNodes(): Promise<ManagedNode[]> {
    const response = (await this.request("/api/v1/nodes")) as { nodes: ManagedNode[] };
    return response.nodes;
  }

  /** Account selection is checked against the authenticated human's membership. */
  withAccount(accountId: string): AdcClient {
    return new AdcClient(this.baseUrl, this.credential, this.fetcher, accountId);
  }

  async accounts(): Promise<Accounts> {
    return (await this.request("/api/v1/accounts")) as Accounts;
  }
  async createTeam(name: string): Promise<Team> {
    return (await this.request("/api/v1/teams", {
      method: "POST",
      body: JSON.stringify({ name })
    })) as Team;
  }
  async teamMembers(accountId: string): Promise<TeamMember[]> {
    return (
      (await this.request(`/api/v1/teams/${encodeURIComponent(accountId)}/members`)) as {
        members: TeamMember[];
      }
    ).members;
  }
  async teamDevices(accountId: string): Promise<ManagedNode[]> {
    return (
      (await this.request(`/api/v1/teams/${encodeURIComponent(accountId)}/devices`)) as {
        nodes: ManagedNode[];
      }
    ).nodes;
  }
  async updateTeamMember(
    accountId: string,
    userId: string,
    input: Pick<TeamMember, "revision" | "role" | "state" | "rules"> & {
      acknowledgeHostTrust?: boolean;
    }
  ): Promise<TeamMember> {
    return (await this.request(
      `/api/v1/teams/${encodeURIComponent(accountId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body: JSON.stringify(input) }
    )) as TeamMember;
  }
  async inviteTeamMember(
    accountId: string,
    email: string,
    role: "member" | "admin" = "member"
  ): Promise<InvitationCreated> {
    return (await this.request(`/api/v1/teams/${encodeURIComponent(accountId)}/invitations`, {
      method: "POST",
      body: JSON.stringify({ email, role })
    })) as InvitationCreated;
  }
  async leaveTeam(accountId: string, revision: number): Promise<unknown> {
    return this.request(`/api/v1/teams/${encodeURIComponent(accountId)}/leave`, {
      method: "POST",
      body: JSON.stringify({ revision })
    });
  }
  async linkTeamDevice(
    accountId: string,
    input: { nodeId: string; scope: CollaborationScope; acknowledgeHostTrust?: boolean }
  ): Promise<DeviceShare> {
    return (await this.request(`/api/v1/teams/${encodeURIComponent(accountId)}/devices`, {
      method: "POST",
      body: JSON.stringify(input)
    })) as DeviceShare;
  }
  async inviteDeviceShare(
    nodeId: string,
    input: {
      email: string;
      scope: CollaborationScope;
      durationDays?: number | null;
      acknowledgeHostTrust?: boolean;
    }
  ): Promise<InvitationCreated> {
    return (await this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/share-invitations`, {
      method: "POST",
      body: JSON.stringify(input)
    })) as InvitationCreated;
  }
  async invitations(): Promise<Invitation[]> {
    return ((await this.request("/api/v1/share-invitations")) as { invitations: Invitation[] })
      .invitations;
  }
  async invitation(invitationId: string, token?: string): Promise<Invitation> {
    return (await this.request(
      `/api/v1/share-invitations/${encodeURIComponent(invitationId)}${token ? `?token=${encodeURIComponent(token)}` : ""}`
    )) as Invitation;
  }
  async respondInvitation(
    invitationId: string,
    revision: number,
    decision: "accept" | "decline" | "revoke",
    token?: string
  ): Promise<{ invitation: Invitation; binding?: DeviceShare }> {
    return (await this.request(
      `/api/v1/share-invitations/${encodeURIComponent(invitationId)}/${decision}`,
      { method: "POST", body: JSON.stringify({ revision, ...(token ? { token } : {}) }) }
    )) as { invitation: Invitation; binding?: DeviceShare };
  }
  async deviceShares(direction: "received" | "owned" = "received"): Promise<DeviceShare[]> {
    return (
      (await this.request(`/api/v1/device-shares?direction=${direction}`)) as {
        shares: DeviceShare[];
      }
    ).shares;
  }
  async updateDeviceShare(
    bindingId: string,
    input: {
      revision: number;
      scope?: CollaborationScope;
      expiresAt?: string | null;
      state?: "active" | "paused";
      acknowledgeHostTrust?: boolean;
    }
  ): Promise<DeviceShare | InvitationCreated> {
    return (await this.request(`/api/v1/device-shares/${encodeURIComponent(bindingId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    })) as DeviceShare | InvitationCreated;
  }
  async endDeviceShare(
    bindingId: string,
    revision: number,
    action: "revoke" | "leave"
  ): Promise<DeviceShare> {
    return (await this.request(`/api/v1/device-shares/${encodeURIComponent(bindingId)}/${action}`, {
      method: "POST",
      body: JSON.stringify({ revision })
    })) as DeviceShare;
  }
  async sharedDeviceActivity(): Promise<unknown[]> {
    return ((await this.request("/api/v1/device-shares/activity")) as { activity: unknown[] })
      .activity;
  }

  async nodeInstallation(): Promise<NodeInstallation> {
    return (await this.request("/api/v1/node-installation")) as NodeInstallation;
  }

  async updateNode(
    nodeId: string,
    input: {
      revision: number;
      label: string;
      description?: string;
      accessPolicy: NodeAccessPolicy;
    }
  ): Promise<ManagedNode> {
    return (await this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    })) as ManagedNode;
  }

  async revokeNode(nodeId: string): Promise<{ revoked: true; nodeId: string }> {
    return (await this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/revoke`, {
      method: "POST",
      body: "{}"
    })) as { revoked: true; nodeId: string };
  }

  async deleteNode(nodeId: string, revision: number): Promise<{ deleted: true }> {
    return (await this.request(`/api/v1/nodes/${encodeURIComponent(nodeId)}`, {
      method: "DELETE",
      body: JSON.stringify({ revision })
    })) as { deleted: true };
  }

  async listProjects(): Promise<Project[]> {
    const response = (await this.request("/api/v1/projects")) as { projects: Project[] };
    return response.projects;
  }

  async createProject(input: { projectId?: string; label: string }): Promise<Project> {
    return (await this.request("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify(input)
    })) as Project;
  }

  async updateProject(
    projectId: string,
    input: { label: string; revision: number }
  ): Promise<Project> {
    return (await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    })) as Project;
  }

  async deleteProject(projectId: string, revision: number): Promise<{ deleted: boolean }> {
    return (await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
      body: JSON.stringify({ revision })
    })) as { deleted: boolean };
  }

  async listProjectRoots(projectId: string): Promise<ProjectRoot[]> {
    const response = (await this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/roots`
    )) as { roots: ProjectRoot[] };
    return response.roots;
  }

  async addProjectRoot(
    projectId: string,
    input: { rootId: string; nodeId: string; label: string; writable: boolean }
  ): Promise<ProjectRoot> {
    return (await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/roots`, {
      method: "POST",
      body: JSON.stringify(input)
    })) as ProjectRoot;
  }

  async updateProjectRoot(
    projectId: string,
    rootId: string,
    input: { label: string; writable: boolean; revision: number }
  ): Promise<ProjectRoot> {
    return (await this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input)
      }
    )) as ProjectRoot;
  }

  async removeProjectRoot(
    projectId: string,
    rootId: string,
    revision: number
  ): Promise<{ deleted: boolean }> {
    return (await this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}`,
      {
        method: "DELETE",
        body: JSON.stringify({ revision })
      }
    )) as { deleted: boolean };
  }

  async createPairingCode(ttlSeconds = 600): Promise<{ code: string; expiresAt: string }> {
    return (await this.request("/api/v1/pairing-codes", {
      method: "POST",
      body: JSON.stringify({ ttlSeconds })
    })) as { code: string; expiresAt: string };
  }

  async listAccess(): Promise<AgentAccess[]> {
    const response = (await this.request("/api/v1/grants")) as { grants: AgentAccess[] };
    return response.grants;
  }

  async createAccess(
    input: AccessSettings & { grantId?: string; actorId?: string }
  ): Promise<AgentAccess> {
    return (await this.request("/api/v1/grants", {
      method: "POST",
      body: JSON.stringify(input)
    })) as AgentAccess;
  }

  async updateAccess(
    grantId: string,
    input: AccessSettings & { revision: number }
  ): Promise<AgentAccess> {
    return (await this.request(`/api/v1/grants/${encodeURIComponent(grantId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    })) as AgentAccess;
  }

  async revokeAccess(grantId: string): Promise<{ revoked: true }> {
    return (await this.request(`/api/v1/grants/${encodeURIComponent(grantId)}/revoke`, {
      method: "POST",
      body: "{}"
    })) as { revoked: true };
  }

  async deleteAccess(grantId: string, revision: number): Promise<{ deleted: true }> {
    return (await this.request(`/api/v1/grants/${encodeURIComponent(grantId)}`, {
      method: "DELETE",
      body: JSON.stringify({ revision })
    })) as { deleted: true };
  }

  async listConnections(): Promise<CliConnection[]> {
    const response = (await this.request("/api/v1/credentials")) as {
      credentials: CliConnection[];
    };
    return response.credentials;
  }

  async createConnection(input: {
    name: string;
    grantId: string;
    expiresInDays?: number;
  }): Promise<{ credential: CliConnection; token: string }> {
    return (await this.request("/api/v1/credentials", {
      method: "POST",
      body: JSON.stringify(input)
    })) as { credential: CliConnection; token: string };
  }

  async revokeConnection(credentialId: string): Promise<{ revoked: true }> {
    return (await this.request(`/api/v1/credentials/${encodeURIComponent(credentialId)}/revoke`, {
      method: "POST",
      body: "{}"
    })) as { revoked: true };
  }

  async listPats(): Promise<OwnerPat[]> {
    const response = (await this.request("/api/v1/pats")) as { pats: OwnerPat[] };
    return response.pats;
  }

  async createPat(input: {
    label: string;
    readOnly?: boolean;
    expiresInDays?: number;
  }): Promise<{ pat: OwnerPat; token: string }> {
    return (await this.request("/api/v1/pats", {
      method: "POST",
      body: JSON.stringify({ readOnly: false, ...input })
    })) as { pat: OwnerPat; token: string };
  }

  async revokePat(patId: string): Promise<{ revoked: true }> {
    return (await this.request(`/api/v1/pats/${encodeURIComponent(patId)}/revoke`, {
      method: "POST",
      body: "{}"
    })) as { revoked: true };
  }

  async listOAuthConnections(): Promise<OAuthConnection[]> {
    const response = (await this.request("/api/v1/oauth/bindings")) as {
      bindings: OAuthConnection[];
    };
    return response.bindings;
  }

  async revokeOAuthConnection(clientId: string): Promise<{ revoked: true }> {
    return (await this.request("/api/v1/oauth/bindings/revoke", {
      method: "POST",
      body: JSON.stringify({ clientId })
    })) as { revoked: true };
  }

  async openWorkspaceSession(input: WorkspaceSessionCreate): Promise<WorkspaceSessionCreated> {
    return WorkspaceSessionCreatedSchema.parse(await this.request("/api/v1/workspace/sessions", {
      method: "POST", body: JSON.stringify(input)
    }));
  }
  async requestWorkspaceConsent(input: WorkspaceSessionCreate): Promise<{ consentId: string; consentUrl: string; state: string; expiresAt?: string }> {
    return await this.request("/api/v1/workspace/consents", {
      method: "POST", body: JSON.stringify(input)
    }) as { consentId: string; consentUrl: string; state: string; expiresAt?: string };
  }
  async exchangeWorkspaceConsent(consentId: string): Promise<WorkspaceSessionCreated> {
    return WorkspaceSessionCreatedSchema.parse(await this.request("/api/v1/workspace/sessions", {
      method: "POST", body: JSON.stringify({ consentId })
    }));
  }
  async refreshWorkspaceTicket(sessionId: string): Promise<WorkspaceSessionCreated> {
    return WorkspaceSessionCreatedSchema.parse(await this.request(
      `/api/v1/workspace/sessions/${encodeURIComponent(sessionId)}/ticket`, { method: "POST", body: "{}" }));
  }
  async closeWorkspaceSession(sessionId: string): Promise<void> {
    await this.request(`/api/v1/workspace/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", body: "{}" });
  }

  async invoke(
    input: Invocation,
    options: { waitMs?: number; signal?: AbortSignal } = {}
  ): Promise<InvocationResult> {
    const invocation = InvocationSchema.parse(input);
    const waitMs = WaitMsSchema.parse(options.waitMs ?? 0);
    const response = await this.request(`/api/v1/invocations?waitMs=${waitMs}`, {
      method: "POST",
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify(invocation)
    });
    return ResultSchema.parse(response);
  }

  async invocationStatus(
    invocationId: string,
    options: { waitMs?: number; signal?: AbortSignal } = {}
  ): Promise<InvocationResult> {
    return ResultSchema.parse(
      await this.request(
        `/api/v1/invocations/${encodeURIComponent(invocationId)}?waitMs=${WaitMsSchema.parse(options.waitMs ?? 0)}`,
        options.signal ? { signal: options.signal } : {}
      )
    );
  }

  async taskStatus(jobId: string): Promise<InvocationResult> {
    return ResultSchema.parse(await this.request(`/api/v1/tasks/${encodeURIComponent(jobId)}`));
  }

  async taskWait(jobId: string, waitMs = 4000, signal?: AbortSignal): Promise<InvocationResult> {
    return ResultSchema.parse(
      await this.request(
        `/api/v1/tasks/${encodeURIComponent(jobId)}?waitMs=${WaitMsSchema.parse(waitMs)}`,
        signal ? { signal } : {}
      )
    );
  }

  async cancelTask(jobId: string): Promise<InvocationResult> {
    return ResultSchema.parse(
      await this.request(`/api/v1/tasks/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
        body: "{}"
      })
    );
  }

  async auditPage(
    options: {
      invocationId?: string;
      limit?: number;
      cursor?: string;
      category?: AuditCategory;
    } = {}
  ): Promise<AuditPage> {
    const query = new URLSearchParams();
    if (options.invocationId) query.set("invocationId", options.invocationId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.category) query.set("category", options.category);
    const suffix = query.size ? `?${query}` : "";
    return (await this.request(`/api/v1/audit${suffix}`)) as AuditPage;
  }

  async audit(invocationId?: string): Promise<unknown[]> {
    const page = await this.auditPage({ ...(invocationId ? { invocationId } : {}), limit: 100 });
    return page.events.slice().reverse();
  }

  async listApprovalsPage(
    options: {
      limit?: number;
      cursor?: string;
      status?: "pending" | "resolved";
    } = {}
  ): Promise<ApprovalPage> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    const suffix = query.size ? `?${query}` : "";
    return (await this.request(`/api/v1/approvals${suffix}`)) as ApprovalPage;
  }

  async listApprovals(): Promise<PendingApproval[]> {
    return (await this.listApprovalsPage()).approvals;
  }

  async resolveApproval(approvalId: string, decision: "approved" | "denied"): Promise<unknown> {
    return this.request(`/api/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST",
      body: JSON.stringify({ decision })
    });
  }

  async artifact(artifactId: string): Promise<Uint8Array> {
    const response = await this.fetcher(
      `${this.baseUrl}/api/v1/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: this.headers() }
    );
    if (!response.ok) {
      throw new Error(`artifact download returned HTTP ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Call after retaining the complete result locally. Acknowledgment starts a retry grace period. */
  async acknowledgeResult(invocationId: string): Promise<void>;
  async acknowledgeResult(
    invocationId: string,
    options: { retireInput: true }
  ): Promise<{
    accepted: boolean;
    inputRetirementAccepted?: boolean;
  }>;
  async acknowledgeResult(
    invocationId: string,
    options: { retireInput?: boolean } = {}
  ): Promise<void | {
    accepted: boolean;
    inputRetirementAccepted?: boolean;
  }> {
    const result = await this.request(
      `/api/v1/invocations/${encodeURIComponent(invocationId)}/consumed`,
      {
        method: "POST",
        body: JSON.stringify(options)
      }
    );
    if (options.retireInput)
      return result as { accepted: boolean; inputRetirementAccepted?: boolean };
  }

  /** Pass the bytes actually received, after saving them. The server verifies size and SHA-256. */
  async acknowledgeArtifact(artifactId: string, data: Uint8Array): Promise<void> {
    await this.request(`/api/v1/artifacts/${encodeURIComponent(artifactId)}/consumed`, {
      method: "POST",
      body: JSON.stringify({
        byteSize: data.byteLength,
        sha256: `sha256:${createHash("sha256").update(data).digest("hex")}`
      })
    });
  }
}

export { windowsInstallCommand, type WindowsInstallOptions } from "./install-command.ts";
