import { existsSync, openSync } from "node:fs";
import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { ReadStream, WriteStream } from "node:tty";
import { NodeApiClient, generateNodeKeyPair } from "@adc/client/node";
import { z } from "zod";
import { NodeDaemon } from "./daemon.ts";
import {
  ConfigSchema,
  AccessModeSchema,
  CommandTemplateSchema,
  ControlPlaneUrlSchema,
  McpProviderConfigSchema,
  SharingConfigSchema,
  accessRoots,
  configPath,
  localFolder,
  loadConfig,
  saveConfig
} from "./config.ts";
import {
  installService,
  restartService,
  serviceStatus,
  showLogs,
  startService,
  showBackgroundStarted,
  stopService,
  uninstall
} from "./service.ts";
import { nodePlatform } from "./platform.ts";
import { activateProviderPackage, installProviderPackage, listProviderVersions } from "./provider-packages.ts";
import { foregroundGuidance, runtimeFeedback } from "./run-feedback.ts";

const InstalledReleaseSchema = z
  .object({
    version: z.string().min(1),
    buildId: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional()
  })
  .passthrough();

async function installedRelease() {
  const install = process.env.ADC_INSTALL_DIR;
  if (!install) return;
  const directory = process.env.ADC_RELEASE
    ? resolve(install, "releases", process.env.ADC_RELEASE)
    : resolve(install, "current");
  try {
    return InstalledReleaseSchema.parse(
      JSON.parse(await readFile(resolve(directory, "release.json"), "utf8"))
    );
  } catch {
    return;
  }
}

const release = await installedRelease();
const version = process.env.ADC_BUILD_VERSION ?? release?.version ?? "0.1.0-dev";
const buildId = process.env.ADC_BUILD_ID ?? release?.buildId;
const usage = `Agent Device Cloud device ${version}
Usage:
  adc-node setup --url ORIGIN --code CODE [--label NAME] [--root-path FOLDER]
                 [--access none|selected|home|full] [--root-id ID] [--read-only] [--no-service]
  adc-node access [none|selected|home|full] [--read-only]
  adc-node sharing [on|off] [--trusted-host on|off] [--isolation none|docker] [--image PINNED_IMAGE]
  adc-node roots list
  adc-node roots add FOLDER [--root-id ID] [--label NAME] [--read-only]
  adc-node roots remove ROOT_ID
  adc-node workspace on|off  Use the bundled native terminal and authorized folders
  adc-node templates list
  adc-node templates add TEMPLATE_ID --root ROOT_ID --command COMMAND
                         [--timeout MILLISECONDS] [--project PROJECT_ID] [--read-only]
  adc-node templates remove TEMPLATE_ID [--root ROOT_ID] [--project PROJECT_ID]
  adc-node mcp list
  adc-node mcp add PROVIDER_ID --stdio COMMAND [--name NAME] [--args JSON] [--env-file PATH] [--cwd PATH]
                             [--execution-context adc-v1]
  adc-node mcp add PROVIDER_ID --http URL [--name NAME] [--headers-file PATH]
  adc-node mcp remove PROVIDER_ID
  adc-node mcp install PACKAGE_FILE_OR_HTTPS_URL --sha256 DIGEST
  adc-node mcp versions PROVIDER_ID
  adc-node mcp activate PROVIDER_ID --sha256 DIGEST
  adc-node mcp rollback PROVIDER_ID
  adc-node status | logs     查看后台状态 / 日志
  adc-node start             后台运行，可以关闭终端窗口
  adc-node stop | restart    停止 / 重启后台服务
  adc-node run               前台运行，关闭窗口或 Ctrl+C 会停止连接
  adc-node rotate-key        Rotate this device's identity key
  adc-node unpair --confirm NODE_ID
                              Remove local identity, preserve durable receipts
  adc-node uninstall         Remove program/service, preserve identity and receipts
  adc-node --version
Repeat the installation command to upgrade. Existing identity and folders are preserved.
Folder changes reload automatically. Full trust runs with your OS user's permissions.
`;

function argumentsMap(args: string[]): Map<string, string> {
  const values = new Map<string, string>();
  const flags = new Set(["no-service", "read-only"]);
  const names = new Set([
    "url",
    "code",
    "label",
    "root-id",
    "root-path",
    "writable",
    "access",
    "confirm",
    "name",
    "stdio",
    "args",
    "env-file",
    "cwd",
    "http",
    "headers-file",
    "execution-context",
    "sha256",
    "root",
    "command",
    "timeout",
    "project",
    "local-tools-origin", "ssh-roots-file"
  ]);
  for (let index = 0; index < args.length; index++) {
    const key = args[index]?.replace(/^--/, "");
    if (!args[index]?.startsWith("--") || !key || (!names.has(key) && !flags.has(key))) {
      throw new Error(`Unknown argument: ${args[index]}`);
    }
    if (values.has(key)) throw new Error(`Duplicate argument: --${key}`);
    if (flags.has(key)) {
      values.set(key, "true");
      continue;
    }
    const value = args[++index];
    if (!value) throw new Error(`--${key} requires a value`);
    values.set(key, value);
  }
  return values;
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function jsonOption<T>(values: Map<string, string>, name: string, fallback: T): T {
  const value = values.get(name);
  if (value === undefined) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`--${name} must be valid JSON.`);
  }
}

async function jsonFileOption<T>(
  values: Map<string, string>,
  name: string,
  fallback: T
): Promise<T> {
  const path = values.get(name);
  if (path === undefined) return fallback;
  try {
    const canonical = resolve(path);
    const metadata = await stat(canonical);
    if (
      !metadata.isFile() ||
      metadata.size > 1024 * 1024 ||
      (process.platform !== "win32" && (metadata.mode & 0o077) !== 0)
    ) {
      throw new Error("unsafe file");
    }
    return JSON.parse(await readFile(canonical, "utf8")) as T;
  } catch {
    throw new Error(`--${name} must reference a private JSON file smaller than 1 MiB.`);
  }
}

async function prompt(label: string, fallback: string): Promise<string> {
  let input: ReadStream;
  let output: WriteStream;
  try {
    input = new ReadStream(openSync(process.platform === "win32" ? "CONIN$" : "/dev/tty", "r"));
    output = new WriteStream(openSync(process.platform === "win32" ? "CONOUT$" : "/dev/tty", "w"));
  } catch {
    return fallback;
  }
  const terminal = createInterface({ input, output, terminal: true });
  try {
    return (await terminal.question(`${label} [${fallback}]: `)).trim() || fallback;
  } finally {
    terminal.close();
    input.destroy();
    output.destroy();
  }
}

async function pair(args: Map<string, string>, interactive: boolean): Promise<void> {
  const controlPlaneUrl = ControlPlaneUrlSchema.parse(required(args, "url"));
  const code = required(args, "code");
  const label =
    args.get("label") ?? (interactive ? await prompt("Device name", hostname()) : hostname());
  const accessMode = AccessModeSchema.parse(
    args.get("access") ??
      (args.has("root-path")
        ? "selected"
        : interactive
          ? await prompt(
              "Access: none (set up later), selected, home, full (trust this device)",
              "none"
            )
          : "none")
  );
  if (args.has("root-path") && accessMode !== "selected")
    throw new Error("--root-path is only used with --access selected.");
  const rootInput =
    accessMode === "selected"
      ? (args.get("root-path") ??
        (interactive ? await prompt("Folder agents may access", process.cwd()) : undefined))
      : undefined;
  const writable = !args.has("read-only") && args.get("writable") !== "false";
  const roots = await accessRoots(
    accessMode,
    writable,
    rootInput
      ? [
          await localFolder(rootInput, {
            rootId: args.get("root-id") ?? "root_workspace",
            writable
          })
        ]
      : []
  );
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await access(dirname(configPath), 2);
  const keyPair = generateNodeKeyPair();
  const client = new NodeApiClient(controlPlaneUrl, undefined, keyPair.privateKey);
  const paired = await client.pair({
    code,
    label,
    platform: nodePlatform(),
    publicKey: keyPair.publicKey
  });
  await saveConfig(
    ConfigSchema.parse({
      controlPlaneUrl,
      nodeId: paired.nodeId,
      accountId: paired.accountId,
      ...keyPair,
      stateDirectory: resolve(dirname(configPath), "state"),
      accessMode,
      roots,
      templates: []
    }),
    true
  );
  console.log(JSON.stringify({ paired: true, nodeId: paired.nodeId, configPath }));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "--version" || command === "version") {
    console.log(version);
    return;
  }
  if (!command || command === "--help" || command === "help") {
    console.log(usage);
    return;
  }
  if (command === "setup" || command === "pair") {
    const args = argumentsMap(process.argv.slice(3));
    if (existsSync(configPath)) {
      if (command === "pair")
        throw new Error("This device is already paired. Existing identity was preserved.");
      const config = await loadConfig();
      if (
        args.has("url") &&
        ControlPlaneUrlSchema.parse(args.get("url")) !== config.controlPlaneUrl
      ) {
        throw new Error("Already paired to a different server. Existing identity was preserved.");
      }
      // Repeating an old install command must not restore folders the owner
      // subsequently removed, or undo a newer local access decision.
      console.log(`Using existing device ${config.nodeId}. Identity and folders preserved.`);
    } else {
      await pair(args, command === "setup");
    }
    if (command === "setup" && !args.has("no-service")) await installService();
    else if (args.has("no-service"))
      console.log("Paired. Start in the foreground with adc-node run.");
    return;
  }
  if (command === "workspace") {
    const config = await loadConfig(), mode = process.argv[3];
    if (!mode) { console.log(JSON.stringify(config.workspace, null, 2)); return; }
    if (!["on", "off"].includes(mode)) throw new Error("Use workspace on or off.");
    const args = argumentsMap(process.argv.slice(4));
    if (args.has("local-tools-origin") || args.has("ssh-roots-file"))
      throw new Error("ADC includes its terminal backend. Use `adc-node workspace on` without a backend URL. For SSH, connect the remote ADC Node.");
    const next = ConfigSchema.parse({ ...config, workspace: {
      enabled: mode === "on", sshRoots: {}
    } });
    await saveConfig(next);
    console.log(JSON.stringify({ workspace: next.workspace, restartRequired: true }));
    return;
  }
  if (command === "sharing") {
    const config = await loadConfig();
    const mode = process.argv[3];
    if (!mode) { console.log(JSON.stringify(config.sharing, null, 2)); return; }
    if (!["on", "off"].includes(mode)) throw new Error("Use sharing on or off.");
    const args = argumentsMap(process.argv.slice(4));
    const trustedHost = args.get("trusted-host");
    if (trustedHost && !["on", "off"].includes(trustedHost)) throw new Error("Use --trusted-host on or off.");
    const sharing = SharingConfigSchema.parse({
      ...config.sharing, enabled: mode === "on",
      ...(trustedHost ? { trustedHost: trustedHost === "on" } : {}),
      ...(args.get("isolation") ? { isolation: args.get("isolation") } : {}),
      ...(args.get("image") ? { image: args.get("image") } : {})
    });
    if (sharing.isolation === "docker" && !sharing.image) throw new Error("Supply an installed image pinned with @sha256:digest.");
    await saveConfig(ConfigSchema.parse({ ...config, sharing }));
    console.log(JSON.stringify({ sharing, reload: "automatic" }, null, 2));
    return;
  }
  if (command === "access") {
    const config = await loadConfig();
    const modeArg = process.argv[3];
    if (!modeArg) {
      console.log(JSON.stringify({ accessMode: config.accessMode, roots: config.roots }, null, 2));
      return;
    }
    const accessMode = AccessModeSchema.parse(modeArg);
    const args = argumentsMap(process.argv.slice(4));
    const roots = await accessRoots(
      accessMode,
      !args.has("read-only"),
      config.accessMode === "selected"
        ? config.roots.map((root) => (args.has("read-only") ? { ...root, writable: false } : root))
        : []
    );
    await saveConfig(ConfigSchema.parse({ ...config, accessMode, roots }));
    console.log(JSON.stringify({ accessMode, roots, reload: "automatic" }, null, 2));
    return;
  }
  if (command === "roots") {
    const config = await loadConfig();
    const action = process.argv[3] ?? "list";
    if (action === "list") {
      console.log(JSON.stringify({ accessMode: config.accessMode, roots: config.roots }, null, 2));
      return;
    }
    const value = process.argv[4];
    if (!value) throw new Error("Supply a folder path to add, or a root ID to remove.");
    if (action === "add") {
      const args = argumentsMap(process.argv.slice(5));
      const root = await localFolder(value, {
        ...(args.get("root-id") ? { rootId: args.get("root-id")! } : {}),
        ...(args.get("label") ? { label: args.get("label")! } : {}),
        writable: !args.has("read-only")
      });
      const existing = config.roots.find((item) => item.path === root.path);
      if (existing) root.rootId = existing.rootId;
      if (config.roots.some((item) => item.rootId === root.rootId && item.path !== root.path))
        throw new Error("This root ID already refers to another folder.");
      config.roots = [...config.roots.filter((item) => item.rootId !== root.rootId), root];
      if (config.accessMode !== "full") config.accessMode = "selected";
    } else if (action === "remove") {
      if (!config.roots.some((root) => root.rootId === value))
        throw new Error("Folder ID was not found.");
      config.roots = config.roots.filter((root) => root.rootId !== value);
      config.templates = config.templates.filter((template) => template.rootId !== value);
      config.accessMode = config.roots.length ? "selected" : "none";
    } else throw new Error("Use adc-node roots list|add|remove.");
    await saveConfig(ConfigSchema.parse(config));
    console.log(
      JSON.stringify(
        { accessMode: config.accessMode, roots: config.roots, reload: "automatic" },
        null,
        2
      )
    );
    return;
  }
  if (command === "templates") {
    const config = await loadConfig();
    const action = process.argv[3] ?? "list";
    if (action === "list") {
      console.log(JSON.stringify({ templates: config.templates }, null, 2));
      return;
    }
    const templateId = process.argv[4];
    if (!templateId) throw new Error("Supply a template ID.");
    const args = argumentsMap(process.argv.slice(5));
    const projectId = args.get("project");
    const rootId = args.get("root");
    if (action === "add") {
      const selectedRootId = required(args, "root");
      if (!config.roots.some((root) => root.rootId === selectedRootId))
        throw new Error("Template folder is not exposed by this device.");
      const template = CommandTemplateSchema.parse({
        templateId,
        rootId: selectedRootId,
        command: required(args, "command"),
        timeoutMs: Number(args.get("timeout") ?? 300_000),
        readOnly: args.has("read-only"),
        ...(projectId ? { projectId } : {})
      });
      const duplicate = config.templates.some(
        (candidate) =>
          candidate.templateId === template.templateId &&
          candidate.rootId === template.rootId &&
          candidate.projectId === template.projectId
      );
      if (duplicate) throw new Error("This template already exists.");
      config.templates.push(template);
    } else if (action === "remove") {
      const matches = config.templates.filter(
        (template) =>
          template.templateId === templateId &&
          (!rootId || template.rootId === rootId) &&
          (!projectId || template.projectId === projectId)
      );
      if (!matches.length) throw new Error("Template was not found.");
      if (matches.length > 1)
        throw new Error("Template ID is ambiguous; add --root and optionally --project.");
      const selected = matches[0]!;
      config.templates = config.templates.filter((template) => template !== selected);
    } else throw new Error("Use adc-node templates list|add|remove.");
    await saveConfig(ConfigSchema.parse(config));
    console.log(
      JSON.stringify({
        templateId,
        action: action === "add" ? "added" : "removed",
        reload: "automatic"
      })
    );
    return;
  }
  if (command === "mcp") {
    const config = await loadConfig();
    const action = process.argv[3] ?? "list";
    if (action === "list") {
      console.log(
        JSON.stringify(
          {
            providers: config.mcpProviders.map((provider) =>
              provider.transport === "stdio"
                ? {
                    providerId: provider.providerId,
                    name: provider.name,
                    transport: provider.transport,
                    command: provider.command,
                    args: provider.args,
                    cwd: provider.cwd,
                    envKeys: Object.keys(provider.env).sort(),
                     ...(provider.package ? { package: provider.package } : {}),
                    ...(provider.executionContext ? { executionContext: provider.executionContext } : {})
                  }
                : {
                    providerId: provider.providerId,
                    name: provider.name,
                    transport: provider.transport,
                    url: provider.url,
                    headerNames: Object.keys(provider.headers).sort(),
                    ...(provider.executionContext ? { executionContext: provider.executionContext } : {})
                  }
            )
          },
          null,
          2
        )
      );
      return;
    }
    const providerId = process.argv[4];
    if (!providerId) throw new Error("Supply an MCP Provider ID.");
    if (action === "versions") {
      console.log(JSON.stringify({ providerId, versions: await listProviderVersions(config, providerId) }, null, 2));
      return;
    }
    if (["install", "activate", "rollback"].includes(action)) {
      const args = argumentsMap(process.argv.slice(5));
      const current = config.mcpProviders.find(provider => provider.providerId === providerId);
      const sha256 = action === "rollback" && current?.transport === "stdio"
        ? current.package?.previousSha256 : args.get("sha256");
      if (!sha256) throw new Error(action === "rollback" ? "No previous managed version is available." : "Supply --sha256 DIGEST.");
      const provider = action === "install"
        ? await installProviderPackage(config, providerId, sha256)
        : await activateProviderPackage(config, providerId, sha256);
      // Health checking may take seconds. Merge into the latest owner configuration
      // so a root edit during staging is not overwritten.
      const latest = await loadConfig();
      if (latest.nodeId !== config.nodeId || latest.stateDirectory !== config.stateDirectory)
        throw new Error("Device identity changed during provider preparation; retry.");
      const original = config.mcpProviders.find(entry => entry.providerId === provider.providerId);
      const active = latest.mcpProviders.find(entry => entry.providerId === provider.providerId);
      if (JSON.stringify(original) !== JSON.stringify(active))
        throw new Error("Provider configuration changed during preparation; retry.");
      latest.mcpProviders = [...latest.mcpProviders.filter(entry => entry.providerId !== provider.providerId), provider];
      await saveConfig(ConfigSchema.parse(latest));
      console.log(JSON.stringify({ providerId: provider.providerId, action, package: provider.transport === "stdio" ? provider.package : undefined, reload: "automatic" }));
      return;
    }
    if (action === "add") {
      const args = argumentsMap(process.argv.slice(5));
      if (args.has("stdio") === args.has("http"))
        throw new Error("Choose exactly one transport: --stdio or --http.");
      if (config.mcpProviders.some((provider) => provider.providerId === providerId))
        throw new Error("This MCP Provider ID already exists.");
      const provider = McpProviderConfigSchema.parse(
        args.has("stdio")
          ? {
              providerId,
              name: args.get("name") ?? providerId,
              transport: "stdio" as const,
              command: required(args, "stdio"),
              args: jsonOption<unknown>(args, "args", []),
              env: await jsonFileOption<unknown>(args, "env-file", {}),
              ...(args.get("execution-context") ? { executionContext: args.get("execution-context") } : {}),
              ...(args.get("cwd") ? { cwd: args.get("cwd") } : {})
            }
          : {
              providerId,
              name: args.get("name") ?? providerId,
              transport: "http" as const,
              url: required(args, "http"),
              headers: await jsonFileOption<unknown>(args, "headers-file", {}),
              ...(args.get("execution-context") ? { executionContext: args.get("execution-context") } : {})
            }
      );
      config.mcpProviders.push(provider);
    } else if (action === "remove") {
      if (!config.mcpProviders.some((provider) => provider.providerId === providerId))
        throw new Error("MCP Provider ID was not found.");
      config.mcpProviders = config.mcpProviders.filter(
        (provider) => provider.providerId !== providerId
      );
    } else throw new Error("Use adc-node mcp list|add|remove|install|versions|activate|rollback.");
    const validated = ConfigSchema.parse(config);
    await saveConfig(validated);
    console.log(
      JSON.stringify({
        providerId,
        action: action === "add" ? "added" : "removed",
        reload: "automatic"
      })
    );
    return;
  }
  if (command === "status") {
    console.log(
      JSON.stringify(
        {
          ...(await serviceStatus()),
          version,
          buildId: buildId ?? null
        },
        null,
        2
      )
    );
    return;
  }
  if (command === "start") {
    await startService();
    await showBackgroundStarted();
    return;
  }
  if (command === "stop") {
    await stopService();
    console.log("后台服务已停止。重新启动：adc-node start");
    return;
  }
  if (command === "restart") {
    await restartService();
    await showBackgroundStarted();
    return;
  }
  if (command === "logs") {
    await showLogs();
    return;
  }
  if (command === "uninstall") {
    await uninstall();
    return;
  }
  if (command === "unpair") {
    const config = await loadConfig();
    const args = argumentsMap(process.argv.slice(3));
    if (required(args, "confirm") !== config.nodeId)
      throw new Error("Confirmation must exactly match the current device ID.");
    await stopService();
    await rm(configPath);
    console.log(
      JSON.stringify({
        unpaired: true,
        nodeId: config.nodeId,
        receiptsPreservedAt: config.stateDirectory,
        next: "Create a new pairing code and run the installer again."
      })
    );
    return;
  }
  if (command === "rotate-key") {
    const config = await loadConfig();
    const next = generateNodeKeyPair();
    const client = new NodeApiClient(config.controlPlaneUrl, config.nodeId, config.privateKey);
    await client.rotateKey(next.publicKey);
    await saveConfig(ConfigSchema.parse({ ...config, ...next }));
    if ((await serviceStatus()).registered) {
      await stopService();
      await startService();
    }
    console.log(JSON.stringify({ rotated: true, nodeId: config.nodeId }));
    return;
  }
  if (command === "run") {
    const config = await loadConfig();
    const statusPath = process.env.ADC_SERVICE_STATUS_FILE;
    const foreground = !statusPath && !!process.stdout.isTTY;
    if (foreground) console.log(foregroundGuidance(version, config.nodeId));
    const feedback = runtimeFeedback(statusPath, foreground);
    const daemon = new NodeDaemon({
      ...config,
      nodeVersion: version,
      ...(buildId ? { buildId } : {}),
      onConnectionState: feedback,
      loadAccess: async () => {
        const current = await loadConfig();
        if (
          ["nodeId", "accountId", "controlPlaneUrl", "privateKey", "stateDirectory"].some(
            (field) =>
              current[field as keyof typeof current] !== config[field as keyof typeof config]
          )
        )
          throw new Error("Device identity changed; restart the connector.");
        if (JSON.stringify(current.workspace) !== JSON.stringify(config.workspace)) {
          daemon.stop();
          throw new Error("Workspace backend changed; restart the Node to establish a new generation.");
        }
        return current;
      }
    });
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    process.once("SIGTERM", () => abort.abort());
    feedback("connecting");
    try {
      await daemon.run(abort.signal);
    } finally {
      feedback("stopped");
    }
    return;
  }
  throw new Error(usage);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
