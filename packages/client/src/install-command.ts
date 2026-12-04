export interface WindowsInstallOptions {
  url?: string | undefined;
  downloadUrl?: string | undefined;
  code?: string | undefined;
  label?: string | undefined;
  access?: string | undefined;
  rootPath?: string | undefined;
  readOnly?: boolean | undefined;
  noService?: boolean | undefined;
  cliOnly?: boolean | undefined;
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Run in the caller's PowerShell so the installer can update its PATH too. */
export function windowsInstallCommand(
  installerUrl: string,
  options: WindowsInstallOptions = {}
): string {
  const values = [
    ["Url", options.url],
    ["DownloadUrl", options.downloadUrl],
    ["Code", options.code],
    ["Label", options.label],
    ["Access", options.access],
    ["RootPath", options.rootPath]
  ] as const;
  const args = [
    ...values.flatMap(([name, value]) => value ? [`-${name} ${quote(value)}`] : []),
    ...(options.readOnly ? ["-ReadOnly"] : []),
    ...(options.noService ? ["-NoService"] : []),
    ...(options.cliOnly ? ["-CliOnly"] : [])
  ];
  return [
    "[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12;",
    `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing ${quote(installerUrl)} -ErrorAction Stop)))`,
    ...args
  ].join(" ");
}
