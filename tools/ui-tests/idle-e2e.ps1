# E2E prod : controle d'inactivite — chrono actif, inactivite signalee,
# hours payload porte idle_seconds, stockage D1 verifie.
$ErrorActionPreference = 'Stop'
. "C:\Users\safa.dhaoui\Documents\Default Project\eurex\tools\ui-tests\creds.ps1"
$B = "https://eurex-api.ezzinesalim21.workers.dev"
$script:fail = 0
function OK($cond, $msg) { if ($cond) { "PASS: $msg" } else { $script:fail++; "FAIL: $msg" } }
function Body($o) { ($o | ConvertTo-Json -Compress) }

# 1) login expert
$lr = Invoke-RestMethod "$B/api/org/auth/login" -Method Post -Body (Body @{email=$CRED.expert.email;password=$CRED.expert.password}) -ContentType 'application/json'
$H = @{ Authorization = 'Bearer ' + $lr.token }
OK ($null -ne $lr.token) "login expert"

# 2) client + dossier de test
$c = Invoke-RestMethod "$B/api/org/clients" -Headers $H -Method Post -Body (Body @{name='ZZ-VERIFY idle';assigned_comptable_id='user_comp_002'}) -ContentType 'application/json'
$d = Invoke-RestMethod ("$B/api/org/clients/" + $c.id + "/dossiers") -Headers $H -Method Post -Body (Body @{exercice=2026}) -ContentType 'application/json'
$g = Invoke-RestMethod ("$B/api/org/dossiers/" + $d.id) -Headers $H
$tid = $g.tasks[0].id
OK ($null -ne $tid) "dossier + tache crees ($tid)"

# 3) demarrer le chrono
$t = Invoke-RestMethod ("$B/api/org/dossiers/" + $d.id + "/tasks/" + $tid + "/timer/start") -Headers $H -Method Post
OK ($null -ne $t) "chrono demarre"

# 4) laisser tourner ~35 s (le temps ecoule plafonne l inactivite)
Start-Sleep -Seconds 35

# 5) signaler 120 s d inactivite (le serveur doit plafonner a ~35 s)
$idle = Invoke-RestMethod "$B/api/org/timer/idle" -Headers $H -Method Post -Body (Body @{seconds=120}) -ContentType 'application/json'
OK ($idle.ok -eq $true) "POST /timer/idle accepte (ok=true)"
$elapsedCap = $idle.idle_seconds
OK ($elapsedCap -ge 30 -and $elapsedCap -le 60) "inactivite plafonnee au temps ecoule = $elapsedCap s (120 demandes)"

# 6) le payload heures du jour porte l inactivite
$h = Invoke-RestMethod "$B/api/org/me/hours?view=days" -Headers $H
$today = $h.days | Where-Object is_today -eq $true
OK ($null -ne $today) "jour courant present dans le payload"
OK ($today.idle_seconds -ge 30) "payload : idle_seconds du jour = $($today.idle_seconds) s"
OK ($today.idle_seconds -le $today.worked_seconds) "inactif ($($today.idle_seconds)s) borne par le realise ($($today.worked_seconds)s)"

# 7) arreter le chrono
$s = Invoke-RestMethod ("$B/api/org/dossiers/" + $d.id + "/tasks/" + $tid + "/timer/stop") -Headers $H -Method Post
OK ($null -ne $s) "chrono arrete (duration=$($s.duration_seconds)s)"

# 8) verification D1 : la colonne idle_seconds est bien stockee sur l entree
$d1 = (npx.cmd wrangler d1 execute eurex-db --remote --json --command "SELECT duration_seconds, COALESCE(idle_seconds,0) AS idle FROM org_time_entries WHERE task_id='$tid' ORDER BY started_at DESC LIMIT 1" 2>$null | Out-String | ConvertFrom-Json)[0].results[0]
OK ($d1.idle -ge 30) "D1 : idle_seconds persiste = $($d1.idle) s (duration=$($d1.duration_seconds)s)"

# 9) nettoyage : remettre l inactivite a 0 sur cette entree de test (on garde la mesure pour le rapport)
Write-Host "---"
if ($script:fail -eq 0) { Write-Host "E2E INACTIVITE : TOUS LES CHECKS PASSENT" } else { Write-Host "E2E INACTIVITE : $script:fail ECHEC(S)" }
exit $script:fail
