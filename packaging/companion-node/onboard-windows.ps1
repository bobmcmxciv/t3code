param(
  [Parameter(Mandatory=$true)][string]$EnvId,
  [string]$GatewayUrl = "https://t3.bobmcmxciv.xin",
  [string]$GatewayToken = "",
  [int]$LocalPort = 3773,
  [string]$InstallRoot = ""
)
$ErrorActionPreference = "Stop"
$EnvId = $EnvId.Trim().ToLower()

function Write-HiddenVbsLauncher {
  param(
    [Parameter(Mandatory=$true)][string]$VbsPath,
    [Parameter(Mandatory=$true)][string]$CommandLine
  )
  $escaped = $CommandLine.Replace('"', '""')
  $vbsContent = "Set sh = CreateObject(""WScript.Shell"")`r`nsh.Run ""$escaped"", 0, False`r`n"
  [IO.File]::WriteAllText($VbsPath, $vbsContent, [Text.Encoding]::ASCII)
}

if (-not $GatewayToken) {
  $hapiSettings = Join-Path $env:USERPROFILE ".hapi\settings.json"
  if (Test-Path $hapiSettings) {
    $j = Get-Content $hapiSettings -Raw | ConvertFrom-Json
    if ($j.cliApiToken) { $GatewayToken = $j.cliApiToken.Trim() }
  }
}
if (-not $GatewayToken) { throw "Missing -GatewayToken and no cliApiToken in ~/.hapi/settings.json" }

if (-not $InstallRoot) {
  $InstallRoot = Join-Path $env:USERPROFILE ".t3-companion"
}
$BinDir = Join-Path $InstallRoot "bin"
$BaseDir = Join-Path $InstallRoot "state"
$LogDir = Join-Path $InstallRoot "logs"
New-Item -ItemType Directory -Force -Path $BinDir, $BaseDir, $LogDir | Out-Null
[IO.File]::WriteAllText((Join-Path $InstallRoot "token"), $GatewayToken)

$H = @{ Authorization = "Bearer $GatewayToken" }
Write-Host "[1/6] Fetching bootstrap config for $EnvId from $GatewayUrl..."
$boot = Invoke-RestMethod -Uri "$GatewayUrl/_portal/api/admin/node-bootstrap?envId=$EnvId" -Headers $H
if (-not $boot.port -or -not $boot.sshPrivateKey) { throw "Bootstrap response missing port or sshPrivateKey" }
Write-Host "  Target ECS port: $($boot.port) | host: $($boot.host)"

# [2/6] Install the current hardened t3 through the gateway's checksum-verified installer.
# Never reuse a t3.exe found on PATH: it may be an official build that phones home.
$t3Version = [string](Invoke-RestMethod -Uri "$GatewayUrl/t3/releases/meta/latest").version
if (-not $t3Version) { throw "The gateway publishes no stable t3 release ($GatewayUrl/t3/releases/meta/latest)" }
Write-Host "[2/6] Installing hardened t3 $t3Version via $GatewayUrl/t3/install.ps1..."
$t3Home = Join-Path $InstallRoot "t3home"
$installer = Join-Path $InstallRoot "install-t3.ps1"
curl.exe -fsSL --ssl-no-revoke --retry 3 -o $installer "$GatewayUrl/t3/install.ps1"
if ($LASTEXITCODE -ne 0) { throw "Failed to download $GatewayUrl/t3/install.ps1" }
$env:T3CODE_HOME = $t3Home
$env:T3CODE_INSTALL_BIN_DIR = $BinDir
$env:T3CODE_RELEASE_BASE_URL = "$GatewayUrl/t3/releases"
$env:T3CODE_VERSION = $t3Version
& powershell -NoProfile -ExecutionPolicy Bypass -File $installer
if ($LASTEXITCODE -ne 0) { throw "The t3 installer failed ($LASTEXITCODE)" }
$t3Exe = Join-Path $t3Home "runtime\versions\$t3Version\t3.exe"
if (-not (Test-Path $t3Exe)) { throw "Failed to locate the installed t3.exe at $t3Exe" }
Write-Host "  t3.exe: $t3Exe ($(& $t3Exe --version))"

# [3/6] Configure Microsoft built-in OpenSSH reverse tunnel (zero antivirus false positives!)
$sshExe = "C:\Windows\System32\OpenSSH\ssh.exe"
if (-not (Test-Path $sshExe)) { $sshExe = (Get-Command ssh.exe -ErrorAction Stop).Source }
$sshKey = Join-Path $InstallRoot "tunnel.key"
if (Test-Path $sshKey) {
  icacls $sshKey /grant "${env:USERNAME}:(F)" | Out-Null
  Remove-Item -Force -ErrorAction SilentlyContinue $sshKey
}
[IO.File]::WriteAllText($sshKey, ($boot.sshPrivateKey -replace "`r`n", "`n"))
# Tighten NTFS permissions on private key so OpenSSH accepts it
icacls $sshKey /inheritance:r /grant:r "${env:USERNAME}:(R)" | Out-Null
Write-Host "[3/6] OpenSSH ready: $sshExe (key permissions locked)"

# [4/6] Detect if T3 is already listening on $LocalPort; if so reuse its port or start our dedicated t3 serve
$existingT3 = $false
try {
  $r0 = Invoke-WebRequest -Uri "http://127.0.0.1:$LocalPort/api/auth/session" -UseBasicParsing -TimeoutSec 2
  if ($r0.StatusCode -eq 200) { $existingT3 = $true }
} catch {}

if ($existingT3) {
  # Check if existing listener uses a custom --base-dir; if so, switch our dedicated serve to 3775 to avoid conflict
  $proc = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match "--port\s+$LocalPort" } | Select-Object -First 1
  if ($proc -and $proc.CommandLine -match '--base-dir\s+"?([^"]+)"?') {
    $BaseDir = $Matches[1].Trim()
    Write-Host "  Reusing active T3 instance on port $LocalPort (base-dir: $BaseDir)"
  } else {
    $LocalPort = 3775
    $existingT3 = $false
    Write-Host "  Port 3773 occupied by another T3 instance; launching dedicated companion t3 serve on port $LocalPort"
  }
}

$serveCmd = Join-Path $InstallRoot "run-t3-serve.cmd"
$tunnelCmd = Join-Path $InstallRoot "run-t3-tunnel.cmd"
$serveVbs = Join-Path $InstallRoot "run-t3-serve.vbs"
$tunnelVbs = Join-Path $InstallRoot "run-t3-tunnel.vbs"

@"
@echo off
set T3CODE_TELEMETRY_ENABLED=false
set T3CODE_OTEL_SDK_DISABLED=true
set T3CODE_MODEL_MANIFEST_URL=$GatewayUrl/t3/model-manifest.json
set T3CODE_RELEASE_BASE_URL=$GatewayUrl/t3/releases
:loop
"$t3Exe" serve --port $LocalPort --base-dir "$BaseDir" >> "$LogDir\t3-serve.log" 2>&1
timeout /t 3 /nobreak >nul
goto loop
"@ | Set-Content -Encoding ASCII $serveCmd

@"
@echo off
:loop
"$sshExe" -N -T -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$InstallRoot\known_hosts" -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -i "$sshKey" -R 172.17.0.1:$($boot.port):127.0.0.1:$LocalPort $($boot.sshUser)@$($boot.sshHost) -p $($boot.sshPort) >> "$LogDir\t3-tunnel.log" 2>&1
timeout /t 5 /nobreak >nul
goto loop
"@ | Set-Content -Encoding ASCII $tunnelCmd

Write-HiddenVbsLauncher -VbsPath $serveVbs -CommandLine "cmd.exe /c `"$serveCmd`""
Write-HiddenVbsLauncher -VbsPath $tunnelVbs -CommandLine "cmd.exe /c `"$tunnelCmd`""

# Stop any prior tunnel on this ECS port
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $_.CommandLine -and $_.CommandLine -match "172\.17\.0\.1:$($boot.port):"
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$stSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$trigLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

try {
  if (-not $existingT3) {
    Register-ScheduledTask -TaskName "T3-Serve-$EnvId" -Action (New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo `"$serveVbs`"") -Trigger $trigLogon -Settings $stSet -Force | Out-Null
    Start-ScheduledTask -TaskName "T3-Serve-$EnvId"
  }
  Register-ScheduledTask -TaskName "T3-Tunnel-$EnvId" -Action (New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo `"$tunnelVbs`"") -Trigger $trigLogon -Settings $stSet -Force | Out-Null
  Start-ScheduledTask -TaskName "T3-Tunnel-$EnvId"
} catch {
  if (-not $existingT3) { Start-Process -WindowStyle Hidden -FilePath "wscript.exe" -ArgumentList "//B //Nologo `"$serveVbs`"" }
  Start-Process -WindowStyle Hidden -FilePath "wscript.exe" -ArgumentList "//B //Nologo `"$tunnelVbs`""
}

Write-Host "[4/6] Waiting for local t3 serve (http://127.0.0.1:$LocalPort)..."
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$LocalPort/api/auth/session" -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch {}
}
if (-not $ready) { throw "t3 serve did not become ready on port $LocalPort" }

# [5/6] Issue 365d T3 session token & register on ECS
Write-Host "[5/6] Issuing 365d T3 session token & registering on ECS..."
$tokJson = & $t3Exe auth session issue --base-dir $BaseDir --ttl 365d --label "ecs-$EnvId" --json | Out-String
$tokObj = $tokJson | ConvertFrom-Json
$t3Tok = $tokObj.token
if (-not $t3Tok) { throw "t3 auth session issue returned no token" }

$t3EnvId = ""
try {
  $wk = Invoke-RestMethod -Uri "http://127.0.0.1:$LocalPort/.well-known/t3/environment" -Headers @{ Authorization = "Bearer $t3Tok" } -TimeoutSec 3
  if ($wk.environmentId) { $t3EnvId = [string]$wk.environmentId }
} catch {}

$regBody = @{ envId = $EnvId; token = $t3Tok; environmentId = $t3EnvId } | ConvertTo-Json -Compress
$regRes = Invoke-RestMethod -Uri "$GatewayUrl/_portal/api/admin/register-env-token" -Method POST -Headers ($H + @{ "Content-Type" = "application/json" }) -Body $regBody
Write-Host "  Registered on ECS: $($regRes | ConvertTo-Json -Compress)"

# [6/6] Download & schedule native host telemetry heartbeat (every 2 min, windowless)
Write-Host "[6/6] Installing native telemetry heartbeat..."
$hbFile = Join-Path $InstallRoot "node-heartbeat.ts"
curl.exe -fL -sS --ssl-no-revoke --retry 5 -H "Authorization: Bearer $GatewayToken" -o $hbFile "$GatewayUrl/_portal/downloads/node-heartbeat.ts"
$runner = (Get-Command bun.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $runner) { $runner = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
if ($runner) {
  $hbArgList = if ($runner -like "*bun*") { @("run", $hbFile, "--env", $EnvId) } else { @($hbFile, "--env", $EnvId) }
  $hbArgs = if ($runner -like "*bun*") { "run `"$hbFile`" --env $EnvId" } else { "`"$hbFile`" --env $EnvId" }
  & $runner @hbArgList
  $hbVbs = Join-Path $InstallRoot "run-t3-heartbeat.vbs"
  Write-HiddenVbsLauncher -VbsPath $hbVbs -CommandLine "`"$runner`" $hbArgs"
  try {
    $hbTrig = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
    $hbSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName "T3-Heartbeat-$EnvId" -Action (New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo `"$hbVbs`"") -Trigger $hbTrig -Settings $hbSet -Force | Out-Null
  } catch {}
}

Write-Host "ONBOARD_WINDOWS_OK envId=$EnvId port=$($boot.port) localPort=$LocalPort"
