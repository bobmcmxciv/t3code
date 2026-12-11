<#
.SYNOPSIS
  Installs (or updates) the VIRCS OMP auth-broker as an auto-start Windows service.

  The broker serves Admin's OMP credential store (C:\Users\Administrator\.omp\agent\agent.db) on
  loopback. Same-host isolated T3 instances granted OMP (sync-cli-grants.ps1) point their own OMP
  agent dir at it: they receive live access tokens and API keys, while refresh tokens stay in Admin's
  store, where OMP's refresh leases keep Admin's CLI, Admin's T3 and the broker from rotating each
  other's OAuth sign-ins. The bearer token lives in C:\Users\Administrator\.omp\auth-broker.token.

  Run elevated. Idempotent: re-running reapplies the settings and restarts the service.
#>
param(
  [string]$ServiceName = "omp-auth-broker",
  [string]$Bind = "127.0.0.1:13790",
  [string]$AdminHome = "C:\Users\Administrator",
  [string]$BunExe = "C:\VIRCS-Restore\toolchain\bun\bun-windows-x64\bun.exe",
  [string]$OmpCliJs = "C:\Users\Administrator\AppData\Roaming\npm\node_modules\@oh-my-pi\pi-coding-agent\dist\cli.js",
  [string]$LogDir = "C:\services\omp-auth-broker\logs",
  [string]$Nssm = "C:\Program Files\VIRCS Service Tools\nssm.exe"
)

$ErrorActionPreference = "Stop"
foreach ($p in $BunExe, $OmpCliJs, $Nssm, "$AdminHome\.omp\agent\agent.db") {
  if (!(Test-Path $p -PathType Leaf)) { throw "Missing $p" }
}
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

if (!(Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
  & $Nssm install $ServiceName $BunExe | Out-Null
}
# LocalSystem with Admin's profile as home: OMP resolves ~/.omp (token file) and the agent dir from it.
& $Nssm set $ServiceName Application $BunExe | Out-Null
& $Nssm set $ServiceName AppParameters "`"$OmpCliJs`" auth-broker serve --bind=$Bind" | Out-Null
& $Nssm set $ServiceName AppDirectory "$AdminHome\.omp" | Out-Null
& $Nssm set $ServiceName AppEnvironmentExtra "USERPROFILE=$AdminHome" "PI_CODING_AGENT_DIR=$AdminHome\.omp\agent" | Out-Null
& $Nssm set $ServiceName DisplayName "OMP auth-broker (Admin credentials for same-host T3 users)" | Out-Null
& $Nssm set $ServiceName Start SERVICE_AUTO_START | Out-Null
& $Nssm set $ServiceName AppStdout "$LogDir\broker-stdout.log" | Out-Null
& $Nssm set $ServiceName AppStderr "$LogDir\broker-stderr.log" | Out-Null
& $Nssm set $ServiceName AppRotateFiles 1 | Out-Null
& $Nssm set $ServiceName AppRotateOnline 1 | Out-Null
& $Nssm set $ServiceName AppRotateBytes 10485760 | Out-Null

Restart-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
if ((Get-Service -Name $ServiceName).Status -ne "Running") { Start-Service -Name $ServiceName }
$url = "http://$Bind/v1/healthz"
for ($i = 0; $i -lt 30; $i++) {
  try { $h = Invoke-RestMethod -Uri $url -TimeoutSec 2; Write-Host "[omp-auth-broker] healthy at http://$Bind ($($h | ConvertTo-Json -Compress))"; exit 0 } catch { Start-Sleep -Seconds 1 }
}
throw "[omp-auth-broker] not healthy at $url after 30s; see $LogDir"
