# Generated release installer. Publish alongside manifest.json and the archives.
[CmdletBinding()]
param(
  [string]$Url = "",
  [string]$Code = "",
  [string]$DownloadUrl = "",
  [string]$Label = "",
  [string]$RootPath = "",
  [string]$RootId = "",
  [ValidateSet("", "none", "selected", "home", "full")]
  [string]$Access = "",
  [switch]$ReadOnly,
  [switch]$NoService,
  [switch]$CliOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol =
  [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Fail([string]$Message) {
  throw "ADC: $Message"
}

if ($CliOnly -and ($Code -or $Label -or $RootPath -or $RootId -or $Access -or $ReadOnly)) {
  Fail "-CliOnly cannot be combined with device pairing or folder options."
}

function Assert-DownloadUrl([string]$Value) {
  try {
    $Parsed = [Uri]$Value
  } catch {
    Fail "Download URL is invalid."
  }
  $Loopback = $Parsed.Host -in @("localhost", "127.0.0.1", "::1")
  if ($Parsed.Scheme -ne "https" -and -not ($Parsed.Scheme -eq "http" -and $Loopback)) {
    Fail "Download URL requires HTTPS (HTTP is allowed on loopback for local use)."
  }
  if (-not [string]::IsNullOrEmpty($Parsed.UserInfo) -or
      -not [string]::IsNullOrEmpty($Parsed.Query) -or
      -not [string]::IsNullOrEmpty($Parsed.Fragment)) {
    Fail "Download URL must not contain credentials, query parameters or fragments."
  }
}

function Assert-LocalPath([string]$Value, [string]$Name) {
  if (-not [IO.Path]::IsPathRooted($Value)) {
    Fail "$Name must be absolute."
  }
  if ($Value.StartsWith("\\") -or $Value.StartsWith("//")) {
    Fail "$Name must be on a local drive; UNC paths are not supported."
  }
}

function Write-Utf8([string]$Path, [string]$Content) {
  [IO.File]::WriteAllText($Path, $Content, [Text.UTF8Encoding]::new($false))
}

function Set-ReleasePointer([string]$Directory, [string]$Release) {
  $Current = Join-Path $Directory "current.txt"
  $Next = Join-Path $Directory (".current.next." + [Guid]::NewGuid().ToString("N"))
  $Backup = "$Next.backup"
  $Committed = $false
  try {
    Write-Utf8 $Next $Release
    if (Test-Path -LiteralPath $Current) {
      # PowerShell converts $null to "" for a .NET string argument. File.Replace
      # rejects an empty backup path, so always supply a real sibling path.
      [IO.File]::Replace($Next, $Current, $Backup)
    } else {
      [IO.File]::Move($Next, $Current)
    }
    $Committed = $true
  } finally {
    Remove-Item -LiteralPath $Next -Force -ErrorAction SilentlyContinue
    if ($Committed) {
      Remove-Item -LiteralPath $Backup -Force -ErrorAction SilentlyContinue
    }
  }
}

function Escape-Cmd([string]$Value) {
  return $Value.Replace("%", "%%")
}

function Test-ReleasePayload([string]$Expected, [string]$Installed) {
  foreach ($File in [IO.Directory]::EnumerateFiles($Expected, "*", [IO.SearchOption]::AllDirectories)) {
    $Relative = $File.Substring($Expected.Length).TrimStart([IO.Path]::DirectorySeparatorChar)
    $Target = Join-Path $Installed $Relative
    if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) { return $false }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash -ne
        (Get-FileHash -Algorithm SHA256 -LiteralPath $Target).Hash) { return $false }
  }
  return $true
}

function Move-ReleasePayload([string]$Source, [string]$Destination) {
  for ($Attempt = 0; ; $Attempt++) {
    try {
      # Directory.Move renames the whole tree; Move-Item can leave a partial release.
      [IO.Directory]::Move($Source, $Destination)
      return
    } catch {
      $ErrorCode = $_.Exception.GetBaseException().HResult -band 0xFFFF
      if ($ErrorCode -notin @(32, 33) -or $Attempt -ge 5) { throw }
      Start-Sleep -Milliseconds 200
    }
  }
}

$DefaultDownloadUrl = @ADC_DOWNLOAD_URL@
if ([string]::IsNullOrWhiteSpace($DownloadUrl)) {
  if (-not [string]::IsNullOrWhiteSpace($DefaultDownloadUrl)) {
    $DownloadUrl = $DefaultDownloadUrl
  } elseif (-not [string]::IsNullOrWhiteSpace($Url)) {
    $DownloadUrl = "$($Url.TrimEnd('/'))/downloads/node"
  } else {
    Fail "Use -Url ORIGIN or -DownloadUrl URL."
  }
}
Assert-DownloadUrl $DownloadUrl

if (-not [Environment]::Is64BitOperatingSystem -or
    -not [Environment]::Is64BitProcess) {
  Fail "This release requires 64-bit Windows 10 or Windows 11."
}
$NativeArchitecture = if ($env:PROCESSOR_ARCHITEW6432) {
  $env:PROCESSOR_ARCHITEW6432
} else {
  $env:PROCESSOR_ARCHITECTURE
}
if ($NativeArchitecture -ne "AMD64") {
  Fail "This release supports x64 Windows only."
}

$Archives = @{
@ADC_ARCHIVES@
}
$Archive = $Archives["win32-x64"]
if ($null -eq $Archive) {
  Fail "This release does not contain win32-x64."
}

$LocalAppData = [Environment]::GetFolderPath("LocalApplicationData")
if ([string]::IsNullOrWhiteSpace($LocalAppData)) {
  Fail "LOCALAPPDATA is unavailable."
}
$InstallDir = if ($env:ADC_INSTALL_DIR) {
  $env:ADC_INSTALL_DIR
} else {
  Join-Path $LocalAppData "Programs\AgentDeviceCloud"
}
$BinDir = if ($env:ADC_BIN_DIR) {
  $env:ADC_BIN_DIR
} else {
  Join-Path $LocalAppData "AgentDeviceCloud\bin"
}
$ConfigPath = if ($env:ADC_NODE_CONFIG) {
  $env:ADC_NODE_CONFIG
} else {
  Join-Path $LocalAppData "AgentDeviceCloud\config\node.json"
}
Assert-LocalPath $InstallDir "ADC_INSTALL_DIR"
Assert-LocalPath $BinDir "ADC_BIN_DIR"
Assert-LocalPath $ConfigPath "ADC_NODE_CONFIG"

$Marker = Join-Path $InstallDir ".adc-installation"
if ((Test-Path -LiteralPath $InstallDir) -and -not (Test-Path -LiteralPath $Marker)) {
  Fail "$InstallDir exists but is not an ADC installation. Choose a new ADC_INSTALL_DIR."
}
[IO.Directory]::CreateDirectory($InstallDir) | Out-Null
[IO.Directory]::CreateDirectory($BinDir) | Out-Null
Write-Utf8 $Marker "Agent Device Cloud`n"

$LockDir = Join-Path $InstallDir ".install-lock"
try {
  try {
    New-Item -ItemType Directory -Path $LockDir -ErrorAction Stop | Out-Null
  } catch {
    if (-not (Test-Path -LiteralPath $LockDir -PathType Container)) {
      throw
    }
    $ExistingPidFile = Join-Path $LockDir "pid"
    $ExistingPid = 0
    if (Test-Path -LiteralPath $ExistingPidFile) {
      [void][int]::TryParse(
        ([IO.File]::ReadAllText($ExistingPidFile).Trim()),
        [ref]$ExistingPid
      )
    }
    if ($ExistingPid -gt 0 -and
        (Get-Process -Id $ExistingPid -ErrorAction SilentlyContinue)) {
      Fail "Another installation is active (PID $ExistingPid)."
    }
    Remove-Item -LiteralPath $LockDir -Recurse -Force
    New-Item -ItemType Directory -Path $LockDir -ErrorAction Stop | Out-Null
  }
  $LockFile = Join-Path $LockDir "pid"
  Write-Utf8 $LockFile ([string]$PID)
} catch {
  Fail "Could not acquire the installation lock at $LockDir. $($_.Exception.Message)"
}

$Temporary = Join-Path $InstallDir (".download." + [Guid]::NewGuid().ToString("N"))
try {
  [IO.Directory]::CreateDirectory($Temporary) | Out-Null
  foreach ($Name in @("adc.cmd", "adc-node.cmd")) {
    $Launcher = Join-Path $BinDir $Name
    if ((Test-Path -LiteralPath $Launcher) -and
        -not ([IO.File]::ReadAllText($Launcher).Contains("REM ADC managed launcher"))) {
      Fail "$Launcher already exists and is not managed by ADC."
    }
  }

  $ArchivePath = Join-Path $Temporary "client.zip"
  Write-Host "Downloading Agent Device Cloud for win32-x64..."
  Invoke-WebRequest -UseBasicParsing -Uri "$($DownloadUrl.TrimEnd('/'))/$($Archive.File)" `
    -OutFile $ArchivePath
  $Actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $ArchivePath).Hash.ToLowerInvariant()
  if ($Actual -ne $Archive.Sha256) {
    Fail "Archive checksum mismatch. Existing release was preserved."
  }

  $Payload = Join-Path $Temporary "payload"
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $Payload

  # Finish every directory move before running node.exe. Windows can retain an
  # executable handle briefly after exit, including during antivirus scanning.
  $ReleaseName = [IO.Path]::GetFileNameWithoutExtension($Archive.File)
  $ReleasesDir = Join-Path $InstallDir "releases"
  $ReleaseDir = Join-Path $ReleasesDir $ReleaseName
  [IO.Directory]::CreateDirectory($ReleasesDir) | Out-Null
  if ((Test-Path -LiteralPath $ReleaseDir) -and
      (Test-ReleasePayload $Payload $ReleaseDir)) {
    Remove-Item -LiteralPath $Payload -Recurse -Force
  } else {
    if (Test-Path -LiteralPath $ReleaseDir) {
      # Preserve a running or incomplete older directory; install a complete copy.
      $ReleaseName += "-" + [Guid]::NewGuid().ToString("N")
      $ReleaseDir = Join-Path $ReleasesDir $ReleaseName
    }
    Move-ReleasePayload $Payload $ReleaseDir
  }

  $Runtime = Join-Path $ReleaseDir "runtime\bin\node.exe"
  & $Runtime "--version" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Fail "Bundled runtime cannot run on this operating system."
  }

  $env:ADC_INSTALL_DIR = $InstallDir
  $env:ADC_BIN_DIR = $BinDir
  $env:ADC_NODE_CONFIG = $ConfigPath

  $CurrentPath = Join-Path $InstallDir "current.txt"
  $PreviousRelease = if (Test-Path -LiteralPath $CurrentPath) {
    [IO.File]::ReadAllText($CurrentPath).Trim()
  } else {
    ""
  }
  Set-ReleasePointer $InstallDir $ReleaseName

  $EscapedInstall = Escape-Cmd $InstallDir
  $EscapedBin = Escape-Cmd $BinDir
  $EscapedDownload = Escape-Cmd $DownloadUrl
  $EscapedConfig = Escape-Cmd $ConfigPath
  $ServiceLine = if ($env:ADC_SERVICE_DIR) {
    "set `"ADC_SERVICE_DIR=$(Escape-Cmd $env:ADC_SERVICE_DIR)`"`r`n"
  } else {
    ""
  }
  foreach ($Name in @("adc", "adc-node")) {
    $Content = "@echo off`r`n" +
      "REM ADC managed launcher`r`n" +
      "`"%SystemRoot%\System32\chcp.com`" 65001 >nul 2>&1`r`n" +
      "setlocal DisableDelayedExpansion`r`n" +
      "set `"ADC_INSTALL_DIR=$EscapedInstall`"`r`n" +
      "set `"ADC_BIN_DIR=$EscapedBin`"`r`n" +
      "set `"ADC_UPDATE_URL=$EscapedDownload`"`r`n" +
      "if not defined ADC_NODE_CONFIG set `"ADC_NODE_CONFIG=$EscapedConfig`"`r`n" +
      $ServiceLine +
      "for /f `"usebackq delims=`" %%R in (`"%ADC_INSTALL_DIR%\current.txt`") do set `"ADC_RELEASE=%%R`"`r`n" +
      "`"%ADC_INSTALL_DIR%\releases\%ADC_RELEASE%\runtime\bin\node.exe`" " +
      "`"%ADC_INSTALL_DIR%\releases\%ADC_RELEASE%\lib\$Name.mjs`" %*`r`n" +
      "exit /b %ERRORLEVEL%`r`n"
    Write-Utf8 (Join-Path $BinDir "$Name.cmd") $Content
  }

  $ProcessEntries = @($env:Path -split ";" | Where-Object { $_ })
  if ($ProcessEntries -notcontains $BinDir) {
    $env:Path = (($ProcessEntries + $BinDir) -join ";")
  }
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ([string]::IsNullOrEmpty($UserPath)) { $UserPath = "" }
  $UserEntries = @($UserPath -split ";" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($UserEntries -notcontains $BinDir) {
    try {
      [Environment]::SetEnvironmentVariable("Path", (($UserEntries + $BinDir) -join ";"), "User")
      Write-Utf8 (Join-Path $InstallDir ".adc-managed-user-path") "$BinDir`n"
      if (-not ("AdcNative.PathBroadcast" -as [type])) {
        Add-Type -Namespace AdcNative -Name PathBroadcast -MemberDefinition @"
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
"@
      }
      $BroadcastResult = [UIntPtr]::Zero
      [AdcNative.PathBroadcast]::SendMessageTimeout([IntPtr]0xFFFF, 0x1A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$BroadcastResult) | Out-Null
    } catch {
      Write-Host "Could not update the user PATH. Commands work in this terminal; add $BinDir to PATH for future terminals."
    }
  }

  if (-not $CliOnly) {
    $SetupArgs = @("setup")
    if ($Url) { $SetupArgs += @("--url", $Url) }
    if ($Code) { $SetupArgs += @("--code", $Code) }
    if ($Label) { $SetupArgs += @("--label", $Label) }
    if ($RootPath) { $SetupArgs += @("--root-path", $RootPath) }
    if ($RootId) { $SetupArgs += @("--root-id", $RootId) }
    if ($Access) { $SetupArgs += @("--access", $Access) }
    if ($ReadOnly) { $SetupArgs += "--read-only" }
    if ($NoService) { $SetupArgs += "--no-service" }
    & (Join-Path $BinDir "adc-node.cmd") @SetupArgs
    if ($LASTEXITCODE -ne 0) {
      if ($PreviousRelease) {
        Set-ReleasePointer $InstallDir $PreviousRelease
        $RollbackArgs = @("setup")
        if ($NoService) { $RollbackArgs += "--no-service" }
        & (Join-Path $BinDir "adc-node.cmd") @RollbackArgs | Out-Null
        Fail "Device setup failed. The previous release was restored."
      }
      Fail "Device setup failed. Installed files and any completed pairing were kept. Retry with: & '$(Join-Path $BinDir 'adc-node.cmd')' setup"
    }
  }

  Write-Host ""
  Write-Host "Installed. Commands are ready: adc / adc-node"
  if ($CliOnly) {
    Write-Host "Status: & '$(Join-Path $BinDir 'adc.cmd')' status --json"
  } else {
    Write-Host "Status: & '$(Join-Path $BinDir 'adc-node.cmd')' status"
  }
} finally {
  if (Test-Path -LiteralPath $Temporary) {
    Remove-Item -LiteralPath $Temporary -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath (Join-Path $LockDir "pid") -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $LockDir -Force -ErrorAction SilentlyContinue
}
