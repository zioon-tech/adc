import { describe, expect, it } from "vitest";
import { windowsInstallCommand } from "./install-command.ts";

describe("Windows install command", () => {
  it("keeps installation in the current PowerShell and enables TLS before downloading", () => {
    const command = windowsInstallCommand("https://devices.example.com/install.ps1", {
      url: "https://devices.example.com", code: "test-code"
    });
    expect(command.indexOf("Tls12")).toBeLessThan(command.indexOf("Invoke-RestMethod"));
    expect(command).toContain("-UseBasicParsing");
    expect(command).toContain("-ErrorAction Stop");
    expect(command).toContain("& ([scriptblock]::Create");
    expect(command).toContain("-Code 'test-code'");
    expect(command).not.toMatch(/powershell\.exe|OutFile|ExecutionPolicy|\$env:TEMP/);
    expect(command.length).toBeLessThan(400);
  });

  it("quotes all literal values, including apostrophes and shell metacharacters", () => {
    const command = windowsInstallCommand("https://devices.example.com/a'b/install.ps1", {
      url: "https://devices.example.com",
      downloadUrl: "https://downloads.example.com/node",
      code: "code'$()",
      label: "Owner's $PC",
      access: "selected",
      rootPath: "C:\\Users\\Owner's PC\\$data",
      readOnly: true,
      noService: true
    });
    expect(command).toContain("'https://devices.example.com/a''b/install.ps1'");
    expect(command).toContain("-DownloadUrl 'https://downloads.example.com/node'");
    expect(command).toContain("-Code 'code''$()'");
    expect(command).toContain("-Label 'Owner''s $PC'");
    expect(command).toContain("-RootPath 'C:\\Users\\Owner''s PC\\$data'");
    expect(command).toContain("-Access 'selected' -RootPath");
    expect(command).toContain("-ReadOnly -NoService");
  });

  it("supports updating an existing device without a pairing code", () => {
    const command = windowsInstallCommand("https://devices.example.com/install.ps1", {
      downloadUrl: "https://downloads.example.com/node"
    });
    expect(command).toContain("-DownloadUrl");
    expect(command).not.toMatch(/-Code|-Url|-NoService/);
  });

  it("supports installing only the CLI", () => {
    expect(windowsInstallCommand("https://devices.example.com/install.ps1", { cliOnly: true }))
      .toContain("-CliOnly");
  });
});
