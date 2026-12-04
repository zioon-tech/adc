import { link, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, parse, resolve } from "node:path";
import { z } from "zod";
import { McpProviderIdSchema, RootIdSchema } from "@adc/protocol";

export const AccessModeSchema = z.enum(["none", "selected", "home", "full"]);
export type AccessMode = z.infer<typeof AccessModeSchema>;
export const SharingConfigSchema = z.object({
  enabled: z.boolean().default(true),
  trustedHost: z.boolean().default(false),
  isolation: z.enum(["none", "docker"]).default("none"),
  image: z.string().regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/).optional()
}).strict().default({ enabled: true, trustedHost: false, isolation: "none" });
export type SharingConfig = z.infer<typeof SharingConfigSchema>;

export const ControlPlaneUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }, "Use an HTTPS origin, or HTTP on loopback for local development.")
  .transform((value) => new URL(value).origin);

function isUncPath(value: string): boolean {
  return process.platform === "win32" && (value.startsWith("\\\\") || value.startsWith("//"));
}

export const LocalAbsolutePathSchema = z
  .string()
  .min(1)
  .max(32_767)
  .refine(isAbsolute, "Path must be absolute.")
  .refine((value) => !isUncPath(value), "UNC and network paths are not supported.");

const ProviderBaseSchema = z.object({
  providerId: McpProviderIdSchema,
  name: z.string().trim().min(1).max(128),
  // Opt-in only: context is derived from a validated invocation, never args.
  executionContext: z.literal("adc-v1").optional()
});

export const McpProviderConfigSchema = z.discriminatedUnion("transport", [
  ProviderBaseSchema.extend({
    transport: z.literal("stdio"),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(8192)).max(128).default([]),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(32_768)).default({}),
    cwd: LocalAbsolutePathSchema.optional(),
    package: z.object({
      version: z.string().min(1).max(64),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      previousSha256: z.string().regex(/^[a-f0-9]{64}$/).optional()
    }).strict().optional()
  }).strict(),
  ProviderBaseSchema.extend({
    transport: z.literal("http"),
    url: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          !url.username &&
          !url.password &&
          !url.hash &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      }, "Use HTTPS, or HTTP on loopback for a local MCP server."),
    headers: z.record(z.string().min(1).max(256), z.string().max(32_768)).default({})
  }).strict()
]);
export type McpProviderConfig = z.infer<typeof McpProviderConfigSchema>;

export const CommandTemplateSchema = z
  .object({
    projectId: z
      .string()
      .regex(/^proj_[a-z0-9][a-z0-9_-]{2,127}$/)
      .optional(),
    templateId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    rootId: RootIdSchema,
    command: z.string().trim().min(1).max(16_384),
    timeoutMs: z.number().int().min(1_000).max(3_600_000),
    readOnly: z.boolean()
  })
  .strict();

export const ConfigSchema = z
  .object({
    controlPlaneUrl: ControlPlaneUrlSchema,
    nodeId: z.string(),
    accountId: z.string(),
    privateKey: z.string(),
    publicKey: z.string(),
    stateDirectory: z.string(),
    accessMode: AccessModeSchema.default("selected"),
    sharing: SharingConfigSchema,
    workspace: z.object({
      enabled: z.boolean().default(false),
      // Read-only compatibility for candidate configurations; never used at runtime.
      // `workspace on` removes the legacy backend configuration.
      localToolsOrigin: z.string().url().refine(value => {
        const url = new URL(value);
        return url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)
          && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
      }, "Use an explicit HTTP loopback origin.").optional(),
      sshRoots: z.record(RootIdSchema, z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/)).default({})
    }).strict().default({ enabled: false, sshRoots: {} }),
    roots: z
      .array(
        z
          .object({
            rootId: RootIdSchema,
            path: LocalAbsolutePathSchema,
            writable: z.boolean(),
            label: z.string().min(1).max(128).optional()
          })
          .strict()
      )
      .max(64),
    templates: z.array(CommandTemplateSchema).max(128).default([]),
    mcpProviders: z.array(McpProviderConfigSchema).max(32).default([])
  })
  .strict()
  .superRefine((config, context) => {
    if (new Set(config.roots.map((root) => root.rootId)).size !== config.roots.length)
      context.addIssue({ code: "custom", path: ["roots"], message: "Folder IDs must be unique." });
    if (
      new Set(config.mcpProviders.map((provider) => provider.providerId)).size !==
      config.mcpProviders.length
    )
      context.addIssue({
        code: "custom",
        path: ["mcpProviders"],
        message: "MCP Provider IDs must be unique."
      });
    if (
      new Set(
        config.templates.map(
          (template) => `${template.projectId ?? ""}:${template.rootId}:${template.templateId}`
        )
      ).size !== config.templates.length
    )
      context.addIssue({
        code: "custom",
        path: ["templates"],
        message: "Template IDs must be unique within a project and folder."
      });
    if (config.accessMode === "none" && config.roots.length)
      context.addIssue({
        code: "custom",
        path: ["roots"],
        message: "No-access mode must have no folders."
      });
  });

export type NodeConfig = z.infer<typeof ConfigSchema>;

export async function localFolder(
  path: string,
  options: {
    rootId?: string;
    label?: string;
    writable?: boolean;
  } = {}
): Promise<NodeConfig["roots"][number]> {
  LocalAbsolutePathSchema.parse(resolve(path));
  if (isUncPath(path)) throw new Error("UNC and network paths are not supported.");
  const canonical = await realpath(resolve(path));
  if (!(await stat(canonical)).isDirectory())
    throw new Error("The selected root must be a folder.");
  return {
    rootId: RootIdSchema.parse(
      options.rootId ?? `root_${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`
    ),
    label: options.label ?? (basename(canonical) || "All files"),
    path: canonical,
    writable: options.writable ?? true
  };
}

export async function accessRoots(
  mode: AccessMode,
  writable = true,
  selected: NodeConfig["roots"] = []
): Promise<NodeConfig["roots"]> {
  if (mode === "none") return [];
  if (mode === "selected") return selected;
  const path = mode === "home" ? homedir() : parse(homedir()).root;
  return [
    await localFolder(path, {
      rootId: mode === "home" ? "root_home" : "root_device",
      label: mode === "home" ? "Home" : process.platform === "win32" ? "System drive" : "All files",
      writable
    })
  ];
}

export const configPath = resolve(
  process.env.ADC_NODE_CONFIG ??
    (process.platform === "win32"
      ? resolve(process.env.LOCALAPPDATA ?? homedir(), "AgentDeviceCloud", "config", "node.json")
      : resolve(homedir(), ".config", "adc", "node.json"))
);

export async function loadConfig() {
  return ConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
}

export async function saveConfig(
  config: z.infer<typeof ConfigSchema>,
  createOnly = false
): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const temporary = `${configPath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx"
  });
  try {
    if (createOnly) await link(temporary, configPath);
    else await rename(temporary, configPath);
  } finally {
    await rm(temporary, { force: true });
  }
}
