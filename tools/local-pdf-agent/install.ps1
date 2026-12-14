# EUREX / CONTROLE FISCAL - auto-demarrage de l'agent local.
# A executer UNE fois : cree la cle Run HKCU (demarrage a l'ouverture de session).
#
# Pourquoi HKCU et NON une tache ONSTART/SYSTEM (contrairement a EUREX-LOCAL) :
#   le lecteur Z: est mappe PAR UTILISATEUR, apres login. Un service lance en
#   SYSTEM au boot ne voit pas Z:\ -> l'agent refuserait chaque chemin.
#   L'agent doit donc tourner DANS la session utilisateur.
#
# Options : -Desinstaller retire la cle Run.
#           -SansDemarrer cree la cle sans lancer l'agent maintenant.
param([switch]$Desinstaller, [switch]$SansDemarrer)
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunName = 'EUREX-CF-AGENT'
$AgentUrl = 'http://127.0.0.1:17890'

function Test-AgentUp {
  try {
    $r = Invoke-WebRequest -Uri "$AgentUrl/health" -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if ($Desinstaller) {
  if (Get-ItemProperty -Path $RunKey -Name $RunName -ErrorAction SilentlyContinue) {
    Remove-ItemProperty -Path $RunKey -Name $RunName -Force
    Write-Host "Cle Run '$RunName' retiree. L'agent en cours reste actif jusqu'a l'arret de la session." -ForegroundColor Yellow
  } else {
    Write-Host "Aucune cle Run '$RunName' a retirer." -ForegroundColor DarkGray
  }
  exit 0
}

Write-Host '=== Agent CONTROLE FISCAL - auto-demarrage ===' -ForegroundColor Cyan

# --- 1. Node.js ---
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  foreach ($c in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe",
                   "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path $c) { $node = $c; break }
  }
}
if (-not $node) {
  Write-Host 'Node.js INTROUVABLE. Installer Node.js 24 LTS depuis https://nodejs.org puis relancer.' -ForegroundColor Red
  exit 1
}
Write-Host "Node: $(& $node --version) ($node)"

# --- 2. Fichiers de l'agent ---
$agent = Join-Path $Here 'agent.mjs'
$vbs   = Join-Path $Here 'start-hidden.vbs'
foreach ($f in @($agent, $vbs)) {
  if (-not (Test-Path $f)) { Write-Host "Fichier manquant: $f" -ForegroundColor Red; exit 1 }
}

# --- 3. config.json (secret partage genere une fois, jamais ecrase) ---
$cfg = Join-Path $Here 'config.json'
if (-not (Test-Path $cfg)) {
  $secret = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 48 | ForEach-Object { [char]$_ })
  $root = 'Z:\LOGAWIN'
  if (-not (Test-Path $root)) {
    $alt = Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.Root 'LOGAWIN') } | Select-Object -First 1
    if ($alt) { $root = Join-Path $alt.Root 'LOGAWIN' }
  }
  $json = @{
    port = 17890
    allowedRoot = $root
    sharedSecret = $secret
    allowedOrigins = @(
      'https://eurex-tunisie.github.io',
      'http://localhost',
      'http://127.0.0.1'
    )
    tokenTtlSeconds = 120
  } | ConvertTo-Json
  # ConvertTo-Json echappe les backslashes : Z:\LOGAWIN -> Z:\\LOGAWIN (JSON valide)
  [System.IO.File]::WriteAllText($cfg, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "config.json cree (racine: $root, secret genere)." -ForegroundColor Green
} else {
  Write-Host "config.json deja present (non modifie)." -ForegroundColor DarkGray
}

# --- 4. Cle Run HKCU : demarrage a l'ouverture de session ---
$cmd = 'wscript.exe "' + $vbs + '"'
# wscript n'accepte pas les arguments lies a un script .ps1 : on pose la valeur brute.
New-Item -Path $RunKey -Force | Out-Null
Set-ItemProperty -Path $RunKey -Name $RunName -Value $cmd -Type String
Write-Host "Cle Run '$RunName' creee : l'agent demarrera a chaque ouverture de session." -ForegroundColor Green
Write-Host "  $cmd" -ForegroundColor DarkGray

# --- 5. Demarrage immediat si pas deja actif ---
if ($SansDemarrer) {
  Write-Host "(-SansDemarrer : l'agent n'est pas lance maintenant.)" -ForegroundColor DarkGray
  exit 0
}
if (Test-AgentUp) {
  Write-Host "Agent deja actif sur $AgentUrl (aucun demarrage en double)." -ForegroundColor Yellow
} else {
  Start-Process wscript.exe -ArgumentList ('"' + $vbs + '"') -WindowStyle Hidden
  $ok = $false
  foreach ($i in 1..20) {
    Start-Sleep -Milliseconds 500
    if (Test-AgentUp) { $ok = $true; break }
  }
  if ($ok) { Write-Host "Agent demarre et joignable sur $AgentUrl/health." -ForegroundColor Green }
  else {
    Write-Host "Agent non joignable apres 10s. Verifier config.json et le port 17890." -ForegroundColor Red
    exit 1
  }
}

Write-Host ''
Write-Host 'Commandes utiles:' -ForegroundColor Cyan
Write-Host "  Tester : Invoke-WebRequest '$AgentUrl/health'"
Write-Host "  Retirer l'auto-demarrage : powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Desinstaller"
