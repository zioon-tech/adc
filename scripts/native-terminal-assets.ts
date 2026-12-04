import { chmod, cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

/** Copy runtime files only. Never run npm or a compiler on the user's device. */
export async function nativeTerminalAssets(repository: string, targets: string[]) {
  const require = createRequire(resolve(repository, "apps/node/package.json"));
  const source = dirname(require.resolve("node-pty/package.json"));
  const packageBytes = await readFile(resolve(source, "package.json"));
  const metadata = JSON.parse(packageBytes.toString());
  if (metadata.version !== "1.1.0") throw new Error("Unexpected native terminal dependency version.");
  const common = new Map<string, Buffer>([["package.json", packageBytes]]);
  const collect = async (directory: string, prefix: string, files: Map<string, Buffer>, javascript = false) => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${prefix}${entry.name}`, path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Native dependency contains a symlink: ${name}`);
      if (entry.isDirectory()) await collect(path, `${name}/`, files, javascript);
      else if (entry.isFile() && (javascript ? name.endsWith(".js") && !name.endsWith(".test.js")
        : /\.(node|dll|exe)$/.test(name) || entry.name === "spawn-helper"))
        files.set(name, await readFile(path));
    }
  };
  await collect(resolve(source, "lib"), "lib/", common, true);
  common.set("LICENSE", await readFile(resolve(source, "LICENSE")));
  common.set("deps/winpty/LICENSE", await readFile(resolve(source, "deps/winpty/LICENSE")));
  const binaries = new Map<string, Map<string, Buffer>>();
  for (const target of targets) {
    let directory = resolve(source, "prebuilds", target);
    if (process.env.ADC_PTY_NATIVE_DIR) {
      directory = resolve(process.env.ADC_PTY_NATIVE_DIR, target);
      const supplied = JSON.parse(await readFile(resolve(directory, "metadata.json"), "utf8"));
      if (supplied.package !== "node-pty" || supplied.version !== metadata.version || supplied.target !== target)
        throw new Error(`Native terminal source metadata mismatch: ${target}`);
    } else if (!await stat(directory).then(value => value.isDirectory()).catch(() => false)) {
      if (target !== `${process.platform}-${process.arch}`)
        throw new Error(`No node-pty native binary for ${target}. Build on that platform, or supply ADC_PTY_NATIVE_DIR with verified target builds.`);
      directory = resolve(source, "build/Release");
    }
    const files = new Map<string, Buffer>();
    await collect(directory, "", files);
    const required = target.startsWith("win32-")
      ? ["conpty.node", "conpty_console_list.node", "pty.node", "winpty.dll", "winpty-agent.exe"]
      : target.startsWith("darwin-") ? ["pty.node", "spawn-helper"] : ["pty.node"];
    for (const name of required)
      if (!files.has(name)) throw new Error(`Missing native terminal binary: ${target}/${name}`);
    binaries.set(target, files);
  }
  const hash = createHash("sha256");
  for (const [name, bytes] of common) hash.update(name).update(bytes);
  for (const [target, files] of [...binaries].sort(([a], [b]) => a.localeCompare(b)))
    for (const [name, bytes] of files) hash.update(`${target}/${name}`).update(bytes);
  return {
    digest: hash.digest("hex"),
    async copyTo(payload: string, target: string) {
      const destination = resolve(payload, "node_modules/node-pty");
      const files = new Map(common);
      for (const [name, bytes] of binaries.get(target)!)
        files.set(`prebuilds/${target}/${name}`, bytes);
      for (const [name, bytes] of files) {
        const path = resolve(destination, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes);
        if (name.endsWith("/spawn-helper")) await chmod(path, 0o755);
      }
    },
    async copyLicenses(destination: string) {
      await mkdir(destination, { recursive: true });
      await cp(resolve(source, "LICENSE"), resolve(destination, "node-pty-LICENSE"));
      await cp(resolve(source, "deps/winpty/LICENSE"), resolve(destination, "winpty-LICENSE"));
    }
  };
}
