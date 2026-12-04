import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { windowsTaskDefinition, windowsUserPathRemovalCommand } from "./service.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

describe("macOS service startup", () => {
  it.runIf(process.platform === "darwin")(
    "waits for asynchronous bootout before registering the updated service",
    async () => {
      const directory = await mkdtemp(resolve(tmpdir(), "adc-service-install-"));
      temporaryDirectories.push(directory);
      const configPath = resolve(directory, "node.json");
      const serviceDirectory = resolve(directory, "LaunchAgents");
      const binDirectory = resolve(directory, "bin");
      const installDirectory = resolve(directory, "install");
      const commandLog = resolve(directory, "launchctl.log");
      const stateFile = resolve(directory, "launchctl-state");
      await mkdir(serviceDirectory);
      await mkdir(binDirectory);
      await mkdir(installDirectory);
      await writeFile(resolve(installDirectory, ".adc-installation"), "Agent Device Cloud\n");
      await writeFile(configPath, JSON.stringify({
        controlPlaneUrl: "https://adc.example.com",
        nodeId: "test-node", accountId: "test-account",
        privateKey: "test-only", publicKey: "test-only",
        stateDirectory: resolve(directory, "state"), roots: []
      }));
      const suffix = createHash("sha256").update(configPath).digest("hex").slice(0, 12);
      const label = `com.agentdevicecloud.node.${suffix}`;
      const plist = resolve(serviceDirectory, `${label}.plist`);
      await writeFile(plist, "<plist/>");
      await writeFile(stateFile, "loaded\n");
      const launchctl = resolve(binDirectory, "launchctl");
      await writeFile(launchctl, `#!/bin/sh
printf '%s\\n' "$*" >> "$ADC_TEST_LAUNCHCTL_LOG"
state=$(cat "$ADC_TEST_LAUNCHCTL_STATE")
case "$1:$state" in
  print:loaded) exit 0 ;;
  bootout:loaded) printf 'stopping\\n' > "$ADC_TEST_LAUNCHCTL_STATE"; exit 0 ;;
  print:stopping) printf 'removed\\n' > "$ADC_TEST_LAUNCHCTL_STATE"; exit 0 ;;
  print:removed) printf 'Could not find service\\n' >&2; exit 3 ;;
  bootstrap:removed) printf 'running\\n' > "$ADC_TEST_LAUNCHCTL_STATE"; exit 0 ;;
esac
printf 'Unexpected command while %s\\n' "$state" >&2
exit 2
`);
      await chmod(launchctl, 0o755);
      const moduleUrl = pathToFileURL(resolve(import.meta.dirname, "service.ts")).href;
      await promisify(execFile)(process.execPath, [
        "--import", "tsx", "--input-type=module", "--eval",
        `const service = await import(${JSON.stringify(moduleUrl)}); await service.installService();`
      ], {
        env: {
          ...process.env,
          ADC_NODE_CONFIG: configPath, ADC_SERVICE_DIR: serviceDirectory,
          ADC_INSTALL_DIR: installDirectory, ADC_BIN_DIR: binDirectory,
          ADC_TEST_LAUNCHCTL_LOG: commandLog, ADC_TEST_LAUNCHCTL_STATE: stateFile,
          PATH: `${binDirectory}:${process.env.PATH ?? ""}`
        }
      });
      const target = `gui/${process.getuid!()}/${label}`;
      expect((await readFile(commandLog, "utf8")).trim().split("\n")).toEqual([
        `print ${target}`, `bootout ${target}`, `print ${target}`,
        `print ${target}`, `print ${target}`,
        `bootstrap gui/${process.getuid!()} ${plist}`
      ]);
      expect((await readFile(stateFile, "utf8")).trim()).toBe("running");
      expect(await readFile(plist, "utf8")).toContain("<key>ExitTimeOut</key>");
    }
  );

  it.runIf(process.platform === "darwin").each([
    {
      action: "startService",
      name: "bootstraps when a stale launchd entry disappears before kickstart",
      missing: true
    },
    {
      action: "restartService",
      name: "restarts the loaded job without racing bootout",
      missing: false
    },
    {
      action: "restartService",
      name: "bootstraps when the job disappears during restart",
      missing: true
    }
  ])("$name", async ({ action, missing }) => {
      const directory = await mkdtemp(resolve(tmpdir(), "adc-service-"));
      temporaryDirectories.push(directory);
      const configPath = resolve(directory, "node.json");
      const serviceDirectory = resolve(directory, "LaunchAgents");
      const binDirectory = resolve(directory, "bin");
      const installDirectory = resolve(directory, "install");
      const commandLog = resolve(directory, "launchctl.log");
      await mkdir(serviceDirectory);
      await mkdir(binDirectory);
      await mkdir(installDirectory);
      await writeFile(resolve(installDirectory, ".adc-installation"), "Agent Device Cloud\n");

      const suffix = createHash("sha256").update(configPath).digest("hex").slice(0, 12);
      const label = `com.agentdevicecloud.node.${suffix}`;
      await writeFile(resolve(serviceDirectory, `${label}.plist`), "<plist/>");
      const launchctl = resolve(binDirectory, "launchctl");
      await writeFile(
        launchctl,
        `#!/bin/sh
printf '%s\\n' "$*" >> "$ADC_TEST_LAUNCHCTL_LOG"
case "$1" in
  print) exit 0 ;;
  kickstart) ${missing ? `printf 'Could not find service "%s"\\n' "$2" >&2; exit 3` : "exit 0"} ;;
  bootstrap) exit 0 ;;
esac
exit 2
`
      );
      await chmod(launchctl, 0o755);

      const moduleUrl = pathToFileURL(resolve(import.meta.dirname, "service.ts")).href;
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `const service = await import(${JSON.stringify(moduleUrl)}); await service.${action}();`
        ],
        {
          env: {
            ...process.env,
            ADC_NODE_CONFIG: configPath,
            ADC_SERVICE_DIR: serviceDirectory,
            ADC_INSTALL_DIR: installDirectory,
            ADC_BIN_DIR: binDirectory,
            ADC_TEST_LAUNCHCTL_LOG: commandLog,
            PATH: `${binDirectory}:${process.env.PATH ?? ""}`
          }
        }
      );

      const calls = (await readFile(commandLog, "utf8")).trim().split("\n");
      const target = `gui/${process.getuid!()}/${label}`;
      expect(calls).toEqual(action === "startService" ? [
        `print ${target}`, `kickstart ${target}`,
        `bootstrap gui/${process.getuid!()} ${resolve(serviceDirectory, `${label}.plist`)}`
      ] : missing ? [
        `print ${target}`, `kickstart -k ${target}`, `print ${target}`, `kickstart ${target}`,
        `bootstrap gui/${process.getuid!()} ${resolve(serviceDirectory, `${label}.plist`)}`
      ] : [`print ${target}`, `kickstart -k ${target}`]);
    });
});

describe("Windows task startup", () => {
  it("defines a least-privilege logon task with restart behavior", () => {
    const xml = windowsTaskDefinition("C:\\Users\\owner\\ADC & Tools\\node.exe", "S-1-5-21-1234",
      '"C:\\Users\\owner\\ADC & Tools\\node.json"');
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<RestartOnFailure>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("ADC &amp; Tools");
    expect(xml).toContain("<UserId>S-1-5-21-1234</UserId>");
    expect(xml).toContain("<Arguments>&quot;C:\\Users\\owner\\ADC &amp; Tools\\node.json&quot;</Arguments>");
  });

  it("removes only the managed bin directory from the user PATH", () => {
    const command = windowsUserPathRemovalCommand("C:\\Users\\owner\\ADC ' Tools\\bin");
    expect(command).toContain("$target='C:\\Users\\owner\\ADC '' Tools\\bin'");
    expect(command).toContain("[StringComparison]::OrdinalIgnoreCase");
    expect(command).toContain("SetEnvironmentVariable('Path'");
    expect(command).toContain("SendMessageTimeout");
  });
});
