import { executeNativeTool, nativeTools, projectResult } from "../../packages/harness-core/src/index.ts";
import { createScopedConnectionService } from "../../packages/harness-core/src/connection.ts";
import { workspaceConnectionImpact } from "../../packages/harness-core/src/oauth.ts";
export { createScopedConnectionService };
export { executeNativeTool, nativeTools, projectResult };
export const runtimePluginApiVersion = 2;

export async function activateRuntimePlugin(context: any, dependencies: { fetcher?: typeof fetch } = {}) {
  const lifecycle = new AbortController();
  const registrations: any[] = [];
  const fetcher: typeof fetch = (url, init) => (dependencies.fetcher ?? fetch)(url, {
    ...init, signal: AbortSignal.any([lifecycle.signal, ...(init?.signal ? [init.signal] : [])])
  });
  const connection = createScopedConnectionService(context, { fetcher, signal: lifecycle.signal });
  const handler = async (args: any, call: any) => {
    if (["connect", "finish", "disconnect"].includes(args.action)) {
      return connection.mutate<unknown>(call, async (_store, oauth) => {
        if (args.action === "connect") return { ...await oauth.begin(String(args.redirectUri ?? ""), [
          ...(context.config.redirectOrigins ?? []), ...(call.origin ? [call.origin] : [])
        ], args.closeWorkspaces === true, args.expectedGeneration), serviceOrigin: connection.origin };
        if (args.action === "finish") return oauth.finish(String(args.code ?? ""), String(args.state ?? ""));
        return oauth.disconnect(args.closeWorkspaces === true, args.expectedGeneration);
      });
    }
    if (args.action === "select") {
      const discovery = await connection.withTransport(call, (transport, signal) => transport.discover(signal));
      if (!discovery.devices.some((device) => device.nodeId === args.nodeId))
        throw new Error("Choose a device from the current ADC connection.");
      return connection.mutate(call, async (store) => {
        await store.write({ ...(await store.read()), selectedNodeId: args.nodeId });
        return { selectedNodeId: args.nodeId };
      });
    }
    if (args.action !== "status") throw new Error("Unknown ADC sidebar command.");
    const state = await connection.read(call);
    const workspaceImpact = workspaceConnectionImpact(state);
    const links = Object.fromEntries(["devices", "access", "approvals", "teams", "sharing"]
      .map((name) => [name, `${connection.origin}/app/${name === "access" ? "agents" : name}`]));
    if (!state.connection) return { connected: false, generation: state.generation ?? 1, serviceOrigin: connection.origin, links, devices: [], tasks: [], workspaceImpact };
    try {
      return await connection.withTransport(call, async (transport, signal) => {
        const tasks = await Promise.all((state.tasks ?? []).map(async (task: any) => {
          if (!["queued", "running", "approval_required"].includes(task.status)) return task;
          const result = projectResult(await transport.task({ invocationId: task.invocationId, waitMs: 0 }, signal), connection.origin);
          await connection.rememberTask(call, result);
          return result;
        }));
        return { ...(await transport.status(signal)), ...(await transport.discover(signal)), generation: state.generation ?? 1, serviceOrigin: connection.origin,
          selectedNodeId: (await connection.read(call)).selectedNodeId, tasks, links, workspaceImpact };
      });
    } catch {
      return { connected: false, generation: state.generation ?? 1, serviceOrigin: connection.origin, links, devices: [], tasks: state.tasks ?? [], workspaceImpact,
        message: "ADC connection is unavailable. Reconnect ADC or refresh after the service recovers." };
    }
  };
  registrations.push(context.runs.registerCommands(handler));
  for (const definition of nativeTools) {
    const effect = ["adc_invoke", "adc_cancel"].includes(definition.name) ? "external" : "read";
    registrations.push(context.tools.registerTool({
      ...definition,
      policy: { minimumPreset: effect === "read" ? "read-only" : "trusted-automation" },
      execution: { effect, timeoutMs: 45_000, maxTimeoutMs: 45_000,
        cancellation: "cooperative", idempotency: effect === "read" ? "safe" : "reconcile" },
      async invoke(args: any, call: any) {
        return connection.withTransport(call, async (transport, signal) => {
          const state = await connection.read(call);
          const input = ["adc_read", "adc_invoke"].includes(definition.name) && !args.nodeId && state.selectedNodeId
            ? { ...args, nodeId: state.selectedNodeId } : args;
          const result: any = await executeNativeTool(transport, definition.name, input, signal);
          await connection.rememberTask(call, result);
          return { ok: !["failed", "denied", "unknown_outcome", "cancelled"].includes(result.status),
            content: JSON.stringify(result) };
        });
      }
    }));
  }
  return { services: { connection }, dispose() {
    lifecycle.abort();
    for (const registration of registrations) registration?.dispose?.();
  } };
}
