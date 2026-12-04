import { createSdkTransport, type HarnessTransport } from "./index.ts";
import { principalKey, ScopedOAuthConnection, type OAuthState } from "./oauth.ts";
import { ToolArgsSchemas, isBuiltinTool, CustomToolIdSchema, JsonObjectSchema } from "@adc/protocol";
import { sha256 } from "@adc/policy";
import { AdcClient } from "@adc/client";
import { randomBytes } from "node:crypto";
const delegationError = (code: string) => Object.assign(new Error(code), { code, statusCode: 403 });

/** One private connection per authenticated caller. Only OAuth/state mutations
 * hold the store lock; device execution never occupies it. */
export function createScopedConnectionService(
  context: any,
  dependencies: { fetcher?: typeof fetch; signal?: AbortSignal } = {}
) {
  const origin = String(context.config.serviceUrl ?? "https://adc.zioon.tech");
  const tails = new Map<string, Promise<unknown>>();
  const fetcher = dependencies.fetcher ?? fetch;
  function namespace(call: any) {
    return context.state.namespace(`private.user-${principalKey(call.principal)}`);
  }
  const targetIdentity = (target: any) => JSON.stringify([
    target.provider, target.resourceBindingId, target.revision, target.providerNodeId,
    target.rootId, target.connectionGeneration
  ]);
  async function serviceRecord(call: any, target = call.target) {
    if (!/^adg_[a-f0-9]{32}$/.test(target?.serviceDelegationId ?? ""))
      throw delegationError("adc_service_delegation_required");
    const record = await namespace(call).read(`delegation.${target.serviceDelegationId}`);
    if (!record || record.revoked || record.identity !== targetIdentity(target))
      throw delegationError("adc_service_delegation_unavailable");
    return record;
  }
  async function validateDelegation(call: any, target = call.target) {
    const record = await serviceRecord(call, target);
    const me = await new AdcClient(origin, record.credential, fetcher).me();
    if (me.kind !== "agent" || me.credentialKind !== "agent"
      || me.context.accountId !== record.accountId || me.context.grantId !== record.grantId
      || me.context.actorId !== record.actorId)
      throw delegationError("adc_service_identity_changed");
    return record;
  }
  async function mutate<T>(call: any, operation: (store: any, oauth: ScopedOAuthConnection) => Promise<T>) {
    if (call.principal?.kind === "service") throw delegationError("adc_service_personal_oauth_denied");
    const key = principalKey(call.principal);
    const ns = namespace(call);
    const work = async (locked = ns) => {
      dependencies.signal?.throwIfAborted();
      call.signal?.throwIfCancelled?.();
      const store = {
        read: async (): Promise<OAuthState> => (await locked.read("connection")) ?? {},
        write: async (state: OAuthState) => { await locked.put("connection", state); }
      };
      return operation(store, new ScopedOAuthConnection(store, origin, fetcher));
    };
    if (ns.withLock) return ns.withLock("connection", work);
    // Standalone hosts without a shared store use a local serialization queue.
    const next = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(() => work());
    tails.set(key, next);
    try { return await next; }
    finally { if (tails.get(key) === next) tails.delete(key); }
  }
  async function withTransport<T>(
    call: any, operation: (transport: HarnessTransport, signal: AbortSignal) => Promise<T>
  ) {
    const token = call.principal?.kind === "service"
      ? (await validateDelegation(call)).credential
      : await mutate(call, (_store, oauth) => oauth.token());
    const abort = new AbortController();
    if (call.signal?.cancelled) abort.abort();
    const subscription = call.signal?.onCancel?.(() => abort.abort());
    const transport = createSdkTransport(origin, token, fetcher);
    try {
      return await operation(transport, AbortSignal.any([
        abort.signal, ...(dependencies.signal ? [dependencies.signal] : [])
      ]));
    } finally { subscription?.dispose?.(); transport.dispose(); }
  }
  return Object.freeze({
    origin, mutate, withTransport, validateDelegation,
    async delegate(call: any, target: any, credential: string, accountId: string) {
      if (call.principal?.kind !== "account" || target?.provider !== "adc"
        || typeof credential !== "string" || credential.length < 16 || credential.length > 8192)
        throw delegationError("adc_service_delegation_invalid");
      const me = await new AdcClient(origin, credential, fetcher).me();
      if (me.kind !== "agent" || me.credentialKind !== "agent" || me.context.accountId !== accountId)
        throw delegationError("adc_service_agent_credential_required");
      const transport = createSdkTransport(origin, credential, fetcher);
      try {
        const discovery = await transport.discover();
        const node: any = discovery.devices.find(node => node.nodeId === target.providerNodeId);
        if (!node?.roots?.some((root: any) => root.rootId === target.rootId))
          throw delegationError("adc_service_resource_denied");
      } finally { transport.dispose(); }
      const id = `adg_${randomBytes(16).toString("hex")}`;
      await namespace(call).put(`delegation.${id}`, {
        credential, identity: targetIdentity(target), accountId, grantId: me.context.grantId,
        actorId: me.context.actorId, createdAt: Date.now()
      });
      await mutate(call, async store => {
        const state = await store.read();
        const summaries = (state.serviceDelegations || []).filter((entry: any) => !entry.revoked);
        if (summaries.length >= 128) throw delegationError("adc_service_delegation_limit");
        await store.write({ ...state, serviceDelegations: [...summaries, {
          id, resourceBindingId: target.resourceBindingId, revision: target.revision,
          connectionGeneration: target.connectionGeneration, createdAt: Date.now()
        }] });
      }).catch(async error => { await namespace(call).put(`delegation.${id}`, { revoked: true }); throw error; });
      return { serviceDelegationId: id, target: { ...target, serviceDelegationId: id } };
    },
    async listDelegations(call: any) {
      if (call.principal?.kind !== "account") throw delegationError("adc_service_delegation_invalid");
      const state: OAuthState = (await namespace(call).read("connection")) || {};
      return (state.serviceDelegations || []).map(entry => ({ id: entry.id,
        resourceBindingId: entry.resourceBindingId, revision: entry.revision,
        connectionGeneration: entry.connectionGeneration, createdAt: entry.createdAt,
        revoked: !!entry.revoked, stale: entry.connectionGeneration !== (state.generation || 1) }));
    },
    async revokeDelegation(call: any, id: string) {
      if (call.principal?.kind !== "account" || !/^adg_[a-f0-9]{32}$/.test(id))
        throw delegationError("adc_service_delegation_invalid");
      // Replace rather than retain the credential after local revocation.
      await namespace(call).put(`delegation.${id}`, { revoked: true });
      await mutate(call, async store => {
        const state = await store.read();
        await store.write({ ...state, serviceDelegations: (state.serviceDelegations || [])
          .map((entry: any) => entry.id === id ? { ...entry, revoked: true } : entry) });
      });
      return { revoked: true };
    },
    async workspace(call: any, action: "open" | "consent" | "exchange" | "ticket" | "close", input: any) {
      if (call.principal?.kind !== "account") throw new Error("Workspace requires a signed-in human.");
      const token = await mutate(call, (_store, oauth) => oauth.token());
      const client = new AdcClient(origin, token, fetcher);
      if (action === "open") return client.openWorkspaceSession(input);
      if (action === "consent") return client.requestWorkspaceConsent(input);
      if (action === "exchange") return client.exchangeWorkspaceConsent(input.consentId);
      if (action === "ticket") return client.refreshWorkspaceTicket(input.sessionId);
      if (action === "close") return client.closeWorkspaceSession(input.sessionId);
      throw new Error("Unknown Workspace operation.");
    },
    normalizeArgs(tool: string, args: unknown) {
      const normalized = isBuiltinTool(tool) ? ToolArgsSchemas[tool].parse(args)
        : (CustomToolIdSchema.parse(tool), JsonObjectSchema.parse(args));
      return { args: normalized, argsHash: sha256(normalized) };
    },
    read: async (call: any): Promise<OAuthState> => call.principal?.kind === "service"
      ? (await validateDelegation(call), { generation: call.target.connectionGeneration })
      : (await namespace(call).read("connection")) ?? {},
    async rememberTask(call: any, task: any) {
      if (!task?.invocationId) return;
      if (call.principal?.kind === "service") return; // Scheduler/Run stores own these receipts.
      await mutate(call, async (store) => {
        const current = await store.read();
        const tasks = (current.tasks ?? []).filter((item: any) => item.invocationId !== task.invocationId);
        await store.write({ ...current, tasks: [task, ...tasks].slice(0, 30) });
      });
    }
  });
}
