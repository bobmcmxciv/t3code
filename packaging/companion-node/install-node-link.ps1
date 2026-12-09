param(
  [Parameter(Mandatory=$true)][string]$EnvId,
  [string]$GatewayUrl = "https://t3.bobmcmxciv.xin",
  [string]$GatewayToken = "",
  [int]$LocalPort = 3773,
  [string]$InstallRoot = "",
  [switch]$AtStartup
)
$ErrorActionPreference = "Stop"
$EnvId = $EnvId.Trim().ToLower()
$GatewayUrl = $GatewayUrl.TrimEnd("/")

if (-not $InstallRoot) {
  $InstallRoot = Join-Path $env:USERPROFILE ".t3-companion"
}
$LogDir = Join-Path $InstallRoot "logs"
New-Item -ItemType Directory -Force -Path $InstallRoot, $LogDir | Out-Null

if (-not $GatewayToken) {
  $tokFile = Join-Path $InstallRoot "token"
  if (Test-Path $tokFile) {
    $GatewayToken = (Get-Content $tokFile -Raw).Trim()
  }
}
if (-not $GatewayToken) {
  $hapiSettings = Join-Path $env:USERPROFILE ".hapi\settings.json"
  if (Test-Path $hapiSettings) {
    $j = Get-Content $hapiSettings -Raw | ConvertFrom-Json
    if ($j.cliApiToken) { $GatewayToken = $j.cliApiToken.Trim() }
  }
}
if (-not $GatewayToken) {
  throw "Missing -GatewayToken and no token found in $InstallRoot\token or ~/.hapi/settings.json"
}
[IO.File]::WriteAllText((Join-Path $InstallRoot "token"), $GatewayToken)

# Locate native node.exe or bun.exe (zero third-party tunnel binaries, no nested powershell.exe)
$runner = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $runner) {
  $runner = (Get-Command bun.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if (-not $runner) {
  throw "Neither node.exe nor bun.exe found in PATH"
}
Write-Host "[1/4] Using native runtime: $runner"

# Download node-link-agent.mjs from Companion Gateway
$agentPath = Join-Path $InstallRoot "node-link-agent.mjs"
$logFile = Join-Path $LogDir "node-link.log"
$pidFile = Join-Path $InstallRoot "node-link-$EnvId.pid"
Write-Host "[2/4] Downloading node-link-agent.mjs from $GatewayUrl..."
curl.exe -fL -sS --ssl-no-revoke --retry 3 -H "Authorization: Bearer $GatewayToken" -o $agentPath "$GatewayUrl/_portal/downloads/node-link-agent.mjs"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $agentPath) -or (Get-Item $agentPath).Length -lt 3000) {
  throw "Failed to download node-link-agent.mjs"
}

# Stop any prior node-link-agent process for this envId
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $_.CommandLine -and $_.CommandLine -match "node-link-agent\.mjs.*--env\s+['`"]?$EnvId"
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 400

# Build direct node.exe arguments (agent has built-in auto-reconnect, heartbeat, PID lock & file logging)
$nodeArgs = "`"$agentPath`" --env $EnvId --local-port $LocalPort --url `"$GatewayUrl`" --log-file `"$logFile`" --pid-file `"$pidFile`""

# [3/4] Register Scheduled Task directly executing node.exe (no nested powershell.exe/.ps1 wrapper)
Write-Host "[3/4] Registering & starting persistent Scheduled Task T3-Tunnel-$EnvId (direct node.exe)..."
$started = $false
try {
  $stSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  $triggers = @(New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME)
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($AtStartup -or $isAdmin) {
    $triggers += New-ScheduledTaskTrigger -AtStartup
  }
  Register-ScheduledTask -TaskName "T3-Tunnel-$EnvId" -Action (New-ScheduledTaskAction -Execute $runner -Argument $nodeArgs) -Trigger $triggers -Settings $stSet -Force | Out-Null
  Start-ScheduledTask -TaskName "T3-Tunnel-$EnvId"
  $started = $true
  $modeDesc = if ($AtStartup -or $isAdmin) { "AtStartup + AtLogOn" } else { "AtLogOn (auto-starts on Windows login after boot)" }
  Write-Host "  Scheduled Task T3-Tunnel-$EnvId started via $runner [$modeDesc]"
} catch {
  Write-Warning "Scheduled Task registration failed: $($_.Exception.Message)"
}

if (-not $started) {
  Write-Host "  Falling back to launching $runner directly in background..."
  try {
    Start-Process -WindowStyle Hidden -FilePath $runner -ArgumentList $nodeArgs | Out-Null
    $started = $true
  } catch {
    Write-Warning "Background Start-Process blocked by local policy: $($_.Exception.Message)"
    Write-Host "  Please run directly in this terminal instead:"
    Write-Host "    & `"$runner`" $nodeArgs"
    exit 1
  }
}

# [4/4] Verify end-to-end public reachability via 443 WSS
$gwUri = [Uri]$GatewayUrl
$verifyUrl = "$($gwUri.Scheme)://$EnvId.$($gwUri.Host)/.well-known/t3/environment"
Write-Host "[4/4] Verifying $verifyUrl ..."
$ok = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = curl.exe -sS --ssl-no-revoke --max-time 5 -o NUL -w "%{http_code}" $verifyUrl
    if ($resp -eq "200" -or $resp -eq "401") {
      Write-Host "  ONLINE! Public endpoint responded HTTP $resp"
      $ok = $true
      break
    }
  } catch {}
}
if (-not $ok) {
  Write-Warning "Not yet reachable after 15s. Check log: $logFile"
  if (Test-Path $logFile) { Get-Content -Tail 20 $logFile }
  exit 1
}
Write-Host "INSTALL_NODE_LINK_OK envId=$EnvId localPort=$LocalPort runner=$runner"
