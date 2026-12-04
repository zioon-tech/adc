import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function windowsBackgroundAssets(repository: string, staging: string, targets: string[]) {
  if (!targets.some(target => target.startsWith("win32-"))) return;
  if (targets.some(target => target.startsWith("win32-") && target !== "win32-x64"))
    throw new Error("Unsupported Windows background host target.");
  const binary = resolve(staging, "adc-node-background.exe");
  const go = process.env.ADC_GO ?? "go";
  execFileSync(go, [
    "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -H=windowsgui",
    "-o", binary, resolve(repository, "apps/node/windows/background.go")
  ], { env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" }, stdio: "inherit" });
  const goRoot = execFileSync(go, ["env", "GOROOT"], { encoding: "utf8" }).trim();
  const license = await readFile(resolve(goRoot, "LICENSE"))
    .catch(() => readFile(resolve(goRoot, "../LICENSE"))); // Homebrew moves LICENSE one level up.
  return {
    digest: createHash("sha256").update(await readFile(binary)).digest("hex"),
    async copyTo(payload: string) {
      await mkdir(resolve(payload, "runtime/bin"), { recursive: true });
      await copyFile(binary, resolve(payload, "runtime/bin/adc-node-background.exe"));
    },
    async copyLicense(directory: string) {
      await writeFile(resolve(directory, "Go-LICENSE"), license);
    }
  };
}
