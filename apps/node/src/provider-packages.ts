import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { z } from "zod";
import { McpProviderIdSchema } from "@adc/protocol";
import { McpProviderConfigSchema, type McpProviderConfig, type NodeConfig } from "./config.ts";
import { McpProviderManager } from "./mcp-providers.ts";

const MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_CONTENT = 192 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const safePath = (name: string) =>
  /^[a-zA-Z0-9@_+./-]{1,512}$/.test(name) &&
  name
    .split("/")
    .every(
      (part) =>
        part &&
        part !== "." &&
        part !== ".." &&
        !part.endsWith(".") &&
        !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    );
const FilePath = z.string().refine(safePath, "Invalid portable package path.");
export const ProviderPackageSchema = z
  .object({
    formatVersion: z.literal(1),
    adcApi: z.literal(1),
    providerId: McpProviderIdSchema,
    name: z.string().trim().min(1).max(128),
    version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/),
    runtime: z.literal("node"),
    entry: FilePath,
    args: z.array(z.string().max(8192)).max(64).default([]),
    executionContext: z.literal("adc-v1").optional(),
    files: z.record(
      FilePath,
      z
        .object({
          sha256: Digest,
          size: z.number().int().nonnegative().max(MAX_CONTENT),
          executable: z.boolean().optional()
        })
        .strict()
    )
  })
  .strict();
type Manifest = z.infer<typeof ProviderPackageSchema>;

async function readArchive(source: string): Promise<Uint8Array> {
  if (!/^https?:/i.test(source)) {
    const info = await lstat(source);
    if (!info.isFile() || info.size > MAX_ARCHIVE)
      throw new Error("Provider package must be a file no larger than 64 MiB.");
    const bytes = await readFile(source);
    if (bytes.length > MAX_ARCHIVE) throw new Error("Provider package exceeds 64 MiB.");
    return bytes;
  }
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Use an HTTPS package URL without credentials or fragments.");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body)
    throw new Error(`Provider package download failed (${response.status}).`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_ARCHIVE) throw new Error("Provider package exceeds 64 MiB.");
      chunks.push(result.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

function unpack(
  bytes: Uint8Array,
  sha256: string
): { manifest: Manifest; files: Record<string, Uint8Array> } {
  if (digest(bytes) !== Digest.parse(sha256)) throw new Error("Provider package SHA256 mismatch.");
  let expanded = 0;
  const seen = new Set<string>();
  const files = unzipSync(bytes, {
    filter: (entry) => {
      if (!safePath(entry.name) || seen.has(entry.name.toLowerCase()))
        throw new Error("Invalid or duplicate package path.");
      seen.add(entry.name.toLowerCase());
      expanded += entry.originalSize;
      if (seen.size > 10_000 || expanded > MAX_CONTENT)
        throw new Error("Provider package extraction limit exceeded.");
      return true;
    }
  });
  const raw = files["provider.json"];
  if (!raw || raw.length > 2 * 1024 * 1024) throw new Error("Missing or oversized provider.json.");
  const manifest = ProviderPackageSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
  );
  if (!manifest.files[manifest.entry] || manifest.files["provider.json"])
    throw new Error("Invalid provider entry or file manifest.");
  if (Object.keys(files).length !== Object.keys(manifest.files).length + 1)
    throw new Error("Unlisted files in provider package.");
  for (const [name, info] of Object.entries(manifest.files)) {
    const file = files[name];
    if (!file || file.length !== info.size || digest(file) !== info.sha256)
      throw new Error(`Provider file integrity failed: ${name}`);
  }
  return { manifest, files };
}

function providerConfig(
  manifest: Manifest,
  directory: string,
  sha256: string,
  previous?: string
): McpProviderConfig {
  return McpProviderConfigSchema.parse({
    providerId: manifest.providerId,
    name: manifest.name,
    transport: "stdio",
    command: process.execPath,
    args: [join(directory, manifest.entry), ...manifest.args],
    cwd: directory,
    env: {},
    ...(manifest.executionContext ? { executionContext: manifest.executionContext } : {}),
    package: {
      version: manifest.version,
      sha256,
      ...(previous && previous !== sha256 ? { previousSha256: previous } : {})
    }
  });
}

async function probe(config: McpProviderConfig): Promise<void> {
  const manager = new McpProviderManager();
  try {
    await manager.update([config]);
    if (!manager.capabilities().length)
      throw new Error(
        "Provider health check failed: no valid tools discovered. Active configuration was preserved."
      );
  } finally {
    await manager.close();
  }
}

function packageDirectory(config: NodeConfig, providerId: string, sha256: string): string {
  return resolve(
    config.stateDirectory,
    "providers",
    McpProviderIdSchema.parse(providerId),
    "releases",
    Digest.parse(sha256)
  );
}

// Install is a device-owner CLI operation. No install scripts, shell interpolation,
// remote control-plane credential, or application-specific dependency is involved.
export async function installProviderPackage(
  config: NodeConfig,
  source: string,
  sha256: string
): Promise<McpProviderConfig> {
  const bytes = await readArchive(source);
  const { manifest, files } = unpack(bytes, sha256);
  const destination = packageDirectory(config, manifest.providerId, sha256);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dirname(destination), ".staging-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(staging, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, content, {
        flag: "wx",
        mode: manifest.files[name]?.executable ? 0o700 : 0o600
      });
    }
    await writeFile(join(staging, "package.zip"), bytes, { flag: "wx", mode: 0o600 });
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
    }
    return await activateProviderPackage(config, manifest.providerId, sha256);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function activateProviderPackage(
  config: NodeConfig,
  providerId: string,
  sha256: string
): Promise<McpProviderConfig> {
  const configuredDirectory = packageDirectory(config, providerId, sha256);
  if ((await lstat(configuredDirectory)).isSymbolicLink())
    throw new Error("Provider release must not be a symlink.");
  const directory = await realpath(configuredDirectory);
  const { manifest, files } = unpack(await readArchive(join(directory, "package.zip")), sha256);
  if (manifest.providerId !== providerId) throw new Error("Provider package identity mismatch.");
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    if (
      (await realpath(path)) !== path ||
      !(await lstat(path)).isFile() ||
      digest(await readFile(path)) !== digest(content)
    )
      throw new Error(`Installed provider file changed: ${name}`);
  }
  const before = config.mcpProviders.find((provider) => provider.providerId === providerId);
  const previous =
    before?.transport === "stdio"
      ? before.package?.sha256 === sha256
        ? before.package.previousSha256
        : before.package?.sha256
      : undefined;
  const provider = providerConfig(manifest, directory, sha256, previous);
  await probe(provider);
  return provider;
}

export async function listProviderVersions(config: NodeConfig, providerId: string) {
  McpProviderIdSchema.parse(providerId);
  const directory = resolve(config.stateDirectory, "providers", providerId, "releases");
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return (
    await Promise.all(
      entries
        .filter((name) => Digest.safeParse(name).success)
        .map(async (sha256) => {
          const manifest = ProviderPackageSchema.parse(
            JSON.parse(await readFile(join(directory, sha256, "provider.json"), "utf8"))
          );
          return { version: manifest.version, sha256 };
        })
    )
  ).sort((a, b) => a.version.localeCompare(b.version));
}
