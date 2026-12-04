import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(await readFile(resolve(root, "dist/sdk/manifest.json"), "utf8"));
const stage = await mkdtemp(resolve(tmpdir(), "adc-sdk-workspace-"));
try {
  await writeFile(resolve(stage, "package.json"), JSON.stringify({ type: "module", private: true }));
  execFileSync("npm", ["install", "--ignore-scripts", "--offline", "--no-audit", "--no-fund",
    resolve(root, "dist/sdk", manifest.archive.file)], { cwd: stage, stdio: "inherit" });
  await writeFile(resolve(stage, "verify.mjs"), [
    "import { createWorkspaceConnection, WorkspaceClientError } from '@adc/client/workspace';",
    "if (typeof createWorkspaceConnection !== 'function' || !WorkspaceClientError) throw new Error('Workspace export missing');",
    "console.log('Installed SDK Workspace export verified');"
  ].join("\n"));
  execFileSync(process.execPath, [resolve(stage, "verify.mjs")], { cwd: stage, stdio: "inherit" });
  execFileSync("pnpm", ["exec", "esbuild", resolve(stage, "verify.mjs"), "--bundle", "--platform=browser",
    "--format=esm", `--outfile=${resolve(stage, "browser.js")}`], { cwd: root, stdio: "inherit" });
} finally { await rm(stage, { recursive: true, force: true }); }
