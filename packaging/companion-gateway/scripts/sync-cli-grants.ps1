<#
.SYNOPSIS
  Syncs Admin-delegated CLI subscriptions (Antigravity, OMP, Codex) from the host's
  Admin T3 instance into a same-host isolated user T3 instance (e.g. C:\services\T3Code-alice).

  Security / Isolation Guarantee:
  - Copies ONLY auth credentials & CLI runtime paths (real files, no symlinks).
  - NEVER copies or links Admin's conversations/, brain/, projects, or statev2.sqlite.
  - Antigravity (agy): shared_from_admin copies only Admin's antigravity-oauth-token and records it in
    .admin-delegated; own_import or disable removes that delegated token, never the user's own sign-in.
  - OMP: shared_from_admin gives the user an own agent dir (own sessions/settings, no Admin MCP servers,
    skills or AGENTS.md) whose config.yml is Admin's plus the auth-broker (install-omp-auth-broker.ps1).
    No credential is copied; revoking rotates the broker token.
  - Preserves "own_import" mode so users can still import/sign in with their own subscriptions.
#>
param(
  [Parameter(Mandatory = $true)][string]$EnvId,
  [string]$AdminBaseDir = "C:\services\T3Code-0.1.11\state",
  [Parameter(Mandatory = $true)][string]$TargetBaseDir,
  [string]$ServiceName = "",
  [int]$Port = 3774,
  [string]$GatewayUrl = "https://t3.example.com",
  [string]$CompanionTokenFile = "",
  [string]$AdminOmpDir = "C:\Users\Administrator\.omp\agent",
  [string]$OmpBrokerUrl = "http://127.0.0.1:13790",
  [string]$OmpBrokerTokenFile = "C:\Users\Administrator\.omp\auth-broker.token",
  [string]$OmpBrokerService = "omp-auth-broker",
  [switch]$ForceRestart
)

if (-not $ServiceName) { $ServiceName = "t3-$EnvId-serve" }
if (-not $CompanionTokenFile) { $CompanionTokenFile = Join-Path $TargetBaseDir "companion-sync-token.txt" }

$ErrorActionPreference = "Stop"

function Get-FileHashSafe([string]$Path) {
  if (!(Test-Path $Path -PathType Leaf)) { return "" }
  return (Get-FileHash -Path $Path -Algorithm SHA256).Hash
}

function Copy-FileIfChanged([string]$Src, [string]$Dst) {
  if (!(Test-Path $Src -PathType Leaf)) { return $false }
  $dstDir = Split-Path -Parent $Dst
  if (!(Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  if ((Get-FileHashSafe $Src) -ne (Get-FileHashSafe $Dst)) {
    Copy-Item -Path $Src -Destination $Dst -Force
    return $true
  }
  return $false
}

# Admin's config.toml minus its [mcp_servers.*] tables (and their sub-tables): MCP servers such as
# WeChat or Tencent Meeting bridges run with Admin's data and are never shared, as with OMP.
function Get-CodexConfigWithoutMcp([string]$Path) {
  if (!(Test-Path $Path -PathType Leaf)) { return "" }
  $kept = New-Object System.Collections.Generic.List[string]
  $skip = $false
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*\[') { $skip = $line -match '^\s*\[\[?\s*"?mcp_servers"?\s*[\.\]]' }
    if (-not $skip -and $line -notmatch '^\s*"?mcp_servers"?\s*[\.=]') { $kept.Add($line) }
  }
  return ($kept -join "`n").TrimEnd() + "`n"
}

function Write-TextIfChanged([string]$Content, [string]$Dst) {
  $current = if (Test-Path $Dst -PathType Leaf) { [System.IO.File]::ReadAllText($Dst) } else { $null }
  if ($current -ceq $Content) { return $false }
  [System.IO.File]::WriteAllText($Dst, $Content, [System.Text.UTF8Encoding]::new($false))
  return $true
}

# 1. Fetch desired grants from ECS Companion Gateway. Unreachable or empty means no grants (fail closed).
$grants = @()
if (Test-Path $CompanionTokenFile) {
  $tok = (Get-Content $CompanionTokenFile -Raw).Trim()
  if ($tok) {
    try {
      $resp = Invoke-RestMethod -Uri "$GatewayUrl/_portal/api/node/cli-grants?envId=$EnvId" `
        -Headers @{ Authorization = "Bearer $tok" } -TimeoutSec 10
      if ($resp -and $resp.grants) { $grants = @($resp.grants) }
    } catch {
      Write-Warning "Failed to fetch grants from gateway: $_"
    }
  }
}

if ($grants.Count -eq 0) {
  # Fail closed: no grants (unreachable gateway, empty list, bad response) changes no provider state.
  Write-Warning "[sync-cli-grants] No grants for $EnvId; leaving provider instances unchanged."
}

$settingsPath = Join-Path $TargetBaseDir "userdata\settings.json"
if (Test-Path $settingsPath) {
  $settings = Get-Content $settingsPath -Raw | ConvertFrom-Json
} else {
  $settings = [PSCustomObject]@{ idleCompaction = "onReturn"; providerInstances = [PSCustomObject]@{} }
}
if (-not $settings.providerInstances) {
  $settings | Add-Member -NotePropertyName providerInstances -NotePropertyValue ([PSCustomObject]@{}) -Force
}

$changed = $false

# Helper: resolve Admin's active agy.exe
function Resolve-AdminAgyExe {
  $activeFile = Join-Path $AdminBaseDir "tools\antigravity-acp\win32-x64\active.json"
  if (Test-Path $activeFile) {
    $act = Get-Content $activeFile -Raw | ConvertFrom-Json
    if ($act.releaseId) {
      $cand = Join-Path $AdminBaseDir "tools\antigravity-acp\win32-x64\versions\$($act.releaseId)\agy.exe"
      if (Test-Path $cand) { return $cand }
    }
  }
  return ""
}

# Build the antigravity instance from the user's existing one, touching only enabled and binaryPath
# so their own settings survive.
function Get-AgyInstance([bool]$Enabled, [string]$BinaryPath, $Existing) {
  if ($Existing) { $inst = $Existing | ConvertTo-Json -Depth 10 | ConvertFrom-Json }
  else { $inst = [PSCustomObject]@{ driver = "antigravity"; displayName = "Antigravity" } }
  if (-not $inst.driver) { $inst | Add-Member -NotePropertyName driver -NotePropertyValue "antigravity" -Force }
  if (-not $inst.displayName) { $inst | Add-Member -NotePropertyName displayName -NotePropertyValue "Antigravity" -Force }
  $inst | Add-Member -NotePropertyName enabled -NotePropertyValue $Enabled -Force
  if ($BinaryPath) {
    if (-not $inst.config) { $inst | Add-Member -NotePropertyName config -NotePropertyValue ([PSCustomObject]@{}) -Force }
    $inst.config | Add-Member -NotePropertyName binaryPath -NotePropertyValue $BinaryPath -Force
  }
  return $inst
}

function Get-Sha256Hex([string]$Text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text)) } finally { $sha.Dispose() }
  return -join ($digest | ForEach-Object { $_.ToString("x2") })
}

# T3 keeps each Antigravity instance's profile under providers\antigravity\<sha256(instanceId)>;
# Admin and user instances both use the instance id "antigravity".
function Get-AgyTokenPath([string]$BaseDir) {
  return Join-Path $BaseDir "userdata\providers\antigravity\$(Get-Sha256Hex 'antigravity')\antigravity-acp\antigravity-oauth-token"
}

# Identifies the Admin sign-in by its refresh token. agy rewrites the file on every access-token refresh,
# so a whole-file hash would re-delegate (and restart the user's T3) after each refresh.
function Get-AgySignInKey([string]$TokenPath) {
  $refresh = [string](Get-Content $TokenPath -Raw | ConvertFrom-Json).token.refresh_token
  if (-not $refresh) { return "" }
  return Get-Sha256Hex $refresh
}

# Identifies the Admin Codex sign-in by its refresh_token (or OPENAI_API_KEY). Codex rewrites
# auth.json on routine access-token refreshes, so a whole-file hash would overwrite the user's
# fresh token and force-restart the user's T3 service mid-turn.
function Get-CodexSignInKey([string]$AuthPath) {
  if (!(Test-Path $AuthPath -PathType Leaf)) { return "" }
  try {
    $obj = Get-Content $AuthPath -Raw | ConvertFrom-Json
    $refresh = [string]$obj.tokens.refresh_token
    if ($refresh) { return "oauth:" + (Get-Sha256Hex $refresh) }
    $apiKey = [string]$obj.OPENAI_API_KEY
    if ($apiKey) { return "apikey:" + (Get-Sha256Hex $apiKey) }
  } catch {}
  return ""
}

function Resolve-BunExe {
  $cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $cand = "C:\VIRCS-Restore\toolchain\bun\bun-windows-x64\bun.exe"
  if (Test-Path $cand -PathType Leaf) { return $cand }
  return ""
}

# Returns $true when the target T3 instance currently has any non-terminal run in statev2.sqlite,
# so routine 5-minute grant syncs never interrupt active user or shared sessions.
function Test-HasActiveRuns([string]$BaseDir) {
  $dbPath = Join-Path $BaseDir "userdata\statev2.sqlite"
  if (!(Test-Path $dbPath -PathType Leaf)) { return $false }
  $bunExe = Resolve-BunExe
  if (-not $bunExe) { return $false }
  $prevDb = $env:T3_CHECK_DB
  try {
    $env:T3_CHECK_DB = $dbPath
    $script = @'
import { Database } from "bun:sqlite";
const db = new Database(process.env.T3_CHECK_DB!, { readonly: true });
db.exec("PRAGMA busy_timeout = 2000;");
const row = db.query("SELECT count(*) AS c FROM orchestration_v2_projection_runs WHERE status IN ('preparing','queued','starting','running','waiting')").get() as { c?: number } | null;
db.close();
console.log(row?.c ?? 0);
'@
    $out = ($script | & $bunExe - 2>$null | Out-String).Trim()
    $count = 0
    if ([int]::TryParse($out, [ref]$count)) { return ($count -gt 0) }
    return $false
  } catch {
    return $false
  } finally {
    if ($null -eq $prevDb) { Remove-Item Env:T3_CHECK_DB -ErrorAction SilentlyContinue }
    else { $env:T3_CHECK_DB = $prevDb }
  }
}

foreach ($g in $grants) {
  $pidName = [string]$g.providerId
  $mode = [string]$g.mode
  $enabled = [bool]$g.enabled

  if ($pidName -eq "antigravity") {
    $agyExe = Resolve-AdminAgyExe
    $cacheFile = Join-Path $TargetBaseDir "caches\antigravity.json"
    $adminToken = Get-AgyTokenPath $AdminBaseDir
    $userToken = Get-AgyTokenPath $TargetBaseDir
    # Holds the key of the Admin sign-in last delegated; its presence marks the user's token as Admin's.
    $marker = Join-Path (Split-Path -Parent $userToken) ".admin-delegated"
    $prevInst = $settings.providerInstances.antigravity
    $nextInst = $null
    $agyChanged = $false
    if ($enabled -and $mode -eq "shared_from_admin") {
      $signInKey = if (Test-Path $adminToken -PathType Leaf) { Get-AgySignInKey $adminToken } else { "" }
      if ($signInKey) {
        $recorded = if (Test-Path $marker -PathType Leaf) { (Get-Content $marker -Raw).Trim() } else { "" }
        # Copy on first delegation or when Admin signs in again; agy refreshes the copy's access token itself.
        # A sign-in the user made before this grant is replaced by Admin's.
        if ($recorded -ne $signInKey -or !(Test-Path $userToken -PathType Leaf)) {
          $userAcpDir = Split-Path -Parent $userToken
          if (!(Test-Path $userAcpDir)) { New-Item -ItemType Directory -Path $userAcpDir -Force | Out-Null }
          Copy-Item -Path $adminToken -Destination $userToken -Force
          [System.IO.File]::WriteAllText($marker, $signInKey, [System.Text.UTF8Encoding]::new($false))
          $agyChanged = $true
          Write-Host "[sync-cli-grants] Delegated Admin Antigravity sign-in to ${EnvId}"
        }
        $nextInst = Get-AgyInstance -Enabled $true -BinaryPath $agyExe -Existing $prevInst
      } else {
        Write-Warning "[sync-cli-grants] No Admin Antigravity sign-in at ${adminToken}; leaving ${EnvId} unchanged."
      }
    } else {
      if (Test-Path $marker -PathType Leaf) {
        if (Test-Path $userToken -PathType Leaf) { Remove-Item $userToken -Force }
        Remove-Item $marker -Force
        $agyChanged = $true
        Write-Host "[sync-cli-grants] Removed delegated Admin Antigravity sign-in from ${EnvId}"
      }
      # own_import keeps the user's own token and settings; disable (or unrecognized mode) turns it off.
      $ownImport = $enabled -and $mode -eq "own_import"
      $nextInst = Get-AgyInstance -Enabled $ownImport -BinaryPath $(if ($ownImport) { $agyExe } else { "" }) -Existing $prevInst
    }
    if ($nextInst) {
      $prevJson = ($prevInst | ConvertTo-Json -Compress -Depth 10)
      $nextJson = ($nextInst | ConvertTo-Json -Compress -Depth 10)
      if ($prevJson -ne $nextJson) {
        $settings.providerInstances | Add-Member -NotePropertyName antigravity -NotePropertyValue $nextInst -Force
        $agyChanged = $true
        Write-Host "[sync-cli-grants] Antigravity for ${EnvId}: enabled=$enabled mode=$mode (bin=$agyExe)"
      }
    }
    if ($agyChanged) {
      if (Test-Path $cacheFile) { Remove-Item $cacheFile -Force }
      $changed = $true
    }
  }
  elseif ($pidName -eq "omp") {
    $ompShim = Join-Path $AdminBaseDir "tools\omp-pi-shim\omp-pi-shim.cmd"
    $targetOmpDir = Join-Path $TargetBaseDir "userdata\omp-agent"
    $targetOmpConfig = Join-Path $targetOmpDir "config.yml"
    # Marks that the user's config.yml carries the broker token, so revoking knows to remove and rotate it.
    $ompMarker = Join-Path $targetOmpDir ".admin-delegated"
    $cacheFile = Join-Path $TargetBaseDir "caches\omp.json"
    $prevOmp = $settings.providerInstances.omp
    $nextOmp = $null
    if ($enabled -and $mode -eq "shared_from_admin") {
      $brokerToken = if (Test-Path $OmpBrokerTokenFile -PathType Leaf) { (Get-Content $OmpBrokerTokenFile -Raw).Trim() } else { "" }
      $adminConfig = Get-Content (Join-Path $AdminOmpDir "config.yml") -Raw
      if (!(Test-Path $ompShim -PathType Leaf) -or -not $brokerToken) {
        Write-Warning "[sync-cli-grants] OMP shim or auth-broker token missing; leaving OMP for ${EnvId} unchanged."
      } elseif ($adminConfig -match '(?m)^auth:') {
        Write-Warning "[sync-cli-grants] Admin OMP config.yml already has an auth: section; leaving OMP for ${EnvId} unchanged."
      } else {
        # Admin's models and roles; credentials come from the broker, so refresh tokens never leave
        # Admin's store and neither side rotates the other's OAuth sign-ins.
        $desiredConfig = $adminConfig.TrimEnd() + "`n`nauth:`n  broker:`n    url: `"$OmpBrokerUrl`"`n    token: `"$brokerToken`"`n"
        if (!(Test-Path $targetOmpDir)) { New-Item -ItemType Directory -Path $targetOmpDir -Force | Out-Null }
        $currentConfig = if (Test-Path $targetOmpConfig -PathType Leaf) { Get-Content $targetOmpConfig -Raw } else { "" }
        if ($currentConfig -ne $desiredConfig) {
          [System.IO.File]::WriteAllText($targetOmpConfig, $desiredConfig, [System.Text.UTF8Encoding]::new($false))
          Write-Host "[sync-cli-grants] Wrote OMP auth-broker config for ${EnvId}"
        }
        Copy-FileIfChanged (Join-Path $AdminOmpDir "models.yml") (Join-Path $targetOmpDir "models.yml") | Out-Null
        if (!(Test-Path $ompMarker -PathType Leaf)) { [System.IO.File]::WriteAllText($ompMarker, "auth-broker", [System.Text.UTF8Encoding]::new($false)) }
        $nextOmp = [PSCustomObject]@{
          driver = "pi"
          displayName = "OMP"
          enabled = $true
          environment = @(
            [PSCustomObject]@{ name = "PI_CODING_AGENT_DIR"; value = $targetOmpDir; sensitive = $false }
          )
          config = [PSCustomObject]@{ binaryPath = $ompShim }
        }
        # Admin's T3 adds models OMP does not list itself; give the user the same picker.
        $adminSettingsPath = Join-Path $AdminBaseDir "userdata\settings.json"
        $adminCustomModels = if (Test-Path $adminSettingsPath) { (Get-Content $adminSettingsPath -Raw | ConvertFrom-Json).providerInstances.omp.config.customModels } else { $null }
        if ($adminCustomModels) { $nextOmp.config | Add-Member -NotePropertyName customModels -NotePropertyValue @($adminCustomModels) }
      }
    } else {
      if (Test-Path $ompMarker -PathType Leaf) {
        # The user has seen the broker token: drop it from their config and rotate it. Other granted
        # envs pick up the new token on their next sync.
        if (Test-Path $targetOmpConfig -PathType Leaf) { Remove-Item $targetOmpConfig -Force }
        Remove-Item $ompMarker -Force
        $bytes = [byte[]]::new(32)
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $newToken = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
        [System.IO.File]::WriteAllText($OmpBrokerTokenFile, $newToken, [System.Text.UTF8Encoding]::new($false))
        Restart-Service -Name $OmpBrokerService -Force
        Write-Host "[sync-cli-grants] Revoked OMP for ${EnvId}: removed broker config, rotated broker token"
      }
      if (-not $enabled -and $prevOmp -and $prevOmp.enabled) {
        $nextOmp = $prevOmp | ConvertTo-Json -Depth 10 | ConvertFrom-Json
        $nextOmp.enabled = $false
      }
    }
    if ($nextOmp) {
      $prevJson = ($prevOmp | ConvertTo-Json -Compress -Depth 10)
      $nextJson = ($nextOmp | ConvertTo-Json -Compress -Depth 10)
      if ($prevJson -ne $nextJson) {
        $settings.providerInstances | Add-Member -NotePropertyName omp -NotePropertyValue $nextOmp -Force
        if (Test-Path $cacheFile) { Remove-Item $cacheFile -Force }
        $changed = $true
        Write-Host "[sync-cli-grants] OMP for ${EnvId}: enabled=$enabled mode=$mode"
      }
    }
  }
  elseif ($pidName -eq "codex") {
    $adminCodex = "C:\Users\Administrator\.codex"
    $adminAuth = Join-Path $adminCodex "auth.json"
    $targetCodex = Join-Path $TargetBaseDir "userdata\codex-home"
    $userAuth = Join-Path $targetCodex "auth.json"
    $codexMarker = Join-Path $targetCodex ".admin-delegated"
    $cacheFile = Join-Path $TargetBaseDir "caches\codex.json"
    $codexExe = (Get-ChildItem "C:\Users\Administrator\AppData\Roaming\npm\node_modules\@openai" -Recurse -Filter "codex.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName)
    if (-not $codexExe -and (Test-Path "C:\Users\Administrator\AppData\Roaming\npm\codex.cmd" -PathType Leaf)) {
      $codexExe = "C:\Users\Administrator\AppData\Roaming\npm\codex.cmd"
    }
    $prevCodex = $settings.providerInstances.codex
    $nextCodex = $null
    if ($enabled -and $mode -eq "shared_from_admin") {
      $signInKey = Get-CodexSignInKey $adminAuth
      if ($signInKey) {
        if (!(Test-Path $targetCodex)) { New-Item -ItemType Directory -Path $targetCodex -Force | Out-Null }
        $recorded = if (Test-Path $codexMarker -PathType Leaf) { (Get-Content $codexMarker -Raw).Trim() } else { "" }
        # Copy auth.json only on first delegation or when Admin's refresh_token changes; routine access-token
        # refreshes stay local and never force-restart the T3 service.
        if ($recorded -ne $signInKey -or !(Test-Path $userAuth -PathType Leaf)) {
          Copy-Item -Path $adminAuth -Destination $userAuth -Force
          [System.IO.File]::WriteAllText($codexMarker, $signInKey, [System.Text.UTF8Encoding]::new($false))
          if (Test-Path $cacheFile) { Remove-Item $cacheFile -Force }
          Write-Host "[sync-cli-grants] Delegated Admin Codex sign-in to ${EnvId}"
        }
        if (Write-TextIfChanged (Get-CodexConfigWithoutMcp (Join-Path $adminCodex "config.toml")) (Join-Path $targetCodex "config.toml")) {
          Write-Host "[sync-cli-grants] Updated Codex config.toml (without MCP) for ${EnvId}"
        }
        $nextCodex = [PSCustomObject]@{
          driver = "codex"
          displayName = "Codex"
          enabled = $true
          environment = @(
            [PSCustomObject]@{ name = "CODEX_HOME"; value = $targetCodex; sensitive = $false }
          )
        }
        if ($codexExe) {
          $nextCodex | Add-Member -NotePropertyName config -NotePropertyValue ([PSCustomObject]@{ binaryPath = $codexExe }) -Force
        }
      } else {
        Write-Warning "[sync-cli-grants] No Admin Codex sign-in at ${adminAuth}; leaving ${EnvId} unchanged."
      }
    } else {
      if (Test-Path $codexMarker -PathType Leaf) {
        if (Test-Path $userAuth -PathType Leaf) { Remove-Item $userAuth -Force }
        Remove-Item $codexMarker -Force
        if (Test-Path $cacheFile) { Remove-Item $cacheFile -Force }
        Write-Host "[sync-cli-grants] Removed delegated Admin Codex sign-in from ${EnvId}"
      }
      if (-not $enabled -and $prevCodex -and $prevCodex.enabled) {
        $nextCodex = $prevCodex | ConvertTo-Json -Depth 10 | ConvertFrom-Json
        $nextCodex.enabled = $false
      }
    }
    if ($nextCodex) {
      $prevJson = ($prevCodex | ConvertTo-Json -Compress -Depth 6)
      $nextJson = ($nextCodex | ConvertTo-Json -Compress -Depth 6)
      if ($prevJson -ne $nextJson) {
        $settings.providerInstances | Add-Member -NotePropertyName codex -NotePropertyValue $nextCodex -Force
        if (Test-Path $cacheFile) { Remove-Item $cacheFile -Force }
        $changed = $true
        Write-Host "[sync-cli-grants] Codex settings updated for ${EnvId}: enabled=$enabled mode=$mode (bin=$codexExe)"
      }
    }
  }
}

$pendingRestartMarker = Join-Path $TargetBaseDir ".restart-pending"
if ($changed) {
  $jsonOut = $settings | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($settingsPath, $jsonOut, [System.Text.UTF8Encoding]::new($false))
  Write-Host "[sync-cli-grants] Updated $settingsPath"
}

$wantRestart = $changed -or $ForceRestart -or (Test-Path $pendingRestartMarker -PathType Leaf)
if ($wantRestart) {
  if (-not $ForceRestart -and (Test-HasActiveRuns $TargetBaseDir)) {
    [System.IO.File]::WriteAllText($pendingRestartMarker, (Get-Date).ToString("o"), [System.Text.UTF8Encoding]::new($false))
    Write-Host "[sync-cli-grants] Active run detected in ${EnvId}; deferred restart of $ServiceName until idle."
  } else {
    if (Test-Path $pendingRestartMarker -PathType Leaf) { Remove-Item $pendingRestartMarker -Force }
    Write-Host "[sync-cli-grants] Restarting $ServiceName..."
    Restart-Service -Name $ServiceName -Force
    Start-Sleep -Seconds 3
    Write-Host "[sync-cli-grants] Service $ServiceName status: $((Get-Service $ServiceName).Status)"
  }
} else {
  Write-Host "[sync-cli-grants] Up to date (no changes)."
}
