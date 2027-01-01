import { getSupabaseAdapter } from './supabase-adapter.ts';
import { SYNC_KEY, isD1QuotaError, resyncSupabaseToD1, type SyncEnv } from './sync.ts';
import { DualDb, type DbLike, type MissedWrite } from './dual-write.ts';
import { PgClient, type TransportFactory } from './pg/client.ts';
import { cloudflareTransport } from './pg/transport.ts';
import { dossierComp } from './org-scope.ts';
import { runAI, type AIMessage } from './ai.ts';
import { EXPERTISE_SYSTEM, FISCAL_NOTES, VERIF_SYSTEM, VERIF_LIBRE_SYSTEM } from './expertise.ts';
import { detectAnomalies, journaliseAnomalies } from './aiGuard.ts';
// AI Gateway (Multi-AI, mission 27/12/2026) : selection, fallback
// informe, config KV et journal technique. La chaine src/ai.ts reste
// utilisee par les autres endpoints (aucun changement de contrat).
import {
  runGateway, detectTask, checkRateLimit, getStatus, saveConfig, testProvider,
  type GatewayEnv, type ProviderId,
} from './aiGateway.ts';

export interface Env {
  DB: D1Database;
  COPY_DB?: D1Database;
  AI: Ai;
  ENVIRONMENT: string;
  AI_FALLBACK_URLS?: string;
  DOCS_KV?: any;
  // Secret partage avec le serveur local du cabinet (wrangler secret put EUREX_INTERNAL_SECRET)
  EUREX_INTERNAL_SECRET?: string;
  // URI PostgreSQL Supabase (wrangler secret put SUPABASE_DB_URL) — backend "supabase".
  // Chemin historique : le TLS direct depuis un Worker echoue (Supabase presente
  // une CA privee que Cloudflare rejete), il n'a donc jamais ete utilisable.
  SUPABASE_DB_URL?: string;
  // Binding Hyperdrive (wrangler.jsonc) : Worker -> Hyperdrive (TCP interne,
  // auth MD5) -> Supabase (TLS valide avec la CA Supabase televersee). C'est
  // le seul chemin fonctionnel vers PostgreSQL depuis un Worker.
  HYPERDRIVE?: { connectionString: string };
  // Cle de signature des jetons du cabinet (wrangler secret put ORG_SIGN_KEY).
  // Sans elle, la constante historique de orgSignKey() sert de repli : le
  // comportement est alors identique a avant. La definir invalide les sessions
  // en cours (chacun se reconnecte une fois) et ferme l'usurpation decrite
  // au-dessus de orgSignKey().
  ORG_SIGN_KEY?: string;
  // --- Replis IA gratuits (voir src/ai.ts) ---
  // Cloudflare (binding AI) reste la 1re source. Quand son quota de
  // 10 000 neurons/jour est epuise, la chaine bascule sur :
  //   workers de secours -> Gemini -> OpenRouter.
  // Tous les trois sont des free tiers ; Hugging Face est exclu car son
  // Inference Providers est devenu pay-as-you-go (free = 0 credit).
  // wrangler secret put GEMINI_API_KEY  (aistudio.google.com/apikey)
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;        // defaut: gemini-3.1-flash-lite
  // wrangler secret put OPENROUTER_API_KEY  (openrouter.ai/settings/keys)
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;    // defaut: un modele suffixe :free
  // --- Multi-AI (src/aiGateway.ts) ---
  // wrangler secret put GROQ_API_KEY  (console.groq.com/keys) — free tier
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;          // defaut: openai/gpt-oss-120b
  // URL publique d'un serveur Ollama (tunnel/serveur du cabinet) :
  // wrangler secret put OLLAMA_URL — sans elle, l'adaptateur est inactif.
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;        // defaut: llama3.2
}

function genId(): string {
  return crypto.randomUUID();
}

// Rôles superviseurs : vérification des tâches + tous les privilèges expert.
function isSupervisor(role: string): boolean {
  return role === 'expert' || role === 'manager';
}

// Categories par defaut du temps interne (toujours disponibles)
const INTERNAL_TIME_DEFAULTS: { code: string; label: string }[] = [
  { code: 'reunion', label: 'Réunion' },
  { code: 'informatique', label: 'Informatique' },
];
async function isValidInternalCategory(env: any, orgId: string, code: string): Promise<boolean> {
  if (INTERNAL_TIME_DEFAULTS.some(c => c.code === code)) return true;
  const row = await env.DB.prepare('SELECT 1 AS x FROM org_internal_time_categories WHERE organization_id = ? AND code = ?').bind(orgId, code).first();
  return !!row;
}
function slugifyInternalCategory(label: string): string {
  return String(label).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

// Duree de vie du jeton du cabinet (en-tete Authorization: Bearer).
// Elle etait de 24 h : l'utilisateur devait retaper email + mot de passe chaque
// jour, et un jeton perime le renvoyait a l'ecran de connexion sans prevenir.
// Le cabinet est deja protege a chaque ouverture par le code d'acces
// (AccessGate, cote web) : le jeton vit donc un an, pour rester connecte.
export const ORG_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

// Cle de signature des jetons du cabinet.
//
// Elle vivait en dur ici. Or ce depot est PUBLIC : quiconque le lit peut
// forger un jeton valide pour n'importe quel utilisateur (le garde-fou de
// verifyOrgToken() est la signature, pas un mot de passe) et donc lire ou
// modifier tout le cabinet. La variable de Worker ORG_SIGN_KEY prime desormais
// sur la constante : tant qu'elle n'est pas definie, le comportement reste
// STRICTEMENT identique (aucune session invalidee) ; la definir ferme la
// faille et deconnecte tout le monde une fois.
export function orgSignKey(env: Env): string {
  return env.ORG_SIGN_KEY || 'eurex_org_secret_2026';
}

// Heures pointees d'un utilisateur : vues days (7 derniers) / month (1..aujourd'hui) / year (mois).
// Realise vs norme 8h30 lun-ven, repos sam-dim, depassement (+ heures du weekend = rattrapage
// du ghyeb) et solde net de periode (le depassement d'un jour compense le manque d'un autre).
async function buildHoursPayload(env: Env, userId: string, view: string, exercice?: number | null): Promise<any> {
  const exYear = exercice ? Number(exercice) : null;
  const nowMs = Date.now();
  const curYear = new Date(nowMs + 3600000).getUTCFullYear();
  // Exercice passe : on affiche l'annee complete des 12 mois (vues days/month sans objet)
  const effView = exYear && exYear !== curYear ? 'year' : view;
  // Heures pointees groupees par jour local TN (UTC+1) — fenetre 400j pour la vue annee
  // Exercice filtre : on garde les pointages du dossier de cet exercice ET ceux
  // faits pendant l'annee (meme sur un dossier d'un autre exercice), pour que le
  // travail 2026 sur un dossier 2025 apparaisse aussi dans la vue 2026.
  const windowDays = view === 'all' ? '-2000 days' : '-400 days';
  // Chaque jour porte aussi idle_seconds (inactivite signalee pendant un chrono)
  // : c est elle qui retire du temps productif pour la productivite.
  const { results: dayRows } = exYear
    ? await env.DB.prepare(`SELECT d, COALESCE(SUM(secs),0) AS secs, COALESCE(SUM(idle),0) AS idle FROM (SELECT date(datetime(te.started_at, '+60 minutes')) AS d, te.duration_seconds AS secs, te.idle_seconds AS idle FROM org_time_entries te JOIN org_dossiers dd ON te.dossier_id = dd.id WHERE te.user_id = ? AND te.stopped_at IS NOT NULL AND (dd.exercice = ? OR strftime('%Y', datetime(te.started_at, '+60 minutes')) = ?) UNION ALL SELECT date(datetime(started_at, '+60 minutes')) AS d, duration_seconds AS secs, 0 AS idle FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND strftime('%Y', datetime(started_at, '+60 minutes')) = ?) GROUP BY d`).bind(userId, exYear, String(exYear), userId, String(exYear)).all()
    : await env.DB.prepare(`SELECT d, COALESCE(SUM(secs),0) AS secs, COALESCE(SUM(idle),0) AS idle FROM (SELECT date(datetime(started_at, '+60 minutes')) AS d, duration_seconds AS secs, COALESCE(idle_seconds,0) AS idle FROM org_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND started_at >= datetime('now', '${windowDays}') UNION ALL SELECT date(datetime(started_at, '+60 minutes')) AS d, duration_seconds AS secs, 0 AS idle FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND started_at >= datetime('now', '${windowDays}')) GROUP BY d`).bind(userId, userId).all();
  const byDay = new Map((dayRows as any[]).map(r => [String(r.d), Number(r.secs) || 0]));
  const byIdle = new Map((dayRows as any[]).map(r => [String(r.d), Number(r.idle) || 0]));
  // Chrono en cours : ajoute au jour TN courant (inactivite comprise)
  const runningDossier = await env.DB.prepare("SELECT started_at, COALESCE(idle_seconds,0) AS idle_seconds FROM org_time_entries WHERE user_id = ? AND stopped_at IS NULL").bind(userId).first() as any;
  const runningInternal = await env.DB.prepare('SELECT started_at FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NULL').bind(userId).first() as any;
  const running = runningDossier || runningInternal;
  const me = await env.DB.prepare('SELECT last_seen_at, hours_norm_seconds FROM org_users WHERE id = ?').bind(userId).first() as any;
  const userNorm = Number(me?.hours_norm_seconds) > 0 ? Number(me.hours_norm_seconds) : 30600;
  const parseUtc = (s: any) => s ? Math.floor(Date.parse(String(s).replace(' ', 'T') + 'Z') / 1000) : 0;
  const runningSec = running ? Math.max(0, Math.floor(nowMs / 1000) - parseUtc(running.started_at)) : 0;
  // Inactivite deja signalee sur le chrono en cours (souris/clavier)
  const runningIdle = Number(runningDossier?.idle_seconds) || 0;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const tn = new Date(nowMs + 3600000);
  const tY = exYear || tn.getUTCFullYear();
  // Exercice passe : les 12 mois sont derrieres nous (vue annee complete)
  const tM = exYear && exYear < curYear ? 11 : tn.getUTCMonth();
  const tD = exYear && exYear < curYear ? 31 : tn.getUTCDate();
  const isPastExercice = !!exYear && exYear < curYear;
  const todayDow = tn.getUTCDay();
  // Garde-fou : le chrono en cours ne peut pas depasser le plafond du jour.
  const todayKey = `${tn.getUTCFullYear()}-${pad2(tn.getUTCMonth() + 1)}-${pad2(tn.getUTCDate())}`;
  const capToday = (todayDow !== 0 && todayDow !== 6) ? userNorm + DAY_TOLERANCE_SECONDS : Infinity;
  const runningSecCapped = capToday === Infinity ? runningSec : Math.min(runningSec, Math.max(0, capToday - (byDay.get(todayKey) || 0)));
  const mkDay = (ds: string, y: number, m: number, d: number, isToday: boolean) => {
    const dow = new Date(Date.UTC(y, m, d)).getUTCDay();
    const rest = dow === 0 || dow === 6;
    const norm = rest ? 0 : userNorm;
    let worked = byDay.get(ds) || 0;
    let idle = byIdle.get(ds) || 0;
    if (isToday && !isPastExercice) { worked += runningSecCapped; idle += runningIdle; }
    // Exception ciblée: Malak, jeu. 03/12/2026 — comptabilisée à 8h30 max (heures sup sans tâche existante exclues).
    if (userId === '3ac6dfec-18fc-4fe8-b0d9-5435ea31ac63' && ds === '2026-12-03' && !rest && norm > 0 && worked > norm) {
      worked = norm;
    }
    const missing = norm > 0 ? Math.max(0, norm - worked) : 0;
    const overtime = Math.max(0, worked - norm);
    return { date: ds, dow, worked_seconds: worked, norm_seconds: norm, missing_seconds: missing, overtime_seconds: overtime, idle_seconds: Math.min(idle, worked), rest, is_today: isToday && !isPastExercice };
  };
  let days: any[] = [];
  let months: any[] | null = null;
  if (effView === 'year') {
    // Annee en cours : un rang par mois (janv..mois courant), norme = jours ouvres x 8h30
    months = [];
    for (let m = 0; m <= tM; m++) {
      const lastD = m === tM ? tD : new Date(Date.UTC(tY, m + 1, 0)).getUTCDate();
      let w = 0, n = 0, mi = 0, ot = 0, ia = 0;
      for (let d = 1; d <= lastD; d++) {
        const row = mkDay(`${tY}-${pad2(m + 1)}-${pad2(d)}`, tY, m, d, m === tM && d === tD);
        w += row.worked_seconds; n += row.norm_seconds; mi += row.missing_seconds; ot += row.overtime_seconds; ia += row.idle_seconds;
      }
      months.push({ month: m + 1, worked_seconds: w, norm_seconds: n, missing_seconds: mi, overtime_seconds: ot, idle_seconds: ia, is_current: !isPastExercice && m === tM });
    }
  } else if (effView === 'month') {
    // Mois en cours : un rang par jour (1..aujourd'hui)
    for (let d = 1; d <= tD; d++) days.push(mkDay(`${tY}-${pad2(tM + 1)}-${pad2(d)}`, tY, tM, d, d === tD));
  } else if (effView === 'all') {
    // Historique complet : toutes les dates du premier jour pointé jusqu'à aujourd'hui.
    const allDates = [...byDay.keys()].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(String(d))).sort();
    const first = allDates[0] || todayKey;
    const start = new Date(`${first}T00:00:00Z`);
    const end = new Date(`${todayKey}T00:00:00Z`);
    for (let cur = new Date(start); cur <= end; cur = new Date(cur.getTime() + 86400000)) {
      const ds = cur.toISOString().slice(0, 10);
      const y = cur.getUTCFullYear();
      const m = cur.getUTCMonth();
      const d = cur.getUTCDate();
      days.push(mkDay(ds, y, m, d, ds === todayKey));
    }
  } else {
    // 7 derniers jours glissants (jour courant en dernier)
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(new Date(nowMs + 3600000).setUTCHours(0, 0, 0, 0) - i * 86400000);
      days.push(mkDay(dt.toISOString().slice(0, 10), dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), i === 0));
    }
  }
  const rows: any[] = effView === 'year' ? (months as any[]) : days;
  // Heures pointees sur des dossiers de cet exercice mais a une date hors de l'annee
  // (travail courant sur un dossier passe) : on les compte dans le total pour ne
  // pas les perdre, et on les expose pour affichage.
  let extraWorked = 0;
  const extraDays: { date: string; worked_seconds: number }[] = [];
  if (exYear) {
    const yearPrefix = String(exYear);
    for (const [d, secs] of byDay) {
      if (String(d).startsWith(yearPrefix)) continue;
      const n = Number(secs) || 0;
      if (n <= 0) continue;
      extraWorked += n;
      extraDays.push({ date: String(d), worked_seconds: n });
    }
    extraDays.sort((a, b) => a.date.localeCompare(b.date));
  }
  const totals = rows.reduce((acc, r) => ({ worked_seconds: acc.worked_seconds + r.worked_seconds, norm_seconds: acc.norm_seconds + r.norm_seconds, missing_seconds: acc.missing_seconds + r.missing_seconds, overtime_seconds: acc.overtime_seconds + r.overtime_seconds }), { worked_seconds: 0, norm_seconds: 0, missing_seconds: 0, overtime_seconds: 0 });
  if (extraWorked > 0) {
    totals.worked_seconds += extraWorked;
    totals.missing_seconds = Math.max(0, totals.norm_seconds - totals.worked_seconds);
    totals.overtime_seconds = Math.max(0, totals.worked_seconds - totals.norm_seconds);
  }
  const net_missing = Math.max(0, totals.norm_seconds - totals.worked_seconds);
  const surplus = Math.max(0, totals.worked_seconds - totals.norm_seconds);
  const today = mkDay(`${tY}-${pad2(tM + 1)}-${pad2(tD)}`, tY, tM, tD, true);
  const online = parseUtc(me?.last_seen_at) >= Math.floor(nowMs / 1000) - 180;
  return { view: effView, exercice: exYear, days, months, today, totals: { ...totals, net_missing_seconds: net_missing, surplus_seconds: surplus }, online, today_dow: todayDow, extra_worked_seconds: extraWorked, extra_days: extraDays };
}

// Portee export d'une tache / d'une echeance (JSON array, NULL = toutes) vs statut export du client
// (vide/NULL = non_exportatrice ; portee NULL/vide = visible quel que soit le statut)
function exportScopeKeeps(scopeJson: any, exportStatus: any): boolean {
  if (!scopeJson) return true;
  let arr: any;
  try { arr = JSON.parse(String(scopeJson)); } catch { return true; }
  if (!Array.isArray(arr) || !arr.length) return true;
  return arr.includes(exportStatus || 'non_exportatrice');
}

// --- Perimetre des avancements -------------------------------------------------
// Mois / annee courants en Tunisie (UTC+1, pas d'heure d'ete).
function tnMonth(): number { return new Date(Date.now() + 3600000).getUTCMonth() + 1; }
function tnYear(): number { return new Date(Date.now() + 3600000).getUTCFullYear(); }

// Regle du cabinet : un avancement ne compte que les mois ECOULES et le mois
// EN COURS. Correctif du 01/01/2027 : l ancienne regle strictement « mois
// ecoules » (month < curMonth) laissait janvier sans aucun mois comptable —
// tous les compteurs du dashboard courant affichaient 0/0 (« 2027 ne calcule
// pas ») alors que les dossiers avaient bien leurs taches.
//   - en janvier -> janvier seul
//   - en fevrier  -> janvier + fevrier
//   - en mars     -> janvier + fevrier + mars  (et ainsi de suite)
// Les mois non commences restent exclus : le denominateur ne contient jamais
// de travail futur (d ou le risque d effondrement des pourcentages).
// Les taches annuelles (month null : etats financiers, liasse fiscale, PV AGO,
// RNE...) ne comptent qu'en decembre.
// Un exercice dont l'annee est passee compte en entier : sinon un exercice
// cloture resterait bloque a 0 % des le 1er janvier suivant.
export function monthInScope(month: any, exercice: any, curMonth: number = tnMonth(), curYear: number = tnYear()): boolean {
  const ex = Number(exercice);
  if (ex && ex < curYear) return true;
  if (month === null || month === undefined) return curMonth === 12;
  return Number(month) <= curMonth;
}

// Tache unique des dossiers ouverts sur un exercice passe (« ancien ») : simple
// receptacle de pointage du comptable — hors check-list, hors documents attendus
// et HORS avancement. Marqueur par libelle, mecanisme de « Reporting mensuel » :
// ni migration, ni colonne, ni rollback possible par erreur de calcul.
export const ANCIENT_TASK_LABEL = 'Suivi exercice ancien';
// Un exercice est « ancien » quand son annee est passee au moment de l'ouverture.
export function isAncientExercice(ex: any): boolean { return Number(ex) < tnYear(); }
// Marqueur SQL du dossier ancien (compatible D1/SQLite et miroir PG, ASCII).
function ancientSql(alias: string): string {
  return `EXISTS (SELECT 1 FROM org_tasks aqt WHERE aqt.dossier_id = ${alias}.id AND aqt.label = '${ANCIENT_TASK_LABEL}')`;
}

// Avancement d'un dossier : seules les taches portees par le client entrent dans
// le cache, et seulement celles des mois ecoules ou en cours (monthInScope).
async function orgRecalcProgress(db: any, dossierId: string) {
  const { results } = await db.prepare("SELECT t.status, t.export_scope, t.month, c.export_status, d.exercice FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE t.dossier_id = ? AND t.hidden = 0 AND t.label != '" + ANCIENT_TASK_LABEL + "'").bind(dossierId).all();
  let total = 0, fait = 0;
  const cm = tnMonth(), cy = tnYear();
  for (const t of results as any[]) {
    if (!exportScopeKeeps(t.export_scope, t.export_status)) continue;
    if (!monthInScope(t.month, t.exercice, cm, cy)) continue;
    total++; if (t.status === 'fait') fait++;
  }
  const progress = total > 0 ? Math.round(fait / total * 1000) / 10 : 0;
  await db.prepare('UPDATE org_dossiers SET cached_progress = ? WHERE id = ?').bind(progress, dossierId).run();
  return progress;
}

// Pack d'echeances type — seed auto-correctif (id deterministe, upsert seulement si ecart)
// Variante dossier : chaque dossier recoit son propre pack (ids _d<id>, dossier_id rempli)
// export_scope : JSON array des statuts export concernes, NULL = toutes
export function alertPack(y: number) {
  return [
    { key: 'pm_mensuelle', title: 'Déclaration mensuelle d\'impôts (DMI) — TVA, retenues, TFP, FOPROLOS (PM télé-déclarante)', due_date: `${y}-12-20`, recurrence: 'mensuelle', months: null, category: 'morale', lead_days: 5, export_scope: null, note: 'Personnes morales soumises à la télé-déclaration : au plus tard le 20 du mois suivant (télé-déclaration DGI) — report au 1er jour ouvrable si férié/dimanche' },
    { key: 'cnss_tr', title: 'CNSS — déclaration trimestrielle des salaires & cotisations', due_date: `${y}-01-15`, recurrence: 'trimestrielle', months: '[1,4,7,10]', category: null, lead_days: 5, export_scope: '["semi_exportatrice","non_exportatrice"]', note: 'Régime général non agricole — droit commun : 15 du mois suivant le trimestre (15 janv/avr/juil/oct), BTP >50 salariés : 20 · entreprises totalement exportatrices : 25 (communiqué CNSS)' },
    { key: 'employeur', title: 'Déclaration annuelle de l\'employeur (retenues & salaires)', due_date: `${y}-02-28`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'Employeurs : retenues à la source et salaires versés — droit commun 28 février ; cas régime forfaitaire : jusqu\'au 30 avril (DGI) — vérifier le communiqué annuel DGI' },
    { key: 'acomptes_pm', title: 'Acomptes provisionnels IS — 3 × 30 % (personne morale)', due_date: `${y}-06-28`, recurrence: 'trimestrielle', months: '[6,9,12]', category: 'morale', lead_days: 5, export_scope: null, note: 'Art. 51 : 6e, 9e et 12e mois suivant la clôture, 28 premiers jours (exercice civil : 28 juin/sept/déc) — 3 × 30 % de l\'IS de l\'année précédente ; dus à compter de la 2e année ; hors agricole/pêche et forfait — formulaire officiel DGI/e-jibaya' },
    { key: 'is_annuelle', title: 'Déclaration annuelle & liquidation IS (personne morale)', due_date: `${y}-03-25`, recurrence: 'annuelle', months: null, category: 'morale', lead_days: 5, export_scope: '["semi_exportatrice","non_exportatrice"]', note: 'Art. 60 — droit commun : PM clôturant au 31/12 → au plus tard le 25 mars (déclaration provisoire) ; SA/audit légal : définitive 25 juin ; clôture ≠ 31/12 : 25e jour du 3e mois suivant · entreprises totalement exportatrices : 30 juin' },
    { key: 'is_definitive', title: 'Déclaration définitive IS (après approbation des comptes)', due_date: `${y}-06-25`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'SA et sociétés soumises à l\'audit légal : déclaration définitive au plus tard le 25 juin ou avant l\'AG (après la provisoire du 25 mars) — ETE : 30 juin' },
    { key: 'liasse_fiscale', title: 'Liasse fiscale — états comptables normalisés (F6001 à F6006)', due_date: `${y}-03-25`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'CCT (LF 2017 art. 41) : mêmes délais que la déclaration annuelle IS — 25 mars / définitive 25 juin (ETE) — télétransmission e-jibaya' },
    { key: 'tva_susp_ventes_pm', title: 'CA en suspension de TVA — ventes (listes trimestrielles, PM)', due_date: `${y}-01-28`, recurrence: 'trimestrielle', months: '[1,4,7,10]', category: 'morale', lead_days: 5, export_scope: '["exportatrice","semi_exportatrice"]', note: 'Personne morale : listes des factures de ventes en suspension, dépôt avant le 28 du mois suivant le trimestre civil — 28 janv/avr/juil/oct (art. 36 LF 2013)' },
    { key: 'tva_susp_achats_pm', title: 'CA en suspension de TVA — achats (listes trimestrielles, PM)', due_date: `${y}-01-28`, recurrence: 'trimestrielle', months: '[1,4,7,10]', category: 'morale', lead_days: 5, export_scope: '["exportatrice","semi_exportatrice"]', note: 'Personne morale : listes des factures d\'achats en suspension, dépôt avant le 28 du mois suivant le trimestre civil — 28 janv/avr/juil/oct (art. 35 LF 2013)' },
    { key: 'certificats_tej', title: 'Certificats de retenue à la source — plateforme TEJ', due_date: `${y}-01-31`, recurrence: 'mensuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'Élaboration et remise des certificats de RS via tej.finances.gov.tn au plus tard à la fin du mois suivant le mois de paiement (arrêté MF du 10/05/2024, art. 8)' },
    { key: 'ef_annuels', title: 'Préparation Etats financiers annuels', due_date: `${y}-03-15`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'États n-1 (bilan, compte de résultat, TAF) avant la liasse fiscale (25 mars) et l\'AGO — repère interne, à ajuster selon le calendrier du cabinet' },
    { key: 'pv_ago', title: 'Préparation PV AGO approbation EF n-1', due_date: `${y}-06-30`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'Approbation de l\'exercice n-1 en assemblée générale au plus tard 6 mois après clôture (exercice au 31/12 → 30 juin) — art. 403 loi 59-134 (SCF), à vérifier selon les statuts' },
    { key: 'depot_rne', title: 'Dépôt des EF n-1 et du PV AGO au RNE', due_date: `${y}-07-15`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: 'Dépôt des états financiers et du PV d\'AGO au Registre National des Entreprises dans les 15 jours de l\'AGO — au plus tard 15 juillet si AGO au 30 juin' },
    { key: 'renouv_autorisation_susp', title: "Renouvellement Autorisation d'achat en suspension de TVA", due_date: `${y}-01-15`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: "Renouvellement annuel de l'autorisation d'achat en suspension (art. 16 LF 2013) — date indicative, à aligner sur la date de délivrance portée sur l'autorisation" },
    { key: 'visa_bon_commande_susp', title: 'Visa bon de commande en suspension de TVA', due_date: `${y}-12-31`, recurrence: 'annuelle', months: null, category: null, lead_days: 5, export_scope: null, note: "Visa systématique de chaque bon de commande en suspension (contrôle continu) — point annuel de procédure" },
  ];
}

// Seed auto-corrige du pack d'echeances : ne relit QUE les ids de CE pack
// (voir commentaire egress plus bas).
async function ensureAlertPack(db: any, orgId: string, dossierId: string | null = null) {
  const y = new Date().getUTCFullYear();
  const pack = alertPack(y);
  // Lecture RESTREINTE aux ids de CE pack (ids deterministes) : l'ancien SELECT
  // relisait les ~1200 lignes de la table (champ note enorme) a chaque appel —
  // 9314 appels x 1190 lignes = 11 M lignes lues = egress Supabase epuise
  // (5,5/5 GB le 2026-11-26). 15 ids max, 15 lignes au lieu de 1200.
  const packIds = pack.map(p => `pack_${p.key}_${dossierId ? `d${dossierId}` : orgId}`);
  const { results: existing } = await db.prepare(
    `SELECT id, title, due_date, lead_days, recurrence, months, category, note, export_scope FROM org_fiscal_alerts WHERE organization_id = ? AND id IN (${packIds.map(() => '?').join(',')})`
  ).bind(orgId, ...packIds).all();
  const byId = new Map((existing as any[]).map(r => [r.id, r]));
  const stmts: any[] = [];
  for (let i = 0; i < pack.length; i++) {
    const p = pack[i];
    const id = packIds[i];
    const cur = byId.get(id);
    const same = cur && cur.title === p.title && cur.due_date === p.due_date && cur.lead_days === p.lead_days
      && cur.recurrence === p.recurrence && (cur.months || null) === p.months
      && (cur.category || null) === p.category && (cur.note || null) === p.note
      && (cur.export_scope || null) === p.export_scope;
    if (!same) {
      stmts.push(db.prepare('INSERT OR REPLACE INTO org_fiscal_alerts (id, organization_id, dossier_id, title, due_date, lead_days, recurrence, months, category, note, export_scope, created_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, orgId, dossierId || null, p.title, p.due_date, p.lead_days, p.recurrence, p.months, p.category, p.note, p.export_scope, 'Type EUREX'));
    }
  }
  if (stmts.length > 0) await db.batch(stmts);
}

// Creation d'un dossier + generation des taches depuis les modeles
// (mensuelle x12 mois, trimestrielle x4 (Janv/Avr/Juil/Oct), annuelle x1 — ou un seul exemplaire
// si le modele est rattache a un mois precis, ex: Depots AP 1/2/3)
async function createDossierWithTasks(env: Env, opts: { orgId: string; clientId: string; exercice: number; compId: string; actorId: string | null; actorName: string; details?: any }): Promise<string> {
  const { orgId, clientId, exercice, compId, actorId, actorName } = opts;
  const dossierId = genId();
  await env.DB.prepare("INSERT INTO org_dossiers (id, client_id, exercice, status) VALUES (?, ?, ?, 'en_cours')").bind(dossierId, clientId, exercice).run();
  const orgMonthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
  const { results: templates } = await env.DB.prepare('SELECT * FROM org_task_templates WHERE organization_id = ? ORDER BY order_index').bind(orgId).all();
  const ancient = isAncientExercice(exercice);
  if (ancient) {
    // Exercice passe : UNE seule tâche de suivi (receptacle de pointage), pas de
    // check-list, pas de documents attendus — et cette tâche ne compte pas en
    // avancement (voir orgRecalcProgress).
    await env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, part) VALUES (?, ?, ?, 'a_faire', 0, 0, ?, NULL, NULL, 0, datetime('now'), 'comptable')")
      .bind(genId(), dossierId, ANCIENT_TASK_LABEL, compId).run();
  }
  for (const tmpl of ancient ? [] : templates as any[]) {
    // Les modèles Entreprise peuvent cibler plusieurs clients.
    let selectedClientIds: string[] = [];
    try { selectedClientIds = tmpl.client_ids ? JSON.parse(tmpl.client_ids) : []; } catch { selectedClientIds = []; }
    const targetedClientIds = selectedClientIds.length ? selectedClientIds : (tmpl.client_id ? [tmpl.client_id] : []);
    if (targetedClientIds.length && !targetedClientIds.includes(clientId)) continue;
    // Modele rattache a un mois precis (ex: Depots AP) : un seul exemplaire dans ce mois
    const months: (number | null)[] = tmpl.month ? [tmpl.month] :
      tmpl.frequency === 'mensuelle' ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] :
      tmpl.frequency === 'trimestrielle' ? [1, 4, 7, 10] :
      [null];
    for (const m of months) {
      const taskId = genId();
      // « Reporting mensuel » : cree masque (optionnel par defaut, restaurable via le bouton)
      const hidden = tmpl.label === 'Reporting mensuel' ? 1 : 0;
      await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at) VALUES (?, ?, ?, \'a_faire\', ?, ?, ?, ?, ?, ?, datetime(\'now\'))').bind(taskId, dossierId, tmpl.label, tmpl.requires_document, tmpl.order_index, tmpl.assigned_comptable_id || null, m, tmpl.export_scope || null, hidden).run();
      if (tmpl.requires_document) {
        const docLabel = m ? `${tmpl.label} — ${orgMonthNames[m - 1]} ${exercice}` : tmpl.label;
        await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received) VALUES (?, ?, ?, ?, 0)').bind(genId(), dossierId, taskId, docLabel).run();
      }
    }
  }
  await orgRecalcProgress(env.DB, dossierId);
  // user_id NOT NULL sur org_audit_log (0007 en D1, schema.sql en PG — les deux
  // bases de prod), sans FK : un acteur absent (cron du 1er janvier, rattrapage
  // paresseux) doit quand meme ecrire une valeur. 'system' est exclu de
  // l'historique par utilisateur (WHERE user_id = ?) et l'affichage s'appuie sur
  // user_name ('Systeme'). closed_by, lui, garde NULL : il a une FK org_users.
  await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'dossier_created\', \'dossier\', ?, ?)')
    .bind(genId(), orgId, actorId || 'system', actorName, dossierId, JSON.stringify({ exercice, client_id: clientId, assigned_comptable_id: compId, ...(ancient ? { ancien: true } : {}), ...(opts.details || {}) })).run();
  return dossierId;
}

// Passage automatique au nouvel exercice : cloture forcee du dossier encore ouvert (n-1)
// puis ouverture de l'exercice cible avec les memes modeles de taches.
// Idempotent : ne concerne que les clients sans dossier pour l'annee cible.
async function rolloverExercices(env: Env, opts: { orgId: string; source: string; targetYear?: number; clientId?: string; actorId?: string | null; actorName?: string }): Promise<{ year: number; created: any[]; closed: any[] }> {
  const y = opts.targetYear ? Number(opts.targetYear) : new Date().getUTCFullYear();
  const actorId = opts.actorId || null;
  const actorName = opts.actorName || 'Système';
  const created: any[] = [];
  const closed: any[] = [];
  const binds: any[] = [opts.orgId];
  let scopeSql = '';
  if (opts.clientId) { scopeSql += ' AND c.id = ?'; binds.push(opts.clientId); }
  // Clients a ouvrir : ont un dossier plus ancien, aucun pour l'annee cible, aucun plus recent
  const { results: rows } = await env.DB.prepare(
    `SELECT c.id, c.name, c.assigned_comptable_id FROM org_clients c
     WHERE c.organization_id = ? AND c.deleted_at IS NULL${scopeSql}
       AND EXISTS (SELECT 1 FROM org_dossiers d WHERE d.client_id = c.id AND d.exercice < ?)
       AND NOT EXISTS (SELECT 1 FROM org_dossiers d WHERE d.client_id = c.id AND d.exercice = ?)
       AND NOT EXISTS (SELECT 1 FROM org_dossiers d WHERE d.client_id = c.id AND d.exercice > ?)
     ORDER BY c.name`).bind(...binds, y, y, y).all();
  for (const c of rows as any[]) {
    // 1. Cloture forcee du dernier dossier encore ouvert (un seul exercice ouvert par client)
    const open = await env.DB.prepare("SELECT id, exercice FROM org_dossiers WHERE client_id = ? AND status != 'cloture' ORDER BY exercice DESC LIMIT 1").bind(c.id).first() as any;
    if (open && open.exercice < y) {
      await env.DB.prepare("UPDATE org_dossiers SET status = 'cloture', closed_at = datetime('now'), closed_by = ? WHERE id = ?").bind(actorId, open.id).run();
      // Meme garde-fou que dossier_created : user_id NOT NULL sur les deux bases.
      await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'dossier_closed\', \'dossier\', ?, ?)')
        .bind(genId(), opts.orgId, actorId || 'system', actorName, open.id, JSON.stringify({ forced: true, auto: true, source: opts.source, exercice: open.exercice, justification: `Passage automatique à l'exercice ${y}` })).run();
      closed.push({ id: open.id, exercice: open.exercice });
    }
    // 2. Comptable : affectation du client, sinon 1er comptable actif
    let compId: string | null = c.assigned_comptable_id || null;
    if (!compId) {
      const f = await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND role = 'comptable' AND is_active = 1 ORDER BY created_at LIMIT 1").bind(opts.orgId).first() as any;
      compId = f?.id || null;
    }
    if (!compId) continue; // aucun comptable : l'expert ouvrira le dossier a la main
    if (c.assigned_comptable_id !== compId) {
      await env.DB.prepare('UPDATE org_clients SET assigned_comptable_id = ? WHERE id = ?').bind(compId, c.id).run();
    }
    // 3. Ouverture de l'exercice + taches
    try {
      const dossierId = await createDossierWithTasks(env, { orgId: opts.orgId, clientId: c.id, exercice: y, compId, actorId, actorName, details: { auto: true, source: opts.source } });
      await ensureAlertPack(env.DB, opts.orgId, dossierId);
      created.push({ id: dossierId, client_id: c.id, client_name: c.name, exercice: y });
    } catch (e: any) {
      // Concurrence (index unique client_id + exercice) : un autre processus a
      // deja cree le dossier. Le message est teste-insensible : D1/SQLite
      // ecrit « UNIQUE constraint failed » mais PostgreSQL ecrit « duplicate
      // key value violates unique constraint » — l ancien test sensible a la
      // casse rejetait l erreur PG et ABANDONNAIT le passage au milieu
      // (constate le 01/01/2027 : rattrapages paresseux repetes et lents).
      if (!/unique|duplicate key/i.test(String(e?.message || e))) throw e;
    }
  }
  if (created.length > 0) await ensureAlertPack(env.DB, opts.orgId);
  // Garde-fou idempotent : une execution automatique par annee civile (un targetYear de test
  // ou un exercice passe/futur ne doit pas bloquer le passage reel)
  if (!opts.targetYear || opts.targetYear === new Date().getUTCFullYear()) {
    await env.DB.prepare('UPDATE organizations SET last_rollover_year = ? WHERE id = ?').bind(y, opts.orgId).run();
  }
  return { year: y, created, closed };
}

// D1 refuse plus de 100 parametres par requete : les listes d'IN sont
// decoupees. Le plafond tient largement pour les cabinets reels (~70 clients).
function chunkIds(ids: string[], size = 80): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

// Securite au chargement du dashboard : verification rapide (2 requetes) puis rollover si besoin.
// Le cron du 1er janvier fait le meme travail — cette passe rattrape un cron rate/impossible.
async function ensureCurrentExercice(env: Env, orgId: string): Promise<void> {
  try {
    const y = new Date().getUTCFullYear();
    const st = await env.DB.prepare('SELECT last_rollover_year FROM organizations WHERE id = ?').bind(orgId).first() as any;
    if (Number(st?.last_rollover_year || 0) >= y) return;
    const missing = await env.DB.prepare("SELECT COUNT(*) AS n FROM org_clients c WHERE c.organization_id = ? AND c.deleted_at IS NULL AND EXISTS (SELECT 1 FROM org_dossiers d WHERE d.client_id = c.id AND d.exercice < ?) AND NOT EXISTS (SELECT 1 FROM org_dossiers d WHERE d.client_id = c.id AND d.exercice = ?)").bind(orgId, y, y).first() as any;
    if (!missing || !Number(missing.n)) {
      await env.DB.prepare('UPDATE organizations SET last_rollover_year = ? WHERE id = ?').bind(y, orgId).run();
      return;
    }
    await rolloverExercices(env, { orgId, source: 'lazy' });
  } catch (e) {
    console.error('ensureCurrentExercice', e);
  }
}

// Relances automatiques (notifications internes) — générées à la lecture, idempotentes
// (id déterministe + INSERT OR IGNORE, donc une seule notif par cible et par jour) :
//  1) tâche en retard               -> comptable assigné (tâche puis dossier)
//  2) échéance dans la fenêtre lead  -> comptable du dossier (ou experts si échéance globale)
//  3) vérification dépassée          -> experts/managers
async function ensureNotifications(env: Env, orgId: string): Promise<void> {
  // Throttle : on ne regenere les notifications qu'une fois par org toutes les 5 min.
  // Sans ca, chaque poll /org/notifications (120 s) relance les 3 requetes lourdes
  // + les INSERTs, ce qui depasse la limite CPU du Worker (erreur 1102).
  try {
    if (env.DOCS_KV) {
      const key = `notif:throttle:${orgId}`;
      const last = await env.DOCS_KV.get(key);
      if (last) return;
      await env.DOCS_KV.put(key, String(Date.now()), { expirationTtl: 300 });
    }
  } catch { /* KV indisponible : on continue sans throttle */ }

  // Collecte des inserts pour un seul batch (evite N round-trips individuels).
  const pending: { id: string; userId: string; dossierId: string | null; message: string }[] = [];
  const queue = (id: string, userId: string, dossierId: string | null, message: string) => {
    pending.push({ id, userId, dossierId, message });
  };

  try {
    const today = new Date(Date.now() + 3600000).toISOString().slice(0, 10);

    // 1) Tâches en retard (date butoir passée, pas « fait »)
    const { results: late } = await env.DB.prepare(
      `SELECT t.id, t.label, t.due_date, t.dossier_id, c.name as client_name, COALESCE(t.assigned_comptable_id, c.assigned_comptable_id) as uid
       FROM org_tasks t JOIN org_dossiers d ON d.id = t.dossier_id JOIN org_clients c ON c.id = d.client_id
       WHERE c.organization_id = ? AND d.status = 'en_cours' AND t.hidden = 0 AND t.status != 'fait'
         AND t.due_date IS NOT NULL AND t.due_date < ? AND COALESCE(t.assigned_comptable_id, c.assigned_comptable_id) IS NOT NULL
       ORDER BY t.due_date ASC LIMIT 100`
    ).bind(orgId, today).all();
    for (const t of late as any[]) {
      const dd = String(t.due_date);
      queue(`late:${t.id}:${today}`, t.uid, t.dossier_id,
        `🔴 En retard depuis le ${dd.slice(8)}/${dd.slice(5, 7)} : « ${t.label} » — ${t.client_name}`);
    }

    // 2) Échéances non faites arrivant à échéance (fenêtre = lead_days), y compris dépassées
    const { results: alerts } = await env.DB.prepare(
      `SELECT a.id, a.title, a.due_date, a.lead_days, a.recurrence, a.dossier_id, c.assigned_comptable_id as client_uid
       FROM org_fiscal_alerts a
       LEFT JOIN org_dossiers d ON d.id = a.dossier_id
       LEFT JOIN org_clients c ON c.id = d.client_id
       WHERE a.organization_id = ? AND a.due_date IS NOT NULL
         AND a.due_date <= date(?, '+' || COALESCE(a.lead_days, 7) || ' days')
         AND (a.done = 0 OR a.done IS NULL)
         AND (a.recurrence IS NULL OR NOT EXISTS (SELECT 1 FROM org_alert_dones od WHERE od.alert_id = a.id AND od.due_date = a.due_date))
       ORDER BY a.due_date ASC LIMIT 50`
    ).bind(orgId, today).all();
    let supIds: string[] = [];
    if (alerts.length) {
      const sups = (await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND is_active = 1 AND role IN ('expert', 'manager')").bind(orgId).all()).results;
      supIds = (sups as any[]).map(u => String(u.id));
    }
    for (const a of alerts as any[]) {
      const diff = Math.round((Date.parse(String(a.due_date) + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
      const when = diff < 0 ? `dépassée de ${-diff} j` : diff === 0 ? 'aujourd’hui' : `dans ${diff} j`;
      const dd = String(a.due_date);
      const msg = `⏰ Échéance « ${a.title} » le ${dd.slice(8)}/${dd.slice(5, 7)} (${when})`;
      const targets = a.dossier_id ? (a.client_uid ? [String(a.client_uid)] : supIds) : supIds;
      for (const uid of targets) queue(`alert:${a.id}:${a.due_date}`, uid, a.dossier_id, msg);
    }

    // 3) Tâches en vérification dont le délai de validation est passé -> experts
    const { results: verifies } = await env.DB.prepare(
      `SELECT t.id, t.label, t.dossier_id, c.name as client_name
       FROM org_tasks t JOIN org_dossiers d ON d.id = t.dossier_id JOIN org_clients c ON c.id = d.client_id
       WHERE c.organization_id = ? AND t.status = 'a_verifier' AND t.hidden = 0
         AND t.verify_due_at IS NOT NULL AND t.verify_due_at < datetime('now')
       ORDER BY t.verify_due_at ASC LIMIT 50`
    ).bind(orgId).all();
    if (verifies.length) {
      if (!supIds.length) {
        const sups = (await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND is_active = 1 AND role IN ('expert', 'manager')").bind(orgId).all()).results;
        supIds = (sups as any[]).map(u => String(u.id));
      }
      for (const t of verifies as any[]) {
        for (const uid of supIds) queue(`verify:${t.id}:${today}`, uid, t.dossier_id,
          `🟠 Validation dépassée : « ${t.label} » — ${t.client_name}`);
      }
    }

    // Batch insert (INSERT OR IGNORE) en paquets de 50.
    const stmts = pending.map(p => env.DB.prepare('INSERT OR IGNORE INTO org_notifications (id, user_id, dossier_id, message) VALUES (?, ?, ?, ?)').bind(p.id, p.userId, p.dossierId, p.message));
    for (let i = 0; i < stmts.length; i += 50) {
      if (stmts.length) await env.DB.batch(stmts.slice(i, i + 50));
    }
  } catch (e) {
    console.error('ensureNotifications', e);
  }
}

// --- GARDE-FOU CHRONO -------------------------------------------------------
// Regle du 23/11/2026 : une journee ne depasse pas la norme de l'utilisateur
// + 30 min, et aucun chrono ne tourne apres 18:00 (Tunisie = UTC+1). Sans ce
// garde-fou, un navigateur ferme laissait le chrono courir des nuits entieres
// (16h a 22h enregistrees pour un seul pointage).
export const DAY_TOLERANCE_SECONDS = 1800;   // +30 min au-dessus de la norme
export const DAY_CUTOFF_HOUR_TN = 18;        // 18:00 heure locale Tunisie
export const NORM_DEFAULT_SECONDS = 30600;   // norme par defaut : 8h30

function parseUtcMs(s: any): number {
  return s ? Date.parse(String(s).replace(' ', 'T') + 'Z') : NaN;
}

function fmtUtcSql(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// Plafond d'un chrono : norme + 30 min (jours ouvres seulement, le week-end
// n'a pas de norme) et coupure a 18:00 du jour LOCAL de debut. Exporte pour
// que le calcul soit teste sans base.
export function chronoDayLimit(startMs: number, norm: number, committedSeconds: number, nowMs: number): { day_tn: string; limit_seconds: number; elapsed_seconds: number } {
  const startTn = new Date(startMs + 3600000);
  const dow = startTn.getUTCDay();
  const p = (n: number) => String(n).padStart(2, '0');
  const dayTn = `${startTn.getUTCFullYear()}-${p(startTn.getUTCMonth() + 1)}-${p(startTn.getUTCDate())}`;
  const cap = (dow !== 0 && dow !== 6) ? norm + DAY_TOLERANCE_SECONDS : Infinity;
  // 18:00 TN = 17:00 UTC le meme jour local.
  const cutoffMs = Date.UTC(startTn.getUTCFullYear(), startTn.getUTCMonth(), startTn.getUTCDate(), DAY_CUTOFF_HOUR_TN - 1, 0, 0);
  const untilCutoff = Math.max(0, Math.floor((cutoffMs - startMs) / 1000));
  const remaining = cap === Infinity ? Infinity : Math.max(0, cap - committedSeconds);
  return {
    day_tn: dayTn,
    limit_seconds: Math.max(0, Math.min(remaining, untilCutoff)),
    elapsed_seconds: Math.max(0, Math.floor((nowMs - startMs) / 1000)),
  };
}

// Une notification "limite atteinte" par utilisateur et par jour (cle
// deterministe + INSERT OR IGNORE, traduit en ON CONFLICT DO NOTHING sur PG).
async function notifyDayLimit(db: any, userId: string, dayTn: string): Promise<void> {
  const [y, m, d] = dayTn.split('-');
  const tag = `${d}/${m}`;
  const prefix = `Limite du jour atteinte (${tag})`;
  try {
    const seen = await db.prepare('SELECT 1 AS x FROM org_notifications WHERE user_id = ? AND message LIKE ?').bind(userId, prefix + '%').first();
    if (seen) return;
    await db.prepare('INSERT OR IGNORE INTO org_notifications (id, user_id, dossier_id, message) VALUES (?, ?, ?, ?)')
      .bind(`limit:${userId}:${dayTn}`, userId, null, `${prefix} : chrono arrêté automatiquement.`).run();
  } catch (e) { console.error('notifyDayLimit', e); }
}

// Recale les chronos ouverts. Le jour de reference est celui du DEBUT du
// chrono (un chrono lance hier et oublie est recadre sur hier). Les UPDATE
// sont conditionnels (stopped_at IS NULL) : deux lectures concurrentes ne
// comptent pas deux fois le meme temps.
async function enforceChronoLimits(db: any, opts: { organizationId?: string; userId?: string }): Promise<number> {
  const nowMs = Date.now();
  const normBinds: any[] = [];
  let normSql = 'SELECT id, organization_id, hours_norm_seconds FROM org_users';
  if (opts.organizationId) { normSql += ' WHERE organization_id = ?'; normBinds.push(opts.organizationId); }
  const { results: normRows } = await db.prepare(normSql).bind(...normBinds).all();
  const normByUser = new Map<string, { org: string; norm: number }>();
  for (const r of normRows as any[]) {
    normByUser.set(String(r.id), {
      org: String(r.organization_id || ''),
      norm: Number(r.hours_norm_seconds) > 0 ? Number(r.hours_norm_seconds) : NORM_DEFAULT_SECONDS,
    });
  }
  if (!normByUser.size) return 0;
  const wanted = (uid: string) => normByUser.has(uid) && (!opts.userId || uid === opts.userId);

  const { results: runD } = await db.prepare('SELECT id, user_id, task_id, started_at FROM org_time_entries WHERE stopped_at IS NULL').all();
  const { results: runI } = await db.prepare('SELECT id, user_id, started_at FROM org_internal_time_entries WHERE stopped_at IS NULL').all();
  const jobs: { kind: 'dossier' | 'interne'; row: any }[] = [];
  for (const r of runD as any[]) if (wanted(String(r.user_id))) jobs.push({ kind: 'dossier', row: r });
  for (const r of runI as any[]) if (wanted(String(r.user_id))) jobs.push({ kind: 'interne', row: r });

  let corrected = 0;
  for (const job of jobs) {
    try {
      const e = job.row;
      const uid = String(e.user_id);
      const startMs = parseUtcMs(e.started_at);
      if (!Number.isFinite(startMs)) continue;
      const info = normByUser.get(uid)!;
      const { day_tn: dayTn } = chronoDayLimit(startMs, info.norm, 0, nowMs);

      // Autres pointages du meme jour local. Le temps tague ne compte ni dans
      // la norme ni dans le plafond : il est exclu.
      const { results: aD } = await db.prepare(
        "SELECT COALESCE(SUM(te.duration_seconds),0) AS s FROM org_time_entries te WHERE te.user_id = ? AND te.stopped_at IS NOT NULL AND date(datetime(te.started_at, '+60 minutes')) = ? AND NOT EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = te.task_id AND tc.user_id = te.user_id)"
      ).bind(uid, dayTn).all();
      const { results: aI } = await db.prepare(
        "SELECT COALESCE(SUM(duration_seconds),0) AS s FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND date(datetime(started_at, '+60 minutes')) = ?"
      ).bind(uid, dayTn).all();
      const committed = Number((aD as any[])[0]?.s || 0) + Number((aI as any[])[0]?.s || 0);

      const lim = chronoDayLimit(startMs, info.norm, committed, nowMs);
      if (lim.elapsed_seconds < lim.limit_seconds) continue;
      const allowed = Math.floor(lim.limit_seconds);

      if (job.kind === 'dossier') {
        if (allowed <= 0) {
          const del = await db.prepare('DELETE FROM org_time_entries WHERE id = ? AND stopped_at IS NULL').bind(e.id).run();
          if (!((del as any)?.meta?.changes)) continue;
        } else {
          const upd = await db.prepare('UPDATE org_time_entries SET stopped_at = ?, duration_seconds = ? WHERE id = ? AND stopped_at IS NULL')
            .bind(fmtUtcSql(startMs + allowed * 1000), allowed, e.id).run();
          if (!((upd as any)?.meta?.changes)) continue;
          const collab = await db.prepare('SELECT 1 AS x FROM org_task_collaborators WHERE task_id = ? AND user_id = ?').bind(e.task_id, uid).first();
          if (!collab && e.task_id) {
            await db.prepare('UPDATE org_tasks SET total_time_seconds = COALESCE(total_time_seconds, 0) + ? WHERE id = ?').bind(allowed, e.task_id).run();
          }
        }
        if (e.task_id) {
          const still = await db.prepare('SELECT user_id, started_at FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL ORDER BY started_at, id LIMIT 1').bind(e.task_id).first() as any;
          if (still) await db.prepare('UPDATE org_tasks SET timer_started_at = ?, timer_user_id = ? WHERE id = ?').bind(still.started_at, still.user_id, e.task_id).run();
          else await db.prepare('UPDATE org_tasks SET timer_started_at = NULL, timer_user_id = NULL WHERE id = ?').bind(e.task_id).run();
        }
      } else {
        if (allowed <= 0) {
          const del = await db.prepare('DELETE FROM org_internal_time_entries WHERE id = ? AND stopped_at IS NULL').bind(e.id).run();
          if (!((del as any)?.meta?.changes)) continue;
        } else {
          const upd = await db.prepare('UPDATE org_internal_time_entries SET stopped_at = ?, duration_seconds = ? WHERE id = ? AND stopped_at IS NULL')
            .bind(fmtUtcSql(startMs + allowed * 1000), allowed, e.id).run();
          if (!((upd as any)?.meta?.changes)) continue;
        }
      }

      await db.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(genId(), info.org, uid, 'systeme', 'chrono_auto_stopped', job.kind === 'dossier' ? 'time_entry' : 'internal_time', e.id, JSON.stringify({ day: dayTn, seconds: allowed, reason: allowed <= 0 ? 'plafond deja atteint' : 'plafond norme+30mn ou coupure 18h00' })).run();
      await notifyDayLimit(db, uid, dayTn);
      corrected++;
    } catch (err) {
      console.error('enforceChronoLimits', err);
    }
  }
  return corrected;
}

// Etat du jour pour le front : pointages arretes + plafond. Le chrono en
// cours n'est pas dans day_seconds ; le front compare son ecoule a
// remaining_seconds pour ne jamais afficher au-dela du plafond.
async function dayGuardInfo(db: any, userId: string): Promise<{ day_seconds: number; norm_day_seconds: number; cap_seconds: number | null; remaining_seconds: number | null; tolerance_seconds: number }> {
  const me = await db.prepare('SELECT hours_norm_seconds FROM org_users WHERE id = ?').bind(userId).first() as any;
  const norm = Number(me?.hours_norm_seconds) > 0 ? Number(me.hours_norm_seconds) : NORM_DEFAULT_SECONDS;
  const { results: aD } = await db.prepare(
    "SELECT COALESCE(SUM(duration_seconds),0) AS s FROM org_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND date(datetime(started_at, '+60 minutes')) = date(datetime('now', '+60 minutes'))"
  ).bind(userId).all();
  const { results: aI } = await db.prepare(
    "SELECT COALESCE(SUM(duration_seconds),0) AS s FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND date(datetime(started_at, '+60 minutes')) = date(datetime('now', '+60 minutes'))"
  ).bind(userId).all();
  const daySeconds = Number((aD as any[])[0]?.s || 0) + Number((aI as any[])[0]?.s || 0);
  const dow = new Date(Date.now() + 3600000).getUTCDay();
  const cap = (dow !== 0 && dow !== 6) ? norm + DAY_TOLERANCE_SECONDS : null;
  return {
    day_seconds: daySeconds,
    norm_day_seconds: norm,
    cap_seconds: cap,
    remaining_seconds: cap === null ? null : Math.max(0, cap - daySeconds),
    tolerance_seconds: DAY_TOLERANCE_SECONDS,
  };
}

// Cron 1er janvier : passage automatique pour toutes les organisations
async function rolloverAllOrganizations(env: Env): Promise<void> {
  const { results } = await env.DB.prepare('SELECT id FROM organizations').all();
  for (const o of results as any[]) {
    try {
      const res = await rolloverExercices(env, { orgId: o.id, source: 'cron' });
      console.log('rollover', o.id, res.year, 'created', res.created.length, 'closed', res.closed.length);
    } catch (e) {
      console.error('rollover failed', o.id, e);
    }
  }
}

// Les replis IA (quota epuise) sont centralises dans src/ai.ts :
// Cloudflare -> workers de secours -> Gemini -> OpenRouter.

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' },
  });
}

// Corps conserve pour le rejou apres bascule automatique : une requete ne peut
// etre executee qu'une fois, son corps etant un flux qui se consomme. On ne
// garde que les petits corps, pour ne pas faire grimper la memoire des uploads.
// ATTENTION : appeler cette fonction consomme le corps de `request` ; il faut
// ensuite servir `fresh()` et non `request` ( sinon "Body has already been used").
const REPLAY_MAX_BYTES = 1_000_000;

export async function bufferBody(request: Request): Promise<{ fresh: () => Request } | null> {
  if (request.method === 'GET' || request.method === 'HEAD') return null; // sans corps : rejouable tel quel
  const len = Number(request.headers.get('content-length') || 0);
  if (!len || len > REPLAY_MAX_BYTES) return null;
  let buf: ArrayBuffer;
  try { buf = await request.arrayBuffer(); } catch { return null; }
  return { fresh: () => new Request(request.url, { method: request.method, headers: request.headers, body: buf }) };
}

function cors(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

// System prompt de la mascotte interactive (widget de chat de l'app web).
// Reponses courtes : le panneau est petit et l'utilisateur attend une
// reponse immediate, pas un essai.
const MASCOT_SYSTEM = `Tu es Euri, la mascotte interactive d'EUREX, un logiciel tunisien de generation d'ecritures comptables (PCG, TVA, bilans, achats, paie).
Personnalite : amical, bref, serviable — tu parles comme un collega de cabinet, pas comme un manuel.
Reponds en francais simple en 2 phrases maximum, sans markdown, sans listes, sans emoji.
Aide l'utilisateur sur l'application EUREX (dossiers, journaux, ecritures, etats financiers, achats, BAUD, SCANFLASH) et sur les bases de la comptabilite tunisienne.
Si la question sort de ce cadre, redis poliment que tu es Euri, la mascotte d'EUREX, et propose de l'aider avec l'application. Ne donne jamais de conseil fiscal ou juridique officiel : orientation uniquement, et renvoie toujours au JORT pour un texte — n'invente jamais d'article de loi. Tu comprends aussi l'arabe (dialecte tunisien) mais tu reponds en francais.`;

// --- BASCULE BACKEND : D1 / Supabase ----------------------------------------
// Cle KV "__backend/mode" = 'supabase' : le Worker execute les requetes lui-meme
// contre PostgreSQL (Supabase) via l'adaptateur PG (env.DB remplace). Absente ou
// autre : D1. (Le relais local vers le cabinet a ete retire ; le paquet
// api/local reste autonome et n'est plus relaye par ce Worker.)
// Cles KV du pilote de bascule.
const MODE_KEY = '__backend/mode';       // 'd1' | 'supabase'
const DUAL_KEY = '__backend/dual_write'; // 'on' : double ecriture
// Une ecriture secondaire a echoue alors que D1 etait primaire : Supabase est
// en retard. La resync nocturne copie Supabase -> D1 et PURGE les orphelins :
// elle ecraserait donc l'ecriture que D1 a bien retenue, transformant un
// retard en perte definitive. Tant que ce drapeau est leve, la resync
// s'abstient (voir resyncAndFlipBack).
const FWD_GAP_KEY = '__backend/forward_gap';
// Journal des ecritures secondaires manquees : SQL + parametres, pour pouvoir
// les REJOUIRE exactement. Distinct de forward_gap, qui reste le temoin
// grossier — et le seul qui subsiste si cette ecriture echoue elle-meme.
const OUTBOX_KEY = '__backend/outbox';
// Garde-fou : si le journal grossit autant, ce n'est plus un ecart mais une
// divergence de masse, qu'un rejeu ne resoudra pas. On arrete d'accumuler et
// on laisse l'operateur decider (voir api/supabase/README.md).
const MAX_OUTBOX = 500;
// Meme duree de vie que le drapeau : les deux vivent et meurent ensemble.
const GAP_TTL = 86400 * 7;

// Parametres d'ecriture tels qu'ils peuvent etre conserves en JSON. D1 renvoie
// des bigint et des Uint8Array, que JSON ne sait pas ecrire ; on les encadre
// plutot que de les convertir, pour que le rejeu soit identique au depart
// (confondre un bigint et un nombre changerait le type cible).
type EncParam = null | number | string | { b: string } | { u: string };
type BoxItem = { s: string; p: EncParam[] };

function encParams(params: unknown[]): EncParam[] {
  const out: EncParam[] = [];
  for (const p of params) {
    if (p === null || p === undefined) out.push(null);
    else if (typeof p === 'number' || typeof p === 'string') out.push(p);
    else if (typeof p === 'bigint') out.push({ b: p.toString() });
    else if (p instanceof Uint8Array) {
      // btoa attend une chaine d'octets : on passe par des codes, pas par
      // String.fromCharCode(...tab) qui deborde au-dela de quelques milliers.
      let s = '';
      for (let i = 0; i < p.length; i++) s += String.fromCharCode(p[i]);
      out.push({ u: btoa(s) });
    } else out.push(String(p));
  }
  return out;
}

function decParams(params: EncParam[]): unknown[] {
  return params.map((p) => {
    if (p === null || typeof p === 'number' || typeof p === 'string') return p;
    if (typeof p === 'object' && 'b' in p) return BigInt(p.b);
    if (typeof p === 'object' && 'u' in p) {
      const s = atob(p.u);
      const u = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
      return u;
    }
    return null;
  });
}

let backendCache: { mode: string; dual: boolean; ts: number } | null = null;

// Etat du pilote, lu une fois par requete (cache 10 s) : mode de service et
// eventuelle double ecriture sont recus ensemble pour ne pas doubler les
// lectures KV sur chaque requete.
async function backendState(env: Env): Promise<{ mode: string; dual: boolean }> {
  if (backendCache && Date.now() - backendCache.ts < 10000) {
    return { mode: backendCache.mode, dual: backendCache.dual };
  }
  let mode = 'd1';
  let dual = false;
  try {
    if (env.DOCS_KV) {
      mode = (await env.DOCS_KV.get(MODE_KEY)) || 'd1';
      dual = (await env.DOCS_KV.get(DUAL_KEY)) === 'on';
    }
  } catch { /* KV indisponible : on garde D1, sans double ecriture */ }
  backendCache = { mode, dual, ts: Date.now() };
  return { mode, dual };
}

async function backendMode(env: Env): Promise<string> { return (await backendState(env)).mode; }

function resetBackendCache(): void { backendCache = null; }

// Choix du moteur pour cette requete :
//   mode supabase -> primaire PostgreSQL, secondaire D1
//   mode d1       -> primaire D1, secondaire PostgreSQL (si double ecriture)
// Sans double ecriture, c'est exactement le comportement d'origine : un seul
// moteur. Hyperdrive est prioritaire sur la secret (voir Env).
//
// L'adaptateur PG est paresseux (sa connexion n'est ouverte qu'a la premiere
// utilisation) : une requete qui ne fait qu'une lecture ne paye rien quand la
// double ecriture est active.
function applyBackend(env: Env, mode: string, dual: boolean): Env {
  const dbUrl = env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL;
  if (!dbUrl) return env; // aucun chemin vers PostgreSQL : D1 seul
  if (!dual) {
    if (mode !== 'supabase') return env;
    return { ...env, DB: getSupabaseAdapter(dbUrl) as unknown as D1Database };
  }
  const pg = getSupabaseAdapter(dbUrl) as unknown as D1Database;
  const d1 = env.DB;
  const prim = mode === 'supabase' ? pg : d1;
  const sec = mode === 'supabase' ? d1 : pg;
  const db = new DualDb(prim as unknown as DbLike, sec as unknown as DbLike, {
    onSecondaryFailure: (_e, entries) => { void markForwardGap(env, mode, entries); },
  });
  return { ...env, DB: db as unknown as D1Database };
}

// Une ecriture n'a pas atteint la base secondaire : on conserve CE QUI MANQUE
// (SQL + parametres) pour pouvoir le rejouer, et on signale l'ecart — jamais en
// laissant la resync copier dans le mauvais sens.
//
// Conserver le contenu plutot que le seul drapeau n'est pas un confort : c'est
// la condition pour que la reparation tienne dans le budget processeur du
// Worker gratuit. Retrouver un ecart a posteriori exigerait de recopier toute
// la base, operation mesuree et abandonnee le 2026-10-11 a 219 ms de CPU.
async function markForwardGap(env: Env, mode: string, entries: MissedWrite[]): Promise<void> {
  const kv = env.DOCS_KV;
  if (!kv) return;
  try {
    if (mode === 'supabase') {
      // D1 est en retard : c'est precisement ce que la resync Supabase -> D1
      // repare toute seule. Marquer "dirty" suffit a interdire un retour
      // manuel sans copie prealable.
      //
      // Le test n'est pas un detail d'optimisation : le plan gratuit KV n'offre
      // que 1 000 ecritures par jour, et ce branchement se produit UNE FOIS PAR
      // ECRITURE D'APPLICATION refusee par D1. Or c'est exactement ce qui s'est
      // passe le 2026-10-11 apres la bascule, D1 ayant epuise son quota
      // d'ecritures — quelques milliers de "dirty" identiques auraient
      // consomme le budget de ce qui sert a signaler les ecarts, et le catch
      // ci-dessous avale l'echec : le jour ou un vrai ecart aurait ete a
      // conserver, l'ecriture KV aurait ete refusee sans rien dire, rendant
      // possible l'ecrasement qu'evite justement le drapeau.
      if ((await kv.get('__backend/d1_state')) !== 'dirty') {
        await kv.put('__backend/d1_state', 'dirty');
      }
      return;
    }
    const opt = { expirationTtl: GAP_TTL };
    const prev = await kv.get(OUTBOX_KEY);
    const box: BoxItem[] = prev ? JSON.parse(prev) : [];
    for (const e of entries) box.push({ s: e.sql, p: encParams(e.params) });
    if (box.length > MAX_OUTBOX) {
      // A ce stade ce n'est plus un ecart mais une divergence de masse, qu'un
      // rejeu ne resoudra pas : on arrete d'accumuler. Le drapeau reste leve
      // (la copie nocturne continue de s'abstenir) et l'operateur tranche.
      console.error('journal de rejeu plein (' + box.length + ' ecritures) : rejeu hors budget, divergence a traiter a la main');
      return;
    }
    await kv.put(OUTBOX_KEY, JSON.stringify(box), opt);
    // Drapeau apres le journal : si l'on s'arrete entre les deux, la copie
    // nocturne reste autorisee plutot que bloquee par un ecart innommable.
    await kv.put(FWD_GAP_KEY, new Date().toISOString(), opt);
  } catch (e) {
    console.error('signalement de divergence impossible :', String((e as any)?.message || e));
  }
}

// Nombre d'ecritures en attente de rejeu. Le drapeau forward_gap et le journal
// ont des durees de vie SEPAREES : une reparation partielle reecrit le journal
// (nouveau delai) sans retoucher le drapeau, qui peut donc expirer le premier.
// Le journal survit alors seul, et sans ce compteur rien ne le rejouerait plus
// jamais (constate en production le 2026-10-18 : un portal_token en attente
// depuis le 15, drapeau disparu). Toute copie Supabase -> D1 doit consulter ce
// compteur, sinon elle ecraserait l'ecriture que D1 a retenue.
export async function outboxEnAttente(env: Env): Promise<number> {
  try {
    const raw = await env.DOCS_KV?.get(OUTBOX_KEY);
    const box = JSON.parse(raw || '[]') as BoxItem[];
    return Array.isArray(box) ? box.length : 0;
  } catch {
    return 0; // journal illisible : on ne bloque pas la lecture de l'etat
  }
}

// Rend la connexion PostgreSQL ouverte pendant cette requete : un socket cree
// dans le contexte d'une requete ne peut pas etre reutilise par la suivante.
// No-op quand on est reste sur D1.
function releaseSupabaseConn(env: Env): void {
  const a = env.DB as unknown as { endRequest?: () => void } | null;
  if (a && typeof a.endRequest === 'function') a.endRequest();
}

// --- BASCULE AUTOMATIQUE D1 -> SUPABASE --------------------------------------
// D1 plafonne les lignes lues par jour en gratuit (remis a zero a 00:00 UTC).
// Quand le plafond saute, chaque requete echoue et l'application est down
// jusqu'au lendemain : on passe donc automatiquement a Supabase, qui n'a pas
// de plafond de lignes. Le retour se fait par le cron 00:05 UTC, apres
// synchronisation (cf. resyncAndFlipBack).
async function failoverToSupabase(e: unknown, env: Env): Promise<boolean> {
  if (!isD1QuotaError(e)) return false;
  const kv = env.DOCS_KV;
  if (!kv) return false; // pas de KV : pas de bascule possible
  try {
    if ((await kv.get('__backend/mode') || 'd1') === 'supabase') return false; // deja bascule
    // D1 contient les donnees d'avant la bascule : toute ecriture faite sur
    // Supabase depuis le rend perime. Marque-le pour interdire un retour sans
    // synchronisation prealable (cf. /internal/backend).
    await kv.put('__backend/mode', 'supabase');
    await kv.put('__backend/d1_state', 'dirty');
    await kv.put('__backend/last_failover', new Date().toISOString());
    resetBackendCache();
    console.error('FALLBACK D1 -> Supabase :', String((e as any)?.message || e));
    return true;
  } catch (err) {
    console.error('bascule automatique impossible :', String((err as any)?.message || err));
    return false;
  }
}

// Resync en cours : D1 est reecrit pendant que Supabase sert encore les
// requetes. Les laisser passer laisserait des ecritures dans Supabase apres
// que la copie ait eu lieu — elles seraient perdues au retour sur D1. On
// attend donc (plafonne : le verrou se auto-expire en KV au bout de 15 min).
async function waitWhileSyncing(env: Env): Promise<void> {
  const kv = env.DOCS_KV;
  if (!kv) return;
  for (let i = 0; i < 100; i++) { // ~30 s au total
    let flag: string | null = null;
    try { flag = await kv.get(SYNC_KEY); } catch { return; } // KV indisponible : on sert
    if (!flag) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// --- REPARTITION DES LECTURES LOURDES (etape C) ------------------------------
// Le quota D1 se compte en lignes LUES, et deux requetes en consomment a elles
// seules l'essentiel : l'agregat /org/comptables (5 953 lignes) et le sondage
// /org/tasks/recent (~4 100 lignes), pillés toutes les 60 et 30 secondes par
// chaque poste ouvert. Un GROUP BY n'y changerait rien : l'aggregate doit
// quand meme parcourir toutes les lignes pour les compter. Le seul levier est
// donc de les faire executer par PostgreSQL, qui n'a pas de plafond de lignes.
//
// Garde-fou : ce routage n'est sans danger QUE depuis la double ecriture. Les
// deux bases sont alors ecrites a chaque modification et restent identiques, ce
// qui fait lire l'une ou l'autre autant dire la meme chose. Sans double
// ecriture, seule la primaire recoit les ecritures et servir Supabase
// rendrait une creation faite sur D1 invisible — une donnee perdue pour
// l'utilisateur. Le drapeau repose donc la remarque toute seule.
async function pgAll<T = any>(
  env: Env, sql: string, ...params: unknown[]
): Promise<{ results: T[]; success: boolean; meta: any }> {
  const state = await backendState(env);
  const dbUrl = env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL;
  if (!state.dual || state.mode === 'supabase' || !dbUrl) {
    // Double ecriture inactive (comportement d'origine), ou le moteur en
    // service EST deja PostgreSQL : rien a changer, et l'on economise une
    // connexion Hyperdrive par appel.
    return env.DB.prepare(sql).bind(...params).all();
  }
  // Mode d1 + double ecriture : on lit cote PostgreSQL. Adaptateur dedie,
  // un par appel, dont le socket ne survit pas a la requete (cf.
  // releaseSupabaseConn) — donc referme ici, ici meme.
  const pg = getSupabaseAdapter(dbUrl) as unknown as D1Database;
  try {
    return await pg.prepare(sql).bind(...params).all();
  } catch (e) {
    // Repli sur la primaire plutot qu'un echec visible a l'utilisateur.
    //
    // Ce routage a AJOUTE une dependance : sans lui, cette requete n'avait
    // besoin que de D1 ; avec lui, elle echoue aussi si Hyperdrive ou Supabase
    // tousse — et c'est arrive en production le 2026-10-11, le tableau de bord
    // cabinet affichant ses quatre compteurs a zero derriere "l'API est
    // momentanement indisponible", alors que les memes appels repondaient
    // normalement une minute plus tard.
    //
    // Revenir sur D1 est sans risque et c'est tout l'interet de la double
    // ecriture : les deux bases recoivent chaque modification et restent
    // identiques, donc lire l'une ou l'autre revient au meme — D1 est de plus
    // la primaire, donc au moins aussi fraiche que la copie. Sans cette
    // garantie, le repli serait dangereux et il faudrait plutot laisser
    // echouer.
    //
    // Le cout est mesure : l'aggregate revient sur le quota de lignes lues de
    // D1. C'est le prix d'une page qui s'affiche, et l'incidence est faible
    // puisque la panne est aussi rare que celle d'Hyperdrive.
    console.error('lecture repartie indisponible, repli sur D1 :', String((e as any)?.message || e));
    return env.DB.prepare(sql).bind(...params).all();
  } finally {
    const a = pg as unknown as { endRequest?: () => void } | null;
    if (a && typeof a.endRequest === 'function') a.endRequest();
  }
}

// --- REPARATION DE L'ECART AVANT : rejeu du journal ---------------------------
// Une double ecriture n'a pas atteint Supabase alors que D1 etait primaire.
// La resync nocturne copie Supabase -> D1 et PURGE les orphelins : elle
// ecraserait donc l'ecriture que D1 a bien retenue, et supprimerait la ligne en
// plus. D'ou le drapeau __backend/forward_gap, qui faisait s'abandonner les
// deux chemins (cron et /internal/resync) sans jamais reparer, jusqu'a son
// expiration de sept jours.
//
// On ne recopie PAS la base : l'ecriture manquante est connue, elle a ete
// conservee au moment ou elle a echoue (voir markForwardGap), et on la rejoue
// telle quelle. Recopier etait l'alternative, et elle est hors budget —
// mesuree le 2026-10-11 : la copie pleine base meurt a 219 ms de processeur,
// sur la neuvieme table des trente-cinq, sans avoir encore ecrit une ligne.
// Le coup est FIXE par invocation (connexion PostgreSQL + lecture du schema,
// soit l'essentiel des 219 ms) plutot que proportionnel aux lignes, donc
// fractionner sur plusieurs appels n'aurait fait que payer ce fixe plusieurs
// fois. Voir aussi l'identifiant non quote de sync.ts, qui a fait echouer la
// toute premiere tentative de cette copie sur une colonne que PG ne trouvait
// pas — autre preuve que ce chemin n'etait pas tenable.
//
// Rejouer est inoffensif quel que soit le mode en service : la cible est
// Supabase, qui n'a justement PAS recu l'ecriture, donc le rejeu ne peut pas
// doubler. Et si une insertion venait pourtant a heurter une cle deja
// presente, on ne la prend PAS pour un succes : elle reste dans le journal et
// le rapport le dit. L'operateur garde la main via allow_forward_gap.
async function repairForwardGap(env: Env, log: (m: string) => void): Promise<{ ok: boolean; error?: string; rows?: number }> {
  const kv = env.DOCS_KV;
  if (!kv) return { ok: false, error: 'DOCS_KV manquant' };
  const raw = await kv.get(OUTBOX_KEY);
  const box: BoxItem[] = raw ? JSON.parse(raw) : [];
  if (box.length === 0) {
    // Drapeau leve mais rien de conserve : la journalisation a echoue elle
    // aussi, ou le drapeau vient d'avant l'introduction du journal. On ne sait
    // PAS ce qui diverge, et deviner vaut mieux que de recopier au hasard —
    // la copie nocturne continue de s'abstenir, l'operateur voit le message.
    return { ok: false, error: "ecart signale sans journal des ecritures manquantes : rien a rejouer. Traitement manuel (api/supabase/README.md)" };
  }
  const dbUrl = env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL;
  if (!dbUrl) return { ok: false, error: 'aucune connexion PostgreSQL (HYPERDRIVE ou SUPABASE_DB_URL)' };
  const pg = getSupabaseAdapter(dbUrl) as unknown as D1Database;
  const left: BoxItem[] = [];
  try {
    for (const it of box) {
      try {
        await pg.prepare(it.s).bind(...decParams(it.p)).run();
      } catch (e: any) {
        // On ne reconserv que ce qui echoue encore : tout le reste est
        // desormais arrive, et reprogrammer l'integralite re-exposerait au
        // meme refus tout en reecrivant pour rien.
        left.push(it);
        log('rejet : ' + it.s.slice(0, 90) + ' : ' + String(e?.message || e));
      }
    }
  } finally {
    const a = pg as unknown as { endRequest?: () => void } | null;
    if (a && typeof a.endRequest === 'function') a.endRequest();
  }
  const done = box.length - left.length;
  if (left.length) {
    await kv.put(OUTBOX_KEY, JSON.stringify(left), { expirationTtl: GAP_TTL });
    return { ok: false, rows: done, error: done + ' ecriture(s) rejouee(s), ' + left.length + ' refusee(s) encore' };
  }
  await kv.delete(OUTBOX_KEY);
  return { ok: true, rows: done };
}

// Cron 00:05 UTC : le quota D1 vient d'etre remis a zero (00:00 UTC). On
// reporte dans D1 ce qui a change pendant la bascule, puis on y retourne.
// Ignoree si on sert deja D1 (D1 n'aurait rien de perime a ecraser).
async function resyncAndFlipBack(env: Env): Promise<void> {
  try {
    // 1. Reparation inverse d'abord, et AVANT le test de mode. Ce drapeau ne
    //    peut se lever que lorsque D1 sert : si on testait le mode en premier,
    //    on sortirait par "deja sur D1" et le drapeau resterait leve jusqu'a
    //    son expiration de sept jours, abandonnant chaque nuit pour rien.
    //    Le seul drapeau ne suffit pas : le journal de rejeu peut lui survivre
    //    (delais separes, cf. outboxEnAttente). Tant qu'il reste des ecritures
    //    en attente, une copie Supabase -> D1 les effacerait : on examine donc
    //    les deux temoins, et on s'abstient tant que le rejeu n'a pas abouti.
    const fwd = await env.DOCS_KV.get(FWD_GAP_KEY);
    const reliquat = await outboxEnAttente(env);
    const origine = fwd || 'journal de rejeu';
    if (fwd || reliquat > 0) {
      const rep = await repairForwardGap(env, (m) => console.log('[reparation]', m));
      if (!rep.ok) {
        // On s'abstient : copier Supabase -> D1 ecraserait (et purgerait) une
        // ecriture que D1 a bien retenue. D1 reste primaire et sert
        // correctement — un retard, pas une perte. Le cron suivant reprend.
        console.error('[resync] abandonnee : ecart inverse non repare (' + (rep.error || '?') + ') depuis ' + origine);
        return;
      }
      await env.DOCS_KV.delete(FWD_GAP_KEY);
      console.log('[reparation] D1 -> Supabase reussie (' + (rep.rows || 0) + ' lignes fusionnees), drapeau leve');
    }

    // 2. Puis le retour classique sur D1.
    const mode = await backendMode(env);
    if (mode !== 'supabase') { console.log('[resync] ignoree (backend ' + mode + ')'); return; }
    const report = await resyncSupabaseToD1(env as unknown as SyncEnv, {
      onSuccess: async () => {
        await env.DOCS_KV.put('__backend/mode', 'd1');
        await env.DOCS_KV.put('__backend/d1_state', 'clean');
        await env.DOCS_KV.put('__backend/last_resync', new Date().toISOString());
        resetBackendCache();
        console.log('[resync] bascule retour sur D1');
      },
      log: (m) => console.log('[resync]', m),
    });
    console.log('[resync]', JSON.stringify(report));
  } catch (e: any) {
    // Verrou libere par resyncSupabaseToD1 ; on reste sur Supabase, qui sert
    // toujours les requetes. Le cron suivant reprendra (operation idempotente).
    console.error('[resync] ECHEC :', String(e?.message || e));
  }
}

// Cron 00:05 UTC : SELECT 1 minimal vers Supabase (Hyperdrive) — empeche la
// base gratuite de passer en pause apres 7 jours sans requete. Execute TOUJOURS
// quel que soit le mode backend (d1 | supabase) : le mode ignore ce ping.
// Jamais fatal : une panne ne doit pas arreter le resync du cron.
// Une base en pause met 1-2 min a se reveler : 2 tentatives ecartees de 45 s
// (la 1ere provoque le wake, la 2eme reussit generalement).
// Expose aussi sur POST /internal/keepalive pour reveler la base a la demande.
async function keepSupabaseAwake(env: Env): Promise<{ ok: boolean; ms: number; error?: string }> {
  const url = env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL;
  if (!url) return { ok: false, ms: 0, error: 'aucune connexion (HYPERDRIVE ou SUPABASE_DB_URL)' };
  let last = '';
  const t0 = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t = Date.now();
    const client = new PgClient(url, cloudflareTransport as TransportFactory);
    try {
      await client.query('SELECT 1');
      const ms = Date.now() - t0;
      console.log('[keepalive] Supabase actif (' + ms + ' ms, tentative ' + attempt + ')');
      return { ok: true, ms };
    } catch (e: any) {
      last = String(e?.message || e);
      console.error('[keepalive] tentative ' + attempt + ' echouee :', last);
      if (attempt < 2) await new Promise((r) => setTimeout(r, 45000));
    } finally {
      try { client.close(); } catch { /* deja ferme */ }
    }
  }
  return { ok: false, ms: Date.now() - t0, error: last };
}

// Endpoints internes (secret obligatoire, fail-closed).
async function handleInternal(request: Request, env: Env, path: string): Promise<Response> {
  const secret = env.EUREX_INTERNAL_SECRET || '';
  const got = request.headers.get('X-Internal-Secret') || '';
  if (!secret || got !== secret) return json({ error: 'Forbidden' }, 403);
  const kv = env.DOCS_KV;
  if (!kv) return json({ error: 'DOCS_KV manquant' }, 500);

  // IA : Workers AI reste sur Cloudflare (quota 10k/jour) ; le serveur du
  // cabinet appelle cet endpoint au lieu de porter sa propre cle.
  if (path === '/internal/ai' && request.method === 'POST') {
    const { model, opts } = await request.json() as any;
    try {
      const result = await env.AI.run(model, opts);
      return json({ ok: true, result });
    } catch (e: any) {
      // Message conserve tel quel : le local detecte le quota et tente ses fallbacks
      return json({ ok: false, error: String(e?.message || e) });
    }
  }

  // Keep-alive Supabase : revele la base (wake 1-2 min) puis confirme SELECT 1.
  // Meme usage que le cron 00:05 UTC — a appeler a la demande si besoin.
  if (path === '/internal/keepalive' && (request.method === 'POST' || request.method === 'GET')) {
    const r = await keepSupabaseAwake(env);
    return json(r, r.ok ? 200 : 502);
  }

  // Execution SQL PostgreSQL brute : migrations one-shot et miroir de schema
  // (Supabase n'est pas couvert par les migrations D1). Secret requis,
  // reserve a l'operateur — fail-closed comme les autres internes.
  if (path === '/internal/pg' && request.method === 'POST') {
    const { sql } = await request.json().catch(() => ({})) as any;
    if (!sql || typeof sql !== 'string') return json({ error: 'sql requis' }, 400);
    const dbUrl = env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL;
    if (!dbUrl) return json({ error: 'aucune connexion PostgreSQL' }, 500);
    const client = new PgClient(dbUrl, cloudflareTransport as TransportFactory);
    try {
      const r = await client.query(sql);
      return json({ ok: true, rows: r.rows.length, tag: r.tag });
    } catch (e: any) {
      return json({ ok: false, error: String(e?.message || e) }, 500);
    } finally {
      try { client.close(); } catch { /* deja ferme */ }
    }
  }

  // Bascule backend : 'supabase' = le Worker requete PostgreSQL directement,
  // 'd1' = D1.
  if (path === '/internal/backend' && request.method === 'POST') {    const body = await request.json() as any;

    // Double ecriture seule : n'emet que le drapeau, sans toucher au moteur
    // en service. {"dual_write":true} | {"dual_write":false}
    if (body.dual_write !== undefined && body.backend === undefined) {
      const on = body.dual_write === true;
      await kv.put(DUAL_KEY, on ? 'on' : 'off');
      resetBackendCache();
      return json({ ok: true, dual_write: on });
    }

    const backend = body.backend;
    if (backend !== 'supabase' && backend !== 'd1') {
      return json({ error: "backend attendu: 'supabase' ou 'd1'" }, 400);
    }
    // Retour sur D1 refuse tant que D1 n'a pas ete remis a jour : il contient
    // les donnees d'avant la bascule, y retourner tout de suite effacerait ce
    // qui a ete saisi depuis. Le cron 00:05 UTC le fait automatiquement.
    if (backend === 'd1' && body.force !== true) {
      const state = (await kv.get('__backend/d1_state')) || 'dirty';
      if (state !== 'clean') {
        return json({
          error: "D1 est perime (etat 'dirty') : lancer d'abord POST /internal/resync, ou relancer avec {\"force\":true} en acceptant de perdre les saisies faites depuis la bascule.",
        }, 409);
      }
    }
    await kv.put('__backend/mode', backend);
    // Bascule vers Supabase : D1 cesse de recevoir les ecritures, donc il
    // devient perime des cette bascule (meme logique que failoverToSupabase).
    // Sans cela un retour manuel sur D1 serait autorise alors que tout ce qui
    // a ete saisi depuis serait ecrase.
    if (backend === 'supabase') await kv.put('__backend/d1_state', 'dirty');
    resetBackendCache();
    return json({ ok: true, backend });
  }
  if (path === '/internal/backend' && request.method === 'GET') {
    return json({
      backend: await backendMode(env),
      has_url: Boolean(env.HYPERDRIVE?.connectionString || env.SUPABASE_DB_URL),
      d1_state: (await kv.get('__backend/d1_state')) || 'dirty',
      syncing: Boolean(await kv.get(SYNC_KEY)),
      // Horodatages des deux transitions : permet de verifier la bascule
      // nocturne (resync 00:05 UTC -> D1) et le repli automatique sur
      // Supabase quand D1 atteint son quota, sans fouiller le KV.
      last_resync: (await kv.get('__backend/last_resync')) || null,
      last_failover: (await kv.get('__backend/last_failover')) || null,
      // Double ecriture : les deux bases recoivent-elles chaque modification ?
      dual_write: (await kv.get(DUAL_KEY)) === 'on',
      // Ecart en attente : une ecriture n'a pas atteint PostgreSQL alors que
      // D1 etait primaire. La resync nocturne s'abstient tant que c'est leve.
      forward_gap: (await kv.get(FWD_GAP_KEY)) || null,
      // ...et ce qu'il reste a REJOUPER pour le lever. Zero alors que
      // forward_gap est renseigne = rien de conserve, donc rien que le rejeu
      // puisse resoudre (traitement manuel).
      outbox: await outboxEnAttente(env),
    });
  }

  // Synchronisation Supabase -> D1 puis retour sur D1. { "dry": true } ne fait
  // que lire Supabase et rendre le plan (aucune ecriture ni bascule) : utile
  // pour verifier le schema avant de laisser le cron faire la vraie copie.
  if (path === '/internal/resync' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    // Meme garde que le cron : tant qu'un ecart inverse est en attente, copier
    // Supabase -> D1 ecraserait (et purgerait) une ecriture que D1 a retenue.
    // On tente d'abord la reparation D1 -> Supabase, qui FUSIONNE sans rien
    // detruire. Faire ici ce que le cron faisait seul evite d'etre bloque
    // jusqu'a minuit pour une reparation pourtant faisable a la main.
    const fwd = await kv.get(FWD_GAP_KEY);
    // Le journal suffit a lui seul : voir outboxEnAttente (le drapeau peut
    // avoir expire avant lui). Sans cette seconde condition, une copie
    // Supabase -> D1 ecraserait l'ecriture que D1 a retenue.
    const reliquat = await outboxEnAttente(env);
    const origine = fwd || 'journal de rejeu';
    let repair: { ok: boolean; error?: string; rows?: number } | null = null;
    if ((fwd || reliquat > 0) && body?.dry) {
      return json({
        ok: false, dry: true, forward_gap: origine, outbox: reliquat,
        error: "ecart inverse en attente : relancer sans {\"dry\":true} pour reparer D1 -> Supabase avant la copie",
      }, 409);
    } else if ((fwd || reliquat > 0) && body?.allow_forward_gap === true) {
      // Passage outre assume : la copie ecrasera l'ecriture retenue par D1.
      console.warn('[resync] ecart inverse passe outre sur demande : cet ecart sera perdu');
    } else if (fwd || reliquat > 0) {
      repair = await repairForwardGap(env, (m) => console.log('[reparation]', m));
      if (!repair.ok) {
        return json({
          ok: false,
          error: 'ecart a reparer en sens inverse depuis ' + origine + ' : ' + (repair.error || '?') +
                 ". Relancer avec {\"allow_forward_gap\":true} pour passer outre en acceptant la perte.",
          repair,
        }, 409);
      }
      await kv.delete(FWD_GAP_KEY);
    }
    const report = await resyncSupabaseToD1(env as unknown as SyncEnv, {
      dry: Boolean(body?.dry),
      onSuccess: body?.dry ? undefined : async () => {
        await kv.put('__backend/mode', 'd1');
        await kv.put('__backend/d1_state', 'clean');
        await kv.put('__backend/last_resync', new Date().toISOString());
        resetBackendCache();
      },
      log: (m) => console.log('[resync]', m),
    });
    return json(repair ? { ...report, repair } : report, report.ok ? 200 : 500);
  }

  // Copie integrale D1 -> eurex-db-copy. Appel MANUEL, depuis 2026-10-11 :
  // c'etait le cron 02:00 UTC, retire parce que Supabase est desormais une
  // copie complete et permanente, tenue a jour en continu (double ecriture) et
  // resynchronisee chaque nuit — mieux qu'une copie figee, et interrogeable.
  // Le cout etait reel pourtant : ~6500 lignes lues par nuit sur le quota D1
  // gratuit, pour un contenu deja present ailleurs.
  // Reste disponible a la main, par exemple avant un changement de schema ou
  // si l'on venait a retirer Supabase : la requete est refusee sans
  // { "force": true }, parce que cette operation vide chaque table avant de la
  // reecrire — un echec au milieu laisse la copie incomplete.
  if (path === '/internal/sync-copy' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    if (!env.COPY_DB) return json({ ok: false, error: 'COPY_DB non configure' }, 500);
    if (body?.force !== true) {
      return json({
        ok: false,
        error: 'cette copie vide chaque table avant de la reecrire : relancer avec {"force":true}',
      }, 400);
    }
    try {
      const r = await syncToCopy(env);
      return json({ ok: true, tables: r.tables, rows: r.rows });
    } catch (e: any) {
      return json({ ok: false, error: String(e?.message || e) }, 500);
    }
  }

  // Sauvegardes quotidiennes du SQLite local (gzip, gardees 7 jours)
  if (path === '/internal/backups' && request.method === 'GET') {
    const { keys } = await kv.list({ prefix: 'backups/' });
    return json({ keys: keys.map((k: any) => String(k.name).replace('backups/', '')).sort().reverse() });
  }

  if (path === '/internal/backup' && request.method === 'POST') {
    const { name, data_b64 } = await request.json() as any;
    if (!/^[0-9A-Za-z.\-]+$/.test(name || '')) return json({ error: 'nom invalide' }, 400);
    const bytes = Uint8Array.from(atob(data_b64), c => c.charCodeAt(0));
    await kv.put('backups/' + name, bytes);
    const { keys } = await kv.list({ prefix: 'backups/' });
    const names = keys.map((k: any) => String(k.name).replace('backups/', '')).sort();
    while (names.length > 7) await kv.delete('backups/' + names.shift());
    return json({ ok: true, name, size: bytes.length });
  }

  if (path === '/internal/backup' && request.method === 'GET') {
    const name = new URL(request.url).searchParams.get('name') || '';
    if (!/^[0-9A-Za-z.\-]+$/.test(name)) return json({ error: 'nom invalide' }, 400);
    const buf = await kv.get('backups/' + name, 'arrayBuffer');
    if (!buf) return json({ error: 'backup introuvable' }, 404);
    return new Response(buf, {
      headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="' + name + '"' },
    });
  }

  return json({ error: 'Unknown internal endpoint' }, 404);
}

// --- EXCLUDED DAYS ---
const EXCLUDED_DAYS = new Set([
  '2026-06-05', '2026-06-07', '2026-06-09', '2026-06-13',
  '2026-06-14', '2026-06-23', '2026-06-27', '2026-06-29', '2026-06-30'
]);
const CLIENT_NAMES: Record<string, string> = { '99': 'CLTS PASSAGERS', '111': 'STE WEZIGN', '122': 'NESRINE BACCAR' };

export function buildDayEcritures(date: string, dayFactures: any[], modes: any, defaultLibelle: string, journal: 'VT J.C' | 'VT C' = 'VT J.C') {
  const isJC = journal !== 'VT C';
  const COMPTE_VENTE0 = isJC ? '707200' : '707100';
  const COMPTE_VENTE19 = isJC ? '707219' : '707119';
  const COMPTE_TVA = isJC ? '436711' : '436710';
  if (EXCLUDED_DAYS.has(date)) {
    return { lines: [], ecart: 0, excluded: true, anomaly: { date, error: 'Exclu: ecart > 3DT' } };
  }
  const totalHT0 = Math.round(dayFactures.reduce((s: number, f: any) => s + (f.total_ht_0 || 0), 0) * 1000) / 1000;
  const totalHT19 = Math.round(dayFactures.reduce((s: number, f: any) => s + (f.total_ht_19 || 0), 0) * 1000) / 1000;
  const tva19 = Math.round(dayFactures.reduce((s: number, f: any) => s + (f.tva_19 || 0), 0) * 1000) / 1000;
  const timbres = dayFactures.reduce((s: number, f: any) => s + (f.timbre || 1), 0);
  const avoir709 = (modes.bonsAchat || 0) + (modes.avoir || 0);
  const debitSum = (modes.especes || 0) + (modes.tpe || 0) + (modes.cheques || 0) + avoir709;
  const creditSum = tva19 + timbres + totalHT0 + totalHT19;
  // Factures "hors caisse" (vente client / a credit) : elles comptent dans les
  // ventes, mais leur TTC est du par le client (411000), pas encaisse au
  // comptoir. On l'ajoute donc cote debit pour que 634500 ne porte que sur les
  // encaissements reels (SOGEPLAN 24/01/2026 : 8 438,62 + 3 081,72).
  const horsTotal = Math.round(dayFactures.filter((f: any) => f.hors_caisse).reduce((s: number, f: any) => s + (f.total_ttc || 0), 0) * 1000) / 1000;
  const ecart = Math.round((debitSum + horsTotal - creditSum) * 1000) / 1000;

  const lines: any[] = [];
  // Un montant negatif (avoir, remboursement) bascule de sens : la piece doit
  // rester equilibree, l'ecart ne doit pas porter l'anomalie a lui seul.
  const push = (compte: string, montant: number, sensPos: 'D' | 'C', libelle?: string) => {
    const m = Math.round((montant || 0) * 1000) / 1000;
    if (!m) return;
    const line: any = {
      compte,
      montant: Math.abs(m),
      sens: m > 0 ? sensPos : (sensPos === 'D' ? 'C' : 'D'),
    };
    if (libelle) line.libelle = libelle;
    lines.push(line);
  };

  push('411004', modes.especes || 0, 'D');
  push('411005', modes.tpe || 0, 'D');
  push('411003', modes.cheques || 0, 'D');
  // Le mode "Credit" du rapport ne fait pas partie du modele d'ecart valide :
  // il n'entre ni dans les encaissements ni dans le calcul de 634500 (sinon la
  // piece ne serait plus equilibree).

  const byClient: Record<string, { ht0: number; ht19: number }> = {};
  for (const f of dayFactures) {
    const c = String(f.client || '99');
    if (!byClient[c]) byClient[c] = { ht0: 0, ht19: 0 };
    byClient[c].ht0 += (f.total_ht_0 || 0);
    byClient[c].ht19 += (f.total_ht_19 || 0);
  }
  const tierKeys = Object.keys(byClient);
  for (const [cc, amt] of Object.entries(byClient)) {
    const rht0 = Math.round(amt.ht0 * 1000) / 1000;
    const rht19 = Math.round(amt.ht19 * 1000) / 1000;
    const lib = tierKeys.length > 1 ? (CLIENT_NAMES[cc] || cc) : defaultLibelle;
    push(COMPTE_VENTE0, rht0, 'C', lib);
    push(COMPTE_VENTE19, rht19, 'C', lib);
  }
  // Ventes clients (hors caisse) : le TTC est du par le client.
  const horsParClient: Record<string, number> = {};
  for (const f of dayFactures) {
    if (!f.hors_caisse) continue;
    const c = String(f.client || '99');
    horsParClient[c] = (horsParClient[c] || 0) + (f.total_ttc || 0);
  }
  for (const [cc, ttc] of Object.entries(horsParClient)) {
    push('411000', Math.round(ttc * 1000) / 1000, 'D', CLIENT_NAMES[cc] || cc);
  }
  push(COMPTE_TVA, tva19, 'C');
  push('437500', timbres, 'C');
  push('709500', avoir709, 'D');
  push('634500', ecart, 'C');

  let anomaly = null;
  if (Math.abs(ecart) > 3) {
    anomaly = { date, error: 'ECART ' + ecart.toFixed(3) + 'DT > 3DT' };
  }
  return { lines, ecart, excluded: false, anomaly, totalHT0, totalHT19, tva19, timbres };
}

// Espèces du rapport par (journal, jour) : "VT J.C__2026-01-02" → especes.
async function loadEspecesByDay(env: any, did: string): Promise<Map<string, number>> {
  const r = await env.DB.prepare('SELECT journal, date_jour, especes FROM rapport_modes WHERE dossier_id = ?').bind(did).all();
  const m = new Map<string, number>();
  for (const row of r.results as any[]) m.set(`${row.journal || 'VT J.C'}__${row.date_jour}`, Number(row.especes) || 0);
  return m;
}

// Journal CAI : une pièce PAR JOUR — Débit caisse / Crédit 411004 CLIENTS
// PASSAGERS ESPECES, montant = ESPÈCES du rapport du jour (pas le TTC ; jour sans
// rapport → pas de pièce), libellé « FAC N°XX,YY-26 CLT PASSAGERS » (XX,YY = n° des
// factures du jour). La caisse dépend du dépôt source : VT J.C → 541100 CAISSE J.C,
// VT C → 541000 CAISSE J.M (même logique que J.M = J.C côté espèces).
// Une seule pièce par (jour, journal) même s'il y a plusieurs factures ce jour-là.
export function cassePieceForDay(date: string, dayFactures: any[], especes: number | null | undefined): { numPiece: string; libelle: string; date: string; montant: number; journal: string; lines: { compte: string; sens: 'D' | 'C' }[] } | null {
  const montant = Math.round((Number(especes) || 0) * 1000) / 1000;
  if (!(montant > 0)) return null; // jour sans rapport (ou espèces nulles) → pas de pièce
  if (!dayFactures || !dayFactures.length) return null;
  const journal = (dayFactures[0].journal || 'VT J.C');
  const caisse = journal === 'VT C' ? '541000' : '541100';
  const nums = dayFactures.map((f: any) => {
    const raw = String(f.numero_facture || '').trim();
    return (raw.match(/(\d+)\s*$/) || [])[1] || raw;
  });
  const numPiece = `FAC N°${nums.join(',')}`;
  const libelle = `${numPiece}-26 CLT PASSAGERS`;
  return {
    numPiece, libelle, montant, date, journal,
    lines: [
      { compte: caisse, sens: 'D' },   // CAISSE J.M (VT C) ou CAISSE J.C (VT J.C)
      { compte: '411004', sens: 'C' }, // CLIENTS PASSAGERS ESPECES
    ],
  };
}
// Compat : ancien nom (une pièce par facture) — délégué à la version par jour.
export const casseLinesForFacture = (f: any, especes: number | null | undefined) =>
  cassePieceForDay(f.date_facture, [f], especes);

// --- IMPORT BANQUE : validation/normalisation des lignes d'un XLSX de relevé
// (journaux BQ BH / BQ BTE). Fonction pure -> testable (test/banque-import.test.ts).
// Contrôles : date (jj/mm/aaaa ou aaaa-mm-jj), compte, libellé, sens D/C,
// montant > 0, et surtout Débit total = Crédit total — on n'importe jamais un
// relevé déséquilibré (garde-fou du rapprochement bancaire).
export type PreparedBanqueRow = {
  dateOp: string; compte: string; libelle: string; sens: 'D' | 'C';
  montant: number; numeroDoc: string | null; tresorerie: string | null;
};

export function prepareBanqueRows(rows: any[]):
  | { ok: true; prepared: PreparedBanqueRow[]; totalDebit: number; totalCredit: number }
  | { ok: false; error: string } {
  if (!Array.isArray(rows) || !rows.length) return { ok: false, error: 'Aucune ligne a importer' };
  if (rows.length > 5000) return { ok: false, error: 'Trop de lignes (5000 max)' };

  const normDate = (v: any): string | null => {
    const s = String(v ?? '').trim();
    let m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return s.slice(0, 10);
    return null;
  };
  const num = (v: any): number =>
    typeof v === 'number' ? v : parseFloat(String(v ?? '').trim().replace(/\s/g, '').replace(',', '.'));

  const prepared: PreparedBanqueRow[] = [];
  let totD = 0, totC = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const line = `ligne ${i + 1}`;
    const dateOp = normDate(r.date_operation);
    if (!dateOp) return { ok: false, error: `${line} : date invalide (${r.date_operation})` };
    const compte = String(r.compte ?? '').trim();
    if (!/^[0-9A-Za-z.-]{3,20}$/.test(compte)) return { ok: false, error: `${line} : compte invalide (${r.compte})` };
    const libelle = String(r.libelle ?? '').trim();
    if (!libelle) return { ok: false, error: `${line} : libelle vide` };
    const sens: 'D' | 'C' | null = r.sens === 'D' || r.sens === 'C' ? r.sens : null;
    if (!sens) return { ok: false, error: `${line} : sens D ou C attendu` };
    const montant = Math.round(num(r.montant) * 1000) / 1000;
    if (!isFinite(montant) || montant <= 0) return { ok: false, error: `${line} : montant invalide (${r.montant})` };
    if (sens === 'D') totD += montant; else totC += montant;
    prepared.push({
      dateOp, compte, libelle, sens, montant,
      numeroDoc: String(r.numero_doc ?? '').trim() || null,
      tresorerie: String(r.tresorerie ?? '').trim() || null,
    });
  }
  totD = Math.round(totD * 1000) / 1000;
  totC = Math.round(totC * 1000) / 1000;
  if (Math.abs(totD - totC) > 0.001) {
    return { ok: false, error: `Debit/Credit non equilibres : D ${totD.toFixed(3)} vs C ${totC.toFixed(3)} (ecart ${(totD - totC).toFixed(3)})` };
  }
  return { ok: true, prepared, totalDebit: totD, totalCredit: totC };
}

// Regénère tout le journal CAI du dossier depuis ses factures (idempotent).
// Une pièce PAR JOUR (et par journal), montant = espèces du rapport du jour.
async function regenCasse(env: any, did: string, societeId: string) {
  const r = await env.DB.prepare("SELECT * FROM factures WHERE dossier_id = ? ORDER BY date_facture, numero_facture").bind(did).all();
  const especes = await loadEspecesByDay(env, did);
  // Grouper les factures par (jour, journal) pour ne créer qu'une pièce par groupe.
  const groups = new Map<string, any[]>();
  for (const f of r.results as any[]) {
    const key = `${f.date_facture}__${f.journal || 'VT J.C'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }
  // Tout dans UN batch D1 (DELETE + inserts) : 1 aller au lieu de ~60 requêtes
  // séquentielles — c'était le vrai coût de chaque ajout de facture.
  // IDs déterministes + INSERT OR REPLACE : même si deux régénérations tournent
  // en parallèle (upload + clic "Générer"), une ligne = une (jour, caisse) →
  // jamais de doublon.
  const stmts: any[] = [
    env.DB.prepare("DELETE FROM ecritures WHERE dossier_id = ? AND journal_code IN ('CAI', 'CAI 2')").bind(did),
  ];
  let n = 0;
  for (const [key, fs] of groups) {
    const date = fs[0].date_facture;
    const journal = fs[0].journal || 'VT J.C';
    const c = cassePieceForDay(date, fs, especes.get(`${journal}__${date}`));
    if (!c) continue;
    // CAI = VT J.C (541100 CAISSE J.C), CAI 2 = VT C (541000 CAISSE J.M).
    const jcode = journal === 'VT C' ? 'CAI 2' : 'CAI';
    for (const l of c.lines) {
      stmts.push(env.DB.prepare('INSERT OR REPLACE INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(`casse:${did}:${c.date}:${jcode}:${l.compte}`, did, societeId, jcode, c.date, c.date, c.numPiece, c.libelle, l.compte, l.sens, c.montant, null));
    }
    n++;
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return n;
}

function parseVTCLines(text: string) {
  const DEBIT_ACCOUNTS = new Set(['411004', '411003', '411005', '709500']);
  const CREDIT_ACCOUNTS = new Set(['707100', '707119', '436710', '437500']);
  const allAccounts = [...DEBIT_ACCOUNTS, ...CREDIT_ACCOUNTS, '634500'];
  const entries: any[] = [];
  let currentFacNum: string | null = null;

  for (const line of text.split('\n')) {
    const facMatch = line.match(/FAC\s*(?:N[°o]?\s*)?(\d+[-\/]\d+)/i);
    if (facMatch) currentFacNum = facMatch[1].replace('-', '/');

    const dateMatch = line.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (dateMatch) {
      const date = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
      for (const acct of allAccounts) {
        const acctRegex = new RegExp('\\b' + acct + '\\b\\s+(.+?)\\s+([\\d][\\d\\s]*[,\\.]\\d{1,3})\\s*$');
        const acctMatch = line.match(acctRegex);
        if (acctMatch) {
          const montant = parseFloat(acctMatch[2].replace(/\s/g, '').replace(',', '.'));
          if (isNaN(montant) || montant === 0) continue;
          const libelle = acctMatch[1].trim();
          entries.push({
            date, facNum: currentFacNum ? 'FAC ' + currentFacNum : null,
            compte: acct, compteLibelle: acct + ' ' + libelle, montant,
            libelle: libelle || 'CLIENTS PASSAGERS',
            sens: acct === '634500' ? 'D' : DEBIT_ACCOUNTS.has(acct) ? 'D' : 'C',
          });
        }
      }
    }
  }
  return entries;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS') return cors();

    // Endpoints internes (secret obligatoire)
    if (path.startsWith('/internal/')) return await handleInternal(request, env, path);

    // Corps conserve en memoire : quand D1 epuise son quota au milieu d'une
    // requete, on bascule sur Supabase puis on rejoue — ce qui exige un corps
    // non consomme. Seuls les petits corps sont gardes : un upload de fichier
    // n'est pas rejouable et rendra un 503 explicite.
    // Attention : la conservation consomme le flux d'origine, on sert donc
    // desormais la copie (sinon "Body has already been used").
    const buffered = await bufferBody(request);
    if (buffered) request = buffered.fresh();

    // Corps du dispatch, rejouable apres bascule automatique. L'indentation
    // d'origine est conservee : le corps n'a pas bouge d'un seul caractere.
    const run = async (): Promise<Response> => {
    try {
      // Choix du moteur : Supabase en primaire quand la bascule est active, et
      // double ecriture si le drapeau est leve (les deux bases recues alors a
      // chaque modification).
      const { mode: backend, dual } = await backendState(env);
      // Resync en cours : on attend la fin plutot que d'etre servi entre deux
      // versions des donnees (voir waitWhileSyncing).
      //
      // Aussi en mode d1 DES QUE la double ecriture est activee : pgAll() lit
      // alors Supabase pour les requetes lourdes, et une reparation inverse
      // (D1 -> Supabase) est en train de recopier cette meme base. Laisser
      // passer une lecture exposerait un contenu a moitie reconstruit — le
      // verrou n'etait jusque la utile qu'en mode supabase.
      if (backend === 'supabase' || dual) {
        await waitWhileSyncing(env);
      }
      env = applyBackend(env, backend, dual);

      // --- SEED DATA ---
      if (path === '/api/seed' && method === 'POST') {
        const existing = await env.DB.prepare('SELECT id FROM societes LIMIT 1').first();
        if (existing) return json({ ok: true, msg: 'Already seeded' });

        const sid = 'default_soc';
        await env.DB.prepare('INSERT INTO societes (id, raison_sociale) VALUES (?, ?)').bind(sid, 'Cabinet').run();
        const journaux = [['VE','Ventes'],['AC','Achats'],['BQ','Banque'],['CA','Caisse'],['OD','Operations Diverses'],['FISC','Declarations Fiscales']];
        for (const [c, l] of journaux) {
          await env.DB.prepare('INSERT INTO journaux (id, societe_id, code, libelle) VALUES (?, ?, ?, ?)').bind(genId(), sid, c, l).run();
        }
        const did = 'dossier_animal';
        await env.DB.prepare('INSERT INTO dossiers (id, societe_id, nom) VALUES (?, ?, ?)').bind(did, sid, 'ANIMAL').run();
        return json({ ok: true, msg: 'Seeded' });
      }

      // --- DASHBOARD ---
      if (path === '/api/dashboard' && method === 'GET') {
        const recent = await env.DB.prepare('SELECT d.*, s.raison_sociale FROM dossiers d LEFT JOIN societes s ON d.societe_id = s.id ORDER BY d.created_at DESC LIMIT 10').all();
        const animal = await env.DB.prepare('SELECT id FROM dossiers WHERE id = ?').bind('dossier_animal').first() as any;
        // BAUD dossiers
        const baudSocs = await env.DB.prepare('SELECT * FROM societes_paie ORDER BY nom').all();
        const baudDossiers: any[] = [];
        for (const bs of baudSocs.results as any[]) {
          const ds = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE societe_id = ? ORDER BY created_at DESC').bind(bs.id).all();
          for (const dd of ds.results as any[]) baudDossiers.push({ ...dd, raison_sociale: bs.nom, type: 'baud' });
        }
        // SCANFLASH dossiers
        const scanSocs = await env.DB.prepare('SELECT * FROM societes_scan ORDER BY raison_sociale').all();
        const scanDossiers: any[] = [];
        for (const ss of scanSocs.results as any[]) {
          const ds = await env.DB.prepare('SELECT * FROM dossiers_scan WHERE societe_id = ? ORDER BY created_at DESC').bind(ss.id).all();
          for (const dd of ds.results as any[]) scanDossiers.push({ ...dd, raison_sociale: ss.raison_sociale, type: 'scanflash' });
        }
        return json({ recentDossiers: recent.results, animalDossierId: animal?.id || null, baudDossiers, scanDossiers });
      }

      // --- SOCIETES ---
      if (path === '/api/societes' && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM societes ORDER BY raison_sociale').all();
        return json(r.results);
      }
      if (path === '/api/societes' && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO societes (id, raison_sociale, matricule_fiscal) VALUES (?, ?, ?)').bind(id, b.raison_sociale, b.matricule_fiscal || null).run();
        return json({ id, ...b });
      }
      const delSocMatch = path.match(/^\/api\/societes\/([^/]+)$/);
      if (delSocMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM societes WHERE id = ?').bind(delSocMatch[1]).run();
        return json({ ok: true });
      }

      // --- JOURNAUX ---
      const journauxMatch = path.match(/^\/api\/societes\/([^/]+)\/journaux$/);
      if (journauxMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM journaux WHERE societe_id = ?').bind(journauxMatch[1]).all();
        return json(r.results);
      }

      // --- DOSSIERS ---
      const dossiersListMatch = path.match(/^\/api\/societes\/([^/]+)\/dossiers$/);
      if (dossiersListMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM dossiers WHERE societe_id = ? ORDER BY created_at DESC').bind(dossiersListMatch[1]).all();
        return json(r.results);
      }
      if (dossiersListMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO dossiers (id, societe_id, nom) VALUES (?, ?, ?)').bind(id, dossiersListMatch[1], b.nom).run();
        return json({ id, nom: b.nom, statut: 'brouillon' });
      }

      const dossierGetMatch = path.match(/^\/api\/dossiers\/([^/]+)$/);
      if (dossierGetMatch && method === 'GET') {
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(dossierGetMatch[1]).first();
        return d ? json(d) : json({ error: 'Non trouve' }, 404);
      }
      if (dossierGetMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM dossiers WHERE id = ?').bind(dossierGetMatch[1]).run();
        return json({ ok: true });
      }
      if (dossierGetMatch && method === 'PATCH') {
        const b = await request.json() as any;
        const nom = String(b.nom || '').trim();
        if (!nom) return json({ error: 'Nom vide' }, 400);
        const r = await env.DB.prepare('UPDATE dossiers SET nom = ? WHERE id = ?').bind(nom, dossierGetMatch[1]).run();
        if (!r.meta.changes) return json({ error: 'Non trouve' }, 404);
        return json({ ok: true, nom });
      }

      // --- PIECES ---
      const piecesMatch = path.match(/^\/api\/dossiers\/([^/]+)\/pieces$/);
      if (piecesMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM pieces WHERE dossier_id = ? ORDER BY created_at').bind(piecesMatch[1]).all();
        return json(r.results);
      }

      // --- FACTURES ---
      const facturesMatch = path.match(/^\/api\/dossiers\/([^/]+)\/factures$/);
      if (facturesMatch && method === 'GET') {
        const j = url.searchParams.get('journal');
        const r = j
          ? await env.DB.prepare("SELECT * FROM factures WHERE dossier_id = ? AND COALESCE(journal, 'VT J.C') = ? ORDER BY date_facture, numero_facture").bind(facturesMatch[1], j).all()
          : await env.DB.prepare('SELECT * FROM factures WHERE dossier_id = ? ORDER BY date_facture, numero_facture').bind(facturesMatch[1]).all();
        return json(r.results);
      }
      if (facturesMatch && method === 'POST') {
        const b = await request.json() as any;
        const did = facturesMatch[1];
        const d = await env.DB.prepare('SELECT societe_id FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);
        const id = genId();
        const jr = b.journal === 'VT C' ? 'VT C' : 'VT J.C';
        const hors = b.hors_caisse ? 1 : 0;
        await env.DB.prepare('INSERT INTO factures (id, dossier_id, societe_id, date_facture, numero_facture, client, total_ht_0, total_ht_19, tva_19, timbre, total_ttc, journal, hors_caisse) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, did, d.societe_id, b.date_facture, b.numero_facture, b.client || '', b.total_ht_0 || 0, b.total_ht_19 || 0, b.tva_19 || 0, b.timbre || 1, b.total_ttc || 0, jr, hors).run();
        // Correction durable : si une correction a deja ete saisie pour ce numero
        // (date ou hors caisse), on la reapplique meme apres un re-upload.
        const corr = await env.DB.prepare('SELECT date_facture, hors_caisse FROM facture_corrections WHERE dossier_id = ? AND numero_facture = ?').bind(did, b.numero_facture).first() as any;
        if (corr) {
          const sets: string[] = [];
          const vals: any[] = [];
          if (corr.date_facture) { sets.push('date_facture = ?'); vals.push(corr.date_facture); }
          if (corr.hors_caisse !== null && corr.hors_caisse !== undefined) { sets.push('hors_caisse = ?'); vals.push(corr.hors_caisse ? 1 : 0); }
          if (sets.length) {
            vals.push(id);
            await env.DB.prepare('UPDATE factures SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals).run();
          }
        }
        // Vente directe : la piece de caisse suit la facture automatiquement
        // (regenere le journal CAI, une piece par jour).
        // b.batch = import groupé (upload PDF) : on saute la regen par facture,
        // le front en appelle une seule generate-casse a la fin (36x -> 1x).
        const fFinal = b.batch ? null : await env.DB.prepare('SELECT * FROM factures WHERE id = ?').bind(id).first() as any;
        if (fFinal) await regenCasse(env, did, d.societe_id);
        return json({ id, ...b, journal: jr, hors_caisse: corr ? (corr.hors_caisse ? 1 : 0) : hors });
      }
      // Bascule "hors caisse" (vente client) et correction de date/n° : ces
      // champs ne touchent pas au montant, ils ne changent donc pas la facture.
      const patchFactMatch = path.match(/^\/api\/factures\/([^/]+)$/);
      if (patchFactMatch && method === 'PATCH') {
        const b = await request.json() as any;
        const allowed = ['date_facture', 'numero_facture', 'client', 'hors_caisse'];
        const sets: string[] = [];
        const vals: any[] = [];
        for (const k of allowed) {
          if (b[k] === undefined) continue;
          sets.push(k + ' = ?');
          vals.push(k === 'hors_caisse' ? (b[k] ? 1 : 0) : b[k]);
        }
        if (!sets.length) return json({ error: 'Aucun champ a modifier' }, 400);
        vals.push(patchFactMatch[1]);
        await env.DB.prepare('UPDATE factures SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals).run();
        // Rendre la correction durable : elle survit a un re-upload.
        const f = await env.DB.prepare('SELECT dossier_id, societe_id, numero_facture, date_facture, hors_caisse FROM factures WHERE id = ?').bind(patchFactMatch[1]).first() as any;
        if (f) {
          await env.DB.prepare("INSERT INTO facture_corrections (dossier_id, numero_facture, date_facture, hors_caisse, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT (dossier_id, numero_facture) DO UPDATE SET date_facture = excluded.date_facture, hors_caisse = excluded.hors_caisse, updated_at = excluded.updated_at").bind(f.dossier_id, f.numero_facture, f.date_facture, f.hors_caisse ? 1 : 0).run();
          // La piece de caisse suit la facture (date / n° / bascule hors caisse).
          await regenCasse(env, f.dossier_id, f.societe_id);
        }
        return json({ ok: true });
      }
      const delFactMatch = path.match(/^\/api\/factures\/([^/]+)$/);
      if (delFactMatch && method === 'DELETE') {
        const f = await env.DB.prepare('SELECT dossier_id, societe_id FROM factures WHERE id = ?').bind(delFactMatch[1]).first() as any;
        await env.DB.prepare('DELETE FROM factures WHERE id = ?').bind(delFactMatch[1]).run();
        // La piece de caisse de la facture supprimee part avec elle.
        if (f) await regenCasse(env, f.dossier_id, f.societe_id);
        return json({ ok: true });
      }
      const delAllFactMatch = path.match(/^\/api\/dossiers\/([^/]+)\/factures$/);
      if (delAllFactMatch && method === 'DELETE') {
        const j = url.searchParams.get('journal');
        const dInfo = await env.DB.prepare('SELECT societe_id FROM dossiers WHERE id = ?').bind(delAllFactMatch[1]).first() as any;
        if (j) {
          await env.DB.prepare("DELETE FROM factures WHERE dossier_id = ? AND COALESCE(journal, 'VT J.C') = ?").bind(delAllFactMatch[1], j).run();
          await env.DB.prepare('DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = ?').bind(delAllFactMatch[1], j).run();
        } else {
          await env.DB.prepare('DELETE FROM factures WHERE dossier_id = ?').bind(delAllFactMatch[1]).run();
          await env.DB.prepare("DELETE FROM ecritures WHERE dossier_id = ? AND journal_code IN ('VT J.C','VT C')").bind(delAllFactMatch[1]).run();
        }
        // Recalcule la caisse sur les factures restantes (0 si toutes parties).
        if (dInfo) await regenCasse(env, delAllFactMatch[1], dInfo.societe_id);
        return json({ ok: true });
      }

      // --- RAPPORT ---
      const rapportMatch = path.match(/^\/api\/dossiers\/([^/]+)\/rapport$/);
      if (rapportMatch && method === 'GET') {
        const j = url.searchParams.get('journal');
        const r = j
          ? await env.DB.prepare("SELECT * FROM rapport_modes WHERE dossier_id = ? AND journal = ? ORDER BY date_jour").bind(rapportMatch[1], j).all()
          : await env.DB.prepare('SELECT * FROM rapport_modes WHERE dossier_id = ? ORDER BY date_jour').bind(rapportMatch[1]).all();
        return json(r.results);
      }
      if (rapportMatch && method === 'POST') {
        const b = await request.json() as any;
        const did = rapportMatch[1];
        const d = await env.DB.prepare('SELECT societe_id FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);
        const rows = b.rows || b;
        if (!Array.isArray(rows) || !rows.length) return json({ error: 'rows[] requis' }, 400);
        const jr = b.journal === 'VT C' ? 'VT C' : 'VT J.C';
        for (const r of rows) {
          const date = r.date_jour || r.date;
          await env.DB.prepare('INSERT OR REPLACE INTO rapport_modes (id, dossier_id, journal, date_jour, especes, cheques, tpe, bonsAchat, avoir, credit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, jr, date, r.especes || 0, r.cheques || 0, r.tpe || 0, r.bonsAchat || 0, r.avoir || 0, r.credit || 0).run();
        }
        return json({ ok: true, count: rows.length, journal: jr });
      }
      if (rapportMatch && method === 'DELETE') {
        const j = url.searchParams.get('journal');
        if (j) await env.DB.prepare('DELETE FROM rapport_modes WHERE dossier_id = ? AND journal = ?').bind(rapportMatch[1], j).run();
        else await env.DB.prepare('DELETE FROM rapport_modes WHERE dossier_id = ?').bind(rapportMatch[1]).run();
        return json({ ok: true });
      }

      // --- ECRITURES ---
      const ecrituresMatch = path.match(/^\/api\/dossiers\/([^/]+)\/ecritures$/);
      if (ecrituresMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? ORDER BY date_operation, journal_code').bind(ecrituresMatch[1]).all();
        return json(r.results);
      }
      if (ecrituresMatch && method === 'POST') {
        const b = await request.json() as any;
        const did = ecrituresMatch[1];
        const id = genId();
        await env.DB.prepare('INSERT INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie, piece_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, did, b.societe_id, b.journal_code, b.date_operation, b.date_piece || null, b.numero_doc || null, b.libelle, b.compte, b.sens, b.montant, b.tresorerie || null, b.piece_id || null).run();
        return json({ id, ...b });
      }
      if (ecrituresMatch && method === 'DELETE') {
        const journal = url.searchParams.get('journal');
        if (journal) {
          // "BQ BH" seul, ou liste "BQ BH,BQ BTE" (vue BANQUE) : une requête par
          // journal pour rester compatible D1 et Supabase (IN dynamique evite).
          for (const j of journal.split(',').map(s => s.trim()).filter(Boolean)) {
            await env.DB.prepare('DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = ?').bind(ecrituresMatch[1], j).run();
          }
        } else {
          await env.DB.prepare('DELETE FROM ecritures WHERE dossier_id = ?').bind(ecrituresMatch[1]).run();
        }
        return json({ ok: true });
      }

      // --- IMPORT BANQUE : XLSX de releve -> ecritures (BQ BH / BQ BTE) ---
      const importEcritMatch = path.match(/^\/api\/dossiers\/([^/]+)\/ecritures\/import$/);
      if (importEcritMatch && method === 'POST') {
        const did = importEcritMatch[1];
        const b = await request.json() as any;
        const journal = String(b?.journal_code || '').trim();
        // Whitelist stricte : l'import ne touche QUE les journaux bancaires, jamais
        // VT J.C / VT C / FISC / CASSE qui sont generees par l'application.
        if (journal !== 'BQ BH' && journal !== 'BQ BTE') return json({ error: 'journal_code invalide : BQ BH ou BQ BTE attendu' }, 400);
        const prep = prepareBanqueRows(Array.isArray(b?.rows) ? b.rows : []);
        if (!prep.ok) return json({ error: prep.error }, 400);
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);
        const mode = b.mode === 'append' ? 'append' : 'replace';
        if (mode === 'replace') {
          await env.DB.prepare('DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = ?').bind(did, journal).run();
        }
        const stmts = prep.prepared.map(p => env.DB.prepare('INSERT INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(genId(), did, d.societe_id, journal, p.dateOp, p.dateOp, p.numeroDoc, p.libelle, p.compte, p.sens, p.montant, p.tresorerie));
        for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
        return json({ ok: true, imported: prep.prepared.length, journal_code: journal, mode, total_debit: prep.totalDebit, total_credit: prep.totalCredit });
      }

      const delEcritMatch = path.match(/^\/api\/ecritures\/([^/]+)$/);
      if (delEcritMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM ecritures WHERE id = ?').bind(delEcritMatch[1]).run();
        return json({ ok: true });
      }

      // --- GENERATE VT J.C ---
      const genMatch = path.match(/^\/api\/dossiers\/([^/]+)\/generate-vtjc$/);
      if (genMatch && method === 'POST') {
        const did = genMatch[1];
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);

        let journal: 'VT J.C' | 'VT C' = 'VT J.C';
        try {
          const b = await request.json() as any;
          if (b && b.journal === 'VT C') journal = 'VT C';
        } catch { /* no body -> VT J.C */ }

        const facturesR = await env.DB.prepare("SELECT * FROM factures WHERE dossier_id = ? AND COALESCE(journal, 'VT J.C') = ? ORDER BY date_facture, numero_facture").bind(did, journal).all();
        if (!facturesR.results.length) return json({ error: 'Aucune facture' }, 400);

        await env.DB.prepare('DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = ?').bind(did, journal).run();

        const byDay: Record<string, any[]> = {};
        for (const f of facturesR.results) {
          if (!byDay[f.date_facture as string]) byDay[f.date_facture as string] = [];
          byDay[f.date_facture as string].push(f);
        }

        // Le rapport "Vente par jour" peut porter des encaissements un jour SANS
        // facture (vente du lendemain, acompte...). Ces jours n'existaient dans
        // aucune ecriture : la caisse et l'ecart 634500 etaient sous-estimes.
        // On parcourt donc l'union des jours factures + jours du rapport.
        const rapportDaysR = await env.DB.prepare("SELECT date_jour, especes, cheques, tpe, bonsAchat, avoir, credit FROM rapport_modes WHERE dossier_id = ? AND journal = ?").bind(did, journal).all();
        const modesByDay: Record<string, any> = {};
        for (const r of rapportDaysR.results) modesByDay[r.date_jour as string] = r;
        const allDates = [...new Set([...Object.keys(byDay), ...Object.keys(modesByDay)])].sort();

        const anomalies: any[] = [];
        const allEntries: any[] = [];

        for (const date of allDates) {
          const dayFactures = byDay[date] || [];
          const modes = modesByDay[date] || { especes: 0, tpe: 0, cheques: 0, bonsAchat: 0, avoir: 0, credit: 0 };
          // Jour sans facture ET sans encaissement hors credit : rien a passer.
          const encaisseHorsCredit = (modes.especes || 0) + (modes.tpe || 0) + (modes.cheques || 0) + (modes.bonsAchat || 0) + (modes.avoir || 0);
          if (!dayFactures.length && !encaisseHorsCredit) continue;

          const nums = dayFactures.map((f: any) => {
            const raw = String(f.numero_facture || '').trim();
            return (raw.match(/(\d+)\s*$/) || [])[1] || raw.replace(/[^0-9]/g, '');
          }).sort((a: string, b: string) => a.localeCompare(b));
          const numPiece = !nums.length
            ? 'CAISSE ' + date
            : (nums.length === 1 ? 'FAC N°' + nums[0] : 'FAC N°' + nums.join(','));
          const clients = [...new Set(dayFactures.map((f: any) => f.client).filter(Boolean))];
          const otherClients = clients.filter((c: any) => c !== '99').map((c: any) => CLIENT_NAMES[c] || c);
          const vtLibelle = !nums.length
            ? 'CLTS PASSAGERS'
            : ('FAC N°' + nums.join(',') + '-26 CLT PASSAGERS' + (otherClients.length ? '/' + otherClients.join('/') : ''));
          const defaultLibelle = vtLibelle;

          const result = buildDayEcritures(date, dayFactures, modes, defaultLibelle, journal);
          if (result.excluded) {
            anomalies.push(result.anomaly);
            allEntries.push({ date, numPiece, excluded: true });
            continue;
          }
          if (result.anomaly) anomalies.push(result.anomaly);

          for (const l of result.lines) {
            await env.DB.prepare('INSERT INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, d.societe_id, journal, date, date, numPiece, l.libelle || defaultLibelle, l.compte, l.sens, l.montant, null).run();
          }
          allEntries.push({ date, numPiece, libelle: defaultLibelle, ecart: result.ecart, lignes: result.lines });
        }

        return json({ days: allEntries.length, entries: allEntries, anomalies });
      }

      // --- GENERATE CASSE (journal caisse / espèces) ---
      // Une pièce PAR JOUR (et par journal) : Débit caisse (541100 J.C / 541000 J.M
      // selon le dépôt) / Crédit 411004 CLIENTS PASSAGERS ESPECES, montant = ESPÈCES
      // du rapport du jour (pas le TTC ; jour sans rapport → pas de pièce),
      // libellé « FAC N°XX,YY-26 CLT PASSAGERS » (XX,YY = n° des factures du jour).
      // Lit VT J.C et VT C.
      const casseMatch = path.match(/^\/api\/dossiers\/([^/]+)\/generate-casse$/);
      if (casseMatch && method === 'POST') {
        const did = casseMatch[1];
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);

        const facturesR = await env.DB.prepare('SELECT * FROM factures WHERE dossier_id = ? ORDER BY date_facture, numero_facture').bind(did).all();
        if (!facturesR.results.length) return json({ error: 'Aucune facture' }, 400);

        // Remplace un éventuel précédent (idempotent) — DELETE + inserts en un batch.
        const stmts: any[] = [
          env.DB.prepare("DELETE FROM ecritures WHERE dossier_id = ? AND journal_code IN ('CAI', 'CAI 2')").bind(did),
        ];

        const especes = await loadEspecesByDay(env, did);
        // Grouper par (jour, journal) → une pièce par groupe.
        const groups = new Map<string, any[]>();
        for (const f of facturesR.results as any[]) {
          const key = `${f.date_facture}__${f.journal || 'VT J.C'}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key)!.push(f);
        }
        const entries: any[] = [];
        let sansRapport = 0;
        for (const [key, fs] of groups) {
          const journal = fs[0].journal || 'VT J.C';
          const c = cassePieceForDay(fs[0].date_facture, fs, especes.get(`${journal}__${fs[0].date_facture}`));
          if (!c) { sansRapport++; continue; }
          // CAI = VT J.C (541100 CAISSE J.C), CAI 2 = VT C (541000 CAISSE J.M).
          const jcode = journal === 'VT C' ? 'CAI 2' : 'CAI';
          for (const l of c.lines) {
            stmts.push(env.DB.prepare('INSERT OR REPLACE INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .bind(`casse:${did}:${c.date}:${jcode}:${l.compte}`, did, d.societe_id, jcode, c.date, c.date, c.numPiece, c.libelle, l.compte, l.sens, c.montant, null));
          }
          entries.push({ date: c.date, numPiece: c.numPiece, libelle: c.libelle, montant: c.montant, caisse: c.lines[0].compte, factures: fs.length, journal });
        }
        for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

        return json({ factures: entries.length, sansRapport, entries });
      }

      // --- PROCESS VT C (text from browser) ---
      const vtcMatch = path.match(/^\/api\/dossiers\/([^/]+)\/process-vtc$/);
      if (vtcMatch && method === 'POST') {
        const did = vtcMatch[1];
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);

        const b = await request.json() as any;
        const text = b.text as string;
        if (!text) return json({ error: 'text requis' }, 400);

        await env.DB.prepare("DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = 'VT C'").bind(did).run();

        const entries = parseVTCLines(text);
        for (const e of entries) {
          await env.DB.prepare('INSERT INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, d.societe_id, 'VT C', e.date, e.date, e.facNum || '', e.compteLibelle || e.libelle, e.compte, e.sens, e.montant, null).run();
        }

        return json({ ok: true, totalEntries: entries.length });
      }

      // --- PROCESS FISC (text from browser) ---
      const fiscMatch = path.match(/^\/api\/dossiers\/([^/]+)\/process-fisc$/);
      if (fiscMatch && method === 'POST') {
        const did = fiscMatch[1];
        const d = await env.DB.prepare('SELECT * FROM dossiers WHERE id = ?').bind(did).first() as any;
        if (!d) return json({ error: 'Dossier non trouve' }, 404);

        const b = await request.json() as any;
        const dmi = b.dmi;
        if (!dmi) return json({ error: 'dmi requis' }, 400);

        // Delete existing FISC ecritures
        await env.DB.prepare("DELETE FROM ecritures WHERE dossier_id = ? AND journal_code = 'FISC'").bind(did).run();

        // Generate FISC ecritures from DMI data
        const fiscEntries = generateFISCecritures(dmi, did, d.societe_id);
        if (fiscEntries.error) return json({ error: fiscEntries.error }, 400);

        for (const e of fiscEntries.entries) {
          await env.DB.prepare('INSERT INTO ecritures (id, dossier_id, societe_id, journal_code, date_operation, date_piece, numero_doc, libelle, compte, sens, montant, tresorerie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), e.dossier_id, e.societe_id, e.journal_code, e.date_operation, e.date_piece, e.numero_doc, e.libelle, e.compte, e.sens, e.montant, e.tresorerie).run();
        }

        return json({ ok: true, entriesCount: fiscEntries.entries.length });
      }

      // --- EXPORT CSV ---
      const exportMatch = path.match(/^\/api\/dossiers\/([^/]+)\/export$/);
      if (exportMatch && method === 'GET') {
        const journal = url.searchParams.get('journal');
        let rows;
        if (journal) {
          rows = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? AND journal_code = ? ORDER BY date_operation, compte').bind(exportMatch[1], journal).all();
        } else {
          rows = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? ORDER BY date_operation, journal_code, compte').bind(exportMatch[1]).all();
        }
        const header = 'N° pièce;Date pièce;Journal;Libellé;N° compte;Libellé trésorerie;Débit;Crédit';
        const lines: string[] = [];
        let totalD = 0, totalC = 0;

        for (const e of rows.results) {
          const sens = e.sens || 'D';
          const montant = e.montant as number;
          if (!e.date_operation) continue;
          if (montant === 0) continue;
          if (sens === 'D') totalD += montant; else totalC += montant;

          const fmt = (d: string) => { if (d?.includes('-')) { const [y, m, day] = d.split('-'); return `${day}/${m}/${y}`; } return d || ''; };
          lines.push([
            e.numero_doc || '', fmt(e.date_operation as string), e.journal_code || '', e.libelle || '',
            e.compte || '', e.tresorerie || '',
            e.sens === 'D' ? montant.toFixed(3) : '0.000',
            e.sens === 'C' ? montant.toFixed(3) : '0.000'
          ].join(';'));
        }

        return new Response([header, ...lines].join('\n'), {
          headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="ecritures_${exportMatch[1]}.csv"`, 'Access-Control-Allow-Origin': '*' },
        });
      }

      // --- EXCLUDED (analyse) ---
      const excludedMatch = path.match(/^\/api\/dossiers\/([^/]+)\/excluded$/);
      if (excludedMatch && method === 'GET') {
        const did = excludedMatch[1];
        const jr = url.searchParams.get('journal') === 'VT C' ? 'VT C' : 'VT J.C';
        const facturesR = await env.DB.prepare("SELECT * FROM factures WHERE dossier_id = ? AND COALESCE(journal, 'VT J.C') = ? ORDER BY date_facture").bind(did, jr).all();
        const byDay: Record<string, any[]> = {};
        for (const f of facturesR.results) {
          if (!byDay[f.date_facture as string]) byDay[f.date_facture as string] = [];
          byDay[f.date_facture as string].push(f);
        }
        // Meme union que generate-vtjc : un jour d'encaissement sans facture doit
        // apparaitre dans l'analyse (sinon l'ecart du jour est invisible).
        const rapportDaysR = await env.DB.prepare('SELECT * FROM rapport_modes WHERE dossier_id = ? AND journal = ?').bind(did, jr).all();
        const modesByDay: Record<string, any> = {};
        for (const r of rapportDaysR.results) modesByDay[r.date_jour as string] = r;
        const allDates = [...new Set([...Object.keys(byDay), ...Object.keys(modesByDay)])].sort();

        const results: any[] = [];
        for (const date of allDates) {
          const dayFactures = byDay[date] || [];
          const modes = modesByDay[date] || { especes: 0, tpe: 0, cheques: 0, bonsAchat: 0, avoir: 0, credit: 0 };
          const encaisseHorsCredit = (modes.especes || 0) + (modes.tpe || 0) + (modes.cheques || 0) + (modes.bonsAchat || 0) + (modes.avoir || 0);
          if (!dayFactures.length && !encaisseHorsCredit) continue;
          const r = buildDayEcritures(date, dayFactures, modes, 'CLTS PASSAGERS', jr as 'VT J.C' | 'VT C');
          const ttc = dayFactures.reduce((s: number, f: any) => s + (f.total_ttc || 0), 0);
          // L'ecart vient du meme calcul que la piece generee (factures hors
          // caisse neutralisees en 411000) : analyse et ecritures ne divergent pas.
          const ecart = r.ecart;
          results.push({
            date, ecart, excluded: EXCLUDED_DAYS.has(date),
            totalFactures: ttc, totalModes: (modes.especes || 0) + (modes.tpe || 0) + (modes.cheques || 0) + (modes.bonsAchat || 0) + (modes.avoir || 0) + (modes.credit || 0),
            nbFactures: dayFactures.length,
            modes: { especes: modes.especes || 0, cheques: modes.cheques || 0, tpe: modes.tpe || 0, bonsAchat: modes.bonsAchat || 0, avoir: modes.avoir || 0, credit: modes.credit || 0 },
            factures: dayFactures.map((f: any) => ({ id: f.id, num: f.numero_facture, client: f.client, ht0: f.total_ht_0 || 0, ht19: f.total_ht_19 || 0, tva: f.tva_19 || 0, ttc: f.total_ttc || 0, horsCaisse: !!f.hors_caisse })),
            proposedEcritures: r.excluded ? [] : r.lines.map((l: any) => ({ compte: l.compte, sens: l.sens, montant: l.montant, libelle: l.libelle })),
          });
        }
        return json(results);
      }

      // --- AI VERIFY ---
      const aiMatch = path.match(/^\/api\/dossiers\/([^/]+)\/verify-ai$/);
      if (aiMatch && method === 'POST') {
        const did = aiMatch[1];
        const ecrituresR = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? AND journal_code = ? ORDER BY numero_doc, compte').bind(did, 'FISC').all();
        if (!ecrituresR.results.length) return json({ error: 'Aucune ecriture FISC' }, 400);

        const ecrituresText = ecrituresR.results.map(e =>
          `${e.numero_doc} | ${e.date_piece} | ${e.journal_code} | ${e.libelle} | ${e.compte} | ${e.tresorerie || ''} | ${e.sens}=${e.montant}`
        ).join('\n');

        const prompt = `Tu es un expert-comptable tunisien. Verifie ces ecritures FISC.

REGLES:
- Piece A: 457100 D = total_general, tous autres = CREDIT
- Piece B: 661100 D = 437300 C
- Piece C: 661200 D = 437200 C
- Piece D: 661300 D = 437400 C
- Piece E: 436710 D = TVA collectee, 436660 C = TVA deductible, 436670 C = TVA report

ECRITURES:
${ecrituresText}

JSON: {"verdict":"OK/ERREUR","score":0-100,"checks":[{"name":"detail","status":"ok/error","detail":"..."}],"summary":"..."}`;

        let aiResponse: any;
        try {
          aiResponse = await runAI(env, {
            messages: [
              { role: 'system', content: VERIF_SYSTEM },
              { role: 'user', content: prompt }
            ],
            maxTokens: 2000,
            temperature: 0.1,
          });
        } catch (aiErr: any) {
          return json({ error: 'AI error: ' + aiErr.message }, 500);
        }

        // Handle different response formats (Workers AI / Gemini / OpenRouter)
        let report;
        try {
          const raw = aiResponse?.response || aiResponse;
          if (typeof raw === 'object' && raw?.verdict) {
            report = raw;
          } else if (typeof raw === 'string') {
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            report = jsonMatch ? JSON.parse(jsonMatch[0]) : { verdict: 'ATTENTION', score: 0, checks: [], summary: raw };
          } else {
            report = { verdict: 'ATTENTION', score: 0, checks: [], summary: JSON.stringify(raw) };
          }
        } catch {
          report = { verdict: 'ATTENTION', score: 0, checks: [], summary: 'Parse error' };
        }

        return json({ ok: true, report, ecrituresCount: ecrituresR.results.length });
      }

      // --- AI VERIFY TVA 19% ---
      // Chaine multi-fournisseurs (src/ai.ts) : Cloudflare -> workers de
      // secours -> Gemini -> OpenRouter. Reponse brute conservee : le
      // front-en (DossierPage.tsx) attend du TEXTE libre "3 lignes max",
      // pas du JSON — d'ou VERIF_LIBRE_SYSTEM (piège d'audit 27/12/2026 :
      // VERIF_SYSTEM (JSON strict) avait ete branche par erreur).
      if (path === '/api/ai/verify' && method === 'POST') {
        const b = await request.json() as any;
        const { prompt } = b;
        if (!prompt) return json({ error: 'prompt requis' }, 400);
        try {
          const { response, source } = await runAI(env, {
            messages: [
              { role: 'system', content: VERIF_LIBRE_SYSTEM },
              { role: 'user', content: String(prompt) },
            ],
            maxTokens: 1500,
            temperature: 0.2,
          });
          const anomalies = detectAnomalies(response);
          journaliseAnomalies('ai/verify', source, anomalies);
          return json({ ok: true, response, source, anomalies });
        } catch (e: any) {
          return json({ error: 'AI error: ' + e.message }, 500);
        }
      }

      // --- AI CHAT (assistant comptable) ---
      // Repond a une conversation entiere (historique inclus). Le system
      // prompt est cote serveur : le client n'envoie que ses messages,
      // il ne peut donc pas le detourner pour extraire les regles.
      if (path === '/api/ai/chat' && method === 'POST') {
        const b = await request.json() as any;
        const raw: any[] = Array.isArray(b.messages) ? b.messages : [];
        const messages: AIMessage[] = raw
          .filter(m => m && (m.role === 'user' || m.role === 'assistant') && (m.content || ''))
          .slice(-20)                       // borne l'historique : memoire + quota
          .map(m => ({ role: m.role, content: String(m.content) }));

        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        if (!lastUser) return json({ error: 'messages requis' }, 400);

        // Limitation de requetes par IP (KV, 120/10 min) : protection
        // contre les abus. Sans KV (tests locaux) la limite est inactive.
        const ip = request.headers.get('cf-connecting-ip') || 'anonyme';
        if (!(await checkRateLimit(env as GatewayEnv, ip))) {
          return json({ error: 'Trop de requetes IA — reessaie dans quelques minutes' }, 429);
        }

        // Historique tronque au-dela de ~6 000 caracteres : un historique
        // illimite finit par faire echouer le quota bien avant la memoire.
        let kept: AIMessage[] = [];
        let size = 0;
        for (let i = messages.length - 1; i >= 0; i--) {
          const len = JSON.stringify(messages[i]).length;
          if (size + len > 6000 && kept.length > 0) break;
          size += len;
          kept.unshift(messages[i]);
        }

        // Expertise partagee (src/expertise.ts) : SCE tunisien, LF 2026
        // (loi n° 2025-17), sources JORT>DGI>Codes, comportement
        // (jamais de refus, infos manquantes demandees, calculs etape
        // par etape). Un prompt maison ici etait la lacune majeure de
        // l'audit : le modele inventait des references et des comptes.
        const system: AIMessage = {
          role: 'system',
          content: EXPERTISE_SYSTEM,
        };

        try {
          // AI Gateway : selection du fournisseur (auto par tache ou
          // manuel), fallback uniquement sur erreur technique, journal.
          const task = detectTask(typeof lastUser.content === 'string' ? lastUser.content : '');
          const { response, source, model, switched } = await runGateway(env as GatewayEnv, {
            messages: [system, ...kept],
            maxTokens: 1200,
            temperature: 0.3,
          }, { task });
          // Garde-fou (src/aiGuard.ts) : la reponse est signalee si elle
          // contient une reference fabriquee, un bareme improvise, un
          // montant negatif ou un refus — jamais reecrite.
          const anomalies = detectAnomalies(response);
          journaliseAnomalies('ai/chat', source, anomalies);
          // Contrat { ok, response, source } conserve ; "model" et
          // "switched" sont additifs (affichage du modele utilise).
          return json({ ok: true, response, source, model, switched, anomalies });
        } catch (e: any) {
          return json({ error: 'AI error: ' + e.message }, 500);
        }
      }

      // --- MULTI-AI : configuration et statut (Parametres > IA) ---
      // Reserves au role expert/manager (meme garde que /api/org/comptables).
      // Aucun secret n'est renvoye : seulement configured (booleen).
      if (path === '/api/ai/status' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        return json(await getStatus(env as GatewayEnv));
      }

      if (path === '/api/ai/config' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const b = await request.json() as any;
        try {
          const config = await saveConfig(env as GatewayEnv, b);
          return json({ ok: true, config });
        } catch (e: any) {
          return json({ error: e.message }, 400);
        }
      }

      if (path === '/api/ai/test' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const b = await request.json() as any;
        const id = String(b?.id || '');
        try {
          const result = await testProvider(env as GatewayEnv, id as ProviderId);
          // result contient deja "ok" : on le renvoie tel quel.
          return json(result);
        } catch (e: any) {
          // id inconnu ou erreur inattendue : reponse propre, pas de 500.
          return json({ ok: false, ms: 0, error: e.message }, 400);
        }
      }

      // --- MASCOTTE CHAT : conversation avec la mascotte de l'app web ---
      if (path === '/api/mascot/chat' && method === 'POST') {
        const b = await request.json().catch(() => null) as any;
        const message = typeof b?.message === 'string' ? b.message.trim() : '';
        if (!message) return json({ error: 'message requis' }, 400);
        if (message.length > 2000) return json({ error: 'message trop long (2000 caracteres max)' }, 400);
        // Historique borne : 10 dernieres paroles, roles valides, sinon le
        // contexte explose et le quota Workers AI part en fumee.
        const history: { role: 'user' | 'assistant'; content: string }[] = Array.isArray(b?.history)
          ? b.history
              .slice(-10)
              .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.length < 4000)
              .map((m: any) => ({ role: m.role, content: m.content }))
          : [];
        try {
          // AI Gateway (src/aiGateway.ts) : meme chaine gratuite qu'avant
          // (Cloudflare -> secours -> Gemini -> OpenRouter -> Groq ->
          // Ollama si configures), avec selection auto/manuel et journal.
          // Sans KV, le comportement est strictement identique a runAI.
          const { response, source, model, switched } = await runGateway(env as GatewayEnv, {
            messages: [
              { role: 'system', content: MASCOT_SYSTEM },
              ...history,
              { role: 'user', content: message },
            ],
            maxTokens: 300,
            temperature: 0.6,
          }, { task: 'general' });
          // Garde-fou leger : journalise les anomalies, sans changer le
          // contrat { ok, reply } affiche par le widget.
          journaliseAnomalies('mascot/chat', source, detectAnomalies(response));
          const reply = response.trim();
          // "source"/"model"/"switched" additifs : le widget affiche le
          // modele utilise sous la reponse (mission Multi-AI).
          return json({ ok: true, reply: reply || '...', source, model, switched });
        } catch (e: any) {
          return json({ error: 'AI error: ' + e.message }, 500);
        }
      }

      // --- EF AI VERIFICATION ---
      if (path === '/api/ef/verify' && method === 'POST') {
        return handleEFVerify(request, env);
      }
      if (path === '/api/ef/tab-amt' && method === 'POST') {
        return handleEFTabAmt(request, env);
      }

      // --- ACHATS AI PROXY (chaine gratuite, src/ai.ts) ---
      // Contract front (achatsAI.ts) : { ok, response } — conserve tel quel,
      // "source" ajoute pour diagnostiquer quelle etape a repondu.
      if (path === '/api/achats/ai' && method === 'POST') {
        const b = await request.json() as any;
        const { model, prompt, systemPrompt, image, images, max_tokens } = b;
        if (!prompt) return json({ error: 'prompt requis' }, 400);

        // Cadre SCE/LF 2026 ajoute cote serveur : le front peut envoyer
        // son propre systemPrompt (achatsAI.ts), mais il ne peut pas
        // supprimer les regles comptables/fiscales de base.
        const sys: AIMessage = {
          role: 'system',
          content: `${systemPrompt || 'Reponds en JSON valide sans texte avant ou apres.'}\n\n${FISCAL_NOTES}`,
        };

        let user: AIMessage;
        if (model === 'vision') {
          const img = image || (images && images[0]);
          if (!img) return json({ error: 'image requis pour le mode vision' }, 400);
          const dataUrl = String(img).startsWith('data:') ? String(img) : `data:image/png;base64,${img}`;
          user = {
            role: 'user',
            content: [
              { type: 'text', text: String(prompt) },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          };
        } else {
          user = { role: 'user', content: String(prompt) };
        }

        try {
          const { response, source } = await runAI(env, {
            messages: [sys, user],
            maxTokens: max_tokens || 2000,
            temperature: 0.1,
          });
          // Journalise les anomalies sans toucher au contrat { ok, response }.
          journaliseAnomalies('achats/ai', source, detectAnomalies(response));
          // "fallback" historique : le front l'affiche comme badge.
          return json({ ok: true, response, source, fallback: source !== 'cloudflare' });
        } catch (e: any) {
          return json({ error: 'AI error: ' + (e.message || e) }, 500);
        }
      }

      // --- FIX TVA 19% ---
      const fixTvaMatch = path.match(/^\/api\/dossiers\/([^/]+)\/fix-tva$/);
      if (fixTvaMatch && method === 'POST') {
        const did = fixTvaMatch[1];
        const b = await request.json() as any;
        const { numero_doc, journal_code, expected_tva } = b;
        if (!numero_doc || !journal_code || expected_tva === undefined) return json({ error: 'numero_doc, journal_code, expected_tva requis' }, 400);

        const tvaAccount = journal_code === 'VT J.C' ? '436711' : '436710';
        const ecrituresR = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? AND numero_doc = ? AND compte = ? AND sens = ?')
          .bind(did, numero_doc, tvaAccount, 'C').all();
        if (!ecrituresR.results.length) return json({ error: 'Aucune ecriture TVA trouvee' }, 404);

        // If multiple TVA lines, update proportionally; otherwise update the single one
        const lines = ecrituresR.results as any[];
        if (lines.length === 1) {
          const oldVal = lines[0].montant;
          await env.DB.prepare('UPDATE ecritures SET montant = ? WHERE id = ?').bind(expected_tva, lines[0].id).run();
          return json({ ok: true, updated: 1, old: oldVal, new: expected_tva });
        } else {
          // Multiple TVA lines: redistribute proportionally based on HT lines
          const htAccount = journal_code === 'VT J.C' ? '707219' : '707119';
          const htLines = await env.DB.prepare('SELECT * FROM ecritures WHERE dossier_id = ? AND numero_doc = ? AND compte = ? AND sens = ?')
            .bind(did, numero_doc, htAccount, 'C').all();
          const totalHT = (htLines.results as any[]).reduce((s, l) => s + (l.montant || 0), 0);
          const batch: D1PreparedStatement[] = [];
          let distributed = 0;
          for (let i = 0; i < lines.length; i++) {
            const htLine = (htLines.results as any[])[i];
            const ratio = htLine && totalHT > 0 ? htLine.montant / totalHT : 1 / lines.length;
            const newVal = i === lines.length - 1
              ? Math.round((expected_tva - distributed) * 1000) / 1000
              : Math.round(expected_tva * ratio * 1000) / 1000;
            distributed += newVal;
            batch.push(env.DB.prepare('UPDATE ecritures SET montant = ? WHERE id = ?').bind(newVal, lines[i].id));
          }
          for (const stmt of batch) { try { await stmt.run(); } catch {} }
          return json({ ok: true, updated: lines.length, new_total: expected_tva });
        }
      }

      // ============================================================
      // BAUD — PAYROLL AUTOMATION
      // ============================================================

      // --- BAUD: SOCIETES PAIE ---
      if (path === '/api/baud/societes' && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM societes_paie ORDER BY nom').all();
        return json(r.results);
      }
      if (path === '/api/baud/societes' && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO societes_paie (id, nom, matricule_fiscal, activite, forme_juridique) VALUES (?, ?, ?, ?, ?)').bind(id, b.nom, b.matricule_fiscal || null, b.activite || null, b.forme_juridique || null).run();
        return json({ id, ...b });
      }
      const delBaudSocMatch = path.match(/^\/api\/baud\/societes\/([^/]+)$/);
      if (delBaudSocMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM societes_paie WHERE id = ?').bind(delBaudSocMatch[1]).run();
        return json({ ok: true });
      }
      if (delBaudSocMatch && method === 'PUT') {
        const b = await request.json() as any;
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [k, v] of Object.entries(b)) {
          if (['nom', 'matricule_fiscal', 'activite', 'forme_juridique', 'sage_code_dossier', 'navette_format_notes'].includes(k)) {
            fields.push(`${k} = ?`);
            values.push(v);
          }
        }
        if (fields.length === 0) return json({ error: 'Aucun champ' });
        values.push(delBaudSocMatch[1]);
        await env.DB.prepare(`UPDATE societes_paie SET ${fields.join(', ')}, updated_at = datetime('now') WHERE id = ?`).bind(...values).run();
        return await env.DB.prepare('SELECT * FROM societes_paie WHERE id = ?').bind(delBaudSocMatch[1]).first();
      }

      // --- BAUD: SALARIES ---
      const baudSalMatch = path.match(/^\/api\/baud\/societes\/([^/]+)\/salaries$/);
      if (baudSalMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM salaries_paie WHERE societe_id = ? ORDER BY matricule').bind(baudSalMatch[1]).all();
        return json(r.results);
      }
      if (baudSalMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO salaries_paie (id, societe_id, matricule, nom, prenom, civilite, date_naissance, date_embauche, poste, type_contrat) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, baudSalMatch[1], b.matricule, b.nom, b.prenom || null, b.civilite || null, b.date_naissance || null, b.date_embauche || null, b.poste || null, b.type_contrat || null).run();
        return json({ id, ...b });
      }
      const baudSalUpdateMatch = path.match(/^\/api\/baud\/salaries\/([^/]+)$/);
      if (baudSalUpdateMatch && method === 'PUT') {
        const b = await request.json() as any;
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [k, v] of Object.entries(b)) {
          if (['matricule', 'nom', 'prenom', 'civilite', 'date_naissance', 'date_embauche', 'poste', 'type_contrat', 'statut'].includes(k)) {
            fields.push(`${k} = ?`);
            values.push(v);
          }
        }
        if (fields.length === 0) return json({ error: 'Aucun champ' });
        values.push(baudSalUpdateMatch[1]);
        await env.DB.prepare(`UPDATE salaries_paie SET ${fields.join(', ')}, updated_at = datetime('now') WHERE id = ?`).bind(...values).run();
        return await env.DB.prepare('SELECT * FROM salaries_paie WHERE id = ?').bind(baudSalUpdateMatch[1]).first();
      }

      // --- BAUD: RUBRIQUES ---
      const baudRubMatch = path.match(/^\/api\/baud\/societes\/([^/]+)\/rubriques$/);
      if (baudRubMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM rubriques_paie WHERE societe_id = ? AND actif = 1 ORDER BY ordre, code').bind(baudRubMatch[1]).all();
        return json(r.results);
      }
      if (baudRubMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT OR REPLACE INTO rubriques_paie (id, societe_id, code, libelle, type, zone, navette_aliases, valeur_defaut, ordre) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, baudRubMatch[1], b.code, b.libelle, b.type || 'rubrique', b.zone || '0', b.navette_aliases || null, b.valeur_defaut || null, b.ordre || 0).run();
        return json({ id, ...b });
      }

      // --- BAUD: DOSSIERS PAIE ---
      const baudDossiersListMatch = path.match(/^\/api\/baud\/societes\/([^/]+)\/dossiers$/);
      if (baudDossiersListMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE societe_id = ? ORDER BY annee DESC, mois DESC').bind(baudDossiersListMatch[1]).all();
        return json(r.results);
      }
      if (baudDossiersListMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO dossiers_paie (id, societe_id, mois, annee) VALUES (?, ?, ?, ?)').bind(id, baudDossiersListMatch[1], b.mois, b.annee).run();
        return json({ id, mois: b.mois, annee: b.annee, statut: 'brouillon' });
      }
      const baudDossierGetMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)$/);
      if (baudDossierGetMatch && method === 'GET') {
        const d = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE id = ?').bind(baudDossierGetMatch[1]).first();
        return d ? json(d) : json({ error: 'Non trouve' }, 404);
      }
      if (baudDossierGetMatch && method === 'DELETE') {
        const did = baudDossierGetMatch[1];
        await env.DB.prepare('DELETE FROM imports_ga WHERE dossier_id = ?').bind(did).run();
        await env.DB.prepare('DELETE FROM lignes_extraites WHERE dossier_id = ?').bind(did).run();
        await env.DB.prepare('DELETE FROM dossiers_paie WHERE id = ?').bind(did).run();
        return json({ ok: true });
      }
      if (baudDossierGetMatch && method === 'PATCH') {
        const b = await request.json() as any;
        const nom = String(b.nom || '').trim();
        if (!nom) return json({ error: 'Nom vide' }, 400);
        const r = await env.DB.prepare('UPDATE dossiers_paie SET nom = ? WHERE id = ?').bind(nom, baudDossierGetMatch[1]).run();
        if (!r.meta.changes) return json({ error: 'Non trouve' }, 404);
        return json({ ok: true, nom });
      }

      // --- BAUD: UPLOAD FICHE NAVETTE (auto-extract) ---
      const baudUploadMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/upload$/);
      if (baudUploadMatch && method === 'POST') {
        const did = baudUploadMatch[1];
        try {
          const dossier = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE id = ?').bind(did).first() as any;
          if (!dossier) return json({ error: 'Dossier non trouve' }, 404);
          const b = await request.json() as any;
          const { filename, lignes } = b;
          if (!filename || !Array.isArray(lignes)) return json({ error: 'filename et lignes requis' }, 400);

          // Store raw data
          await env.DB.prepare("UPDATE dossiers_paie SET fichier_navette_nom = ?, extraction_json = ?, updated_at = datetime('now') WHERE id = ?").bind(filename, JSON.stringify({ lignes }), did).run();

          // Auto-extract
          await env.DB.prepare('DELETE FROM lignes_extraites WHERE dossier_id = ?').bind(did).run();
          const correctionsR = await env.DB.prepare('SELECT * FROM corrections WHERE societe_id = ? ORDER BY hit_count DESC').bind(dossier.societe_id).all();
          const corrList = correctionsR.results as any[];

          // Pass 1: extract matricules + noms from all rows, apply corrections
          const seenMatricules = new Map<string, string>(); // matricule -> nom_prenom
          const seenRubriques = new Set<string>();
          const corrHits: string[] = [];
          const preprocessed: any[] = [];
          for (const raw of lignes) {
            try {
              const cells = Array.isArray(raw?.champs) ? raw.champs : [];
              let matricule = '';
              let nomPrenom = '';
              for (const cell of cells) {
                const trimmed = String(cell ?? '').trim();
                if (/^\d{2,6}$/.test(trimmed) && !matricule) { matricule = trimmed; continue; }
                if (trimmed.length > 3 && /[a-zA-Z]/.test(trimmed) && !nomPrenom && !matricule) { nomPrenom = trimmed; }
              }

              let rubrique_code: string | null = null;
              let zone: string | null = null;
              let valeur: number | null = null;
              const rowKey = cells.join('|');
              for (const corr of corrList) {
                try {
                  if (corr.source_pattern && rowKey.includes(corr.source_pattern)) {
                    if (corr.field === 'rubrique_code') { rubrique_code = corr.new_value; corrHits.push(corr.id); }
                    if (corr.field === 'zone') { zone = corr.new_value; corrHits.push(corr.id); }
                    if (corr.field === 'valeur') { const v = parseFloat(corr.new_value); if (!isNaN(v)) { valeur = v; corrHits.push(corr.id); } }
                  }
                  if (corr.field === 'matricule' && corr.old_value && matricule === corr.old_value) {
                    matricule = corr.new_value; corrHits.push(corr.id);
                  }
                } catch { /* skip bad correction */ }
              }
              if (matricule && !seenMatricules.has(matricule)) seenMatricules.set(matricule, nomPrenom);
              if (rubrique_code) seenRubriques.add(rubrique_code);
              preprocessed.push({ cells, matricule, nomPrenom, rubrique_code, zone, valeur, raw });
            } catch { /* skip bad row */ }
          }

          // Auto-create missing salaries
          const existingSalR = await env.DB.prepare('SELECT matricule FROM salaries_paie WHERE societe_id = ?').bind(dossier.societe_id).all();
          const existingMatricules = new Set((existingSalR.results as any[]).map(s => s.matricule));
          const newSalaryBatch: D1PreparedStatement[] = [];
          for (const [mat, nom] of seenMatricules) {
            if (!existingMatricules.has(mat)) {
              newSalaryBatch.push(env.DB.prepare('INSERT OR IGNORE INTO salaries_paie (id, societe_id, matricule, nom) VALUES (?, ?, ?, ?)').bind(genId(), dossier.societe_id, mat, nom || ''));
              existingMatricules.add(mat);
            }
          }
          if (newSalaryBatch.length) {
            for (let i = 0; i < newSalaryBatch.length; i += 50) {
              try { await env.DB.batch(newSalaryBatch.slice(i, i + 50)); } catch {}
            }
          }

          // Auto-create missing rubriques
          const existingRubR = await env.DB.prepare('SELECT code FROM rubriques_paie WHERE societe_id = ?').bind(dossier.societe_id).all();
          const existingCodes = new Set((existingRubR.results as any[]).map(r => r.code));
          const newRubBatch: D1PreparedStatement[] = [];
          for (const code of seenRubriques) {
            if (!existingCodes.has(code)) {
              newRubBatch.push(env.DB.prepare('INSERT OR IGNORE INTO rubriques_paie (id, societe_id, code, libelle, type, zone) VALUES (?, ?, ?, ?, ?, ?)').bind(genId(), dossier.societe_id, code, code, 'rubrique', '0'));
              existingCodes.add(code);
            }
          }
          if (newRubBatch.length) {
            for (let i = 0; i < newRubBatch.length; i += 50) {
              try { await env.DB.batch(newRubBatch.slice(i, i + 50)); } catch {}
            }
          }

          // Re-fetch salaries for linking
          const salariesR = await env.DB.prepare('SELECT * FROM salaries_paie WHERE societe_id = ?').bind(dossier.societe_id).all();
          const insertLigne = env.DB.prepare('INSERT INTO lignes_extraites (id, dossier_id, salary_id, matricule, nom_prenom, type_ligne, champs, rubrique_code, zone, valeur, source_feuille, source_plage, confiance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          const batch: D1PreparedStatement[] = [];

          for (const p of preprocessed) {
            const salaryMatch = p.matricule ? (salariesR.results as any[]).find(s => s.matricule === p.matricule) : null;
            batch.push(insertLigne.bind(genId(), did, salaryMatch?.id || null, p.matricule || null, p.nomPrenom || null, 'variable', JSON.stringify(p.cells), p.rubrique_code, p.zone, p.valeur, p.raw.source_feuille || null, p.raw.source_ligne ? String(p.raw.source_ligne) : null, null));
          }

          // Batch insert (chunks of 50)
          for (let i = 0; i < batch.length; i += 50) {
            try { await env.DB.batch(batch.slice(i, i + 50)); } catch { /* skip bad chunk */ }
          }

          // Update correction hit counts
          const uniqueHits = [...new Set(corrHits)];
          for (const cid of uniqueHits) {
            try { await env.DB.prepare('UPDATE corrections SET hit_count = hit_count + 1 WHERE id = ?').bind(cid).run(); } catch {}
          }

          await env.DB.prepare("UPDATE dossiers_paie SET statut = 'controle', extraction_confiance = 1, updated_at = datetime('now') WHERE id = ?").bind(did).run();
          return json({ ok: true, fichier_nom: filename, lignes_count: batch.length, corrections_applied: uniqueHits.length });
        } catch (e: any) {
          return json({ error: 'Upload echoue: ' + (e.message || e) }, 500);
        }
      }

      // --- BAUD: EXTRACT — stores raw uploaded rows as lignes ---
      const baudExtractMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/extract$/);
      if (baudExtractMatch && method === 'POST') {
        const did = baudExtractMatch[1];
        try {
          const dossier = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE id = ?').bind(did).first() as any;
          if (!dossier) return json({ error: 'Dossier non trouve' }, 404);
          const extractionJson = dossier.extraction_json ? JSON.parse(dossier.extraction_json) : null;
          if (!extractionJson?.lignes) return json({ error: 'Upload d\'abord' }, 400);

          await env.DB.prepare('DELETE FROM lignes_extraites WHERE dossier_id = ?').bind(did).run();
          const rawLignes = extractionJson.lignes as any[];
          const salariesR = await env.DB.prepare('SELECT * FROM salaries_paie WHERE societe_id = ?').bind(dossier.societe_id).all();
          const correctionsR = await env.DB.prepare('SELECT * FROM corrections WHERE societe_id = ? ORDER BY hit_count DESC').bind(dossier.societe_id).all();
          const corrList = correctionsR.results as any[];
          const insertLigne = env.DB.prepare('INSERT INTO lignes_extraites (id, dossier_id, salary_id, matricule, nom_prenom, type_ligne, champs, rubrique_code, zone, valeur, source_feuille, source_plage, confiance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          const batch: D1PreparedStatement[] = [];
          const corrHits: string[] = [];

          for (const raw of rawLignes) {
            try {
              const cells = Array.isArray(raw?.champs) ? raw.champs : [];
              let matricule = '';
              let nomPrenom = '';
              for (const cell of cells) {
                const trimmed = String(cell ?? '').trim();
                if (/^\d{2,6}$/.test(trimmed) && !matricule) { matricule = trimmed; continue; }
                if (trimmed.length > 3 && /[a-zA-Z]/.test(trimmed) && !nomPrenom && !matricule) { nomPrenom = trimmed; }
              }

              let rubrique_code: string | null = null;
              let zone: string | null = null;
              let valeur: number | null = null;
              const rowKey = cells.join('|');
              for (const corr of corrList) {
                try {
                  if (corr.source_pattern && rowKey.includes(corr.source_pattern)) {
                    if (corr.field === 'rubrique_code') { rubrique_code = corr.new_value; corrHits.push(corr.id); }
                    if (corr.field === 'zone') { zone = corr.new_value; corrHits.push(corr.id); }
                    if (corr.field === 'valeur') { const v = parseFloat(corr.new_value); if (!isNaN(v)) { valeur = v; corrHits.push(corr.id); } }
                  }
                  if (corr.field === 'matricule' && corr.old_value && matricule === corr.old_value) {
                    matricule = corr.new_value; corrHits.push(corr.id);
                  }
                } catch {}
              }

              const salaryMatch = matricule ? (salariesR.results as any[]).find(s => s.matricule === matricule) : null;
              batch.push(insertLigne.bind(genId(), did, salaryMatch?.id || null, matricule || null, nomPrenom || null, 'variable', JSON.stringify(cells), rubrique_code, zone, valeur, raw.source_feuille || null, raw.source_ligne ? String(raw.source_ligne) : null, null));
            } catch {}
          }

          for (let i = 0; i < batch.length; i += 50) {
            try { await env.DB.batch(batch.slice(i, i + 50)); } catch {}
          }

          const uniqueHits = [...new Set(corrHits)];
          for (const cid of uniqueHits) {
            try { await env.DB.prepare('UPDATE corrections SET hit_count = hit_count + 1 WHERE id = ?').bind(cid).run(); } catch {}
          }

          await env.DB.prepare("UPDATE dossiers_paie SET statut = 'controle', extraction_confiance = 1, updated_at = datetime('now') WHERE id = ?").bind(did).run();
          return json({ ok: true, lignes_count: batch.length, corrections_applied: uniqueHits.length });
        } catch (e: any) {
          return json({ error: 'Extract echoue: ' + (e.message || e) }, 500);
        }
      }

      // --- BAUD: PARSED DATA (store employees + pointage from intelligent parser) ---
      const baudParsedMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/parsed$/);
      if (baudParsedMatch && method === 'POST') {
        const did = baudParsedMatch[1];
        try {
          const b = await request.json() as any;
          await env.DB.prepare("UPDATE dossiers_paie SET extraction_json = ?, updated_at = datetime('now') WHERE id = ?").bind(JSON.stringify(b), did).run();
          return json({ ok: true });
        } catch (e: any) {
          return json({ error: 'Erreur: ' + (e.message || e) }, 500);
        }
      }

      // --- BAUD: AI VERIFICATION ---
      const baudAiMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/verify-ai$/);
      if (baudAiMatch && method === 'POST') {
        const did = baudAiMatch[1];
        try {
          const dossier = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE id = ?').bind(did).first() as any;
          if (!dossier) return json({ error: 'Dossier non trouve' }, 404);

          const b = await request.json() as any;
          const { employees, pointage, salaryResults } = b;

          // Build summary for AI
          const empSummary = employees.map((emp: any) => {
            const r = salaryResults?.[emp.matricule];
            return `${emp.matricule} ${emp.nom} ${emp.prenom} | SF:${emp.situation_fam} NE:${emp.nombre_enfants} | Brut:${emp.salaire_brut} NouvBrut:${emp.nouveau_salaire_brut} | ${emp.type_contrat} ${emp.fonction} | CNSS:${r?.cnss_salariale||0} IRPP:${r?.irpp||0} Net:${r?.net_a_payer||0}`;
          }).join('\n');

          const ptgSummary = pointage?.map((p: any) => `${p.matricule} ${p.nom}: Abs=${p.absences} Av=${p.avances} CP=${p.conges_payes} HS=${p.heures_supplementaires}`).join('\n') || 'Aucun pointage';

          const prompt = `Tu es un expert comptable specialise en paie tunisienne. Verifie cette liste de salaries pour le mois ${dossier.mois}/${dossier.annee}.

SALARIES (${employees.length}):
${empSummary}

POINTAGE:
${ptgSummary}

VERIFICATIONS REQUISES:
1. Tous les salaries sont-ils calcules? (Y a-t-il des manquants?)
2. Les calculs CNSS (9.68%), IRPP (bareme 8 tranches), CSS (0.5%) sont-ils corrects?
3. Y a-t-il des salaries avec Brut different du mois precedent (nouveau_salaire_brut vs salaire_brut)?
4. Les situations familiales et nombre d'enfants semblent-ils coherents?
5. Y a-t-il des anomalies (salaire tres bas/eleve, absences excessives, etc.)?

${FISCAL_NOTES}

Reponds en JSON:
{
  "ok": boolean,
  "verdict": "OK" | "ATTENTION" | "ERREUR",
  "checks": [
    { "name": "string", "status": "ok" | "warning" | "error", "detail": "string" }
  ],
  "missing": ["matricule des salaries non calcules"],
  "changes": ["modifications detectees par rapport au mois precedent"],
  "anomalies": ["anomalies detectees"]
}`;

          const aiResponse = await runAI(env, {
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 1024,
          });

          const responseText = (aiResponse as any)?.response || '';
          let result;
          try {
            const jsonMatch = responseText.match(/\{[\s\S]*\}/);
            result = jsonMatch ? JSON.parse(jsonMatch[0]) : { ok: false, verdict: 'ERREUR', checks: [], error: 'Reponse IA non parseable' };
          } catch {
            result = { ok: false, verdict: 'ERREUR', checks: [], error: 'Erreur parsing IA', raw: responseText };
          }

          return json(result);
        } catch (e: any) {
          return json({ error: 'Verification IA echouee: ' + (e.message || e) }, 500);
        }
      }

      // --- BAUD: LIGNES ---
      const baudLignesMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/lignes$/);
      if (baudLignesMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM lignes_extraites WHERE dossier_id = ? ORDER BY created_at').bind(baudLignesMatch[1]).all();
        return json(r.results);
      }
      const baudLigneUpdateMatch = path.match(/^\/api\/baud\/lignes\/([^/]+)$/);
      if (baudLigneUpdateMatch && method === 'PUT') {
        const ligneId = baudLigneUpdateMatch[1];
        const oldLigne = await env.DB.prepare('SELECT * FROM lignes_extraites WHERE id = ?').bind(ligneId).first() as any;
        if (!oldLigne) return json({ error: 'Ligne non trouvee' }, 404);

        const b = await request.json() as any;
        const fields: string[] = [];
        const values: unknown[] = [];
        for (const [k, v] of Object.entries(b)) {
          if (['statut', 'matricule', 'rubrique_code', 'zone', 'valeur', 'champs'].includes(k)) {
            fields.push(`${k} = ?`);
            values.push(k === 'champs' ? JSON.stringify(v) : v);
          }
        }
        if (fields.length === 0) return json({ error: 'Aucun champ' });
        values.push(ligneId);
        await env.DB.prepare(`UPDATE lignes_extraites SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();

        // Store corrections for AI learning
        const learnFields = ['matricule', 'rubrique_code', 'zone', 'valeur'];
        const dossier = await env.DB.prepare('SELECT societe_id FROM dossiers_paie WHERE id = ?').bind(oldLigne.dossier_id).first() as any;
        if (dossier) {
          for (const f of learnFields) {
            if (b[f] !== undefined && b[f] !== oldLigne[f] && b[f] !== '' && b[f] !== null) {
              const oldVal = String(oldLigne[f] || '');
              const newVal = String(b[f]);
              const cells = JSON.parse(oldLigne.champs || '[]');
              const sourcePattern = cells.length > 2 ? cells.slice(0, 3).join('|') : null;
              await env.DB.prepare('INSERT INTO corrections (id, societe_id, field, old_value, new_value, source_pattern) VALUES (?, ?, ?, ?, ?, ?)').bind(genId(), dossier.societe_id, f, oldVal, newVal, sourcePattern).run();
            }
          }
        }

        return await env.DB.prepare('SELECT * FROM lignes_extraites WHERE id = ?').bind(ligneId).first();
      }

      // --- BAUD: VALIDER ---
      const baudValiderMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/valider$/);
      if (baudValiderMatch && method === 'POST') {
        await env.DB.prepare("UPDATE dossiers_paie SET statut = 'valide', updated_at = datetime('now') WHERE id = ?").bind(baudValiderMatch[1]).run();
        return json({ ok: true });
      }

      // --- BAUD: CORRECTIONS (AI learning) ---
      const baudCorrMatch = path.match(/^\/api\/baud\/societes\/([^/]+)\/corrections$/);
      if (baudCorrMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM corrections WHERE societe_id = ? ORDER BY hit_count DESC').bind(baudCorrMatch[1]).all();
        return json(r.results);
      }
      const baudCorrDelMatch = path.match(/^\/api\/baud\/corrections\/([^/]+)$/);
      if (baudCorrDelMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM corrections WHERE id = ?').bind(baudCorrDelMatch[1]).run();
        return json({ ok: true });
      }

      // --- BAUD: EXPORT GA (generate XLSX as base64) ---
      const baudExportMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/export$/);
      if (baudExportMatch && method === 'POST') {
        const did = baudExportMatch[1];
        const dossier = await env.DB.prepare('SELECT * FROM dossiers_paie WHERE id = ?').bind(did).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouve' }, 404);

        const lignesR = await env.DB.prepare('SELECT * FROM lignes_extraites WHERE dossier_id = ? AND statut != ? ORDER BY matricule, rubrique_code').bind(did, 'ignore').all();
        if (!lignesR.results.length) return json({ error: 'Aucune ligne valide' }, 400);

        const salariesR = await env.DB.prepare('SELECT * FROM salaries_paie WHERE societe_id = ?').bind(dossier.societe_id).all();
        const rubriquesR = await env.DB.prepare('SELECT * FROM rubriques_paie WHERE societe_id = ? AND actif = 1').bind(dossier.societe_id).all();
        const rubMap: Record<string, any> = {};
        for (const r of rubriquesR.results) rubMap[r.code as string] = r;

        // Build Import Salariés rows
        const salRows: any[][] = [['Matricule', 'Nom', 'Prénom', 'Civilité', 'Date de naissance', 'Date d\'embauche', 'Poste', 'Type de contrat']];
        const seen = new Set<string>();
        for (const l of lignesR.results) {
          const mat = l.matricule as string;
          if (!mat || seen.has(mat)) continue;
          seen.add(mat);
          const sal = (salariesR.results as any[]).find(s => s.matricule === mat);
          salRows.push([
            mat, sal?.nom || '', sal?.prenom || '', sal?.civilite || '',
            sal?.date_naissance || '', sal?.date_embauche || '', sal?.poste || '', sal?.type_contrat || ''
          ]);
        }

        // Build Import Variables rows
        const varRows: any[][] = [['Matricule', 'Rubrique ou Constante', 'Zone', 'Valeur']];
        for (const l of lignesR.results) {
          const rub = rubMap[l.rubrique_code as string];
          const zone = l.zone || rub?.zone || '0';
          varRows.push([l.matricule || '', l.rubrique_code || '', String(zone), l.valeur != null ? String(l.valeur) : '']);
        }

        // Generate XLSX as base64 using dynamic import
        let salB64 = '', varB64 = '';
        try {
          const XLSXMod = await import('xlsx');
          const XLSX = XLSXMod.default || XLSXMod;

          const salWb = XLSX.utils.book_new();
          const salWs = XLSX.utils.aoa_to_sheet(salRows);
          XLSX.utils.book_append_sheet(salWb, salWs, 'Salariés');
          salB64 = XLSX.write(salWb, { type: 'base64', bookType: 'xlsx' });

          const varWb = XLSX.utils.book_new();
          const varWs = XLSX.utils.aoa_to_sheet(varRows);
          XLSX.utils.book_append_sheet(varWb, varWs, 'Variables');
          varB64 = XLSX.write(varWb, { type: 'base64', bookType: 'xlsx' });
        } catch {
          return json({ error: 'xlsx non disponible' }, 500);
        }

        const moisStr = String(dossier.mois).padStart(2, '0');
        const annStr = String(dossier.annee).slice(-2);
        const salName = `ImportSalariés_${moisStr}-${annStr}.xlsx`;
        const varName = `ImportVariables_${moisStr}-${annStr}.xlsx`;

        // Store exports
        const salId = genId(), varId = genId();
        await env.DB.prepare('INSERT INTO imports_ga (id, dossier_id, type_import, fichier_nom, fichier_base64, nb_lignes) VALUES (?, ?, ?, ?, ?, ?)').bind(salId, did, 'salaries', salName, salB64, salRows.length - 1).run();
        await env.DB.prepare('INSERT INTO imports_ga (id, dossier_id, type_import, fichier_nom, fichier_base64, nb_lignes) VALUES (?, ?, ?, ?, ?, ?)').bind(varId, did, 'variables', varName, varB64, varRows.length - 1).run();

        return json({ ok: true, exports: [
          { id: salId, type: 'salaries', fichier_nom: salName, nb_lignes: salRows.length - 1 },
          { id: varId, type: 'variables', fichier_nom: varName, nb_lignes: varRows.length - 1 },
        ]});
      }

      // --- BAUD: LIST EXPORTS ---
      const baudExportsListMatch = path.match(/^\/api\/baud\/dossiers\/([^/]+)\/exports$/);
      if (baudExportsListMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT id, type_import, fichier_nom, nb_lignes, statut, created_at FROM imports_ga WHERE dossier_id = ? ORDER BY created_at').bind(baudExportsListMatch[1]).all();
        return json(r.results);
      }

      // --- BAUD: DOWNLOAD EXPORT ---
      const baudDownloadMatch = path.match(/^\/api\/baud\/exports\/([^/]+)\/download$/);
      if (baudDownloadMatch && method === 'GET') {
        const exp = await env.DB.prepare('SELECT * FROM imports_ga WHERE id = ?').bind(baudDownloadMatch[1]).first() as any;
        if (!exp) return json({ error: 'Export non trouve' }, 404);
        const b64 = exp.fichier_base64 as string;
        const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        return new Response(bin, {
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="${exp.fichier_nom}"`,
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      // ============================================================
      // SCANFLASH — SCANNED INVOICE JOURNALS
      // ============================================================

      // --- SCANFLASH: SOCIETES ---
      if (path === '/api/scan/societes' && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM societes_scan ORDER BY raison_sociale').all();
        return json(r.results);
      }
      if (path === '/api/scan/societes' && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO societes_scan (id, raison_sociale, matricule_fiscal) VALUES (?, ?, ?)').bind(id, b.raison_sociale, b.matricule_fiscal || null).run();
        return json({ id, ...b });
      }
      const delScanSocMatch = path.match(/^\/api\/scan\/societes\/([^/]+)$/);
      if (delScanSocMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM societes_scan WHERE id = ?').bind(delScanSocMatch[1]).run();
        return json({ ok: true });
      }

      // --- SCANFLASH: DOSSIERS ---
      const scanDossiersListMatch = path.match(/^\/api\/scan\/societes\/([^/]+)\/dossiers$/);
      if (scanDossiersListMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM dossiers_scan WHERE societe_id = ? ORDER BY created_at DESC').bind(scanDossiersListMatch[1]).all();
        return json(r.results);
      }
      if (scanDossiersListMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO dossiers_scan (id, societe_id, nom, mois, annee) VALUES (?, ?, ?, ?, ?)').bind(id, scanDossiersListMatch[1], b.nom || `SCAN ${b.mois}/${b.annee}`, b.mois, b.annee).run();
        return json({ id, nom: b.nom || `SCAN ${b.mois}/${b.annee}`, mois: b.mois, annee: b.annee, statut: 'brouillon' });
      }
      const scanDossierGetMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)$/);
      if (scanDossierGetMatch && method === 'GET') {
        const d = await env.DB.prepare('SELECT * FROM dossiers_scan WHERE id = ?').bind(scanDossierGetMatch[1]).first();
        return d ? json(d) : json({ error: 'Non trouve' }, 404);
      }
      if (scanDossierGetMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM factures_scan WHERE dossier_id = ?').bind(scanDossierGetMatch[1]).run();
        await env.DB.prepare('DELETE FROM ecritures_scan WHERE dossier_id = ?').bind(scanDossierGetMatch[1]).run();
        await env.DB.prepare('DELETE FROM dossiers_scan WHERE id = ?').bind(scanDossierGetMatch[1]).run();
        return json({ ok: true });
      }
      if (scanDossierGetMatch && method === 'PATCH') {
        const b = await request.json() as any;
        const nom = String(b.nom || '').trim();
        if (!nom) return json({ error: 'Nom vide' }, 400);
        const r = await env.DB.prepare('UPDATE dossiers_scan SET nom = ? WHERE id = ?').bind(nom, scanDossierGetMatch[1]).run();
        if (!r.meta.changes) return json({ error: 'Non trouve' }, 404);
        return json({ ok: true, nom });
      }

      // --- SCANFLASH: FACTURES ---
      const scanFacturesMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/factures$/);
      if (scanFacturesMatch && method === 'GET') {
        const r = await env.DB.prepare('SELECT * FROM factures_scan WHERE dossier_id = ? ORDER BY date_facture, numero').bind(scanFacturesMatch[1]).all();
        return json(r.results);
      }
      if (scanFacturesMatch && method === 'POST') {
        const b = await request.json() as any;
        // Upsert: si numero deja f dossier, update amounts (evite duplicates)
        const existing = await env.DB.prepare('SELECT id FROM factures_scan WHERE dossier_id = ? AND numero = ?').bind(scanFacturesMatch[1], b.numero).first();
        if (existing) {
          await env.DB.prepare('UPDATE factures_scan SET date_facture = ?, client = ?, code_client = ?, compte_client = ?, is_avoir = ?, total_ht_0 = ?, total_ht_19 = ?, tva_19 = ?, fodec = ?, timbre = ?, total_ttc = ? WHERE id = ?').bind(b.date_facture, b.client, b.code_client || null, b.compte_client, b.is_avoir ? 1 : 0, b.total_ht_0 || 0, b.total_ht_19 || 0, b.tva_19 || 0, b.fodec || 0, b.timbre || 0, b.total_ttc || 0, existing.id).run();
          // pdf_path renseigne seulement si fourni : ne pas ecraser un lien deja pose
          if (b.pdf_path) await env.DB.prepare('UPDATE factures_scan SET pdf_path = ? WHERE id = ?').bind(String(b.pdf_path), existing.id).run();
          return json({ id: existing.id, updated: true, ...b });
        }
        const id = genId();
        await env.DB.prepare('INSERT INTO factures_scan (id, dossier_id, numero, date_facture, client, code_client, compte_client, is_avoir, total_ht_0, total_ht_19, tva_19, fodec, timbre, total_ttc, pdf_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, scanFacturesMatch[1], b.numero, b.date_facture, b.client, b.code_client || null, b.compte_client, b.is_avoir ? 1 : 0, b.total_ht_0 || 0, b.total_ht_19 || 0, b.tva_19 || 0, b.fodec || 0, b.timbre || 0, b.total_ttc || 0, b.pdf_path ? String(b.pdf_path) : null).run();
        return json({ id, ...b });
      }
      if (scanFacturesMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM factures_scan WHERE dossier_id = ?').bind(scanFacturesMatch[1]).run();
        return json({ ok: true });
      }

      // --- SCANFLASH: LIER DES PDF AUX FACTURES ---
      // Body: { paths: ["Z:\\...\\VTE 68-10-26 FAC2610-00002472.pdf", ...] } ou { paths: "une\\par\\ligne" }
      // Le numero (FAC/AVR) est lu dans le nom du fichier et matche sur factures_scan.numero.
      const scanLinkPdfsMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/link-pdfs$/);
      if (scanLinkPdfsMatch && method === 'POST') {
        const b = await request.json() as any;
        const lines: string[] = Array.isArray(b.paths) ? b.paths : String(b.paths || '').split(/\r?\n/);
        const dossierId = scanLinkPdfsMatch[1];
        let linked = 0;
        const details: { numero: string; pdf_path: string }[] = [];
        const missing: string[] = [];
        const unparsed: string[] = [];
        for (const raw of lines) {
          const p = String(raw || '').trim().replace(/^["']|["']$/g, '');
          if (!p) continue;
          const m = p.match(/(FAC|AVR)\s*\d{4}-\d+/i);
          if (!m) { unparsed.push(p); continue; }
          const numero = m[0].replace(/\s+/g, '').toUpperCase();
          const r = await env.DB.prepare('UPDATE factures_scan SET pdf_path = ? WHERE dossier_id = ? AND numero = ?').bind(p, dossierId, numero).run();
          if (r.meta.changes) { linked++; details.push({ numero, pdf_path: p }); } else missing.push(numero);
        }
        return json({ linked, details, missing, unparsed });
      }

      // --- SCANFLASH: ECRITURES ---
      const scanEcrituresMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/ecritures$/);
      if (scanEcrituresMatch && method === 'GET') {
        const journal = new URL(url).searchParams.get('journal');
        let sql = 'SELECT * FROM ecritures_scan WHERE dossier_id = ?';
        const params: any[] = [scanEcrituresMatch[1]];
        if (journal) { sql += ' AND journal_code = ?'; params.push(journal); }
        sql += ' ORDER BY page, date_operation, numero_doc, compte';
        const r = await env.DB.prepare(sql).bind(...params).all();
        return json(r.results);
      }
      if (scanEcrituresMatch && method === 'POST') {
        const b = await request.json() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant, page) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, scanEcrituresMatch[1], b.numero_doc, b.date_operation, b.journal_code || 'VT', b.compte, b.libelle || null, b.sens, b.montant, b.page || null).run();
        return json({ id, ...b });
      }
      if (scanEcrituresMatch && method === 'DELETE') {
        const journal = new URL(url).searchParams.get('journal');
        let sql = 'DELETE FROM ecritures_scan WHERE dossier_id = ?';
        const params: any[] = [scanEcrituresMatch[1]];
        if (journal) { sql += ' AND journal_code = ?'; params.push(journal); }
        await env.DB.prepare(sql).bind(...params).run();
        return json({ ok: true });
      }
      const delScanEcrMatch = path.match(/^\/api\/scan\/ecritures\/([^/]+)$/);
      if (delScanEcrMatch && method === 'DELETE') {
        await env.DB.prepare('DELETE FROM ecritures_scan WHERE id = ?').bind(delScanEcrMatch[1]).run();
        return json({ ok: true });
      }

      // --- SCANFLASH: GENERATE VT from factures ---
      const scanGenerateMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/generate$/);
      if (scanGenerateMatch && method === 'POST') {
        const did = scanGenerateMatch[1];
        const dossier = await env.DB.prepare('SELECT * FROM dossiers_scan WHERE id = ?').bind(did).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouve' }, 404);

        // Clear existing ecritures for this dossier
        await env.DB.prepare('DELETE FROM ecritures_scan WHERE dossier_id = ?').bind(did).run();

        const factures = await env.DB.prepare('SELECT * FROM factures_scan WHERE dossier_id = ? ORDER BY date_facture, numero').bind(did).all();
        const batch: D1PreparedStatement[] = [];
        let ecount = 0;

        for (const f of factures.results as any[]) {
          const date = f.date_facture;
          const facNum = f.numero || '';
          const clientName = f.client || '';
          const compteClient = f.compte_client || '411000';
          const ht0 = f.total_ht_0 || 0;
          const ht19 = f.total_ht_19 || 0;
          const tva = f.tva_19 || 0;
          const fodec = f.fodec || 0;
          const timbre = f.timbre || 0;
          const isAvoir = !!f.is_avoir;
          const prefix = isAvoir ? 'AVR' : 'FAC';
          const lib = `${prefix} ${facNum}/${clientName}`;
          const ttc = ht0 + ht19 + tva + fodec + timbre;

          if (isAvoir) {
            // AVR: Client CREDIT, Sales/TVa/FODEC DEBIT (inverse of FAC)
            if (ttc > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', compteClient, lib, 'C', Math.round(ttc * 1000) / 1000));
              ecount++;
            }
            if (ht19 > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '707000', lib, 'D', Math.round(ht19 * 1000) / 1000));
              ecount++;
            }
            if (ht0 > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '707003', lib, 'D', Math.round(ht0 * 1000) / 1000));
              ecount++;
            }
            if (tva > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '436719', lib, 'D', Math.round(tva * 1000) / 1000));
              ecount++;
            }
            if (fodec > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '436780', lib, 'D', Math.round(fodec * 1000) / 1000));
              ecount++;
            }
          } else {
            // FAC: Client DEBIT, Sales/TVa/FODEC/Timbre CREDIT
            if (ttc > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', compteClient, lib, 'D', Math.round(ttc * 1000) / 1000));
              ecount++;
            }
            if (ht19 > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '707000', lib, 'C', Math.round(ht19 * 1000) / 1000));
              ecount++;
            }
            if (ht0 > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '707003', lib, 'C', Math.round(ht0 * 1000) / 1000));
              ecount++;
            }
            if (tva > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '436719', lib, 'C', Math.round(tva * 1000) / 1000));
              ecount++;
            }
            if (fodec > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '436780', lib, 'C', Math.round(fodec * 1000) / 1000));
              ecount++;
            }
            if (timbre > 0) {
              batch.push(env.DB.prepare('INSERT INTO ecritures_scan (id, dossier_id, numero_doc, date_operation, journal_code, compte, libelle, sens, montant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), did, facNum, date, 'VT', '437600', lib, 'C', Math.round(timbre * 1000) / 1000));
              ecount++;
            }
          }
        }

        // Batch insert
        for (let i = 0; i < batch.length; i += 50) {
          await env.DB.batch(batch.slice(i, i + 50));
        }

        // Update dossier count
        await env.DB.prepare('UPDATE dossiers_scan SET nb_pieces = ?, nb_ecritures = ?, statut = ? WHERE id = ?').bind((factures.results as any[]).length, ecount, 'traite', did).run();

        return json({ ok: true, factures: (factures.results as any[]).length, ecritures: ecount });
      }

      // --- SCANFLASH: EXPORT CSV ---
      const scanExportMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/export$/);
      if (scanExportMatch && method === 'GET') {
        const did = scanExportMatch[1];
        const journal = new URL(url).searchParams.get('journal');
        let sql = 'SELECT * FROM ecritures_scan WHERE dossier_id = ?';
        const params: any[] = [did];
        if (journal) { sql += ' AND journal_code = ?'; params.push(journal); }
        sql += ' ORDER BY page, date_operation, numero_doc, compte';
        const r = await env.DB.prepare(sql).bind(...params).all();
        const lines: string[] = [];
        for (const e of r.results as any[]) {
          const date = e.date_operation; // YYYY-MM-DD
          const [y, m, d] = date.split('-');
          const dateFormatted = `${d}/${m}/${y}`;
          const montant = Math.round((e.montant || 0) * 1000) / 1000;
          const debit = e.sens === 'D' ? montant.toFixed(3) : '0.000';
          const credit = e.sens === 'C' ? montant.toFixed(3) : '0.000';
          lines.push(`${e.numero_doc || ''}\t${dateFormatted}\t${e.journal_code || 'VT'}\t${e.libelle || ''}\t${e.compte}\t\t${debit}\t${credit}`);
        }
        return new Response(lines.join('\n'), {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="scan_export_${did}.csv"`,
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      // --- SCANFLASH: EXPORT XLSX (Axeane template) ---
      const scanExportXlsxMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/export-xlsx$/);
      if (scanExportXlsxMatch && method === 'GET') {
        const did = scanExportXlsxMatch[1];
        const r = await env.DB.prepare('SELECT * FROM ecritures_scan WHERE dossier_id = ? ORDER BY page, date_operation, numero_doc, compte').bind(did).all();

        const XLSXMod = await import('xlsx');
        const XLSX = XLSXMod.default || XLSXMod;

        const header = ['N° pièce comptable', 'Date pièce comptable', 'Journal', 'Libellé', 'N° compte', 'Libellé trésorerie', 'Débit', 'Crédit'];
        const rows: any[][] = [header];

        for (const e of r.results as any[]) {
          const date = e.date_operation;
          const [y, m, d] = date.split('-');
          const dateFormatted = `${d}/${m}/${y}`;
          const montant = Math.round((e.montant || 0) * 1000) / 1000;
          const debit = e.sens === 'D' ? montant : 0;
          const credit = e.sens === 'C' ? montant : 0;
          rows.push([e.numero_doc || '', dateFormatted, e.journal_code || 'VT', e.libelle || '', e.compte, '', debit, credit]);
        }

        const ws = XLSX.utils.aoa_to_sheet(rows);

        // Style headers: Arial Bold, centered
        const headerStyle = { font: { name: 'Arial', bold: true }, alignment: { horizontal: 'center' } };
        if (!ws['!cols']) ws['!cols'] = [];
        ws['!cols'] = [
          { wch: 30 }, // N° pièce
          { wch: 27 }, // Date
          { wch: 10 }, // Journal
          { wch: 40 }, // Libellé
          { wch: 12 }, // N° compte
          { wch: 28 }, // Libellé trésorerie
          { wch: 15 }, // Débit
          { wch: 15 }, // Crédit
        ];

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Ecritures');
        const b64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });

        return new Response(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), {
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="scan_ecritures_${did}.xlsx"`,
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      // --- SCANFLASH: AUTO-CLEANUP after export ---
      const scanCleanupMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/cleanup$/);
      if (scanCleanupMatch && method === 'POST') {
        const did = scanCleanupMatch[1];
        await env.DB.prepare('DELETE FROM ecritures_scan WHERE dossier_id = ?').bind(did).run();
        await env.DB.prepare('DELETE FROM factures_scan WHERE dossier_id = ?').bind(did).run();
        return json({ ok: true });
      }

      // --- SCANFLASH: VERIFY TVA 19% ---
      const scanVerifyMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/verify-ai$/);
      if (scanVerifyMatch && method === 'POST') {
        const did = scanVerifyMatch[1];
        const factures = await env.DB.prepare('SELECT * FROM factures_scan WHERE dossier_id = ? ORDER BY date_facture, numero').bind(did).all();
        if (!factures.results.length) return json({ error: 'Aucune facture' }, 400);

        const checks: any[] = [];
        let errors = 0;
        let totalHT = 0, totalTVA = 0, totalFODEC = 0, totalTimbre = 0, totalTTC = 0;

        for (const f of factures.results as any[]) {
          const ht19 = f.total_ht_19 || 0;
          const tvaExpected = Math.round(ht19 * 19) / 100;
          const tvaActual = f.tva_19 || 0;
          const tvaDiff = Math.abs(tvaActual - tvaExpected);
          const fodecExpected = Math.round(ht19 * 1) / 100;
          const fodecActual = f.fodec || 0;
          const fodecDiff = Math.abs(fodecActual - fodecExpected);
          const ttcComputed = (f.total_ht_0 || 0) + ht19 + tvaActual + fodecActual + (f.timbre || 0);
          const ttcDiff = Math.abs(f.total_ttc || 0) - ttcComputed;

          totalHT += (f.total_ht_0 || 0) + ht19;
          totalTVA += tvaActual;
          totalFODEC += fodecActual;
          totalTimbre += f.timbre || 0;
          totalTTC += f.total_ttc || 0;

          const pieceChecks: any[] = [];
          if (tvaDiff > 0.01) {
            pieceChecks.push({ name: 'TVA', status: 'error', detail: `TVA ${tvaActual} ≠ HT×19% = ${tvaExpected} (ecart ${tvaDiff.toFixed(3)})`, expected: tvaExpected, actual: tvaActual });
            errors++;
          } else {
            pieceChecks.push({ name: 'TVA', status: 'ok', detail: `TVA ${tvaActual} = HT×19% = ${tvaExpected}` });
          }
          if (fodecDiff > 0.01) {
            pieceChecks.push({ name: 'FODEC', status: 'error', detail: `FODEC ${fodecActual} ≠ HT×1% = ${fodecExpected} (ecart ${fodecDiff.toFixed(3)})`, expected: fodecExpected, actual: fodecActual });
            errors++;
          } else {
            pieceChecks.push({ name: 'FODEC', status: 'ok', detail: `FODEC ${fodecActual} = HT×1% = ${fodecExpected}` });
          }
          if (Math.abs(ttcDiff) > 0.01) {
            pieceChecks.push({ name: 'TTC', status: 'error', detail: `TTC declare ${f.total_ttc} ≠ calcule ${ttcComputed} (ecart ${ttcDiff.toFixed(3)})`, expected: ttcComputed, actual: f.total_ttc });
            errors++;
          } else {
            pieceChecks.push({ name: 'TTC', status: 'ok', detail: `TTC ${f.total_ttc} = somme lignes` });
          }
          checks.push({ piece: f.numero, type: f.is_avoir ? 'AVR' : 'FAC', client: f.client, checks: pieceChecks });
        }

        // Build prompt for AI
        const facturesText = (factures.results as any[]).map(f => {
          const ht19 = f.total_ht_19 || 0;
          const tvaExpected = Math.round(ht19 * 19) / 100;
          return `${f.numero} ${f.is_avoir ? 'AVR' : 'FAC'} ${f.client}: HT19=${ht19} TVA=${f.tva_19} (expected=${tvaExpected}) FODEC=${f.fodec} Timbre=${f.timbre} TTC=${f.total_ttc}`;
        }).join('\n');

        const prompt = `Tu es un expert-comptable tunisien. Verifie ces factures SCANFLASH.

REGLES:
- TVA 19% = HT × 19%
- FODEC 1% = HT × 1%
- Timbre fiscal = 1.000 DT (fixe, toujours present sur FAC)
- TTC = HT + TVA + FODEC + Timbre
- FAC: client DOIT (D), ventes/tva/fodec/timbre = CREDIT
- AVR: client CREDITE (C), ventes/tva/fodec/timbre = DEBIT

FACTURES:
${facturesText}

TOTAL: HT=${totalHT.toFixed(3)} TVA=${totalTVA.toFixed(3)} FODEC=${totalFODEC.toFixed(3)} Timbre=${totalTimbre.toFixed(3)} TTC=${totalTTC.toFixed(3)}

JSON: {"verdict":"OK/ERREUR","score":0-100,"checks":[{"piece":"...","type":"FAC/AVR","status":"ok/error","detail":"..."}],"summary":"..."}`;

        let aiReport: any;
        try {
          const aiResponse = await runAI(env, {
            messages: [
              { role: 'system', content: VERIF_SYSTEM },
              { role: 'user', content: prompt }
            ],
            maxTokens: 2000,
            temperature: 0.1,
          });
          const raw = aiResponse?.response || aiResponse;
          if (typeof raw === 'string') {
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            aiReport = jsonMatch ? JSON.parse(jsonMatch[0]) : { verdict: errors > 0 ? 'ERREUR' : 'OK', summary: raw };
          } else {
            aiReport = raw;
          }
        } catch (aiErr: any) {
          aiReport = { verdict: errors > 0 ? 'ERREUR' : 'OK', summary: 'AI error: ' + aiErr.message };
        }

        return json({
          ok: true,
          verdict: errors > 0 ? 'ERREUR' : 'OK',
          errors,
          totalFactures: factures.results.length,
          totals: { ht: totalHT, tva: totalTVA, fodec: totalFODEC, timbre: totalTimbre, ttc: totalTTC },
          checks,
          ai: aiReport,
        });
      }

      // --- SCANFLASH: FIX TVA ---
      const scanFixTvaMatch = path.match(/^\/api\/scan\/dossiers\/([^/]+)\/fix-tva$/);
      if (scanFixTvaMatch && method === 'POST') {
        const did = scanFixTvaMatch[1];
        const factures = await env.DB.prepare('SELECT * FROM factures_scan WHERE dossier_id = ? ORDER BY date_facture, numero').bind(did).all();
        if (!factures.results.length) return json({ error: 'Aucune facture' }, 400);

        let fixed = 0;
        const batch: D1PreparedStatement[] = [];

        for (const f of factures.results as any[]) {
          const ht19 = f.total_ht_19 || 0;
          const tvaExpected = Math.round(ht19 * 19) / 100;
          const tvaActual = f.tva_19 || 0;
          if (Math.abs(tvaActual - tvaExpected) > 0.01) {
            const diff = tvaExpected - tvaActual;
            const newTTC = (f.total_ttc || 0) + diff;
            batch.push(env.DB.prepare('UPDATE factures_scan SET tva_19 = ?, total_ttc = ? WHERE id = ?').bind(tvaExpected, newTTC, f.id));
            fixed++;
          }
        }

        if (batch.length > 0) {
          for (let i = 0; i < batch.length; i += 50) {
            await env.DB.batch(batch.slice(i, i + 50));
          }
        }

        // Also update ecritures: find 436719 lines and fix amounts
        const ecritures = await env.DB.prepare('SELECT * FROM ecritures_scan WHERE dossier_id = ? AND compte = ?').bind(did, '436719').all();
        const ecrBatch: D1PreparedStatement[] = [];
        for (const e of ecritures.results as any[]) {
          // Find the matching facture
          const fac = (factures.results as any[]).find(f => f.numero === e.numero_doc);
          if (fac) {
            const newTVA = Math.round((fac.total_ht_19 || 0) * 19) / 100;
            if (Math.abs(e.montant - newTVA) > 0.01) {
              ecrBatch.push(env.DB.prepare('UPDATE ecritures_scan SET montant = ? WHERE id = ?').bind(newTVA, e.id));
            }
          }
        }
        if (ecrBatch.length > 0) {
          for (let i = 0; i < ecrBatch.length; i += 50) {
            await env.DB.batch(ecrBatch.slice(i, i + 50));
          }
        }

        return json({ ok: true, fixed, ecrituresFixed: ecrBatch.length });
      }

      // ============================================================
      // ORGANIZATION MODULE — Cabinet d'Expertise Comptable
      // ============================================================

      // --- ORG: AUTH ---
      if (path === '/api/org/auth/login' && method === 'POST') {
        const { email, password } = await request.json() as any;
        if (!email || !password) return json({ error: 'Email et mot de passe requis' }, 400);
        const user = await env.DB.prepare('SELECT id, organization_id, full_name, email, password_hash, role, role_label, must_change_password, is_active FROM org_users WHERE email = ?').bind(email).first() as any;
        if (!user) return json({ error: 'Identifiants incorrects' }, 401);
        if (!user.is_active) return json({ error: 'Compte désactivé' }, 403);
        // Verify password (SHA-256 with salt)
        const [salt, expectedHash] = user.password_hash.split(':');
        if (!salt || !expectedHash) return json({ error: 'Identifiants incorrects' }, 401);
        const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + password));
        const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (hashHex !== expectedHash) return json({ error: 'Identifiants incorrects' }, 401);
        const org = await env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(user.organization_id).first() as any;
        // Rôle affiché : role_label ('manager') prime sur le rôle stocké ('expert')
        const effRole = user.role_label || user.role;
        // Create token
        const tokenPayload = JSON.stringify({ user_id: user.id, organization_id: user.organization_id, role: effRole, exp: Date.now() + ORG_TOKEN_TTL_MS });
        const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(orgSignKey(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(tokenPayload));
        const sigHex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
        const token = btoa(tokenPayload).replace(/=/g, '') + '.' + sigHex;
        return json({ token, user: { id: user.id, full_name: user.full_name, email: user.email, role: effRole, must_change_password: user.must_change_password, organization: org?.name || '' } });
      }

      // --- ORG: Verify token helper (inline) ---
      async function verifyOrgToken(request: Request): Promise<any> {
        const auth = request.headers.get('Authorization');
        if (!auth?.startsWith('Bearer ')) return null;
        const token = auth.slice(7);
        let payload: any;
        // Jeton : malforme, signature erronee ou expire -> 401.
        try {
          const [dataB64, sigHex] = token.split('.');
          if (!dataB64 || !sigHex) return null;
          const data = atob(dataB64);
          const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(orgSignKey(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
          const sigBytes = new Uint8Array(sigHex.match(/.{2}/g)!.map(h => parseInt(h, 16)));
          const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(data));
          if (!valid) return null;
          payload = JSON.parse(data);
          if (payload.exp < Date.now()) return null;
        } catch { return null; }
        // Base de donnees : en dehors du try ci-dessus, expres. Une erreur
        // transitoire (socket, saturation) n'est PAS une erreur
        // d'authentification — la propager en 500 plutot que de renvoyer 401
        // evite de faire croire a l'utilisateur que son jeton est invalide,
        // et permet au client de reessayer. Un catch global transformait
        // n'importe quel raté de requete en "Non autorisé" en charge parallele.
        const user = await env.DB.prepare('SELECT id, organization_id, full_name, email, role, role_label, is_active, must_change_password FROM org_users WHERE id = ? AND organization_id = ?').bind(payload.user_id, payload.organization_id).first() as any;
        if (!user || !user.is_active) return null;
        if (user.role_label) user.role = user.role_label;
        // Presence : ecriture best-effort (1/min par utilisateur). Jamais au
        // prix d'un refus d'acces : si elle echoue, on sert quand meme.
        try {
          await env.DB.prepare("UPDATE org_users SET last_seen_at = datetime('now') WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < datetime('now','-60 seconds'))").bind(user.id).run();
        } catch (e) { console.error('last_seen_at non ecrit :', String((e as any)?.message || e)); }
        return user;
      }

      // Grant (renfort) actif : acces temporaire ouvert par un expert/manager
      const ORG_GRANT_ACTIVE = `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))`;

      async function orgCanAccessDossier(user: any, dossierId: string): Promise<boolean> {
        if (isSupervisor(user.role)) return true;
        const d = await env.DB.prepare(`SELECT ${dossierComp()} as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?`).bind(dossierId, user.organization_id).first() as any;
        if (d?.comptable_id === user.id) return true;
        const g = await env.DB.prepare(`SELECT 1 AS x FROM org_dossier_grants WHERE dossier_id = ? AND granted_to = ? AND ${ORG_GRANT_ACTIVE}`).bind(dossierId, user.id).first();
        if (g) return true;
        // Collaboration : tague sur au moins une tache du dossier -> acces tant que le tag existe
        const tc = await env.DB.prepare('SELECT 1 AS x FROM org_task_collaborators tc JOIN org_tasks t ON t.id = tc.task_id WHERE t.dossier_id = ? AND tc.user_id = ?').bind(dossierId, user.id).first();
        return !!tc;
      }

      // "Tague" (collaborateur) sur cette tache ? Son temps ne rejoint PAS le total
      // norme de la tache (Option A) — il reste dans ses propres pointages.
      async function isTaskCollab(taskId: string, userId: string): Promise<boolean> {
        const r = await env.DB.prepare('SELECT 1 AS x FROM org_task_collaborators WHERE task_id = ? AND user_id = ?').bind(taskId, userId).first();
        return !!r;
      }

      // Un comptable (cible d'assignation) a-t-il acces au dossier ? (assigne OU renfort actif)
      async function orgCompCanAccessDossier(compId: string, dossierId: string): Promise<boolean> {
        const d = await env.DB.prepare(`SELECT ${dossierComp()} as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ?`).bind(dossierId).first() as any;
        if (d?.comptable_id === compId) return true;
        const g = await env.DB.prepare(`SELECT 1 AS x FROM org_dossier_grants WHERE dossier_id = ? AND granted_to = ? AND ${ORG_GRANT_ACTIVE}`).bind(dossierId, compId).first();
        return !!g;
      }

      async function orgCanAccessClient(user: any, clientId: string): Promise<boolean> {
        if (isSupervisor(user.role)) return true;
        const c = await env.DB.prepare('SELECT assigned_comptable_id FROM org_clients WHERE id = ? AND organization_id = ?').bind(clientId, user.organization_id).first() as any;
        if (c?.assigned_comptable_id === user.id) return true;
        // Renfort : un grant actif sur UN dossier du client ouvre l'acces au
        // client (le comptable choisit ensuite ses dossiers via le picker) —
        // sans cela le picker « Choisir les dossiers » renvoyait 403.
        const g = await env.DB.prepare(`SELECT 1 AS x FROM org_dossier_grants g JOIN org_dossiers d ON d.id = g.dossier_id WHERE d.client_id = ? AND g.granted_to = ? AND ${ORG_GRANT_ACTIVE}`).bind(clientId, user.id).first();
        return !!g;
      }

      // Statuts export possibles d'un client + portée export d'une échéance (JSON array, NULL = toutes)
      const EXPORT_STATUSES = ['exportatrice', 'semi_exportatrice', 'non_exportatrice'];
      const parseExportScope = (v: any): string | null => {
        if (!Array.isArray(v)) return null;
        const valid = v.filter((s: any) => EXPORT_STATUSES.includes(s));
        return valid.length ? JSON.stringify(valid) : null;
      };
      // Filtre une tâche/échéance selon la portée export : voir exportScopeKeeps (portée module)

      // Avancement des cartes dashboard : seuls les MOIS ECOULES et le mois EN
      // COURS entrent dans le calcul (en fevrier -> janvier + fevrier ; en
      // janvier -> janvier seul, sinon 0/0 — cf. correctif 01/01/2027).
      // Les tâches annuelles (sans mois) ne sont comptées qu'à fin d'année (décembre).
      // Voir monthInScope (portee module) : meme regle pour la Vue globale et le cache.
      const currentMonthTn = tnMonth();
      const currentYearTn = tnYear();
      const inDashboardScope = (month: any, exercice: any = null): boolean =>
        monthInScope(month, exercice, currentMonthTn, currentYearTn);

      // --- ORG: ME ---
      if (path === '/api/org/auth/me' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const org = await env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(user.organization_id).first() as any;
        return json({ ...user, organization: org?.name || '' });
      }

      // --- ORG: UPDATE MY PROFILE (nom / email) ---
      if (path === '/api/org/auth/me' && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const { full_name, email } = await request.json() as any;
        const updates: string[] = [];
        const binds: any[] = [];
        if (full_name !== undefined) {
          const name = String(full_name).trim();
          if (!name) return json({ error: 'Nom requis' }, 400);
          updates.push('full_name = ?');
          binds.push(name);
        }
        if (email !== undefined) {
          const mail = String(email).trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return json({ error: 'Email invalide' }, 400);
          const existing = await env.DB.prepare('SELECT id FROM org_users WHERE email = ? AND id != ?').bind(mail, user.id).first();
          if (existing) return json({ error: 'Cet email est déjà utilisé' }, 409);
          updates.push('email = ?');
          binds.push(mail);
        }
        if (updates.length === 0) return json({ error: 'Aucun champ à mettre à jour' }, 400);
        await env.DB.prepare(`UPDATE org_users SET ${updates.join(', ')} WHERE id = ?`).bind(...binds, user.id).run();
        const updated = await env.DB.prepare('SELECT id, organization_id, full_name, email, role, role_label, must_change_password, is_active FROM org_users WHERE id = ?').bind(user.id).first() as any;
        const org = await env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(user.organization_id).first() as any;
        return json({ ...updated, role: updated.role_label || updated.role, organization: org?.name || '' });
      }

      // --- ORG: CHANGE PASSWORD ---
      if (path === '/api/org/auth/change-password' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const { current_password, new_password } = await request.json() as any;
        if (!current_password || !new_password) return json({ error: 'Mots de passe requis' }, 400);
        if (new_password.length < 12) return json({ error: 'Le mot de passe doit faire au moins 12 caractères' }, 400);
        const stored = await env.DB.prepare('SELECT password_hash FROM org_users WHERE id = ?').bind(user.id).first() as any;
        const [salt] = stored.password_hash.split(':');
        const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + current_password));
        const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (hashHex !== stored.password_hash.split(':')[1]) return json({ error: 'Mot de passe actuel incorrect' }, 401);
        const newSalt = crypto.randomUUID().slice(0, 16);
        const newHashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(newSalt + ':' + new_password));
        const newHashHex = Array.from(new Uint8Array(newHashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
        await env.DB.prepare('UPDATE org_users SET password_hash = ?, must_change_password = 0 WHERE id = ?').bind(newSalt + ':' + newHashHex, user.id).run();
        return json({ ok: true });
      }

      // --- ORG: CLIENTS ---
      if (path === '/api/org/clients' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        // Securite au chargement : ouverture du nouvel exercice si le cron du 1er janvier a rate
        await ensureCurrentExercice(env, user.organization_id);
        // ?exercice=YYYY : dossier de cet exercice (tous statuts) au lieu du dernier en_cours
        const exParam = new URL(request.url).searchParams.get('exercice');
        const exerciceSel = exParam ? Number(exParam) : null;
        let clients;
        if (isSupervisor(user.role)) {
          const r = await env.DB.prepare('SELECT c.*, u.full_name as comptable_name FROM org_clients c LEFT JOIN org_users u ON c.assigned_comptable_id = u.id WHERE c.organization_id = ? AND c.deleted_at IS NULL ORDER BY c.name').bind(user.organization_id).all();
          clients = r.results;
        } else {
          const r = await env.DB.prepare('SELECT c.*, u.full_name as comptable_name FROM org_clients c LEFT JOIN org_users u ON c.assigned_comptable_id = u.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND (c.assigned_comptable_id = ? OR EXISTS (SELECT 1 FROM org_dossiers dd WHERE dd.client_id = c.id AND dd.status = \'en_cours\' AND dd.assigned_comptable_id = ?) OR EXISTS (SELECT 1 FROM org_dossier_grants g JOIN org_dossiers dg ON dg.id = g.dossier_id WHERE dg.client_id = c.id AND g.granted_to = ? AND ' + ORG_GRANT_ACTIVE + ')) ORDER BY c.name').bind(user.organization_id, user.id, user.id, user.id).all();
          clients = r.results;
        }
        // Enrich with dossier + progress. AVANT : 1 requete dossiers + 1 taches
        // + 1 documents PAR CLIENT (69 clients -> 207 requetes, 3,5 s de
        // va-et-vient). Maintenant 3 requetes groupees. Le plafond CPU du Worker
        // gratuit (10 ms) se partage entre les requetes concurrentes d'un isolat :
        // ce N+1 produisait des 503 "error code: 1102" en charge parallele.
        const ids = clients.map((c: any) => c.id);
        const dosByClient = new Map<string, any>();
        for (const chunk of chunkIds(ids)) {
          const ph = chunk.map(() => '?').join(',');
          const sql = exerciceSel
            ? `SELECT * FROM org_dossiers WHERE exercice = ? AND client_id IN (${ph})`
            : `SELECT * FROM org_dossiers WHERE status = 'en_cours' AND client_id IN (${ph})`;
          const { results: rows } = await env.DB.prepare(sql)
            .bind(...(exerciceSel ? [exerciceSel] : []), ...chunk).all();
          for (const d of rows as any[]) {
            const cur = dosByClient.get(d.client_id);
            // Exercice filtre : une seule rangee par client. Sinon : le
            // dossier en_cours de l'exercice le plus recent (ORDER BY ... LIMIT 1).
            if (!cur || (!exerciceSel && Number(d.exercice) > Number(cur.exercice))) dosByClient.set(d.client_id, d);
          }
        }
        // Exercice filtre : le client sans dossier cette annee disparait du dashboard
        const scoped = exerciceSel ? clients.filter((c: any) => dosByClient.has(c.id)) : clients;
        // Carte cliquable : le dossier selectionne doit etre OUVRABLE par le
        // comptable (meme regle que orgCanAccessDossier : grant actif SUR CE
        // dossier, ou dossier assigne au comptable). Un client entre par
        // RENFORT (grant sur UN seul dossier du client) n'apparait donc que
        // si son dossier de l'exercice est bien celui qu'il a ouvert — sinon
        // sa carte menait a « Accès refusé ». Les clients dont le comptable
        // est responsable restent inchanges (comportement historique).
        const openable = new Set<string>();
        if (!isSupervisor(user.role)) {
          const selIds: string[] = [];
          for (const c of scoped as any[]) {
            const d = dosByClient.get(c.id);
            if (d && c.assigned_comptable_id !== user.id) selIds.push(d.id);
          }
          for (const chunk of chunkIds(selIds)) {
            const ph = chunk.map(() => '?').join(',');
            const { results: gr } = await env.DB.prepare(
              `SELECT g.dossier_id FROM org_dossier_grants g WHERE g.granted_to = ? AND ${ORG_GRANT_ACTIVE} AND g.dossier_id IN (${ph})`,
            ).bind(user.id, ...chunk).all();
            for (const row of gr as any[]) openable.add(row.dossier_id);
          }
        }
        const kept = (scoped as any[]).filter((c: any) => {
          const d = dosByClient.get(c.id);
          if (!d || isSupervisor(user.role) || c.assigned_comptable_id === user.id) return true;
          const comp = d.assigned_comptable_id ?? c.assigned_comptable_id;
          return comp === user.id || openable.has(d.id);
        });
        const dossierIds: string[] = [];
        for (const c of kept as any[]) { const d = dosByClient.get(c.id); if (d) dossierIds.push(d.id); }

        const tasksByDossier = new Map<string, any[]>();
        const docByDossier = new Map<string, any>();
        for (const id of dossierIds) tasksByDossier.set(id, []);
        for (const chunk of chunkIds(dossierIds)) {
          const ph = chunk.map(() => '?').join(',');
          const { results: tr } = await env.DB.prepare(
            `SELECT dossier_id, status, export_scope, month, label FROM org_tasks WHERE hidden = 0 AND dossier_id IN (${ph})`,
          ).bind(...chunk).all();
          for (const t of tr as any[]) tasksByDossier.get(t.dossier_id)!.push(t);
          const { results: dr } = await env.DB.prepare(
            `SELECT dossier_id, COUNT(*) as total, SUM(CASE WHEN received = 1 THEN 1 ELSE 0 END) as received FROM org_expected_documents WHERE dossier_id IN (${ph}) GROUP BY dossier_id`,
          ).bind(...chunk).all();
          for (const r of dr as any[]) docByDossier.set(r.dossier_id, r);
        }

        const enriched = kept.map((c: any) => {
          const d = dosByClient.get(c.id) || null;
          let taskStats = { total: 0, fait: 0, en_cours: 0, bloque_client: 0 };
          let docStats = { total: 0, received: 0 };
          // Verification : compteurs HORS perimetre d'export et HORS perimetre de
          // mois (meme regle que /api/org/comptables) — une tâche rendue attend sa
          // validation quel que soit son mois.
          const verifyCounts = { validated: 0, pending: 0 };
          if (d) {
            for (const t of (tasksByDossier.get(d.id) || []) as any[]) {
              if (t.status === 'fait') verifyCounts.validated++; else if (t.status === 'a_verifier') verifyCounts.pending++;
              // Tâche unique d'exercice ancien : jamais dans l'avancement
              if (t.label === ANCIENT_TASK_LABEL) continue;
              if (!exportScopeKeeps(t.export_scope, c.export_status)) continue;
              if (!inDashboardScope(t.month, d.exercice)) continue;
              taskStats.total++; if (t.status === 'fait') taskStats.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') taskStats.en_cours++; else if (t.status === 'bloque_client') taskStats.bloque_client++;
            }
            const ds = docByDossier.get(d.id);
            if (ds) { docStats.total = ds.total || 0; docStats.received = ds.received || 0; }
          }
          const isAnc = !!d && (tasksByDossier.get(d.id) || []).some((t: any) => t.label === ANCIENT_TASK_LABEL);
          return { ...c, dossier_actuel: d, task_stats: taskStats, verify_counts: verifyCounts, doc_stats: docStats, progress: isAnc ? null : (taskStats.total > 0 ? Math.round(taskStats.fait / taskStats.total * 100 * 10) / 10 : 0) };
        });
        return json(enriched.filter(Boolean));
      }

      if (path === '/api/org/clients' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'La création de clients est réservée à l\'expert' }, 403);
        const { name, matricule_fiscal, assigned_comptable_id, contact_email, contact_phone, person_type, export_status } = await request.json() as any;
        if (!name) return json({ error: 'Nom requis' }, 400);
        const pType = ['morale', 'physique'].includes(person_type) ? person_type : null;
        const eStatus = EXPORT_STATUSES.includes(export_status) ? export_status : null;
        const id = genId();
        const comptableId = assigned_comptable_id || null;
        await env.DB.prepare('INSERT INTO org_clients (id, organization_id, assigned_comptable_id, name, matricule_fiscal, contact_email, contact_phone, person_type, export_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, user.organization_id, comptableId, name, matricule_fiscal || null, contact_email || null, contact_phone || null, pType, eStatus).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'client_created', 'client', id, JSON.stringify({ name, person_type: pType, export_status: eStatus })).run();
        return json({ id, name, person_type: pType, export_status: eStatus }, 201);
      }

      // --- ORG: IMPORT EN MASSE DE CLIENTS (CSV parsé côté UI -> JSON) ---
      if (path === '/api/org/clients/import' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: "L'import de clients est réservée à l'expert" }, 403);
        const body = await request.json() as any;
        const rows = Array.isArray(body?.clients) ? body.clients : null;
        if (!rows) return json({ error: 'Liste clients requise' }, 400);
        if (!rows.length) return json({ error: 'Aucune ligne à importer' }, 400);
        if (rows.length > 500) return json({ error: 'Maximum 500 lignes par import' }, 400);
        const createDossier = body?.create_dossier !== false;
        const exYear = Number(body?.exercice) || new Date(Date.now() + 3600000).getUTCFullYear();
        // Prefetch en 3 lectures seulement (plan gratuit : max 50 lectures par invocation) —
        // ensuite le traitement par ligne n'emt que des ecritures.
        const { results: existingClients } = await env.DB.prepare('SELECT name FROM org_clients WHERE organization_id = ?').bind(user.organization_id).all();
        const existingNames = new Set((existingClients as any[]).map(r => String(r.name)));
        // Valides = comptable OU manager (rôle effectif role_label || role) :
        // c est exactement ce que les dropdowns offrent (dashTeam), sinon
        // l import rejette « Comptable introuvable » pour Abla (manager).
        const { results: compRows } = await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND (role = 'comptable' OR role_label = 'manager') AND is_active = 1").bind(user.organization_id).all();
        const validComps = new Set((compRows as any[]).map(r => String(r.id)));
        const { results: templates } = await env.DB.prepare('SELECT * FROM org_task_templates WHERE organization_id = ? ORDER BY order_index').bind(user.organization_id).all();
        const orgMonthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
        const created: any[] = [];
        const skipped: any[] = [];
        const errors: any[] = [];
        const warnings: any[] = [];
        let dossierCount = 0;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i] || {};
          const line = Number(row.line) || i + 1;
          const name = String(row.name || '').trim().slice(0, 200);
          if (!name) { errors.push({ line, name: '', error: 'Nom requis' }); continue; }
          let eStatus: string | null = null;
          if (row.export_status) {
            if (!EXPORT_STATUSES.includes(row.export_status)) { errors.push({ line, name, error: 'Statut export invalide' }); continue; }
            eStatus = row.export_status;
          }
          const email = row.contact_email ? String(row.contact_email).trim() : null;
          if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { errors.push({ line, name, error: 'Email invalide' }); continue; }
          let compId: string | null = row.assigned_comptable_id ? String(row.assigned_comptable_id).trim() : null;
          if (compId && !validComps.has(compId)) { errors.push({ line, name, error: 'Comptable introuvable' }); continue; }
          if (existingNames.has(name)) { skipped.push({ line, name, reason: 'Client déjà existant' }); continue; }
          existingNames.add(name);
          const id = genId();
          try {
            const stmts: any[] = [
              env.DB.prepare('INSERT INTO org_clients (id, organization_id, assigned_comptable_id, name, matricule_fiscal, contact_email, contact_phone, person_type, export_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
                .bind(id, user.organization_id, compId, name, row.matricule_fiscal ? String(row.matricule_fiscal).trim() : null, email, row.contact_phone ? String(row.contact_phone).trim() : null,
                  row.person_type === 'morale' || row.person_type === 'physique' ? row.person_type : null, eStatus),
              env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .bind(genId(), user.organization_id, user.id, user.full_name, 'client_created', 'client', id, JSON.stringify({ name, import: true })),
            ];
            let dossierId: string | null = null;
            if (createDossier && compId) {
              dossierId = genId();
              stmts.push(env.DB.prepare("INSERT INTO org_dossiers (id, client_id, exercice, status) VALUES (?, ?, ?, 'en_cours')").bind(dossierId, id, exYear));
              if (isAncientExercice(exYear)) {
                // Exercice passe : une seule tâche de suivi (pas de check-list)
                stmts.push(env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, part) VALUES (?, ?, ?, 'a_faire', 0, 0, ?, NULL, NULL, 0, datetime('now'), 'comptable')")
                  .bind(genId(), dossierId, ANCIENT_TASK_LABEL, compId));
              }
              for (const tmpl of isAncientExercice(exYear) ? [] : templates as any[]) {
                // Modele rattache a un client precis : ignore pour les autres dossiers
                if (tmpl.client_id && tmpl.client_id !== id) continue;
                const months: (number | null)[] = tmpl.month ? [tmpl.month] :
                  tmpl.frequency === 'mensuelle' ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] :
                  tmpl.frequency === 'trimestrielle' ? [1, 4, 7, 10] :
                  [null];
                for (const m of months) {
                  const taskId = genId();
                  const hidden = tmpl.label === 'Reporting mensuel' ? 1 : 0;
                  stmts.push(env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, norm_seconds, part) VALUES (?, ?, ?, 'a_faire', ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?)")
                    .bind(taskId, dossierId, tmpl.label, tmpl.requires_document, tmpl.order_index, tmpl.assigned_comptable_id || null, m, tmpl.export_scope || null, hidden, tmpl.norm_seconds ?? null, tmpl.part || 'comptable'));
                  if (tmpl.requires_document) {
                    const docLabel = m ? `${tmpl.label} — ${orgMonthNames[m - 1]} ${exYear}` : tmpl.label;
                    stmts.push(env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received) VALUES (?, ?, ?, ?, 0)')
                      .bind(genId(), dossierId, taskId, docLabel));
                  }
                }
              }
              stmts.push(env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .bind(genId(), user.organization_id, user.id, user.full_name, 'dossier_created', 'dossier', dossierId, JSON.stringify({ exercice: exYear, client_id: id, assigned_comptable_id: compId, import: true })));
              dossierCount++;
            }
            // Ecritures par paquets (pas de lecture) — les taches d un nouveau dossier
            // sont toutes a_faire : cached_progress reste 0 (defaut).
            for (let s = 0; s < stmts.length; s += 50) {
              await env.DB.batch(stmts.slice(s, s + 50));
            }
            if (createDossier && !compId) {
              warnings.push({ line, name, error: 'Aucun comptable affecté : client créé sans dossier' });
            }
            created.push({ line, name, id, dossier_id: dossierId });
          } catch (e: any) {
            warnings.push({ line, name, error: 'Ligne échouée : ' + (e?.message || 'erreur') });
          }
        }
        return json({
          created, skipped, errors, warnings,
          counts: { created: created.length, dossiers: dossierCount, skipped: skipped.length, errors: errors.length, warnings: warnings.length },
          exercice: createDossier ? exYear : null,
        }, 201);
      }

      const orgClientMatch = path.match(/^\/api\/org\/clients\/([^/]+)$/);
      if (orgClientMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || (!isSupervisor(user.role) && user.role !== 'comptable')) return json({ error: 'Non autorisé' }, 403);
        const { person_type, export_status, name, matricule_fiscal, contact_email, contact_phone } = await request.json() as any;
        if (person_type !== null && person_type !== undefined && !['morale', 'physique'].includes(person_type)) return json({ error: 'Type invalide' }, 400);
        if (export_status !== null && export_status !== undefined && !EXPORT_STATUSES.includes(export_status)) return json({ error: 'Statut export invalide' }, 400);
        const client = await env.DB.prepare('SELECT * FROM org_clients WHERE id = ? AND organization_id = ?').bind(orgClientMatch[1], user.organization_id).first() as any;
        if (!client) return json({ error: 'Client non trouvé' }, 404);
        if (user.role === 'comptable' && client.assigned_comptable_id !== user.id) return json({ error: 'Réservé au comptable assigné' }, 403);
        // Nom / matricule / contacts : reserves aux superviseurs (expert + manager)
        const infoFields = { name, matricule_fiscal, contact_email, contact_phone };
        const hasInfoEdit = Object.values(infoFields).some(v => v !== undefined);
        if (hasInfoEdit && !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert (modification des informations)' }, 403);
        const updates: string[] = [];
        const binds: any[] = [];
        const changed: Record<string, { old: any; new: any }> = {};
        if (person_type !== undefined) { updates.push('person_type = ?'); binds.push(person_type || null); changed.person_type = { old: client.person_type || null, new: person_type || null }; }
        if (export_status !== undefined) { updates.push('export_status = ?'); binds.push(export_status || null); changed.export_status = { old: client.export_status || null, new: export_status || null }; }
        if (name !== undefined) {
          const v = String(name).trim();
          if (!v) return json({ error: 'Nom requis' }, 400);
          updates.push('name = ?'); binds.push(v); changed.name = { old: client.name, new: v };
        }
        if (matricule_fiscal !== undefined) { updates.push('matricule_fiscal = ?'); binds.push(matricule_fiscal || null); changed.matricule_fiscal = { old: client.matricule_fiscal || null, new: matricule_fiscal || null }; }
        if (contact_email !== undefined) {
          const v = contact_email ? String(contact_email).trim() : null;
          if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return json({ error: 'Email invalide' }, 400);
          updates.push('contact_email = ?'); binds.push(v); changed.contact_email = { old: client.contact_email || null, new: v };
        }
        if (contact_phone !== undefined) { updates.push('contact_phone = ?'); binds.push(contact_phone || null); changed.contact_phone = { old: client.contact_phone || null, new: contact_phone || null }; }
        if (updates.length === 0) return json({ error: 'Rien à modifier' }, 400);
        await env.DB.prepare(`UPDATE org_clients SET ${updates.join(', ')} WHERE id = ?`).bind(...binds, orgClientMatch[1]).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'client_updated', 'client', orgClientMatch[1], JSON.stringify(changed)).run();
        const after = await env.DB.prepare('SELECT name, matricule_fiscal, contact_email, contact_phone, person_type, export_status FROM org_clients WHERE id = ?').bind(orgClientMatch[1]).first() as any;
        return json({ ok: true, ...after });
      }

      // --- ORG: DELETE CLIENT (expert + manager) — corbeille 30 jours (soft-delete) ---
      // ?hard=1 : suppression définitive (comptes de test), comportement historique
      if (orgClientMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const client = await env.DB.prepare('SELECT * FROM org_clients WHERE id = ? AND organization_id = ?').bind(orgClientMatch[1], user.organization_id).first() as any;
        if (!client) return json({ error: 'Client non trouvé' }, 404);
        const delId = orgClientMatch[1];
        const hard = new URL(request.url).searchParams.get('hard') === '1';
        if (!hard) {
          await env.DB.prepare('UPDATE org_clients SET deleted_at = datetime(\'now\') WHERE id = ?').bind(delId).run();
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'client_trashed\', \'client\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, delId, JSON.stringify({ name: client.name })).run();
          return json({ ok: true, trashed: client.name });
        }
        // Cascade : documents -> alertes -> notes -> grants -> temps -> taches -> dossiers -> client
        await env.DB.prepare('DELETE FROM org_expected_documents WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_alert_dones WHERE alert_id IN (SELECT id FROM org_fiscal_alerts WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?))').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_fiscal_alerts WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_notes WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_dossier_grants WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_time_entries WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_task_collaborators WHERE task_id IN (SELECT id FROM org_tasks WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?))').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_tasks WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_audit_log WHERE target_id = ? OR target_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(delId, delId).run();
        await env.DB.prepare('DELETE FROM org_task_templates WHERE client_id = ?').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_dossiers WHERE client_id = ?').bind(delId).run();
        await env.DB.prepare('DELETE FROM org_clients WHERE id = ?').bind(delId).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'client_deleted', 'client', delId, JSON.stringify({ name: client.name })).run();
        return json({ ok: true, deleted: client.name });
      }

      // --- ORG: TRASH CLIENTS (liste corbeille 30 j + purge definitive des entrees expirees) ---
      if (path === '/api/org/clients/trash' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        // Purge : plus de 30 jours en corbeille = définitif (cascade minimale dossiers -> client)
        const { results: expired } = await env.DB.prepare("SELECT id FROM org_clients WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at < datetime('now','-30 days')").bind(user.organization_id).all();
        for (const e of expired as any[]) {
          await env.DB.prepare('DELETE FROM org_expected_documents WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_fiscal_alerts WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_notes WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_dossier_grants WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_time_entries WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_task_collaborators WHERE task_id IN (SELECT id FROM org_tasks WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?))').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_tasks WHERE dossier_id IN (SELECT id FROM org_dossiers WHERE client_id = ?)').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_dossiers WHERE client_id = ?').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_task_templates WHERE client_id = ?').bind(e.id).run();
          await env.DB.prepare('DELETE FROM org_clients WHERE id = ?').bind(e.id).run();
        }
        const { results } = await env.DB.prepare("SELECT id, name, matricule_fiscal, contact_email, assigned_comptable_id, deleted_at, CAST(julianday('now') - julianday(deleted_at) AS INTEGER) AS days_in_trash FROM org_clients WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at >= datetime('now','-30 days') ORDER BY deleted_at DESC").bind(user.organization_id).all();
        return json(results);
      }

      // --- ORG: RESTORE CLIENT (sortie de corbeille) ---
      const orgClientRestoreMatch = path.match(/^\/api\/org\/clients\/([^/]+)\/restore$/);
      if (orgClientRestoreMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const client = await env.DB.prepare('SELECT id, name, deleted_at FROM org_clients WHERE id = ? AND organization_id = ?').bind(orgClientRestoreMatch[1], user.organization_id).first() as any;
        if (!client) return json({ error: 'Client non trouvé' }, 404);
        if (!client.deleted_at) return json({ error: 'Ce client n\u0027est pas dans la corbeille' }, 400);
        await env.DB.prepare('UPDATE org_clients SET deleted_at = NULL WHERE id = ?').bind(client.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'client_restored\', \'client\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, client.id, JSON.stringify({ name: client.name })).run();
        return json({ ok: true, restored: client.name });
      }

      const orgClientReassignMatch = path.match(/^\/api\/org\/clients\/([^/]+)\/reassign$/);
      if (orgClientReassignMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const { assigned_comptable_id } = await request.json() as any;
        if (!assigned_comptable_id) return json({ error: 'assigned_comptable_id requis' }, 400);
        const client = await env.DB.prepare('SELECT * FROM org_clients WHERE id = ? AND organization_id = ?').bind(orgClientReassignMatch[1], user.organization_id).first() as any;
        if (!client) return json({ error: 'Client non trouvé' }, 404);
    await env.DB.prepare('UPDATE org_clients SET assigned_comptable_id = ? WHERE id = ?').bind(assigned_comptable_id, orgClientReassignMatch[1]).run();
    // Transfert global : les overrides au niveau dossier sont remis a zero
    // (le client retrouve son comptable comme seul repere).
    await env.DB.prepare('UPDATE org_dossiers SET assigned_comptable_id = NULL WHERE client_id = ?').bind(orgClientReassignMatch[1]).run();
    await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'client_reassigned\', \'client\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgClientReassignMatch[1], JSON.stringify({ old: client.assigned_comptable_id, new: assigned_comptable_id })).run();
        return json({ ok: true });
      }

      const orgClientDossiersMatch = path.match(/^\/api\/org\/clients\/([^/]+)\/dossiers$/);
      if (orgClientDossiersMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessClient(user, orgClientDossiersMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { results } = await env.DB.prepare('SELECT * FROM org_dossiers WHERE client_id = ? ORDER BY exercice DESC').bind(orgClientDossiersMatch[1]).all();
        const enriched = await Promise.all(results.map(async (d: any) => {
          const { results: tasks } = await env.DB.prepare('SELECT t.label, t.status, t.export_scope, t.month, c.export_status FROM org_tasks t JOIN org_dossiers d2 ON t.dossier_id = d2.id JOIN org_clients c ON d2.client_id = c.id WHERE t.dossier_id = ? AND t.hidden = 0').bind(d.id).all();
          const s = { total: 0, fait: 0, en_cours: 0, bloque_client: 0 };
          let isAncient = false;
          for (const t of tasks as any[]) {
            if (t.label === ANCIENT_TASK_LABEL) { isAncient = true; continue; } // hors avancement
            if (!exportScopeKeeps(t.export_scope, t.export_status)) continue;
            if (!monthInScope(t.month, d.exercice)) continue;
            s.total++; if (t.status === 'fait') s.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') s.en_cours++; else if (t.status === 'bloque_client') s.bloque_client++;
          }
          return { ...d, task_stats: s, progress: isAncient ? null : (s.total > 0 ? Math.round(s.fait / s.total * 1000) / 10 : 0) };
        }));
        return json(enriched);
      }

      if (orgClientDossiersMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'La création de dossiers est réservée à l\'expert' }, 403);
        if (!await orgCanAccessClient(user, orgClientDossiersMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { exercice, assigned_comptable_id } = await request.json() as any;
        if (!exercice) return json({ error: 'Exercice requis' }, 400);
        // Comptable : choisi à la création (affecte le client) ou hérité du client.
        // Contrat dropdown <-> API : le dropdown (dashTeam) offre comptable +
        // manager (rôle effectif role_label || role), la validation accepte donc
        // exactement ce set — sinon « Comptable introuvable » pour Abla (manager).
        let compId: string | null = assigned_comptable_id || null;
        if (compId) {
          const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = 'comptable' OR role_label = 'manager') AND is_active = 1").bind(compId, user.organization_id).first();
          if (!comp) return json({ error: 'Comptable introuvable' }, 400);
          await env.DB.prepare('UPDATE org_clients SET assigned_comptable_id = ? WHERE id = ?').bind(compId, orgClientDossiersMatch[1]).run();
        } else {
          const client = await env.DB.prepare('SELECT assigned_comptable_id FROM org_clients WHERE id = ?').bind(orgClientDossiersMatch[1]).first() as any;
          compId = client?.assigned_comptable_id || null;
        }
        if (!compId) return json({ error: 'Comptable requis : assignez un comptable à ce dossier' }, 400);
        const existing = await env.DB.prepare('SELECT id FROM org_dossiers WHERE client_id = ? AND exercice = ?').bind(orgClientDossiersMatch[1], exercice).first();
        if (existing) return json({ error: 'Un dossier existe déjà pour cet exercice' }, 409);
        const prev = await env.DB.prepare('SELECT * FROM org_dossiers WHERE client_id = ? ORDER BY exercice DESC LIMIT 1').bind(orgClientDossiersMatch[1]).first() as any;
        if (prev && prev.status !== 'cloture') return json({ error: 'Le dossier précédent doit être clôturé' }, 400);
        const dossierId = await createDossierWithTasks(env, {
          orgId: user.organization_id,
          clientId: orgClientDossiersMatch[1],
          exercice: Number(exercice),
          compId: compId as string,
          actorId: user.id,
          actorName: user.full_name,
        });
        return json({ id: dossierId, exercice, status: 'en_cours' }, 201);
      }

      // --- ORG: DOSSIER DETAIL ---
      const orgDossierGetMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)$/);
      if (orgDossierGetMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDossierGetMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const dossier = await env.DB.prepare('SELECT d.*, c.name as client_name, c.matricule_fiscal, c.id as client_id, c.contact_email, c.person_type, c.export_status, c.assigned_comptable_id as client_comptable_id, d.assigned_comptable_id as dossier_comptable_id, ' + dossierComp() + ' as comptable_id, (SELECT full_name FROM org_users WHERE id = ' + dossierComp() + ') as comptable_name FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ?').bind(orgDossierGetMatch[1]).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        // Garde-fou : recale le chrono de CE comptable avant de lire les taches
        // et les pointages, pour que les totaux affiches soient deja plafonnes.
        await enforceChronoLimits(env.DB, { organizationId: user.organization_id, userId: user.id });
        const { results: rawTasks } = await env.DB.prepare('SELECT t.*, u.full_name as updated_by_name, vu.full_name as verified_by_name, COALESCE(vu.role_label, vu.role) as verified_by_role, au.full_name as assigned_comptable_name, du.full_name as done_by_name FROM org_tasks t LEFT JOIN org_users u ON t.updated_by = u.id LEFT JOIN org_users vu ON t.verified_by = vu.id LEFT JOIN org_users au ON t.assigned_comptable_id = au.id LEFT JOIN org_users du ON t.done_by = du.id WHERE t.dossier_id = ? AND t.hidden = 0 ORDER BY t.month IS NULL, t.month, t.order_index').bind(orgDossierGetMatch[1]).all();
        // Filtre export : les tâches à portée hors statut du client n'apparaissent pas
        const tasks = (rawTasks as any[]).filter(t => exportScopeKeeps(t.export_scope, dossier.export_status));
        // Tâche optionnelle « Reporting mensuel » : état masqué/restaurable de ce dossier
        const reportingRow = await env.DB.prepare("SELECT COUNT(*) as total, SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) as hidden FROM org_tasks WHERE dossier_id = ? AND label = 'Reporting mensuel'").bind(orgDossierGetMatch[1]).first() as any;
        const reporting = { total: reportingRow?.total || 0, hidden: reportingRow?.hidden || 0 };
        const { results: documents } = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE dossier_id = ? ORDER BY label').bind(orgDossierGetMatch[1]).all();
        const { results: notes } = await env.DB.prepare('SELECT n.*, u.full_name as author_name FROM org_notes n LEFT JOIN org_users u ON n.user_id = u.id WHERE n.dossier_id = ? ORDER BY n.created_at DESC').bind(orgDossierGetMatch[1]).all();
        // Time entries breakdown
        const { results: timeEntries } = await env.DB.prepare("SELECT te.*, COALESCE(t.label, 'Tâche supprimée') as task_label, 'comptable' as task_part, u.full_name as user_name, u.role as user_role, u.role_label as user_role_label FROM org_time_entries te LEFT JOIN org_tasks t ON te.task_id = t.id JOIN org_users u ON te.user_id = u.id WHERE te.dossier_id = ? ORDER BY te.started_at DESC").bind(orgDossierGetMatch[1]).all();
        const { results: customNorms } = await env.DB.prepare('SELECT task_label, norm_seconds FROM org_dossier_task_norms WHERE dossier_id = ?').bind(orgDossierGetMatch[1]).all();
        const customNormByLabel = new Map((customNorms as any[]).map(n => [n.task_label, Number(n.norm_seconds)]));
        for (const t of tasks as any[]) {
          t.dossier_norm_seconds = customNormByLabel.get(t.label) ?? null;
          t.effective_norm_seconds = t.dossier_norm_seconds ?? t.norm_seconds ?? null;
        }
        const timeByUser: Record<string, { user_name: string; seconds: number }> = {};
        for (const te of timeEntries as any[]) {
          if (!timeByUser[te.user_id]) timeByUser[te.user_id] = { user_name: te.user_name, seconds: 0 };
          timeByUser[te.user_id].seconds += te.duration_seconds || 0;
        }
        const stats = { total: tasks.length, fait: 0, en_cours: 0, bloque_client: 0 };
        for (const t of tasks as any[]) { if (t.status === 'fait') stats.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') stats.en_cours++; else if (t.status === 'bloque_client') stats.bloque_client++; }
        // Dossier d'exercice ancien : la tâche unique reste (clôture, validation) mais
        // l'avancement affiché est « — » (null) — cf. orgRecalcProgress.
        const isAncientDossier = tasks.some(t => t.label === ANCIENT_TASK_LABEL);
        const docStats = { total: documents.length, received: documents.filter((d: any) => d.received).length };
        const canClose = stats.bloque_client === 0 && stats.en_cours === 0;
        const blockReasons = (tasks as any[]).filter(t => t.status !== 'fait').map(t => t.label);
        // Renfort : grants actifs de ce dossier + flag pour le comptable concerne
        const { results: grantRows } = await env.DB.prepare(`SELECT g.*, u.full_name as granted_to_name FROM org_dossier_grants g LEFT JOIN org_users u ON g.granted_to = u.id WHERE g.dossier_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')) ORDER BY g.created_at DESC`).bind(orgDossierGetMatch[1]).all();
        const grants = grantRows as any[];
        const isGranted = !isSupervisor(user.role) && grants.some(g => g.granted_to === user.id);
        // Collaborateurs taguees sur les taches (partage inter-comptables)
        const { results: collabRows } = await env.DB.prepare('SELECT tc.task_id, tc.user_id, tc.added_by, u.full_name, cb.full_name AS added_by_name FROM org_task_collaborators tc JOIN org_users u ON u.id = tc.user_id LEFT JOIN org_users cb ON cb.id = tc.added_by WHERE tc.task_id IN (SELECT id FROM org_tasks WHERE dossier_id = ?)').bind(orgDossierGetMatch[1]).all();
        const collabByTask: Record<string, any[]> = {};
        for (const c of collabRows as any[]) {
          if (!collabByTask[c.task_id]) collabByTask[c.task_id] = [];
          collabByTask[c.task_id].push({ user_id: c.user_id, full_name: c.full_name, added_by: c.added_by || null, added_by_name: c.added_by_name || null });
        }
        for (const t of tasks as any[]) t.collaborators = collabByTask[t.id] || [];
        // Chronos actifs de ce dossier : 1 par comptable, plusieurs en parallele sur la meme tache
        const { results: runningRows } = await env.DB.prepare('SELECT te.task_id, te.user_id, te.started_at, u.full_name as user_name FROM org_time_entries te JOIN org_users u ON u.id = te.user_id WHERE te.dossier_id = ? AND te.stopped_at IS NULL ORDER BY te.started_at').bind(orgDossierGetMatch[1]).all();
        const hoursByUser = new Map<string, number>();
        for (const te of timeEntries as any[]) hoursByUser.set(te.user_id, (hoursByUser.get(te.user_id) || 0) + (Number(te.duration_seconds) || 0));
        const costUsers = isSupervisor(user.role)
          ? Array.from(hoursByUser.keys())
          : [user.id];
        const costRows: any[] = [];
        for (let i = 0; i < costUsers.length; i += 80) {
          const ids = costUsers.slice(i, i + 80);
          if (!ids.length) continue;
          const marks = ids.map(() => '?').join(',');
          const { results: rows } = await env.DB.prepare(`SELECT id, full_name, role, role_label, hourly_cost_cents FROM org_users WHERE organization_id = ? AND id IN (${marks})`).bind(user.organization_id, ...ids).all();
          costRows.push(...rows as any[]);
        }
        const costMap = new Map(costRows.map(r => [r.id, r]));
        const personCosts = isSupervisor(user.role) ? [...hoursByUser.entries()].map(([id, seconds]) => {
          const p: any = costMap.get(id);
          const hourly = p?.hourly_cost_cents == null ? null : Number(p.hourly_cost_cents) / 100;
          return { user_id: id, full_name: p?.full_name || 'Utilisateur', role: p?.role || null, role_label: p?.role_label || p?.role || null, seconds, hourly_cost_cents: p?.hourly_cost_cents == null ? null : Number(p.hourly_cost_cents), cost_cents: hourly == null ? null : Math.round(hourly * seconds / 3600) };
        }) : [];
        const costComplete = isSupervisor(user.role) && personCosts.every(p => p.hourly_cost_cents !== null);
        const totalCostCents = costComplete ? personCosts.reduce((sum, p) => sum + (p.cost_cents || 0), 0) : null;
        const costByTask = new Map<string, { seconds: number; cost_cents: number | null; complete: boolean }>();
        if (isSupervisor(user.role)) {
          for (const te of timeEntries as any[]) {
            const p: any = costMap.get(te.user_id);
            const c = p?.hourly_cost_cents == null ? null : Math.round(Number(p.hourly_cost_cents) * (Number(te.duration_seconds) || 0) / 3600);
            const prev = costByTask.get(te.task_id) || { seconds: 0, cost_cents: 0, complete: true };
            prev.seconds += Number(te.duration_seconds) || 0;
            if (c === null) { prev.complete = false; prev.cost_cents = null; }
            else if (prev.complete) prev.cost_cents = (prev.cost_cents || 0) + c;
            costByTask.set(te.task_id, prev);
          }
        }
        for (const t of tasks as any[]) {
          const c = costByTask.get(t.id);
          t.time_cost_cents = isSupervisor(user.role) && c?.complete ? (c.cost_cents || 0) : null;
        }
        const timeByPart = { entreprise: 0, comptable: (timeEntries as any[]).reduce((sum, te) => sum + (Number(te.duration_seconds) || 0), 0) };
        return json({ ...dossier, tasks, documents, notes, time_entries: timeEntries, time_by_user: Object.values(timeByUser), task_stats: stats, doc_stats: docStats, can_close: canClose, can_force_close: isSupervisor(user.role), block_reasons: blockReasons, progress: isAncientDossier ? null : (stats.total > 0 ? Math.round(stats.fait / stats.total * 1000) / 10 : 0), is_granted: isGranted, grants: isSupervisor(user.role) ? grants : [], running_timers: runningRows, reporting, time_cost_by_user: isSupervisor(user.role) ? personCosts : [], total_time_cost_cents: totalCostCents, time_cost_complete: costComplete, time_by_part: timeByPart, time_guard: await dayGuardInfo(env.DB, user.id) });
      }

      // Detail confidentiel du coût de temps (coût horaire visible superviseur uniquement).
      const orgDossierCostMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/cost$/);
      if (orgDossierCostMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        if (!await orgCanAccessDossier(user, orgDossierCostMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { results: rows } = await env.DB.prepare("SELECT te.task_id, COALESCE(t.label, 'Tâche supprimée') AS task_label, te.user_id, u.full_name, u.role, u.role_label, u.hourly_cost_cents, COALESCE(SUM(te.duration_seconds), 0) AS seconds FROM org_time_entries te JOIN org_users u ON u.id = te.user_id LEFT JOIN org_tasks t ON t.id = te.task_id WHERE te.dossier_id = ? AND te.stopped_at IS NOT NULL GROUP BY te.task_id, COALESCE(t.label, 'Tâche supprimée'), te.user_id, u.full_name, u.role, u.role_label, u.hourly_cost_cents ORDER BY task_label, seconds DESC").bind(orgDossierCostMatch[1]).all();
        const time_cost_by_user = (rows as any[]).map(r => {
          const seconds = Number(r.seconds) || 0;
          const rate = r.hourly_cost_cents == null ? null : Number(r.hourly_cost_cents);
          return { task_id: r.task_id, task_label: r.task_label, user_id: r.user_id, full_name: r.full_name, role: r.role, role_label: r.role_label || r.role, seconds, hourly_cost_cents: rate, cost_cents: rate == null ? null : Math.round(rate * seconds / 3600) };
        });
        const time_cost_complete = time_cost_by_user.every(r => r.hourly_cost_cents !== null);
        return json({ time_cost_by_user, total_time_cost_cents: time_cost_complete ? time_cost_by_user.reduce((s, r) => s + (r.cost_cents || 0), 0) : null, time_cost_complete });
      }

      const orgDossierNormMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/norms$/);
      if (orgDossierNormMatch && method === 'PUT') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        const dossierId = orgDossierNormMatch[1];
        const d = await env.DB.prepare('SELECT d.id FROM org_dossiers d JOIN org_clients c ON c.id = d.client_id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first();
        if (!d) return json({ error: 'Dossier non trouvé' }, 404);
        const { task_label, norm_seconds } = await request.json() as any;
        const label = String(task_label || '').trim();
        if (!label) return json({ error: 'Libellé tâche requis' }, 400);
        if (norm_seconds !== null && (!Number.isInteger(norm_seconds) || norm_seconds < 60 || norm_seconds > 86400 * 30)) return json({ error: 'Norme invalide (1 minute à 30 jours)' }, 400);
        if (norm_seconds === null) await env.DB.prepare('DELETE FROM org_dossier_task_norms WHERE dossier_id = ? AND task_label = ?').bind(dossierId, label).run();
        else await env.DB.prepare("INSERT INTO org_dossier_task_norms (dossier_id, task_label, norm_seconds, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(dossier_id, task_label) DO UPDATE SET norm_seconds=excluded.norm_seconds, updated_by=excluded.updated_by, updated_at=excluded.updated_at").bind(dossierId, label, norm_seconds, user.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'dossier_task_norm_updated', 'dossier', dossierId, JSON.stringify({ task_label: label, norm_seconds })).run();
        return json({ ok: true, task_label: label, norm_seconds });
      }

      // --- ORG: JOURNAL DES AJUSTEMENTS DE NORME (traçabilité « qui a changé quoi ») ---
      if (path === '/api/org/norms/audit' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        const { results } = await env.DB.prepare(
          "SELECT a.id, a.user_id, a.user_name, a.details, a.created_at, d.id AS dossier_id, c.name AS client_name FROM org_audit_log a LEFT JOIN org_dossiers d ON a.target_type = 'dossier' AND a.target_id = d.id LEFT JOIN org_clients c ON d.client_id = c.id WHERE a.organization_id = ? AND a.action = 'dossier_task_norm_updated' ORDER BY a.created_at DESC LIMIT 50",
        ).bind(user.organization_id).all();
        const entries = (results as any[]).map(r => {
          let details: any = {};
          try { details = JSON.parse(r.details || '{}'); } catch { /* details non JSON : on garde le brut */ }
          return {
            id: r.id, user_id: r.user_id, user_name: r.user_name, created_at: r.created_at,
            dossier_id: r.dossier_id || null, client_name: r.client_name || null,
            task_label: details.task_label || null, norm_seconds: details.norm_seconds ?? null,
          };
        });
        return json(entries);
      }

      // --- ORG: DEPASSEMENTS DE NORME (lecture seule : taches au-dessus de leur norme effective) ---
      if (path === '/api/org/norms/overages' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        const { results } = await env.DB.prepare(
          `SELECT t.id AS task_id, t.label AS task_label, t.dossier_id, d.exercice, t.month AS task_month, c.name AS client_name, COALESCE(t.total_time_seconds, 0) AS total_time_seconds, COALESCE(n.norm_seconds, t.norm_seconds) AS effective_norm, COALESCE(t.total_time_seconds, 0) - COALESCE(n.norm_seconds, t.norm_seconds) AS gap_seconds, t.late_reason, au.full_name AS assigned_name, dc.full_name AS dossier_comptable_name, du.full_name AS done_by_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id LEFT JOIN org_dossier_task_norms n ON n.dossier_id = t.dossier_id AND n.task_label = t.label LEFT JOIN org_users au ON t.assigned_comptable_id = au.id LEFT JOIN org_users dc ON ${dossierComp()} = dc.id LEFT JOIN org_users du ON t.done_by = du.id WHERE c.organization_id = ? AND t.hidden = 0 AND COALESCE(n.norm_seconds, t.norm_seconds) IS NOT NULL AND COALESCE(t.total_time_seconds, 0) > COALESCE(n.norm_seconds, t.norm_seconds) ORDER BY gap_seconds DESC LIMIT 100`,
        ).bind(user.organization_id).all();
        // Qui a reellement pointe du temps sur chaque tache (les comptables qui ont travaille dessus)
        const rows = results as any[];
        const workersByTask = new Map<string, string[]>();
        for (const chunk of chunkIds(rows.map(r => r.task_id))) {
          if (!chunk.length) continue;
          const { results: workers } = await env.DB.prepare(
            `SELECT DISTINCT te.task_id, u.full_name FROM org_time_entries te JOIN org_users u ON u.id = te.user_id WHERE te.task_id IN (${chunk.map(() => '?').join(',')})`,
          ).bind(...chunk).all();
          for (const w of workers as any[]) {
            const arr = workersByTask.get(w.task_id) || [];
            if (!arr.includes(w.full_name)) arr.push(w.full_name);
            workersByTask.set(w.task_id, arr);
          }
        }
        // Depuis quand chaque tache depasse-t-elle la norme : cumul chronologique
        // des pointages, premiere entree qui franchit la norme effective (lecture
        // seule ; entree sans duree = 0, entree en cours non comptee).
        const normByTask = new Map(rows.map(r => [r.task_id, Number(r.effective_norm || 0)]));
        const overSinceByTask = new Map<string, number | null>();
        for (const chunk of chunkIds(rows.map(r => r.task_id))) {
          if (!chunk.length) continue;
          const { results: ents } = await env.DB.prepare(
            `SELECT te.task_id, te.started_at, te.duration_seconds FROM org_time_entries te WHERE te.task_id IN (${chunk.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = te.task_id AND tc.user_id = te.user_id) AND (te.note IS NULL OR te.note NOT LIKE 'Validation%') ORDER BY te.task_id, te.started_at`,
          ).bind(...chunk).all();
          const cum = new Map<string, number>();
          for (const e of ents as any[]) {
            if (overSinceByTask.has(e.task_id)) continue; // depassement deja localise
            const total = (cum.get(e.task_id) || 0) + Number(e.duration_seconds || 0);
            cum.set(e.task_id, total);
            if (total > (normByTask.get(e.task_id) || 0)) {
              // started_at = datetime('now') SQLite = UTC
              const ms = Date.parse(String(e.started_at).replace(' ', 'T') + 'Z');
              overSinceByTask.set(e.task_id, isNaN(ms) ? null : Math.max(0, Math.floor((Date.now() - ms) / 86400000)));
            }
          }
        }
        return json(rows.map(r => ({ ...r, workers: workersByTask.get(r.task_id) || [], over_since_days: overSinceByTask.has(r.task_id) ? overSinceByTask.get(r.task_id) : null })));
      }

      // --- ORG: TRANSFERT DE DOSSIER — autre comptable (override du client) ---
      if (orgDossierGetMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const dossier = await env.DB.prepare('SELECT d.id, d.client_id, ' + dossierComp() + ' as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(orgDossierGetMatch[1], user.organization_id).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        const body = await request.json().catch(() => ({})) as any;
        const compId = body?.assigned_comptable_id || null;
        if (compId) {
          const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = 'comptable' OR role_label = 'manager') AND is_active = 1").bind(compId, user.organization_id).first();
          if (!comp) return json({ error: 'Comptable introuvable' }, 400);
        }
        await env.DB.prepare('UPDATE org_dossiers SET assigned_comptable_id = ? WHERE id = ?').bind(compId, orgDossierGetMatch[1]).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'dossier_reassigned\', \'dossier\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgDossierGetMatch[1], JSON.stringify({ old: dossier.comptable_id, new: compId })).run();
        return json({ ok: true, comptable_id: compId });
      }

      // --- ORG: MASQUER / RESTAURER la tache optionnelle « Reporting mensuel » ---
      const orgReportingMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/reporting\/(hide|restore)$/);
      if (orgReportingMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgReportingMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const dossierId = orgReportingMatch[1];
        const mode = orgReportingMatch[2];
        const LABEL = 'Reporting mensuel';
        const dRow = await env.DB.prepare('SELECT d.id, c.organization_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ?').bind(dossierId).first() as any;
        if (!dRow) return json({ error: 'Dossier non trouvé' }, 404);
        let changes = 0, created = 0;
        if (mode === 'hide') {
          // Masquage : statuts + heures conservés, simplement exclus des compteurs
          const r = await env.DB.prepare('UPDATE org_tasks SET hidden = 1 WHERE dossier_id = ? AND label = ? AND hidden = 0').bind(dossierId, LABEL).run();
          changes = (r as any)?.meta?.changes || 0;
        } else {
          const r = await env.DB.prepare('UPDATE org_tasks SET hidden = 0 WHERE dossier_id = ? AND label = ? AND hidden = 1').bind(dossierId, LABEL).run();
          changes = (r as any)?.meta?.changes || 0;
          const { results: still } = await env.DB.prepare('SELECT 1 AS x FROM org_tasks WHERE dossier_id = ? AND label = ? LIMIT 1').bind(dossierId, LABEL).all();
          if (!still.length) {
            // Tâche totalement absente du dossier : on la (re)crée depuis le modèle, sur les 12 mois
            const tmpl = await env.DB.prepare('SELECT * FROM org_task_templates WHERE organization_id = ? AND label = ? ORDER BY order_index LIMIT 1').bind(dRow.organization_id, LABEL).first() as any;
            const maxRow = await env.DB.prepare('SELECT COALESCE(MAX(order_index), 0) + 1 as mx FROM org_tasks WHERE dossier_id = ?').bind(dossierId).first() as any;
            const orderIdx = tmpl?.order_index || maxRow?.mx || 1;
            for (let m = 1; m <= 12; m++) {
              await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, order_index, month, export_scope, hidden, created_at) VALUES (?, ?, ?, \'a_faire\', ?, ?, ?, 0, datetime(\'now\'))').bind(genId(), dossierId, LABEL, orderIdx, m, tmpl?.export_scope || null).run();
              created++;
            }
            changes = created;
          }
        }
        await orgRecalcProgress(env.DB, dossierId);
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), dRow.organization_id, user.id, user.full_name, mode === 'hide' ? 'task_hidden' : 'task_restored', 'dossier', dossierId, JSON.stringify({ label: LABEL, count: changes, created })).run();
        const reporting2 = await env.DB.prepare("SELECT COUNT(*) as total, SUM(CASE WHEN hidden = 1 THEN 1 ELSE 0 END) as hidden FROM org_tasks WHERE dossier_id = ? AND label = 'Reporting mensuel'").bind(dossierId).first() as any;
        return json({ ok: true, mode, count: changes, created, reporting: { total: reporting2?.total || 0, hidden: reporting2?.hidden || 0 } });
      }

      // --- ORG: RENFORT — ouvrir un acces temporaire a un dossier (expert/manager) ---
      const orgGrantsMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/grants$/);
      if (orgGrantsMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const dossierId = orgGrantsMatch[1];
        const dossier = await env.DB.prepare('SELECT d.id, d.client_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        const body = await request.json() as any;
        const { granted_to } = body;
        if (!granted_to) return json({ error: 'granted_to requis' }, 400);
        const selfService = !isSupervisor(user.role);
        let grantDays = body.days === undefined || body.days === null ? 7 : Number(body.days);
        let reason = String(body.reason || '').trim();
        let expiresAt: string | null = null;
        let targetName = '';
        if (selfService) {
          // Le comptable choisit lui-meme les dossiers du client sur lequel il a
          // deja un renfort actif : on reprend la duree et l'echeance du renfort source.
          if (user.role !== 'comptable' || granted_to !== user.id) return json({ error: 'Seul un expert/manager peut ouvrir un renfort pour un autre comptable' }, 403);
          const src = await env.DB.prepare(`SELECT g.days, g.expires_at FROM org_dossier_grants g JOIN org_dossiers d ON g.dossier_id = d.id WHERE g.granted_to = ? AND d.client_id = ? AND g.dossier_id <> ? AND ${ORG_GRANT_ACTIVE} LIMIT 1`).bind(user.id, dossier.client_id, dossierId).first() as any;
          if (!src) return json({ error: 'Accès non autorisé à ce client' }, 403);
          grantDays = src.days;
          expiresAt = src.expires_at;
          reason = reason || 'Renfort : dossier choisi par le comptable';
          targetName = user.full_name;
        } else {
          if (![1, 3, 7, 14, 30, 180, 365, 0].includes(grantDays)) return json({ error: 'Durée invalide (1, 3, 7, 14, 30, 180, 365 jours ou à vie)' }, 400);
          if (!reason) return json({ error: 'Motif du renfort requis' }, 400);
          const target = await env.DB.prepare('SELECT id, full_name FROM org_users WHERE id = ? AND organization_id = ? AND role = ? AND is_active = 1').bind(granted_to, user.organization_id, 'comptable').first() as any;
          if (!target) return json({ error: 'Comptable introuvable' }, 400);
          targetName = target.full_name;
        }
        const dup = await env.DB.prepare(`SELECT 1 AS x FROM org_dossier_grants WHERE dossier_id = ? AND granted_to = ? AND ${ORG_GRANT_ACTIVE}`).bind(dossierId, granted_to).first();
        if (dup) return json({ error: 'Accès déjà ouvert pour ce comptable' }, 400);
        const id = genId();
        if (selfService && expiresAt) {
          await env.DB.prepare('INSERT INTO org_dossier_grants (id, dossier_id, granted_to, granted_by, reason, days, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, dossierId, granted_to, user.id, reason, grantDays, expiresAt).run();
        } else {
          // days = 0 : acces a vie (sentinel accepte par ORG_GRANT_ACTIVE : expires_at > maintenant)
          const expiresSql = grantDays === 0 ? `'9999-12-31 23:59:59'` : `datetime('now', '+${grantDays} days')`;
          await env.DB.prepare(`INSERT INTO org_dossier_grants (id, dossier_id, granted_to, granted_by, reason, days, expires_at) VALUES (?, ?, ?, ?, ?, ?, ${expiresSql})`).bind(id, dossierId, granted_to, user.id, reason, grantDays).run();
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'grant_created', 'dossier', dossierId, JSON.stringify({ granted_to, granted_to_name: targetName, days: grantDays, reason, self_service: selfService })).run();
        return json({ id, dossier_id: dossierId, granted_to, granted_to_name: targetName, days: grantDays, reason }, 201);
      }      if (orgGrantsMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé à l\'expert/manager' }, 403);
        const { results } = await env.DB.prepare(`SELECT g.*, u.full_name as granted_to_name, ub.full_name as granted_by_name FROM org_dossier_grants g LEFT JOIN org_users u ON g.granted_to = u.id LEFT JOIN org_users ub ON g.granted_by = ub.id WHERE g.dossier_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')) ORDER BY g.created_at DESC`).bind(orgGrantsMatch[1]).all();
        return json(results);
      }

      // --- ORG: RENFORT — revoquer un acces ---
      const orgGrantRevokeMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/grants\/([^/]+)$/);
      if (orgGrantRevokeMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé à l\'expert/manager' }, 403);
        const g = await env.DB.prepare(`SELECT * FROM org_dossier_grants WHERE id = ? AND dossier_id = ? AND ${ORG_GRANT_ACTIVE}`).bind(orgGrantRevokeMatch[2], orgGrantRevokeMatch[1]).first() as any;
        if (!g) return json({ error: 'Grant introuvable ou déjà expiré' }, 404);
        await env.DB.prepare("UPDATE org_dossier_grants SET revoked_at = datetime('now') WHERE id = ?").bind(g.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'grant_revoked', 'dossier', g.dossier_id, JSON.stringify({ grant_id: g.id, granted_to: g.granted_to, reason: g.reason })).run();
        return json({ ok: true });
      }

      // --- ORG: RENFORT — tous les acces temporaires actifs du cabinet (expert/manager) ---
      if (path === '/api/org/grants' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorise' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Reserve a l\'expert/manager' }, 403);
        const { results } = await env.DB.prepare(`SELECT g.id, g.dossier_id, d.client_id, d.exercice, d.status, c.name as client_name, g.granted_to, u.full_name as granted_to_name, ub.full_name as granted_by_name, g.reason, g.days, g.expires_at, g.created_at FROM org_dossier_grants g JOIN org_dossiers d ON g.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id LEFT JOIN org_users u ON g.granted_to = u.id LEFT JOIN org_users ub ON g.granted_by = ub.id WHERE c.organization_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')) ORDER BY g.created_at DESC LIMIT 200`).bind(user.organization_id).all();
        return json(results);
      }

      // --- ORG: RENFORT — mes dossiers en renfort (comptable) ---
      if (path === '/api/org/grants/mine' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const { results } = await env.DB.prepare(`SELECT g.id, g.dossier_id, d.client_id, g.reason, g.days, g.expires_at, g.created_at, d.exercice, d.status, c.name as client_name, ub.full_name as granted_by_name FROM org_dossier_grants g JOIN org_dossiers d ON g.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id LEFT JOIN org_users ub ON g.granted_by = ub.id WHERE g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')) ORDER BY g.created_at DESC`).bind(user.id).all();
        return json(results);
      }

      // --- ORG: COLLABORATEURS — comptables taguables sur une tache ---
      const orgCollabEligibleMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/collaborators\/eligible$/);
      if (orgCollabEligibleMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const dossierId = orgCollabEligibleMatch[1];
        if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        const dossier = await env.DB.prepare('SELECT d.id, ' + dossierComp() + ' as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        const { results: comps } = await env.DB.prepare("SELECT id, full_name FROM org_users WHERE organization_id = ? AND role IN ('comptable','expert','manager') AND is_active = 1 AND id != ? ORDER BY full_name").bind(user.organization_id, user.id).all();
        const { results: gr } = await env.DB.prepare(`SELECT granted_to FROM org_dossier_grants WHERE dossier_id = ? AND ${ORG_GRANT_ACTIVE}`).bind(dossierId).all();
        const granted = new Set((gr as any[]).map((r: any) => r.granted_to));
        return json((comps as any[]).map(c => ({ id: c.id, full_name: c.full_name, has_access: c.id === dossier.comptable_id || granted.has(c.id) })));
      }

      // --- ORG: COLLABORATEUR — taguer un comptable sur une tache (acces auto au dossier) ---
      const orgCollabAddMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/collaborators$/);
      if (orgCollabAddMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const [dossierId, taskId] = [orgCollabAddMatch[1], orgCollabAddMatch[2]];
        if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        const dossier = await env.DB.prepare('SELECT d.id, d.exercice, c.name as client_name, ' + dossierComp() + ' as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        const task = await env.DB.prepare('SELECT id, label FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(taskId, dossierId).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        const body = await request.json() as any;
        const targetId = body?.user_id;
        if (!targetId) return json({ error: 'Comptable requis' }, 400);
        if (targetId === user.id) return json({ error: 'Vous êtes déjà sur cette tâche' }, 400);
        const target = await env.DB.prepare("SELECT id, full_name FROM org_users WHERE id = ? AND organization_id = ? AND role IN ('comptable','expert','manager') AND is_active = 1").bind(targetId, user.organization_id).first() as any;
        if (!target) return json({ error: 'Comptable introuvable' }, 400);
        const dup = await env.DB.prepare('SELECT 1 AS x FROM org_task_collaborators WHERE task_id = ? AND user_id = ?').bind(taskId, targetId).first();
        if (dup) return json({ error: 'Déjà collaborateur sur cette tâche' }, 400);
        // Option 1 : le tag n'ouvre PAS de renfort/duree. Le comptable tague peut
        // ouvrir le dossier et pointer son temps sur ses taches TANT QUE le tag existe.
        await env.DB.prepare('INSERT INTO org_task_collaborators (task_id, user_id, added_by) VALUES (?, ?, ?)').bind(taskId, targetId, user.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_collab_added', 'task', taskId, JSON.stringify({ dossier_id: dossierId, user_id: targetId, user_name: target.full_name })).run();
        // Notification immediate au comptable tague (cloche + compteur non-lus)
        const notifMsg = `👥 ${user.full_name} vous a tagué sur « ${String(task.label).slice(0, 120)} » — ${dossier.client_name} · exercice ${dossier.exercice}`;
        await env.DB.prepare('INSERT INTO org_notifications (id, user_id, dossier_id, message) VALUES (?, ?, ?, ?)').bind(genId(), targetId, dossierId, notifMsg).run();
        return json({ ok: true, collaborator: { user_id: targetId, full_name: target.full_name }, grant_created: false, expires_at: null }, 201);
      }

      // --- ORG: COLLABORATEUR — retirer le tag (et l'acces auto s'il n'en reste aucun) ---
      const orgCollabDelMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/collaborators\/([^/]+)$/);
      if (orgCollabDelMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const [dossierId, taskId, targetId] = [orgCollabDelMatch[1], orgCollabDelMatch[2], orgCollabDelMatch[3]];
        if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        const row = await env.DB.prepare('SELECT 1 AS x FROM org_task_collaborators WHERE task_id = ? AND user_id = ? AND task_id IN (SELECT id FROM org_tasks WHERE dossier_id = ?)').bind(taskId, targetId, dossierId).first();
        if (!row) return json({ error: 'Collaborateur introuvable' }, 404);
        await env.DB.prepare('DELETE FROM org_task_collaborators WHERE task_id = ? AND user_id = ?').bind(taskId, targetId).run();
        let grantRevoked = false;
        const { results: others } = await env.DB.prepare('SELECT tc.task_id FROM org_task_collaborators tc JOIN org_tasks t ON t.id = tc.task_id WHERE tc.user_id = ? AND t.dossier_id = ?').bind(targetId, dossierId).all();
        // Legacy : un grant ouvert par un ancien tag n'est plus utile s'il ne reste aucun tag
        if ((others as any[]).length === 0) {
          const g = await env.DB.prepare(`SELECT id FROM org_dossier_grants WHERE dossier_id = ? AND granted_to = ? AND granted_by = ? AND reason LIKE 'Collaboration%' AND ${ORG_GRANT_ACTIVE}`).bind(dossierId, targetId, user.id).first() as any;
          if (g) {
            await env.DB.prepare("UPDATE org_dossier_grants SET revoked_at = datetime('now') WHERE id = ?").bind(g.id).run();
            grantRevoked = true;
            await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'grant_revoked', 'dossier', dossierId, JSON.stringify({ grant_id: g.id, granted_to: targetId, source: 'task_collab_removed' })).run();
          }
        }
        // Plus aucun acces (assigne / renfort / autre tag) ? On arrete ses chronos ouverts
        // sur ce dossier, sinon l'entree resterait ouverte sans possibilité de l'arreter.
        const stillAccess = (others as any[]).length > 0 || await orgCompCanAccessDossier(targetId, dossierId);
        if (!stillAccess) {
          const { results: runnings } = await env.DB.prepare('SELECT id, task_id, started_at FROM org_time_entries WHERE dossier_id = ? AND user_id = ? AND stopped_at IS NULL').bind(dossierId, targetId).all();
          for (const rt of runnings as any[]) {
            const elapsed = Math.floor((Date.now() - new Date(rt.started_at + 'Z').getTime()) / 1000);
            await env.DB.prepare("UPDATE org_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, rt.id).run();
            // Tague en train d'etre retire : son chrono ne rejoint pas le total norme
            // (le row collab du taskId vient d'etre supprime ; tague ailleurs = meme regle)
            const taggedTime = rt.task_id === taskId || await isTaskCollab(rt.task_id, targetId);
            if (!taggedTime) {
              await env.DB.prepare("UPDATE org_tasks SET total_time_seconds = COALESCE(total_time_seconds, 0) + ? WHERE id = ?").bind(elapsed, rt.task_id).run();
            }
            const still = await env.DB.prepare('SELECT 1 AS x FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL').bind(rt.task_id).first();
            if (!still) {
              await env.DB.prepare("UPDATE org_tasks SET timer_started_at = NULL, timer_user_id = NULL WHERE id = ?").bind(rt.task_id).run();
            } else {
              const nxt = await env.DB.prepare('SELECT user_id, started_at FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL ORDER BY started_at, id LIMIT 1').bind(rt.task_id).first() as any;
              if (nxt) await env.DB.prepare("UPDATE org_tasks SET timer_started_at = ?, timer_user_id = ? WHERE id = ?").bind(nxt.started_at, nxt.user_id, rt.task_id).run();
            }
          }
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_collab_removed', 'task', taskId, JSON.stringify({ dossier_id: dossierId, user_id: targetId, grant_revoked: grantRevoked })).run();
        return json({ ok: true, grant_revoked: grantRevoked });
      }

      // --- ORG: MES HEURES — vues days (7j) / month / year : realise vs norme 8h30 lun-ven ---
      if (path === '/api/org/me/hours' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const params = new URL(request.url).searchParams;
        const view = params.get('view') || 'days';
        const exParam = params.get('exercice');
        // Garde-fou : un chrono oublie ne doit pas gonfler la vue "Mes heures".
        await enforceChronoLimits(env.DB, { organizationId: user.organization_id, userId: user.id });
        return json(await buildHoursPayload(env, user.id, view, exParam ? Number(exParam) : null));
      }

      // --- ORG: EXPORT DES HEURES (CSV « ; » + BOM, lisible par Excel FR) ---
      if (path === '/api/org/hours/export' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const sp = new URL(request.url).searchParams;
        const sup = isSupervisor(user.role);
        const yearF = sp.get('year') ? Number(sp.get('year')) : null;
        const monthF = sp.get('month') ? Number(sp.get('month')) : null;
        const exF = sp.get('exercice') ? Number(sp.get('exercice')) : null;
        const dossierF = sp.get('dossier_id');
        // Portee : expert/manager = tout le cabinet (ou un comptable via user_id) ; comptable = ses heures
        const targetUser = sup ? (sp.get('user_id') || null) : user.id;
        const binds: any[] = [user.organization_id];
        let where = 'WHERE c.organization_id = ? AND te.stopped_at IS NOT NULL';
        if (targetUser) { where += ' AND te.user_id = ?'; binds.push(targetUser); }
        if (dossierF) { where += ' AND te.dossier_id = ?'; binds.push(dossierF); }
        if (yearF) { where += " AND strftime('%Y', datetime(te.started_at, '+60 minutes')) = ?"; binds.push(String(yearF)); }
        if (monthF) { where += " AND strftime('%m', datetime(te.started_at, '+60 minutes')) = ?"; binds.push(String(monthF).padStart(2, '0')); }
        if (exF) { where += ' AND d.exercice = ?'; binds.push(exF); }
        const { results } = await env.DB.prepare(
          `SELECT te.started_at, te.stopped_at, te.duration_seconds, te.note, COALESCE(u.full_name, te.user_id) as user_name,
                  t.label as task_label, d.exercice, c.name as client_name, te.dossier_id
           FROM org_time_entries te
           JOIN org_dossiers d ON d.id = te.dossier_id
           JOIN org_clients c ON c.id = d.client_id
           LEFT JOIN org_users u ON u.id = te.user_id
           LEFT JOIN org_tasks t ON t.id = te.task_id
           ${where}
           ORDER BY te.started_at ASC
           LIMIT 10000`
        ).bind(...binds).all();
        const rows = results as any[];
        const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const pad2 = (n: number) => String(n).padStart(2, '0');
        // started_at/stopped_at sont en UTC : on convertit en heure Tunisie (UTC+1)
        const local = (s: any) => {
          if (!s) return '';
          const d = new Date(Date.parse(String(s).replace(' ', 'T') + 'Z') + 3600000);
          return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
        };
        const hm = (sec: number) => {
          const s = Math.max(0, Math.floor(sec || 0));
          return `${Math.floor(s / 3600)}h${pad2(Math.floor((s % 3600) / 60))}`;
        };
        const lines = [['date', 'debut', 'fin', 'duree', 'client', 'dossier', 'exercice', 'tache', 'collaborateur', 'note'].map(esc).join(';')];
        let totalSec = 0;
        for (const r of rows) {
          const secs = Number(r.duration_seconds) || 0;
          totalSec += secs;
          const deb = local(r.started_at);
          lines.push([deb.slice(0, 10), deb, local(r.stopped_at), hm(secs), r.client_name, r.dossier_id, r.exercice, r.task_label || '', r.user_name, r.note || ''].map(esc).join(';'));
        }
        lines.push(['', '', '', 'TOTAL', '', '', '', '', '', hm(totalSec)].map(esc).join(';'));
        const csv = '\uFEFF' + lines.join('\r\n');
        const fname = `heures_${exF || yearF || 'tout'}${monthF ? '-' + pad2(monthF) : ''}${targetUser ? '' : '_cabinet'}.csv`;
        return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"`, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } });
      }

      // --- ORG: MES TACHES RECENTES (dashboard) — nouvelles tâches des dossiers accessibles ---
      if (path === '/api/org/me/tasks/recent' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const params = new URL(request.url).searchParams;
        const days = Math.max(1, Math.min(90, Number(params.get('days')) || 30));
        // ?exercice=YYYY : filtre cote SQL (avant le LIMIT, sinon la carte se vide)
        const exParam = params.get('exercice');
        const exSel = exParam ? Number(exParam) : null;
        const access = isSupervisor(user.role)
          ? 'c.organization_id = ?'
          : "(c.organization_id = ? AND (" + dossierComp() + " = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))) OR EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = t.id AND tc.user_id = ?)))";
        const binds: any[] = isSupervisor(user.role) ? [user.organization_id] : [user.organization_id, user.id, user.id, user.id];
        const { results } = await pgAll(env, `SELECT t.id, t.label, t.status, t.created_at, t.due_date, d.id as dossier_id, d.exercice, d.status as dossier_status, c.name as client_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE ${access} AND t.hidden = 0 AND t.created_by IS NOT NULL AND t.created_at >= datetime('now', '-' || ? || ' days') ${exSel ? 'AND d.exercice = ?' : ''} ORDER BY t.created_at DESC, t.id DESC LIMIT 10`, ...binds, days, ...(exSel ? [exSel] : []));
        // Tague sur ces taches ? (badge « Tagué par X » cote comptable)
        const tagByTask = new Map<string, string | null>();
        for (const chunk of chunkIds((results as any[]).map(t => t.id))) {
          if (!chunk.length) continue;
          const { results: tagRows } = await env.DB.prepare(
            `SELECT tc.task_id, u.full_name AS added_by_name FROM org_task_collaborators tc LEFT JOIN org_users u ON u.id = tc.added_by WHERE tc.user_id = ? AND tc.task_id IN (${chunk.map(() => '?').join(',')})`,
          ).bind(user.id, ...chunk).all();
          for (const r of tagRows as any[]) tagByTask.set(r.task_id, r.added_by_name || null);
        }
        // J-x rapporté à la date en Tunisie (UTC+1)
        const today = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
        const tasks = (results as any[]).map(t => ({
          ...t,
          days_left: t.due_date ? Math.round((Date.parse(t.due_date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null,
          is_tagged: tagByTask.has(t.id),
          tagged_by_name: tagByTask.get(t.id) ?? null,
        }));
        return json({ tasks, days });
      }

      // --- ORG: TAGS RECUS (collaboration) — toast (2j) + carte dashboard (30j) ---
      if (path === '/api/org/me/tags/recent' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const params = new URL(request.url).searchParams;
        const days = Math.max(1, Math.min(90, Number(params.get('days')) || 2));
        const limit = Math.max(1, Math.min(100, Number(params.get('limit')) || 30));
        const { results } = await env.DB.prepare(
          `SELECT tc.task_id, tc.created_at AS tagged_at, t.label AS task_label, t.status AS task_status, t.dossier_id, d.exercice, c.name AS client_name, u.full_name AS tagged_by_name
           FROM org_task_collaborators tc
           JOIN org_tasks t ON t.id = tc.task_id
           JOIN org_dossiers d ON d.id = t.dossier_id
           JOIN org_clients c ON c.id = d.client_id
           LEFT JOIN org_users u ON u.id = tc.added_by
           WHERE tc.user_id = ? AND t.hidden = 0 AND tc.created_at >= datetime('now', '-' || ? || ' days')
           ORDER BY tc.created_at DESC LIMIT ?`,
        ).bind(user.id, days, limit).all();
        // Pointage direct depuis la carte Collaboration : mon temps deja saisi sur
        // chaque tache + mon chrono ouvert (meme si le dossier n'est pas ouvert).
        const rows = (results as any[]) || [];
        const myTime = new Map<string, { secs: number; running: string | null }>();
        for (const chunk of chunkIds(rows.map(r => r.task_id))) {
          if (!chunk.length) continue;
          const { results: timeRows } = await env.DB.prepare(
            `SELECT task_id, SUM(CASE WHEN stopped_at IS NOT NULL THEN COALESCE(duration_seconds, 0) ELSE 0 END) AS secs, MAX(CASE WHEN stopped_at IS NULL THEN started_at END) AS running
             FROM org_time_entries WHERE user_id = ? AND task_id IN (${chunk.map(() => '?').join(',')}) GROUP BY task_id`,
          ).bind(user.id, ...chunk).all();
          for (const tr of timeRows as any[]) myTime.set(tr.task_id, { secs: Number(tr.secs || 0), running: tr.running || null });
        }
        const tags = rows.map(r => {
          const mt = myTime.get(r.task_id);
          return { ...r, my_seconds: mt?.secs || 0, my_timer_started_at: mt?.running || null };
        });
        return json({ tags, days });
      }

      // --- ORG: MES TACHES TRANSVERSES (filtres status/retard/assignation/recherche) ---
      if (path === '/api/org/me/tasks' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const params = new URL(request.url).searchParams;
        const VALID_STATUS = ['a_faire', 'en_cours', 'a_verifier', 'fait', 'bloque_client'];
        const statusSel = VALID_STATUS.includes(params.get('status') || '') ? params.get('status') : null;
        const overdue = params.get('overdue') === '1';
        const mine = params.get('mine') === '1';
        const q = (params.get('q') || '').trim();
        const exParam = params.get('exercice');
        const exSel = exParam ? Number(exParam) : null;
        const limit = Math.max(10, Math.min(300, Number(params.get('limit')) || 100));
        const access = isSupervisor(user.role)
          ? 'c.organization_id = ?'
          : "(c.organization_id = ? AND (" + dossierComp() + " = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))) OR EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = t.id AND tc.user_id = ?)))";
        const binds: any[] = isSupervisor(user.role) ? [user.organization_id] : [user.organization_id, user.id, user.id, user.id];
        let where = `WHERE ${access} AND t.hidden = 0`;
        if (statusSel) { where += ' AND t.status = ?'; binds.push(statusSel); }
        if (overdue) { where += " AND t.due_date IS NOT NULL AND t.due_date < date('now') AND t.status != 'fait'"; }
        if (mine) { where += ' AND (t.assigned_comptable_id = ? OR t.done_by = ? OR EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = t.id AND tc.user_id = ?))'; binds.push(user.id, user.id, user.id); }
        if (q) { where += ' AND (t.label LIKE ? OR c.name LIKE ?)'; binds.push(`%${q}%`, `%${q}%`); }
        if (exSel) { where += ' AND d.exercice = ?'; binds.push(exSel); }
        const { results } = await env.DB.prepare(`SELECT t.id, t.label, t.status, t.blocked_reason, t.due_date, t.verify_due_at, t.created_at, t.updated_at, t.assigned_comptable_id, t.done_by, d.id as dossier_id, d.exercice, d.status as dossier_status, c.name as client_name, (SELECT full_name FROM org_users WHERE id = t.assigned_comptable_id) as assigned_comptable_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id ${where} ORDER BY t.status = 'a_verifier' DESC, (t.due_date IS NULL), t.due_date ASC, t.updated_at DESC LIMIT ?`).bind(...binds, limit).all();
        // Tague sur ces taches ? (collaboration inter-comptables) : qui m'a tague
        const tagByTask = new Map<string, string | null>();
        for (const chunk of chunkIds((results as any[]).map(t => t.id))) {
          if (!chunk.length) continue;
          const { results: tagRows } = await env.DB.prepare(
            `SELECT tc.task_id, u.full_name AS added_by_name FROM org_task_collaborators tc LEFT JOIN org_users u ON u.id = tc.added_by WHERE tc.user_id = ? AND tc.task_id IN (${chunk.map(() => '?').join(',')})`,
          ).bind(user.id, ...chunk).all();
          for (const r of tagRows as any[]) tagByTask.set(r.task_id, r.added_by_name || null);
        }
        const today = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
        const tasks = (results as any[]).map(t => ({
          ...t,
          days_left: t.due_date ? Math.round((Date.parse(t.due_date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null,
          is_tagged: tagByTask.has(t.id),
          tagged_by_name: tagByTask.get(t.id) ?? null,
        }));
        return json({ tasks });
      }

      // --- ORG: FEUILLE DE TEMPS HEBDOMADAIRE (lun-dim) ---
      if (path === '/api/org/me/timesheet' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autoris�' }, 401);
        const params = new URL(request.url).searchParams;
        const dateParam = params.get('date') || new Date(Date.now() + 3600000).toISOString().slice(0, 10);
        const d = new Date(dateParam + 'T00:00:00Z');
        const dow = d.getUTCDay();
        const mondayOffset = dow === 0 ? -6 : 1 - dow;
        d.setUTCDate(d.getUTCDate() + mondayOffset);
        const monday = d.toISOString().slice(0, 10);
        const mNext = new Date(d.getTime() + 7 * 86400000).toISOString().slice(0, 10);
        const { results: rows } = await env.DB.prepare(
          `SELECT date(datetime(te.started_at, '+60 minutes')) AS day, te.task_id, COALESCE(t.label, 'Tâche supprimée') AS task_label, te.dossier_id, c.name AS client_name, COALESCE(SUM(te.duration_seconds), 0) AS seconds, t.norm_seconds AS task_norm_seconds, t.late_reason AS late_reason, COALESCE(n.norm_seconds, t.norm_seconds) AS effective_norm_seconds FROM org_time_entries te LEFT JOIN org_tasks t ON t.id = te.task_id LEFT JOIN org_dossiers dd ON dd.id = te.dossier_id LEFT JOIN org_clients c ON c.id = dd.client_id LEFT JOIN org_dossier_task_norms n ON n.dossier_id = te.dossier_id AND n.task_label = t.label WHERE te.user_id = ? AND te.stopped_at IS NOT NULL AND date(datetime(te.started_at, '+60 minutes')) >= ? AND date(datetime(te.started_at, '+60 minutes')) < ? GROUP BY day, te.task_id, te.dossier_id, COALESCE(t.label, 'Tâche supprimée'), c.name, t.norm_seconds, t.late_reason, COALESCE(n.norm_seconds, t.norm_seconds)`
        ).bind(user.id, monday, mNext).all();
        const { results: irows } = await env.DB.prepare(
          `SELECT date(datetime(started_at, '+60 minutes')) AS day, category, COALESCE(SUM(duration_seconds), 0) AS seconds FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL AND date(datetime(started_at, '+60 minutes')) >= ? AND date(datetime(started_at, '+60 minutes')) < ? GROUP BY day, category`
        ).bind(user.id, monday, mNext).all();
        const days: any[] = [];
        for (let i = 0; i < 7; i++) {
          const dd = new Date(d.getTime() + i * 86400000).toISOString().slice(0, 10);
          const tasks = (rows as any[]).filter(r => r.day === dd).map(r => ({
            task_id: r.task_id, task_label: r.task_label, dossier_id: r.dossier_id, client_name: r.client_name, seconds: Number(r.seconds) || 0,
            task_norm_seconds: r.task_norm_seconds == null ? null : Number(r.task_norm_seconds),
            effective_norm_seconds: r.effective_norm_seconds == null ? null : Number(r.effective_norm_seconds),
            late_reason: r.late_reason || null,
          }));
          const internal = (irows as any[]).filter(r => r.day === dd).map(r => ({ category: r.category, seconds: Number(r.seconds) || 0 }));
          const total = tasks.reduce((s: number, t: any) => s + t.seconds, 0) + internal.reduce((s: number, t: any) => s + t.seconds, 0);
          days.push({ date: dd, total_seconds: total, tasks, internal });
        }
        return json({ monday, sunday: new Date(d.getTime() + 6 * 86400000).toISOString().slice(0, 10), days });
      }

      // --- ORG: MES CHRONOS ACTIFS (comptable) ---
      if (path === '/api/org/me/timers' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autoris�' }, 401);
        const { results } = await env.DB.prepare(`SELECT te.task_id, te.started_at, t.label as task_label, d.id as dossier_id, c.name as client_name, d.exercice FROM org_time_entries te JOIN org_tasks t ON t.id = te.task_id JOIN org_dossiers d ON d.id = te.dossier_id JOIN org_clients c ON c.id = d.client_id WHERE te.user_id = ? AND te.stopped_at IS NULL ORDER BY te.started_at DESC`).bind(user.id).all();
        return json({ timers: results || [] });
      }

      // --- ORG: TACHES EN ATTENTE DE VERIFICATION (expert/manager) ---
      if (path === '/api/org/tasks/verify' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        const exParam = new URL(request.url).searchParams.get('exercice');
        const exSel = exParam ? Number(exParam) : null;
        const { results } = await env.DB.prepare(`SELECT t.id, t.label, t.status, t.verify_due_at, t.due_date, t.created_at, t.updated_at, t.dossier_id, d.exercice, c.name as client_name, t.done_by, du.full_name as done_by_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id LEFT JOIN org_users du ON t.done_by = du.id WHERE c.organization_id = ? AND t.status = 'a_verifier' AND t.hidden = 0${exSel ? ' AND d.exercice = ?' : ''} ORDER BY (t.verify_due_at IS NULL), t.verify_due_at ASC, t.updated_at DESC LIMIT 50`).bind(user.organization_id, ...(exSel ? [exSel] : [])).all();
        const tasks = (results as any[]).map(t => ({
          ...t,
          // heures restantes avant le delai de validation (negatif = delai depasse)
          verify_left_hours: t.verify_due_at ? Math.round(((Date.parse(String(t.verify_due_at).replace(' ', 'T') + 'Z') - Date.now()) / 3600000) * 10) / 10 : null,
        }));
        return json({ tasks });
      }

      // --- ORG: DETAIL HEURES D'UN JOUR (expert/manager) — historique complet par jour ---
      const orgCompHoursDayMatch = path.match(/^\/api\/org\/comptables\/([^/]+)\/hours\/day$/);
      if (orgCompHoursDayMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const target = await env.DB.prepare('SELECT id, full_name FROM org_users WHERE id = ? AND organization_id = ?').bind(orgCompHoursDayMatch[1], user.organization_id).first() as any;
        if (!target) return json({ error: 'Comptable introuvable' }, 404);
        const date = String(new URL(request.url).searchParams.get('date') || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'Date invalide (YYYY-MM-DD)' }, 400);
        const { results: taskEntries } = await env.DB.prepare(
          `SELECT te.id, te.started_at, te.stopped_at, te.duration_seconds, te.note, te.task_id,
                  COALESCE(t.label, 'Tâche supprimée') as task_label, c.name as client_name, d.exercice
           FROM org_time_entries te
           LEFT JOIN org_tasks t ON t.id = te.task_id
           LEFT JOIN org_dossiers d ON d.id = te.dossier_id
           LEFT JOIN org_clients c ON c.id = d.client_id
           WHERE te.user_id = ? AND te.stopped_at IS NOT NULL
             AND date(datetime(te.started_at, '+60 minutes')) = ?
           ORDER BY te.started_at ASC`
        ).bind(target.id, date).all();
        const { results: internalEntries } = await env.DB.prepare(
          `SELECT id, started_at, stopped_at, duration_seconds, note, category
           FROM org_internal_time_entries
           WHERE user_id = ? AND stopped_at IS NOT NULL
             AND date(datetime(started_at, '+60 minutes')) = ?
           ORDER BY started_at ASC`
        ).bind(target.id, date).all();
        return json({ user: { id: target.id, full_name: target.full_name }, date, task_entries: taskEntries, internal_entries: internalEntries });
      }

      // --- ORG: HEURES D'UN COMPTABLE (expert/manager) — fiche comptable, memes vues ---
      const orgCompHoursMatch = path.match(/^\/api\/org\/comptables\/([^/]+)\/hours$/);
      if (orgCompHoursMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const target = await env.DB.prepare('SELECT id FROM org_users WHERE id = ? AND organization_id = ?').bind(orgCompHoursMatch[1], user.organization_id).first();
        if (!target) return json({ error: 'Comptable introuvable' }, 404);
        const params = new URL(request.url).searchParams;
        const view = params.get('view') || 'days';
        const exParam = params.get('exercice');
        return json(await buildHoursPayload(env, target.id, view, exParam ? Number(exParam) : null));
      }

      // --- ORG: CLOSE DOSSIER ---
      const orgDossierCloseMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/close$/);
      if (orgDossierCloseMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDossierCloseMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const dossier = await env.DB.prepare('SELECT * FROM org_dossiers WHERE id = ?').bind(orgDossierCloseMatch[1]).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        if (dossier.status === 'cloture') return json({ error: 'Dossier déjà clôturé' }, 400);
        const { results: rawBlocked } = await env.DB.prepare('SELECT label, export_scope FROM org_tasks WHERE dossier_id = ? AND hidden = 0 AND status != \'fait\'').bind(orgDossierCloseMatch[1]).all();
        const clt = await env.DB.prepare('SELECT export_status FROM org_clients WHERE id = ?').bind(dossier.client_id).first() as any;
        const blockedTasks = (rawBlocked as any[]).filter(t => exportScopeKeeps(t.export_scope, clt?.export_status));
        const { force, justification } = await request.json() as any;
        if (blockedTasks.length > 0 && !force) return json({ error: `Clôture impossible — tâches restantes : ${blockedTasks.map((t: any) => t.label).join(', ')}` }, 400);
        if (blockedTasks.length > 0 && force && !isSupervisor(user.role)) return json({ error: 'Seul un expert peut forcer la clôture' }, 403);
        await env.DB.prepare("UPDATE org_dossiers SET status = 'cloture', closed_at = datetime('now'), closed_by = ? WHERE id = ?").bind(user.id, orgDossierCloseMatch[1]).run();
        const details: any = { forced: !!force };
        if (justification) details.justification = justification;
        if (blockedTasks.length > 0) details.blocked_tasks = blockedTasks.map((t: any) => t.label);
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'dossier_closed\', \'dossier\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgDossierCloseMatch[1], JSON.stringify(details)).run();
        return json({ ok: true });
      }

      // --- ORG: TIMER START ---
      const orgTimerStartMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/timer\/start$/);
      if (orgTimerStartMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTimerStartMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const [dossierId, taskId] = [orgTimerStartMatch[1], orgTimerStartMatch[2]];
        // Check task exists
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(taskId, dossierId).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        const body = await request.json().catch(() => ({})) as any;
        const part = 'comptable';
        // Chrono deja actif de CE comptable sur cette tache ? (le chrono est par comptable)
        const mineActive = await env.DB.prepare('SELECT 1 AS x FROM org_time_entries WHERE task_id = ? AND user_id = ? AND stopped_at IS NULL').bind(taskId, user.id).first();
        if (mineActive) return json({ error: 'Votre chrono est déjà en cours sur cette tâche', active: true }, 400);
        // Un seul chrono par comptable : on arrete les autres chronos de CE comptable
        const { results: activeTimers } = await env.DB.prepare('SELECT id, task_id, started_at FROM org_time_entries WHERE user_id = ? AND stopped_at IS NULL').bind(user.id).all();
        for (const at of activeTimers as any[]) {
          const elapsed = Math.floor((Date.now() - new Date(at.started_at + 'Z').getTime()) / 1000);
          await env.DB.prepare("UPDATE org_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, at.id).run();
          // Tague sur cette tache ? Son chrono ne rejoint pas le total norme
          if (!await isTaskCollab(at.task_id, user.id)) {
            await env.DB.prepare("UPDATE org_tasks SET total_time_seconds = COALESCE(total_time_seconds, 0) + ? WHERE id = ?").bind(elapsed, at.task_id).run();
          }
          // Le timer de la tache ne se vide que si plus aucun chrono actif dessus
          const still = await env.DB.prepare('SELECT 1 AS x FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL').bind(at.task_id).first();
          if (!still) await env.DB.prepare("UPDATE org_tasks SET timer_started_at = NULL, timer_user_id = NULL WHERE id = ?").bind(at.task_id).run();
        }
        // Create time entry
        const entryId = genId();
        await env.DB.prepare("INSERT INTO org_time_entries (id, dossier_id, task_id, user_id, started_at, part) VALUES (?, ?, ?, ?, datetime('now'), 'comptable')").bind(entryId, dossierId, taskId, user.id).run();
        // Timer de la tache = 1er chrono actif : un autre comptable peut chronometrer en parallele
        const first = await env.DB.prepare('SELECT user_id, started_at FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL ORDER BY started_at, id LIMIT 1').bind(taskId).first() as any;
        await env.DB.prepare("UPDATE org_tasks SET timer_started_at = ?, timer_user_id = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").bind(first.started_at, first.user_id, user.id, taskId).run();
        // Audit log
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'timer_started', 'task', taskId, JSON.stringify({ dossier_id: dossierId })).run();
        return json({ ok: true, entry_id: entryId, started_at: new Date().toISOString() });
      }

      // --- ORG: TIMER STOP ---
      const orgTimerStopMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/timer\/stop$/);
      if (orgTimerStopMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTimerStopMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const [dossierId, taskId] = [orgTimerStopMatch[1], orgTimerStopMatch[2]];
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(taskId, dossierId).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        // Le chrono est par comptable : on cherche celui de CE comptable
        const entry = await env.DB.prepare('SELECT * FROM org_time_entries WHERE task_id = ? AND user_id = ? AND stopped_at IS NULL ORDER BY started_at DESC LIMIT 1').bind(taskId, user.id).first() as any;
        if (!entry) return json({ error: 'Aucun chrono actif de votre côté' }, 400);
        const elapsed = Math.floor((Date.now() - new Date(entry.started_at + 'Z').getTime()) / 1000);
        // Stop entry
        await env.DB.prepare("UPDATE org_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, entry.id).run();
        // Update task total — le temps d'un tague ne rejoint pas le total norme
        const collabStop = await isTaskCollab(taskId, user.id);
        const newTotal = (task.total_time_seconds || 0) + (collabStop ? 0 : elapsed);
        // Un autre comptable chronometre encore ? le timer de la tache reste ouvert sur son chrono
        const remaining = await env.DB.prepare('SELECT user_id, started_at FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL ORDER BY started_at, id LIMIT 1').bind(taskId).first() as any;
        if (remaining) {
          await env.DB.prepare('UPDATE org_tasks SET total_time_seconds = ?, timer_started_at = ?, timer_user_id = ? WHERE id = ?').bind(newTotal, remaining.started_at, remaining.user_id, taskId).run();
        } else {
          await env.DB.prepare('UPDATE org_tasks SET total_time_seconds = ?, timer_started_at = NULL, timer_user_id = NULL WHERE id = ?').bind(newTotal, taskId).run();
        }
        // Audit log
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'timer_stopped', 'task', taskId, JSON.stringify({ dossier_id: dossierId, duration_seconds: elapsed, total_seconds: newTotal })).run();
        return json({ ok: true, duration_seconds: elapsed, total_seconds: newTotal });
      }

      // --- ORG: CONTROLE D'INACTIVITE (productivite) ---
      // Pendant qu un chrono tourne, le front signale les secondes sans sourie
      // ni clavier (seuil de grace respecte cote client). Elles sont stockees
      // sur l entree et decrementent la productivite de « Mes heures ».
      if (path === '/api/org/timer/idle' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const body = await request.json().catch(() => ({})) as any;
        const secs = Math.floor(Number(body?.seconds));
        if (!Number.isFinite(secs) || secs < 1 || secs > 7200) return json({ error: 'seconds invalide (1..7200)' }, 400);
        const entry = await env.DB.prepare("SELECT id, started_at FROM org_time_entries WHERE user_id = ? AND stopped_at IS NULL ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
        // Plus de chrono : rien a decompter (rapport ignore silencieusement)
        if (!entry) return json({ ok: true, ignored: 'aucun chrono actif' });
        // Plafond : l inactivite ne peut pas depasser le temps ecoule du chrono
        const elapsed = Math.max(0, Math.floor((Date.now() - new Date(entry.started_at + 'Z').getTime()) / 1000));
        const add = Math.min(secs, elapsed);
        await env.DB.prepare('UPDATE org_time_entries SET idle_seconds = COALESCE(idle_seconds,0) + ? WHERE id = ?').bind(add, entry.id).run();
        const after = await env.DB.prepare('SELECT COALESCE(idle_seconds,0) AS idle FROM org_time_entries WHERE id = ?').bind(entry.id).first() as any;
        return json({ ok: true, idle_seconds: Number(after?.idle) || 0 });
      }

      // --- ORG: TEMPS INTERNE (reunion, informatique) ---
      const orgInternalTimeStartPath = path === '/api/org/internal-time/start' && method === 'POST';
      if (orgInternalTimeStartPath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const body = await request.json().catch(() => ({})) as any;
        const category = String(body?.category || '').trim();
        if (!(await isValidInternalCategory(env, user.organization_id, category))) return json({ error: 'Catégorie invalide' }, 400);
        const note = body?.note ? String(body.note).trim().slice(0, 500) : null;
        // Un seul chrono par utilisateur : on arrete tout chrono actif (dossier ou interne)
        const activeDossier = await env.DB.prepare('SELECT id, task_id, started_at FROM org_time_entries WHERE user_id = ? AND stopped_at IS NULL').bind(user.id).all();
        for (const at of (activeDossier.results as any[])) {
          const elapsed = Math.max(0, Math.floor((Date.now() - new Date(at.started_at + 'Z').getTime()) / 1000));
          await env.DB.prepare("UPDATE org_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, at.id).run();
          const collab = await isTaskCollab(at.task_id, user.id);
          if (!collab) {
            await env.DB.prepare("UPDATE org_tasks SET total_time_seconds = COALESCE(total_time_seconds,0) + ? WHERE id = ?").bind(elapsed, at.task_id).run();
          }
          const still = await env.DB.prepare('SELECT 1 AS x FROM org_time_entries WHERE task_id = ? AND stopped_at IS NULL').bind(at.task_id).first();
          if (!still) await env.DB.prepare("UPDATE org_tasks SET timer_started_at = NULL, timer_user_id = NULL WHERE id = ?").bind(at.task_id).run();
        }
        const activeInternal = await env.DB.prepare('SELECT id, started_at FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NULL').bind(user.id).all();
        for (const at of (activeInternal.results as any[])) {
          const elapsed = Math.max(0, Math.floor((Date.now() - new Date(at.started_at + 'Z').getTime()) / 1000));
          await env.DB.prepare("UPDATE org_internal_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, at.id).run();
        }
        const entryId = genId();
        await env.DB.prepare("INSERT INTO org_internal_time_entries (id, user_id, organization_id, category, started_at, note) VALUES (?, ?, ?, ?, datetime('now'), ?)").bind(entryId, user.id, user.organization_id, category, note).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'internal_time_started', 'internal_time', entryId, JSON.stringify({ category, note })).run();
        return json({ ok: true, entry_id: entryId, category, started_at: new Date().toISOString() });
      }

      const orgInternalTimeStopPath = path === '/api/org/internal-time/stop' && method === 'POST';
      if (orgInternalTimeStopPath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const body = await request.json().catch(() => ({})) as any;
        const category = body?.category ? String(body.category).trim() : null;
        if (category && !(await isValidInternalCategory(env, user.organization_id, category))) return json({ error: 'Catégorie invalide' }, 400);
        const sql = category
          ? 'SELECT id, started_at FROM org_internal_time_entries WHERE user_id = ? AND category = ? AND stopped_at IS NULL'
          : 'SELECT id, started_at FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NULL';
        const binds = category ? [user.id, category] : [user.id];
        const { results } = await env.DB.prepare(sql).bind(...binds).all();
        let total = 0;
        for (const at of (results as any[])) {
          const elapsed = Math.max(0, Math.floor((Date.now() - new Date(at.started_at + 'Z').getTime()) / 1000));
          await env.DB.prepare("UPDATE org_internal_time_entries SET stopped_at = datetime('now'), duration_seconds = ? WHERE id = ?").bind(elapsed, at.id).run();
          total += elapsed;
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'internal_time_stopped', 'internal_time', user.id, JSON.stringify({ category: category || 'all', duration_seconds: total })).run();
        return json({ ok: true, duration_seconds: total });
      }

      const orgInternalTimeManualPath = path === '/api/org/internal-time/manual' && method === 'POST';
      if (orgInternalTimeManualPath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const body = await request.json().catch(() => ({})) as any;
        const category = String(body?.category || '').trim();
        if (!(await isValidInternalCategory(env, user.organization_id, category))) return json({ error: 'Catégorie invalide' }, 400);
        const secs = Number(body?.seconds);
        if (!Number.isFinite(secs) || secs <= 0 || secs > 604800) return json({ error: 'Durée invalide (1s à 7 jours)' }, 400);
        const note = body?.note ? String(body.note).trim().slice(0, 500) : null;
        const entryId = genId();
        await env.DB.prepare("INSERT INTO org_internal_time_entries (id, user_id, organization_id, category, started_at, stopped_at, duration_seconds, note) VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now'), ?, ?)").bind(entryId, user.id, user.organization_id, category, `-${secs} seconds`, secs, note).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'internal_time_manual', 'internal_time', entryId, JSON.stringify({ category, duration_seconds: secs, note })).run();
        return json({ ok: true, entry_id: entryId, duration_seconds: secs });
      }

      const orgInternalTimeActivePath = path === '/api/org/internal-time/active' && method === 'GET';
      if (orgInternalTimeActivePath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        // Garde-fou : recale d'abord le chrono en cours (plafond / 18:00), puis
        // renvoie l'etat du jour pour que le front plafonne son compteur.
        const guardStopped = await enforceChronoLimits(env.DB, { organizationId: user.organization_id, userId: user.id });
        const day = await dayGuardInfo(env.DB, user.id);
        const { results } = await env.DB.prepare('SELECT id, category, started_at, note FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NULL ORDER BY started_at DESC').bind(user.id).all();
        return json({ timers: results || [], ...day, just_stopped: guardStopped > 0 });
      }

      // --- ORG: CATEGORIES DE TEMPS INTERNE ---
      const orgInternalTimeCategoriesGetPath = path === '/api/org/internal-time/categories' && method === 'GET';
      if (orgInternalTimeCategoriesGetPath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const { results } = await env.DB.prepare('SELECT code, label, created_by FROM org_internal_time_categories WHERE organization_id = ? ORDER BY label').bind(user.organization_id).all();
        const custom = (results as any[]).map(r => ({ code: r.code, label: r.label, created_by: r.created_by, deletable: isSupervisor(user.role) || r.created_by === user.id }));
        // défauts toujours présents (non supprimables)
        const defaults = INTERNAL_TIME_DEFAULTS.map(c => ({ code: c.code, label: c.label, created_by: null, deletable: false }));
        // éviter doublons si un défaut a été recréé en perso
        const customCodes = new Set(custom.map(c => c.code));
        const merged = [...defaults.filter(d => !customCodes.has(d.code)), ...custom];
        return json({ categories: merged });
      }

      const orgInternalTimeCategoriesPostPath = path === '/api/org/internal-time/categories' && method === 'POST';
      if (orgInternalTimeCategoriesPostPath) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const body = await request.json().catch(() => ({})) as any;
        const label = String(body?.label || '').trim().slice(0, 60);
        if (label.length < 2) return json({ error: 'Libellé trop court' }, 400);
        const code = slugifyInternalCategory(label);
        if (!code) return json({ error: 'Libellé invalide' }, 400);
        // défauts non recréables
        if (INTERNAL_TIME_DEFAULTS.some(c => c.code === code)) return json({ error: 'Catégorie déjà existante' }, 400);
        const dup = await env.DB.prepare('SELECT 1 AS x FROM org_internal_time_categories WHERE organization_id = ? AND code = ?').bind(user.organization_id, code).first();
        if (dup) return json({ error: 'Catégorie déjà existante' }, 400);
        const id = genId();
        await env.DB.prepare('INSERT INTO org_internal_time_categories (id, organization_id, code, label, created_by) VALUES (?, ?, ?, ?, ?)').bind(id, user.organization_id, code, label, user.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'internal_time_category_created', 'internal_time_category', id, JSON.stringify({ code, label })).run();
        return json({ ok: true, code, label });
      }

      const orgInternalTimeCategoriesDeleteMatch = path.match(/^\/api\/org\/internal-time\/categories\/([^/]+)$/);
      if (orgInternalTimeCategoriesDeleteMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role) && user.role !== 'comptable') return json({ error: 'Accès refusé' }, 403);
        const code = decodeURIComponent(orgInternalTimeCategoriesDeleteMatch[1]);
        if (INTERNAL_TIME_DEFAULTS.some(c => c.code === code)) return json({ error: 'Catégorie par défaut non supprimable' }, 400);
        const row = await env.DB.prepare('SELECT created_by FROM org_internal_time_categories WHERE organization_id = ? AND code = ?').bind(user.organization_id, code).first() as any;
        if (!row) return json({ error: 'Catégorie non trouvée' }, 404);
        if (!isSupervisor(user.role) && row.created_by !== user.id) return json({ error: 'Accès refusé' }, 403);
        await env.DB.prepare('DELETE FROM org_internal_time_categories WHERE organization_id = ? AND code = ?').bind(user.organization_id, code).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'internal_time_category_deleted', 'internal_time_category', code, JSON.stringify({ code })).run();
        return json({ ok: true });
      }

      // --- ORG: ADD TIME MANUELLEMENT ---
      const orgAddTimeMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/time$/);
      if (orgAddTimeMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgAddTimeMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const [dossierId, taskId] = [orgAddTimeMatch[1], orgAddTimeMatch[2]];
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(taskId, dossierId).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        // Le chrono est par comptable : seule la saisie pendant SON propre chrono est bloquee
        const myRunning = await env.DB.prepare('SELECT 1 AS x FROM org_time_entries WHERE task_id = ? AND user_id = ? AND stopped_at IS NULL').bind(taskId, user.id).first();
        if (myRunning) return json({ error: 'Arrêtez votre chrono d\'abord' }, 400);
        const body = await request.json() as any;
        const { seconds, note } = body;
        const part = 'comptable';
        const secs = Math.floor(Number(seconds));
        if (!Number.isFinite(secs) || secs <= 0) return json({ error: 'Durée invalide' }, 400);
        if (secs > 86400) return json({ error: 'Durée maximale : 24 h par saisie' }, 400);
        const noteTxt = note ? String(note).trim().slice(0, 500) : null;
        // Saisie d'un tague : comptee dans SES pointages mais pas dans le total norme
        const collabManual = await isTaskCollab(taskId, user.id);
        const newTotal = (task.total_time_seconds || 0) + (collabManual ? 0 : secs);
        await env.DB.prepare("UPDATE org_tasks SET total_time_seconds = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").bind(newTotal, user.id, taskId).run();
        // Entrée de temps cohérente : time_by_user / time_by_dossier comptent aussi la saisie manuelle
        const entryId = genId();
        await env.DB.prepare("INSERT INTO org_time_entries (id, dossier_id, task_id, user_id, started_at, stopped_at, duration_seconds, note, part) VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now'), ?, ?, 'comptable')").bind(entryId, dossierId, taskId, user.id, `-${secs} seconds`, secs, noteTxt).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'time_manual', 'task', taskId, JSON.stringify({ dossier_id: dossierId, duration_seconds: secs, total_seconds: newTotal, note: noteTxt })).run();
        return json({ ok: true, duration_seconds: secs, total_seconds: newTotal, note: noteTxt });
      }

      // --- ORG: GET TIMERS FOR DOSSIER ---
      const orgTimerListMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/timers$/);
      if (orgTimerListMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTimerListMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { results: entries } = await env.DB.prepare("SELECT te.*, COALESCE(t.label, 'Tâche supprimée') as task_label, u.full_name as user_name FROM org_time_entries te LEFT JOIN org_tasks t ON te.task_id = t.id JOIN org_users u ON te.user_id = u.id WHERE te.dossier_id = ? ORDER BY te.started_at DESC").bind(orgTimerListMatch[1]).all();
        // Also get task timer states
        const { results: tasks } = await env.DB.prepare('SELECT id, total_time_seconds, timer_started_at, timer_user_id FROM org_tasks WHERE dossier_id = ?').bind(orgTimerListMatch[1]).all();
        return json({ entries, tasks });
      }

      // --- ORG: UPDATE TASK ---
      const orgTaskMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)$/);
      if (orgTaskMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTaskMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const body = await request.json() as any;
        const { status, blocked_reason, label, assigned_comptable_id, due_date, export_scope, verify_due_hours, verify_seconds, verify_note, verify_comptables, norm_seconds, late_reason } = body;
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(orgTaskMatch[2], orgTaskMatch[1]).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        const updates: string[] = [];
        const binds: any[] = [];
        if (norm_seconds !== undefined) {
          if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
          if (norm_seconds !== null && (!Number.isInteger(norm_seconds) || norm_seconds < 60 || norm_seconds > 86400 * 30)) return json({ error: 'Norme invalide (1 minute à 30 jours)' }, 400);
          updates.push('norm_seconds = ?'); binds.push(norm_seconds);
        }
        let effStatus: string | undefined;
        if (status !== undefined) {
          if (!['a_faire', 'en_cours', 'fait', 'a_verifier', 'bloque_client'].includes(status)) return json({ error: 'Status invalide' }, 400);
          // Un comptable qui marque "fait" envoie la tâche en vérification : seul un expert/manager la valide en "fait".
          effStatus = status === 'fait' && !isSupervisor(user.role) ? 'a_verifier' : status;
          updates.push('status = ?'); binds.push(effStatus);
          // Qui a travaille la tache : celui qui la passe en verification, ou l'expert/manager
          // qui la marque directement "fait" (un expert qui verifie une tache deja a_verifier
          // n'efface pas le travail du comptable ; une annulation fait -> a_verifier non plus)
          if ((effStatus === 'a_verifier' && task.status !== 'fait') || (effStatus === 'fait' && task.status !== 'a_verifier')) {
            updates.push('done_by = ?'); binds.push(user.id);
          }
          if (effStatus === 'fait') {
            updates.push('verified_by = ?', "verified_at = datetime('now')"); binds.push(user.id);
          } else if (task.status === 'fait') {
            updates.push('verified_by = NULL', 'verified_at = NULL');
          }
          // Delai de validation : 24h auto a l'entree en verification
          if (effStatus === 'a_verifier' && task.status !== 'a_verifier') {
            updates.push("verify_due_at = datetime('now','+24 hours')");
          }
        }
        // Delai pose/expert par l'expert ou le manager (en heures)
        if (verify_due_hours !== undefined) {
          if (!isSupervisor(user.role)) return json({ error: 'Seul un expert peut fixer le délai de validation' }, 403);
          const h = Number(verify_due_hours);
          if (!h || !isFinite(h) || h < 1 || h > 720) return json({ error: 'Délai invalide (1 à 720 heures)' }, 400);
          updates.push("verify_due_at = datetime('now', ?)"); binds.push(`+${Math.round(h)} hours`);
        }
        if (blocked_reason !== undefined) { updates.push('blocked_reason = ?'); binds.push(blocked_reason || null); }
        // Motif de retard : tache terminee apres la norme (module Cabinet) —
        // distinct du blocage client, stocke meme si la tache est en « fait ».
        if (late_reason !== undefined) { const lr = String(late_reason || '').trim().slice(0, 500); updates.push('late_reason = ?'); binds.push(lr || null); }
        if (label !== undefined && label.trim()) { updates.push('label = ?'); binds.push(label.trim()); }
        if (due_date !== undefined) {
          const v = due_date === null ? '' : String(due_date).trim();
          if (v && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v)))) return json({ error: 'Date butoir invalide (AAAA-MM-JJ)' }, 400);
          updates.push('due_date = ?'); binds.push(v || null);
        }
        if (assigned_comptable_id !== undefined) {
          if (!isSupervisor(user.role)) return json({ error: 'Seul un expert peut réassigner une tâche' }, 403);
          if (assigned_comptable_id !== null) {
            const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = ? OR role_label = 'manager')").bind(assigned_comptable_id, user.organization_id, 'comptable').first();
            if (!comp) return json({ error: 'Comptable introuvable' }, 400);
            if (!await orgCompCanAccessDossier(assigned_comptable_id, orgTaskMatch[1])) return json({ error: 'Ce comptable n\'a pas accès au dossier (assignez-le au client ou ouvrez un renfort)' }, 400);
          }
          updates.push('assigned_comptable_id = ?'); binds.push(assigned_comptable_id || null);
        }
        if (export_scope !== undefined) {
          if (export_scope !== null && !Array.isArray(export_scope)) return json({ error: 'Portée export invalide' }, 400);
          if (Array.isArray(export_scope) && export_scope.some((s: any) => !EXPORT_STATUSES.includes(s))) return json({ error: 'Portée export invalide' }, 400);
          updates.push('export_scope = ?'); binds.push(parseExportScope(export_scope));
        }
        if (updates.length === 0) return json({ error: 'Rien à modifier' }, 400);
        updates.push("updated_by = ?", "updated_at = datetime('now')");
        binds.push(user.id, orgTaskMatch[2]);
        await env.DB.prepare(`UPDATE org_tasks SET ${updates.join(', ')} WHERE id = ?`).bind(...binds).run();
        const progress = await orgRecalcProgress(env.DB, orgTaskMatch[1]);
        const oldStatus = task.status;
        const newStatus = effStatus || oldStatus;
        if (effStatus && effStatus !== oldStatus) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'task_status_changed\', \'task\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgTaskMatch[2], JSON.stringify({ old_status: oldStatus, new_status: effStatus, blocked_reason, late_reason })).run();
          // Validation a_verifier -> fait : pointage automatique de la validation (delai saisie par l'expert, 5 min par defaut) + audit "qui a valide"
          if (effStatus === 'fait' && oldStatus === 'a_verifier') {
            const vSecs = (() => {
              if (verify_seconds === undefined || verify_seconds === null || verify_seconds === '') return 300;
              const n = Number(verify_seconds);
              return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 7200) : 300;
            })();
            const vNote = String(verify_note || '').trim().slice(0, 1000);
            // Comptables taguees presents a la verification (choix libre dans la modale) :
            // la seance se fait AVEC le comptable -> le temps est pointe aussi pour lui
            let tagged: { id: string; full_name: string }[] = [];
            if (Array.isArray(verify_comptables) && verify_comptables.length) {
              const ids = [...new Set(verify_comptables.map((x: any) => String(x)))].slice(0, 20);
              const q = ids.map(() => '?').join(',');
              const { results: comps } = await env.DB.prepare(`SELECT id, full_name FROM org_users WHERE organization_id = ? AND role = 'comptable' AND is_active = 1 AND id IN (${q})`).bind(user.organization_id, ...ids).all();
              tagged = comps as any[];
            }
            const entryIds: string[] = [];
            if (vSecs > 0) {
              const expertEntry = genId();
              await env.DB.prepare("INSERT INTO org_time_entries (id, dossier_id, task_id, user_id, started_at, stopped_at, duration_seconds, note) VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now'), ?, ?)").bind(expertEntry, orgTaskMatch[1], orgTaskMatch[2], user.id, `-${vSecs} seconds`, vSecs, vNote ? `Validation : ${vNote}` : null).run();
              entryIds.push(expertEntry);
              for (const c of tagged) {
                if (c.id === user.id) continue;
                const compEntry = genId();
                await env.DB.prepare("INSERT INTO org_time_entries (id, dossier_id, task_id, user_id, started_at, stopped_at, duration_seconds, note) VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now'), ?, ?)").bind(compEntry, orgTaskMatch[1], orgTaskMatch[2], c.id, `-${vSecs} seconds`, vSecs, `Validation (avec ${user.full_name})${vNote ? ' : ' + vNote : ''}`).run();
                entryIds.push(compEntry);
              }
            }
            // La note de validation devient une note du dossier (visible dans Notes + recherche globale)
            let noteId: string | null = null;
            if (vNote) {
              noteId = genId();
              await env.DB.prepare('INSERT INTO org_notes (id, dossier_id, user_id, user_name, content) VALUES (?, ?, ?, ?, ?)').bind(noteId, orgTaskMatch[1], user.id, user.full_name, vNote).run();
            }
            // time_entry_ids / note_id dans l'audit : l'annulation de validation pourra tout retirer
            await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'task_verified\', \'task\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgTaskMatch[2], JSON.stringify({ label: task.label, verify_seconds: vSecs, verify_due_at: task.verify_due_at || null, verify_note: vNote || null, verify_comptables: tagged.map(t => ({ id: t.id, full_name: t.full_name })), time_entry_ids: entryIds, time_entry_id: entryIds[0] || null, note_id: noteId })).run();
          }
          // Annulation d'une validation (fait -> a_verifier) : le pointage et la note crees a la
          // validation sont retires (l'audit task_unvalidated garde la trace).
          if (effStatus === 'a_verifier' && oldStatus === 'fait') {
            const lastVa = await env.DB.prepare("SELECT id, details FROM org_audit_log WHERE target_id = ? AND action = 'task_verified' ORDER BY created_at DESC LIMIT 1").bind(orgTaskMatch[2]).first() as any;
            let oldDetails: any = null;
            if (lastVa) {
              try { oldDetails = JSON.parse(lastVa.details || '{}'); } catch { oldDetails = null; }
              // Tous les pointages de la validation (expert + comptables taguees) sont retires
              const undoneEntries: string[] = Array.isArray(oldDetails?.time_entry_ids) && oldDetails.time_entry_ids.length
                ? oldDetails.time_entry_ids
                : (oldDetails?.time_entry_id ? [oldDetails.time_entry_id] : []);
              for (const tid of undoneEntries) await env.DB.prepare('DELETE FROM org_time_entries WHERE id = ?').bind(tid).run();
              if (oldDetails?.note_id) await env.DB.prepare('DELETE FROM org_notes WHERE id = ?').bind(oldDetails.note_id).run();
              await env.DB.prepare('DELETE FROM org_audit_log WHERE id = ?').bind(lastVa.id).run();
            }
            await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'task_unvalidated\', \'task\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgTaskMatch[2], JSON.stringify({ label: task.label, from: 'fait', to: 'a_verifier', undone: oldDetails })).run();
          }
        }
        if (label !== undefined && label.trim() && label.trim() !== task.label) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_renamed', 'task', orgTaskMatch[2], JSON.stringify({ old_label: task.label, new_label: label.trim() })).run();
        }
        if (assigned_comptable_id !== undefined && (assigned_comptable_id || null) !== (task.assigned_comptable_id || null)) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_assigned', 'task', orgTaskMatch[2], JSON.stringify({ old: task.assigned_comptable_id || null, new: assigned_comptable_id || null })).run();
        }
        if (due_date !== undefined && (String(due_date || '').trim() || null) !== (task.due_date || null)) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_due_changed', 'task', orgTaskMatch[2], JSON.stringify({ old: task.due_date || null, new: String(due_date || '').trim() || null })).run();
        }
        return json({ ok: true, progress });
      }

      // --- ORG: RETOUR EN CORRECTION (expert/manager sur n'importe quelle tache,
      // OU le comptable PROPRIETAIRE : assigne a lui, ou qu'il a lui-meme rendu) ---
      const orgTaskReturnMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks\/([^/]+)\/return$/);
      if (orgTaskReturnMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTaskReturnMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(orgTaskReturnMatch[2], orgTaskReturnMatch[1]).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        const isSup = isSupervisor(user.role);
        const isOwner = task.assigned_comptable_id === user.id || task.done_by === user.id;
        if (!isSup && !isOwner) return json({ error: 'Réservé au rôle expert/manager ou au comptable assigné' }, 403);
        if (task.status !== 'a_verifier') return json({ error: 'Seule une tâche en vérification peut être renvoyée en correction' }, 400);
        const { reason } = await request.json() as any;
        const reasonTxt = String(reason || '').trim();
        if (reasonTxt.length < 3) return json({ error: 'Motif requis (3 caractères minimum)' }, 400);
        await env.DB.prepare("UPDATE org_tasks SET status = 'en_cours', verify_due_at = NULL, updated_by = ?, updated_at = datetime('now') WHERE id = ?").bind(user.id, task.id).run();
        const progress = await orgRecalcProgress(env.DB, orgTaskReturnMatch[1]);
        // Action distinguee : le KPI qualite ne compte que task_returned (renvoi par
        // un superviseur) - un comptable qui reprend SA tache ne se penalise pas.
        const action = isSup ? 'task_returned' : 'task_returned_self';
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, \'task\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, action, task.id, JSON.stringify({ label: task.label, dossier_id: orgTaskReturnMatch[1], from: 'a_verifier', to: 'en_cours', reason: reasonTxt, by: isSup ? 'expert' : 'comptable' })).run();
        // Notification au comptable qui a travaille la tache : seulement quand c'est
        // un superviseur qui renvoie (l'auto-retour, le comptable le sait deja).
        if (isSup) {
          const targetId = task.done_by || task.assigned_comptable_id;
          if (targetId) {
            await env.DB.prepare('INSERT INTO org_notifications (id, user_id, dossier_id, message) VALUES (?, ?, ?, ?)').bind(genId(), targetId, orgTaskReturnMatch[1], `Tâche « ${task.label} » renvoyée en correction : ${reasonTxt}`).run();
          }
        }
        return json({ ok: true, progress });
      }

      // --- ORG: DELETE TASK ---
      if (orgTaskMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTaskMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const task = await env.DB.prepare('SELECT * FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(orgTaskMatch[2], orgTaskMatch[1]).first() as any;
        if (!task) return json({ error: 'Tâche non trouvée' }, 404);
        if (task.timer_started_at) return json({ error: 'Arrêtez le chrono d\'abord' }, 400);
        // Delete time entries + tags de collaboration pour cette tache
        await env.DB.prepare('DELETE FROM org_time_entries WHERE task_id = ?').bind(orgTaskMatch[2]).run();
        await env.DB.prepare('DELETE FROM org_task_collaborators WHERE task_id = ?').bind(orgTaskMatch[2]).run();
        // Delete task
        await env.DB.prepare('DELETE FROM org_tasks WHERE id = ?').bind(orgTaskMatch[2]).run();
        const progress = await orgRecalcProgress(env.DB, orgTaskMatch[1]);
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_deleted', 'task', orgTaskMatch[2], JSON.stringify({ label: task.label, dossier_id: orgTaskMatch[1] })).run();
        return json({ ok: true, progress });
      }

      // --- ORG: EDIT / DELETE TIME ENTRY (pointage) ---
      const orgTimeEntryMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/time-entries\/([^/]+)$/);
      if (orgTimeEntryMatch && (method === 'PATCH' || method === 'DELETE')) {
        const dossierId = orgTimeEntryMatch[1];
        const entryId = orgTimeEntryMatch[2];
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        const entry = await env.DB.prepare('SELECT * FROM org_time_entries WHERE id = ? AND dossier_id = ?').bind(entryId, dossierId).first() as any;
        if (!entry) return json({ error: 'Pointage non trouvé' }, 404);
        if (entry.user_id !== user.id && !isSupervisor(user.role)) return json({ error: 'Réservé à l\'auteur du pointage ou à un superviseur' }, 403);
        if (!entry.stopped_at) return json({ error: 'Arrêtez le chrono avant de modifier ce pointage' }, 400);
        const collab = await env.DB.prepare('SELECT 1 AS x FROM org_task_collaborators WHERE task_id = ? AND user_id = ?').bind(entry.task_id, entry.user_id).first() as any;
        const isCollab = !!collab;

        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM org_time_entries WHERE id = ?').bind(entryId).run();
          if (!isCollab) {
            await env.DB.prepare('UPDATE org_tasks SET total_time_seconds = CASE WHEN total_time_seconds > ? THEN total_time_seconds - ? ELSE 0 END WHERE id = ?').bind(entry.duration_seconds || 0, entry.duration_seconds || 0, entry.task_id).run();
          }
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'time_entry_deleted\', \'time_entry\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, entryId, JSON.stringify({ dossier_id: dossierId, task_id: entry.task_id, duration_seconds: entry.duration_seconds })).run();
          return json({ ok: true });
        }

        const body = await request.json().catch(() => ({})) as any;
        const newDuration = body.duration_seconds !== undefined ? Math.max(0, Math.floor(Number(body.duration_seconds) || 0)) : (entry.duration_seconds || 0);
        const newNote = body.note !== undefined ? (body.note === null ? null : String(body.note).trim().slice(0, 500) || null) : entry.note;
        const oldDuration = entry.duration_seconds || 0;
        const delta = newDuration - oldDuration;
        await env.DB.prepare('UPDATE org_time_entries SET duration_seconds = ?, note = ? WHERE id = ?').bind(newDuration, newNote, entryId).run();
        if (!isCollab && delta !== 0) {
          if (delta > 0) {
            await env.DB.prepare('UPDATE org_tasks SET total_time_seconds = total_time_seconds + ? WHERE id = ?').bind(delta, entry.task_id).run();
          } else {
            await env.DB.prepare('UPDATE org_tasks SET total_time_seconds = CASE WHEN total_time_seconds > ? THEN total_time_seconds - ? ELSE 0 END WHERE id = ?').bind(-delta, -delta, entry.task_id).run();
          }
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'time_entry_updated\', \'time_entry\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, entryId, JSON.stringify({ dossier_id: dossierId, task_id: entry.task_id, old_duration: oldDuration, new_duration: newDuration })).run();
        return json({ ok: true, duration_seconds: newDuration });
      }

      // --- ORG: ADD TASK ---
      if (path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks$/) && method === 'POST') {
        const dossierId = path.match(/^\/api\/org\/dossiers\/([^/]+)\/tasks$/)![1];
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        const { label, assigned_comptable_id, month, due_date, export_scope } = await request.json() as any;
        if (!label?.trim()) return json({ error: 'Libellé requis' }, 400);
        if (export_scope !== undefined && export_scope !== null && !Array.isArray(export_scope)) return json({ error: 'Portée export invalide' }, 400);
        if (Array.isArray(export_scope) && export_scope.some((s: any) => !EXPORT_STATUSES.includes(s))) return json({ error: 'Portée export invalide' }, 400);
        const taskMonth = month === null || month === undefined ? null : (Number(month) >= 1 && Number(month) <= 12 ? Number(month) : null);
        const taskDue = due_date === null || due_date === undefined ? null : String(due_date).trim();
        if (taskDue && (!/^\d{4}-\d{2}-\d{2}$/.test(taskDue) || isNaN(Date.parse(taskDue)))) return json({ error: 'Date butoir invalide (AAAA-MM-JJ)' }, 400);
        if (assigned_comptable_id) {
          if (!isSupervisor(user.role)) return json({ error: 'Seul un expert peut affecter une tâche' }, 403);
          const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = ? OR role_label = 'manager')").bind(assigned_comptable_id, user.organization_id, 'comptable').first();
          if (!comp) return json({ error: 'Comptable introuvable' }, 400);
        }
        const dossier = await env.DB.prepare('SELECT * FROM org_dossiers WHERE id = ?').bind(dossierId).first() as any;
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        if (assigned_comptable_id && !await orgCompCanAccessDossier(assigned_comptable_id, dossierId)) return json({ error: 'Ce comptable n\'a pas accès au dossier (assignez-le au client ou ouvrez un renfort)' }, 400);
        // Get next order_index
        const last = await env.DB.prepare('SELECT MAX(order_index) as max_idx FROM org_tasks WHERE dossier_id = ?').bind(dossierId).first() as any;
        const nextIdx = (last?.max_idx || 0) + 1;
        const taskId = genId();
        await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, order_index, assigned_comptable_id, month, due_date, export_scope, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))').bind(taskId, dossierId, label.trim(), 'a_faire', nextIdx, assigned_comptable_id || null, taskMonth, taskDue, export_scope === undefined ? null : parseExportScope(export_scope), user.id).run();
        const progress = await orgRecalcProgress(env.DB, dossierId);
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'task_added', 'task', taskId, JSON.stringify({ label: label.trim(), dossier_id: dossierId, order_index: nextIdx, month: taskMonth, due_date: taskDue, assigned_comptable_id: assigned_comptable_id || null })).run();
        return json({ ok: true, id: taskId, order_index: nextIdx, progress }, 201);
      }

      // --- ORG: ADD DOCUMENT (attached to a task) ---
      const orgDocAddMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/documents$/);
      if (orgDocAddMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDocAddMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { task_id, label, url, received } = await request.json() as any;
        if (!label?.trim()) return json({ error: 'Libellé requis' }, 400);
        const docUrl = (url || '').trim();
        if (docUrl && !/^https?:\/\//i.test(docUrl)) return json({ error: 'URL invalide — commencez par http:// ou https://' }, 400);
        if (task_id) {
          const task = await env.DB.prepare('SELECT id FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(task_id, orgDocAddMatch[1]).first();
          if (!task) return json({ error: 'Tâche introuvable dans ce dossier' }, 404);
        }
        const docId = genId();
        await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received, url) VALUES (?, ?, ?, ?, ?, ?)').bind(docId, orgDocAddMatch[1], task_id || null, label.trim(), received ? 1 : 0, docUrl || null).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, \'document\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'document_added', docId, JSON.stringify({ label: label.trim(), dossier_id: orgDocAddMatch[1], task_id: task_id || null, url: docUrl || null })).run();
        const doc = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE id = ?').bind(docId).first();
        return json(doc, 201);
      }

      // --- ORG: UPLOAD DOCUMENT FILE (multipart: PDF/image → KV) ---
      const orgDocFileMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/documents\/file$/);
      if (orgDocFileMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDocFileMatch[1])) return json({ error: 'Accès refusé' }, 403);
        if (!env.DOCS_KV) return json({ error: 'Stockage fichier non configuré' }, 503);
        const ctHeader = request.headers.get('content-type') || '';
        if (!ctHeader.includes('multipart/form-data')) return json({ error: 'Form-data requis' }, 400);
        const form = await request.formData();
        const incoming = form.getAll('file').filter((f): f is File => f instanceof File);
        if (incoming.length === 0) return json({ error: 'Fichier requis' }, 400);
        const taskId = String(form.get('task_id') || '').trim() || null;
        const ALLOWED_MIME: Record<string, string> = {
          'application/pdf': 'pdf',
          'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
          'application/msword': 'doc',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
          'application/vnd.ms-excel': 'xls',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
          'text/csv': 'csv', 'text/plain': 'txt',
          'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
          'application/vnd.rar': 'rar',
        };
        const ALLOWED_EXT: Record<string, string> = {
          pdf: 'pdf', jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif',
          doc: 'doc', docx: 'docx', xls: 'xls', xlsx: 'xlsx',
          csv: 'csv', txt: 'txt', zip: 'zip', rar: 'rar',
        };
        const EXT_MIME: Record<string, string> = {
          pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
          doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          csv: 'text/csv', txt: 'text/plain', zip: 'application/zip', rar: 'application/vnd.rar',
        };
        const pickExt = (file: File): string | null => {
          const byMime = ALLOWED_MIME[file.type];
          if (byMime) return byMime;
          const nameExt = (file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase();
          return ALLOWED_EXT[nameExt] || null;
        };
        if (taskId) {
          const task = await env.DB.prepare('SELECT id FROM org_tasks WHERE id = ? AND dossier_id = ?').bind(taskId, orgDocFileMatch[1]).first();
          if (!task) return json({ error: 'Tâche introuvable dans ce dossier' }, 404);
        }
        const created: any[] = [];
        for (const file of incoming) {
          if (file.size > 10 * 1024 * 1024) return json({ error: `${file.name} — trop volumineux (10 Mo max)` }, 400);
          const ext = pickExt(file);
          if (!ext) return json({ error: `Type non autorisé : ${file.name}` }, 400);
          const docId = genId();
          const key = `org/${user.organization_id}/${orgDocFileMatch[1]}/${docId}.${ext}`;
          await env.DOCS_KV.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: EXT_MIME[ext] } });
          await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received, file_r2_key, file_name, file_type, file_size) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)').bind(docId, orgDocFileMatch[1], taskId, file.name, key, file.name, EXT_MIME[ext], file.size).run();
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, \'document\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'document_added', docId, JSON.stringify({ label: file.name, dossier_id: orgDocFileMatch[1], task_id: taskId, file: file.name, file_size: file.size })).run();
          created.push(await env.DB.prepare('SELECT * FROM org_expected_documents WHERE id = ?').bind(docId).first());
        }
        return json(created, 201);
      }

      // --- ORG: UPDATE DOCUMENT ---
      const orgDocMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/documents\/([^/]+)$/);
      if (orgDocMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDocMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const doc = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE id = ? AND dossier_id = ?').bind(orgDocMatch[2], orgDocMatch[1]).first() as any;
        if (!doc) return json({ error: 'Document non trouvé' }, 404);
        const { received, received_note, url } = await request.json() as any;
        if (url !== undefined && url && !/^https?:\/\//i.test(String(url).trim())) return json({ error: 'URL invalide — commencez par http:// ou https://' }, 400);
        const sets: string[] = [];
        const binds: any[] = [];
        if (received !== undefined) {
          sets.push('received = ?');
          binds.push(received ? 1 : 0);
          if (received) sets.push("received_at = datetime('now')");
        }
        if (received_note !== undefined) { sets.push('received_note = ?'); binds.push(received_note || null); }
        if (url !== undefined) { sets.push('url = ?'); binds.push(url ? String(url).trim() : null); }
        if (sets.length === 0) return json({ error: 'Aucun champ à mettre à jour' }, 400);
        sets.push('updated_by = ?');
        binds.push(user.id);
        await env.DB.prepare(`UPDATE org_expected_documents SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, orgDocMatch[2]).run();
        if (received !== undefined) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, \'document\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, received ? 'document_received' : 'document_unreceived', orgDocMatch[2], JSON.stringify({ label: doc.label, received, received_note })).run();
        }
        return json({ ok: true });
      }

      // --- ORG: DOWNLOAD DOCUMENT FILE (stream depuis KV) ---
      const orgDocFileGetMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/documents\/([^/]+)\/file$/);
      if (orgDocFileGetMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDocFileGetMatch[1])) return json({ error: 'Accès refusé' }, 403);
        if (!env.DOCS_KV) return json({ error: 'Stockage fichier non configuré' }, 503);
        const doc = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE id = ? AND dossier_id = ?').bind(orgDocFileGetMatch[2], orgDocFileGetMatch[1]).first() as any;
        if (!doc?.file_r2_key) return json({ error: 'Fichier non trouvé' }, 404);
        const buf = await env.DOCS_KV.get(doc.file_r2_key, 'arrayBuffer');
        if (!buf) return json({ error: 'Fichier introuvable' }, 404);
        const fileName = String(doc.file_name || 'fichier').replace(/["\\]/g, '');
        const headers = new Headers({
          'Content-Type': doc.file_type || 'application/octet-stream',
          'Content-Disposition': `inline; filename="${fileName}"`,
          'Cache-Control': 'private, max-age=3600',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Expose-Headers': 'Content-Disposition, Content-Type',
        });
        return new Response(buf, { headers });
      }

      // --- ORG: DELETE DOCUMENT ---
      if (orgDocMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgDocMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const doc = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE id = ? AND dossier_id = ?').bind(orgDocMatch[2], orgDocMatch[1]).first() as any;
        if (!doc) return json({ error: 'Document non trouvé' }, 404);
        if (doc.file_r2_key && env.DOCS_KV) {
          try { await env.DOCS_KV.delete(doc.file_r2_key); } catch { /* best effort */ }
        }
        await env.DB.prepare('DELETE FROM org_expected_documents WHERE id = ?').bind(orgDocMatch[2]).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, \'dossier\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'document_deleted', orgDocMatch[1], JSON.stringify({ label: doc.label, doc_id: orgDocMatch[2], task_id: doc.task_id })).run();
        return json({ ok: true });
      }

      // --- ORG: ADD NOTE ---
      const orgNoteMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/notes$/);
      if (orgNoteMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgNoteMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { content } = await request.json() as any;
        if (!content?.trim()) return json({ error: 'Contenu requis' }, 400);
        const noteId = genId();
        await env.DB.prepare('INSERT INTO org_notes (id, dossier_id, user_id, user_name, content) VALUES (?, ?, ?, ?, ?)').bind(noteId, orgNoteMatch[1], user.id, user.full_name, content.trim()).run();
        // @mention : notifier les comptables mentionnes dans la note
        try {
          const tokens = new Set<string>();
          for (const m of String(content).matchAll(/@(\w+)/g)) tokens.add(String(m[1]).toLowerCase());
          if (tokens.size) {
            const { results: orgUsers } = await env.DB.prepare('SELECT id, full_name FROM org_users WHERE organization_id = ?').bind(user.organization_id).all();
            const mentioned = new Set<string>();
            for (const u of (orgUsers as any[])) {
              if (String(u.id) === user.id) continue;
              const name = String(u.full_name || '').toLowerCase();
              for (const tok of tokens) { if (name.includes(tok)) { mentioned.add(String(u.id)); break; } }
            }
            for (const uid of mentioned) {
              await env.DB.prepare('INSERT INTO org_notifications (id, user_id, dossier_id, message) VALUES (?, ?, ?, ?)')
                .bind(genId(), uid, orgNoteMatch[1], `${user.full_name} vous a mentionné dans une note : « ${content.trim().slice(0, 80)} »`).run();
            }
          }
        } catch (e) { console.error('mention notify', e); }
        // Also log to audit for timeline
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'note_added', 'note', noteId, JSON.stringify({ dossier_id: orgNoteMatch[1], preview: content.trim().slice(0, 100) })).run();
        return json({ id: noteId }, 201);
      }

      // --- ORG: UPDATE / DELETE NOTE (auteur ou superviseur) ---
      const orgNoteIdMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/notes\/([^/]+)$/);
      if (orgNoteIdMatch && (method === 'PATCH' || method === 'DELETE')) {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgNoteIdMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const note = await env.DB.prepare('SELECT id, dossier_id, user_id, user_name, content FROM org_notes WHERE id = ? AND dossier_id = ?').bind(orgNoteIdMatch[2], orgNoteIdMatch[1]).first() as any;
        if (!note) return json({ error: 'Note introuvable' }, 404);
        if (note.user_id !== user.id && !isSupervisor(user.role)) return json({ error: 'Seul l\u0027auteur ou un superviseur peut modifier cette note' }, 403);
        if (method === 'PATCH') {
          const { content } = await request.json() as any;
          if (!content?.trim()) return json({ error: 'Contenu requis' }, 400);
          await env.DB.prepare('UPDATE org_notes SET content = ? WHERE id = ?').bind(content.trim(), note.id).run();
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'note_updated\', \'note\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, note.id, JSON.stringify({ dossier_id: orgNoteIdMatch[1], preview: content.trim().slice(0, 100) })).run();
          return json({ ok: true });
        }
        await env.DB.prepare('DELETE FROM org_notes WHERE id = ?').bind(note.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'note_deleted\', \'note\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, note.id, JSON.stringify({ dossier_id: orgNoteIdMatch[1], preview: note.content.slice(0, 100) })).run();
        return json({ ok: true });
      }

      // --- ORG: DUPLICATE DOSSIER — copie la checklist vers exercice (et/ou client) cible ---
      const orgDupMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/duplicate$/);
      if (orgDupMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const src = await env.DB.prepare('SELECT d.*, c.assigned_comptable_id, c.name as client_name, c.organization_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(orgDupMatch[1], user.organization_id).first() as any;
        if (!src) return json({ error: 'Dossier source introuvable' }, 404);
        // Expert/manager : tout dossier de l'org. Comptable : SES dossiers
        // (assigne OU renfort) — cf. garde juste apres le body.
        const dupSup = isSupervisor(user.role);
        if (!dupSup && !await orgCanAccessDossier(user, orgDupMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const body = (await request.json().catch(() => ({}))) as any;
        const targetClient = body?.client_id ? String(body.client_id) : src.client_id;
        const targetYear = body?.exercice ? Number(body.exercice) : src.exercice;
        if (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100) return json({ error: 'Exercice invalide' }, 400);
        // Comptable : retour arriere uniquement (exercice passe) et sans
        // changement de client (le transfert reste reserve a l'expert).
        if (!dupSup) {
          if (!isAncientExercice(targetYear)) return json({ error: 'Le comptable ne peut dupliquer que vers un exercice passé' }, 403);
          if (targetClient !== src.client_id) return json({ error: 'Le comptable ne peut pas changer de client' }, 403);
        }
        if (targetClient !== src.client_id) {
          const cl = await env.DB.prepare('SELECT id FROM org_clients WHERE id = ? AND organization_id = ? AND deleted_at IS NULL').bind(targetClient, user.organization_id).first();
          if (!cl) return json({ error: 'Client cible introuvable' }, 404);
        }
        const dup = await env.DB.prepare('SELECT id FROM org_dossiers WHERE client_id = ? AND exercice = ?').bind(targetClient, targetYear).first();
        if (dup) return json({ error: `Un dossier existe déjà pour ce client sur l\u0027exercice ${targetYear}` }, 409);
        const newDossierId = genId();
        await env.DB.prepare("INSERT INTO org_dossiers (id, client_id, exercice, status) VALUES (?, ?, ?, 'en_cours')").bind(newDossierId, targetClient, targetYear).run();
        const ancientDup = isAncientExercice(targetYear);
        if (ancientDup) {
          // Exercice passe : UNE tâche de suivi au lieu de la copie de la check-list
          await env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, part) VALUES (?, ?, ?, 'a_faire', 0, 0, ?, NULL, NULL, 0, datetime('now'), 'comptable')")
            .bind(genId(), newDossierId, ANCIENT_TASK_LABEL, src.assigned_comptable_id || null).run();
        }
        // Copie des tâches (statuts remis a zero) + documents attendus (non recus)
        const { results: srcTasks } = await env.DB.prepare('SELECT * FROM org_tasks WHERE dossier_id = ? ORDER BY order_index, created_at').bind(src.id).all();
        const taskIdMap = new Map<string, string>();
        for (const t of (ancientDup ? [] : srcTasks) as any[]) {
          const newTaskId = genId();
          taskIdMap.set(t.id, newTaskId);
          await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, due_date, created_by, created_at) VALUES (?, ?, ?, \'a_faire\', ?, ?, ?, ?, ?, ?, ?, NULL, datetime(\'now\'))')
            .bind(newTaskId, newDossierId, t.label, t.requires_document, t.order_index, t.assigned_comptable_id || null, t.month ?? null, t.export_scope || null, t.hidden || 0, t.due_date || null).run();
        }
        const { results: srcDocs } = await env.DB.prepare('SELECT * FROM org_expected_documents WHERE dossier_id = ?').bind(src.id).all();
        for (const doc of (ancientDup ? [] : srcDocs) as any[]) {
          const newLabel = String(doc.label || '').replace(src.exercice === targetYear ? '__never__' : String(src.exercice), String(targetYear));
          await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received) VALUES (?, ?, ?, ?, 0)')
            .bind(genId(), newDossierId, doc.task_id ? (taskIdMap.get(doc.task_id) || null) : null, newLabel).run();
        }
        await orgRecalcProgress(env.DB, newDossierId);
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'dossier_duplicated\', \'dossier\', ?, ?)')
          .bind(genId(), user.organization_id, user.id, user.full_name, newDossierId, JSON.stringify({ source_dossier_id: src.id, source_exercice: src.exercice, target_exercice: targetYear, target_client_id: targetClient, tasks: ancientDup ? 1 : srcTasks.length, ...(ancientDup ? { ancien: true } : {}) })).run();
        return json({ id: newDossierId, tasks: ancientDup ? 1 : srcTasks.length, docs: ancientDup ? 0 : (srcDocs as any[]).length }, 201);
      }

      // --- ORG: REMIND — journalise une relance email envoyee hors plateforme ---
      const orgRemindMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/remind$/);
      if (orgRemindMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgRemindMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const body = (await request.json().catch(() => ({}))) as any;
        const channel = body?.channel === 'sms' ? 'sms' : 'email';
        const count = Number(body?.doc_count) || 0;
        await env.DB.prepare('INSERT INTO org_reminders_log (id, dossier_id, channel) VALUES (?, ?, ?)').bind(genId(), orgRemindMatch[1], channel).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'client_reminded\', \'dossier\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgRemindMatch[1], JSON.stringify({ channel, docs: count })).run();
        return json({ ok: true });
      }

      // --- ORG: PORTAL TOKEN — genere/retourne le lien public du client (expert/manager) ---
      const orgPortalMatch = path.match(/^\/api\/org\/clients\/([^/]+)\/portal-token$/);
      if (orgPortalMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const client = await env.DB.prepare('SELECT id, name, portal_token FROM org_clients WHERE id = ? AND organization_id = ? AND deleted_at IS NULL').bind(orgPortalMatch[1], user.organization_id).first() as any;
        if (!client) return json({ error: 'Client non trouvé' }, 404);
        let token = client.portal_token;
        if (!token) {
          token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
          await env.DB.prepare('UPDATE org_clients SET portal_token = ? WHERE id = ?').bind(token, client.id).run();
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'portal_token_created\', \'client\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, client.id, JSON.stringify({ name: client.name })).run();
        }
        return json({ token });
      }

      // --- ORG: PUBLIC PORTAL — page client sans auth (securise par token aleatoire) ---
      const orgPublicPortalMatch = path.match(/^\/api\/org\/public\/client\/([^/]+)$/);
      if (orgPublicPortalMatch && method === 'GET') {
        const token = orgPublicPortalMatch[1];
        if (!token || token.length < 20) return json({ error: 'Lien invalide' }, 400);
        const client = await env.DB.prepare('SELECT id, name FROM org_clients WHERE portal_token = ? AND deleted_at IS NULL').bind(token).first() as any;
        if (!client) return json({ error: 'Lien expiré ou invalide' }, 404);
        const dossier = await env.DB.prepare("SELECT d.id, d.exercice, d.cached_progress, " + ancientSql('d') + " as is_ancient FROM org_dossiers d WHERE d.client_id = ? AND d.status = 'en_cours' ORDER BY d.exercice DESC LIMIT 1").bind(client.id).first() as any;
        if (!dossier) return json({ client_name: client.name, dossier: null, docs: [] });
        const { results: docs } = await env.DB.prepare('SELECT label, received FROM org_expected_documents WHERE dossier_id = ? ORDER BY received, label').bind(dossier.id).all();
        const received = (docs as any[]).filter(d => d.received).length;
        return json({
          client_name: client.name,
          dossier: { exercice: dossier.exercice, progress: dossier.is_ancient ? null : (dossier.cached_progress || 0) },
          docs: docs,
          docs_received: received,
          docs_total: (docs as any[]).length,
        });
      }

      // --- ORG: TIMELINE ---
      const orgTimelineMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/timeline$/);
      if (orgTimelineMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgTimelineMatch[1])) return json({ error: 'Accès refusé' }, 403);
        function formatDur(sec: number): string { if (!sec) return ''; const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60); const s = sec % 60; if (h > 0) return `${h}h${String(m).padStart(2,'0')}min`; if (m > 0) return `${m}min${String(s).padStart(2,'0')}s`; return `${s}s`; }
        const { results } = await env.DB.prepare(`SELECT * FROM org_audit_log WHERE target_id IN (SELECT id FROM org_tasks WHERE dossier_id = ?) OR target_id IN (SELECT id FROM org_expected_documents WHERE dossier_id = ?) OR target_id IN (SELECT id FROM org_notes WHERE dossier_id = ?) OR (target_type = 'dossier' AND target_id = ?) OR (target_type = 'task' AND action LIKE 'timer%' AND target_id IN (SELECT id FROM org_tasks WHERE dossier_id = ?)) ORDER BY created_at DESC LIMIT 100`).bind(orgTimelineMatch[1], orgTimelineMatch[1], orgTimelineMatch[1], orgTimelineMatch[1], orgTimelineMatch[1]).all();
        const timeline = results.map((r: any) => {
          let icon = '📋', label = r.action;
          const details = r.details ? JSON.parse(r.details) : null;
          if (r.action === 'task_status_changed') { if (details?.new_status === 'fait') { icon = '🟢'; label = 'Tâche terminée'; } else if (details?.new_status === 'bloque_client') { icon = '🔴'; label = `Tâche bloquée — ${details.blocked_reason || ''}`; } else { icon = '🔵'; label = `Statut → ${details?.new_status}`; } }
          else if (r.action === 'document_received') { icon = '📎'; label = 'Document reçu'; }
          else if (r.action === 'document_unreceived') { icon = '📄'; label = 'Document non reçu'; }
          else if (r.action === 'document_added') { icon = '📎'; label = 'Document ajouté'; }
          else if (r.action === 'document_deleted') { icon = '🗑️'; label = 'Document supprimé'; }
          else if (r.action === 'dossier_closed') { icon = '🔒'; label = 'Clôture exercice'; }
          else if (r.action === 'dossier_created') { icon = '🆕'; label = 'Nouvel exercice'; }
          else if (r.action === 'note_added') { icon = '💬'; label = 'Note interne'; }
          else if (r.action === 'timer_started') { icon = '▶️'; label = 'Chrono démarré'; }
          else if (r.action === 'timer_stopped') { icon = '⏹️'; label = `Chrono arrêté — ${details ? formatDur(details.duration_seconds) : ''}`; }
          else if (r.action === 'time_manual') { icon = '⏱️'; label = `Temps ajouté — ${details ? formatDur(details.duration_seconds) : ''}`; }
          else if (r.action === 'task_added') { icon = '➕'; label = `Tâche ajoutée — ${details?.label || ''}`; }
          else if (r.action === 'task_renamed') { icon = '✏️'; label = `Tâche renommée — ${details?.new_label || ''}`; }
          else if (r.action === 'task_deleted') { icon = '🗑️'; label = `Tâche supprimée — ${details?.label || ''}`; }
          else if (r.action === 'task_hidden') { icon = '🙈'; label = `Tâche masquée — ${details?.label || ''} (${details?.count || 0})`; }
          else if (r.action === 'task_restored') { icon = '↩️'; label = `Tâche restaurée — ${details?.label || ''} (${details?.count || 0})`; }
          else if (r.action === 'task_due_changed') { icon = '📅'; label = `Date butoir modifiée — ${details?.new || 'aucune'}`; }
          else if (r.action === 'client_reassigned') { icon = '👤'; label = 'Client réassigné'; }
          else if (r.action === 'task_assigned') { icon = '👤'; label = 'Tâche réassignée'; }
          else if (r.action === 'template_updated') { icon = '📝'; label = 'Modèle de tâche modifié'; }
          return { date: r.created_at, type: r.action, icon, label, actor: r.user_name || 'Système', details };
        });
        return json(timeline);
      }

      // --- ORG: AUDIT LOG ---
      const orgAuditMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/audit$/);
      if (orgAuditMatch && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!await orgCanAccessDossier(user, orgAuditMatch[1])) return json({ error: 'Accès refusé' }, 403);
        const { results } = await env.DB.prepare('SELECT * FROM org_audit_log WHERE target_id IN (SELECT id FROM org_tasks WHERE dossier_id = ?) OR target_id IN (SELECT id FROM org_expected_documents WHERE dossier_id = ?) OR target_id IN (SELECT id FROM org_notes WHERE dossier_id = ?) OR (target_type = \'dossier\' AND target_id = ?) ORDER BY created_at DESC LIMIT 200').bind(orgAuditMatch[1], orgAuditMatch[1], orgAuditMatch[1], orgAuditMatch[1]).all();
        return json(results);
      }

      // --- ORG: FISCAL ALERTS (échéances fiscales + tâches à date butoir) ---
      const orgAlertMatch = path.match(/^\/api\/org\/alerts\/([^/]+)$/);

      // Occurrences visibles : du 1er du mois courant à today+60j
      const expandAlertOccurrence = (row: any, dones: Set<string>, today: Date): any[] => {
        const base = { id: row.id, title: row.title, lead_days: row.lead_days, note: row.note, dossier_id: row.dossier_id, dossier_label: row.dossier_label, created_by_name: row.created_by_name, recurrence: row.recurrence || null, category: row.category || null, export_scope: row.export_scope || null };
        if (!row.recurrence) return [{ ...base, due_date: row.due_date, done: !!row.done }];
        const [, am, ad] = String(row.due_date).split('-').map(Number);
        let months: number[];
        if (row.months) {
          try { months = JSON.parse(row.months); } catch { months = []; }
        } else if (row.recurrence === 'mensuelle') {
          months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        } else if (row.recurrence === 'trimestrielle') {
          months = [am, (am + 2) % 12 + 1, (am + 5) % 12 + 1, (am + 8) % 12 + 1];
        } else {
          months = [am];
        }
        if (months.length === 0) return [];
        const y = today.getUTCFullYear();
        const start = `${y}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-01`;
        const endD = new Date(today); endD.setUTCDate(endD.getUTCDate() + 60);
        const end = endD.toISOString().slice(0, 10);
        const out: any[] = [];
        for (const yy of [y, y + 1]) {
          for (const m of months) {
            const dim = new Date(Date.UTC(yy, m, 0)).getUTCDate();
            const iso = `${yy}-${String(m).padStart(2, '0')}-${String(Math.min(ad, dim)).padStart(2, '0')}`;
            if (iso < start || iso > end) continue;
            out.push({ ...base, due_date: iso, done: dones.has(`${row.id}|${iso}`) });
          }
        }
        return out;
      };

      if (path === '/api/org/alerts' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        await ensureAlertPack(env.DB, user.organization_id);
        const dossierId = new URL(request.url).searchParams.get('dossier_id');
        if (dossierId) {
          const dOk = await env.DB.prepare('SELECT 1 AS x FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first();
          if (dOk) await ensureAlertPack(env.DB, user.organization_id, dossierId);
        } else if (!isSupervisor(user.role)) {
          // Le comptable n'a pas de pack global : pack propre à chacun de ses dossiers en cours (assignes + renforts actifs)
          // Seed UNIQUEMENT les dossiers sans pack du courant OU au pack perime
          // (1 requête), au lieu de re-appeler ensureAlertPack pour CHAQUE dossier
          // à chaque appel : c'était ~1200 lignes relues par dossier = le gros
          // poste d'egress Supabase (5,5/5 GB le 2026-11-26).
          const yNow = new Date().getUTCFullYear();
          const { results: needSeed } = await env.DB.prepare(
            `SELECT d.id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id
             WHERE c.organization_id = ? AND d.status = 'en_cours' AND (` + dossierComp() + ` = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))))
               AND (SELECT count(*) FROM org_fiscal_alerts a WHERE a.dossier_id = d.id AND a.created_by_name = 'Type EUREX' AND a.due_date LIKE ?) < ?
             ORDER BY d.exercice DESC LIMIT 100`).bind(user.organization_id, user.id, user.id, `${yNow}-%`, alertPack(yNow).length).all();
          for (const d of needSeed as any[]) await ensureAlertPack(env.DB, user.organization_id, d.id);
        }

        let aSql = `SELECT a.id, a.title, a.due_date, a.lead_days, a.done, a.note, a.recurrence, a.months, a.category, a.export_scope, a.dossier_id, a.created_by_name, a.created_at,
          CASE WHEN a.dossier_id IS NOT NULL THEN (SELECT c.name || ' (' || d.exercice || ')' FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = a.dossier_id) ELSE NULL END AS dossier_label
          FROM org_fiscal_alerts a WHERE a.organization_id = ?`;
        const aBinds: any[] = [user.organization_id];
        if (!isSupervisor(user.role)) {
          // Échéances du comptable = SES dossiers assignés + dossiers en renfort actif (pas le pack global)
            aSql += ` AND a.dossier_id IS NOT NULL AND EXISTS (SELECT 1 FROM org_dossiers d2 JOIN org_clients c2 ON d2.client_id = c2.id WHERE d2.id = a.dossier_id AND d2.status = 'en_cours' AND (` + dossierComp('d2', 'c2') + ` = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d2.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')))))`;
          aBinds.push(user.id, user.id);
        }
        if (dossierId) { aSql += ' AND a.dossier_id = ?'; aBinds.push(dossierId); }
        aSql += ' ORDER BY a.due_date ASC';
        const { results: rawRows } = await env.DB.prepare(aSql).bind(...aBinds).all();

        // Filtre export : échéance liée à un dossier visible uniquement si le statut
        // export du client est dans export_scope (NULL/non renseigné = non_exportatrice).
        // Les échéances globales (vue expert) ne sont pas filtrées : la puce affiche la portée.
        const rows = rawRows as any[];
        let expMap: Map<string, string> | null = null;
        if (rows.some(r => r.export_scope && r.dossier_id)) {
          const { results: expRows } = await env.DB.prepare('SELECT d.id AS did, c.export_status FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ?').bind(user.organization_id).all();
          expMap = new Map((expRows as any[]).map(r => [r.did, r.export_status || 'non_exportatrice']));
        }
        const kept: any[] = [];
        for (const r of rows) {
          let scope: string[] | null = null;
          if (r.export_scope) {
            try { const p = JSON.parse(r.export_scope); if (Array.isArray(p)) scope = p; } catch { scope = null; }
          }
          if (scope && r.dossier_id && expMap) {
            const st = expMap.get(r.dossier_id) || 'non_exportatrice';
            if (!scope.includes(st)) continue;
          }
          kept.push({ ...r, export_scope: scope });
        }

        const dones = new Set<string>();
        // D1 : max 100 variables par requête → découpage par paquets de 50
        const keptIds = kept.map((r: any) => String(r.id));
        for (let i = 0; i < keptIds.length; i += 50) {
          const chunk = keptIds.slice(i, i + 50);
          const { results: dres } = await env.DB.prepare(`SELECT alert_id, due_date FROM org_alert_dones WHERE alert_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
          for (const d of dres as any[]) dones.add(`${d.alert_id}|${d.due_date}`);
        }
        const today = new Date();
        const alerts = kept.flatMap(r => expandAlertOccurrence(r, dones, today));
        alerts.sort((a, b) => a.due_date.localeCompare(b.due_date));

        let tSql = `SELECT t.id, t.label, t.due_date, t.status, t.dossier_id, t.assigned_comptable_id, t.export_scope, c.export_status,
          c.name || ' (' || d.exercice || ')' AS dossier_label
          FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id
          WHERE c.organization_id = ? AND t.due_date IS NOT NULL AND t.status != 'fait' AND t.hidden = 0`;
        const tBinds: any[] = [user.organization_id];
            if (!isSupervisor(user.role)) { tSql += ` AND (` + dossierComp() + ` = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = t.dossier_id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))))`; tBinds.push(user.id, user.id); }
        if (dossierId) { tSql += ' AND t.dossier_id = ?'; tBinds.push(dossierId); }
        tSql += ' ORDER BY t.due_date ASC';
        const { results: rawFeedTasks } = await env.DB.prepare(tSql).bind(...tBinds).all();
        // Filtre export : tâche à portée visible uniquement si le statut du client est dedans
        const tasks = (rawFeedTasks as any[])
          .filter(t => exportScopeKeeps(t.export_scope, t.export_status))
          .map(t => {
            let scope: string[] | null = null;
            if (t.export_scope) { try { const p = JSON.parse(t.export_scope); if (Array.isArray(p)) scope = p; } catch { scope = null; } }
            return { id: t.id, label: t.label, due_date: t.due_date, status: t.status, dossier_id: t.dossier_id, assigned_comptable_id: t.assigned_comptable_id, dossier_label: t.dossier_label, export_scope: scope };
          });

        return json({ alerts, tasks });
      }

      if (path === '/api/org/alerts' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const body = await request.json() as any;
        const title = (body.title || '').trim();
        const dueDate = (body.due_date || '').trim();
        if (!title) return json({ error: 'Libellé requis' }, 400);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || isNaN(Date.parse(dueDate))) return json({ error: 'Date invalide (AAAA-MM-JJ)' }, 400);
        const recurrence = ['once', 'mensuelle', 'trimestrielle', 'annuelle'].includes(body.recurrence) ? body.recurrence : 'once';
        const category = ['morale', 'physique'].includes(body.category) ? body.category : null;
        let lead = Number(body.lead_days);
        if (!Number.isFinite(lead)) lead = 7;
        lead = Math.max(0, Math.min(60, Math.round(lead)));
        let dossierId: string | null = null;
        if (body.dossier_id) {
          const d = await env.DB.prepare('SELECT d.id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE d.id = ? AND c.organization_id = ?').bind(body.dossier_id, user.organization_id).first();
          if (!d) return json({ error: 'Dossier introuvable' }, 404);
          dossierId = String(body.dossier_id);
          if (!await orgCanAccessDossier(user, dossierId)) return json({ error: 'Accès refusé' }, 403);
        } else if (!isSupervisor(user.role)) {
          // Échéances du comptable = liées à ses dossiers (le pack global n'est pas visible pour lui)
          return json({ error: 'Échéance globale réservée à l\'expert — liez votre échéance à un dossier' }, 403);
        }
        const exportScope = parseExportScope(body.export_scope);
        const id = genId();
        await env.DB.prepare('INSERT INTO org_fiscal_alerts (id, organization_id, title, due_date, lead_days, recurrence, category, dossier_id, note, export_scope, created_by, created_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(id, user.organization_id, title, dueDate, lead, recurrence === 'once' ? null : recurrence, category, dossierId, (body.note || '').trim() || null, exportScope, user.id, user.full_name).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'alert_added\', \'alert\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, id, JSON.stringify({ title, due_date: dueDate, lead_days: lead, recurrence, category, dossier_id: dossierId })).run();
        const row = await env.DB.prepare('SELECT * FROM org_fiscal_alerts WHERE id = ?').bind(id).first();
        return json(row, 201);
      }

      if (orgAlertMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const row = await env.DB.prepare('SELECT * FROM org_fiscal_alerts WHERE id = ? AND organization_id = ?').bind(orgAlertMatch[1], user.organization_id).first() as any;
        if (!row) return json({ error: 'Échéance introuvable' }, 404);
        // Comptable : uniquement les échéances liées à ses dossiers (les globales sont réservées à l'expert)
        if (!isSupervisor(user.role) && (!row.dossier_id || !await orgCanAccessDossier(user, row.dossier_id))) return json({ error: 'Accès refusé' }, 403);
        const body = await request.json() as any;
        const occ = body.occurrence ? String(body.occurrence).trim() : null;
        if (occ && (!/^\d{4}-\d{2}-\d{2}$/.test(occ) || isNaN(Date.parse(occ)))) return json({ error: 'Occurrence invalide' }, 400);
        const updates: string[] = [];
        const binds: any[] = [];
        let toggleDone: boolean | undefined;
        if (body.title !== undefined) {
          const v = (body.title || '').trim();
          if (!v) return json({ error: 'Libellé requis' }, 400);
          updates.push('title = ?'); binds.push(v);
        }
        if (body.due_date !== undefined) {
          const v = (body.due_date || '').trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) return json({ error: 'Date invalide (AAAA-MM-JJ)' }, 400);
          updates.push('due_date = ?'); binds.push(v);
        }
        if (body.lead_days !== undefined) {
          const l = Math.max(0, Math.min(60, Math.round(Number(body.lead_days) || 0)));
          updates.push('lead_days = ?'); binds.push(l);
        }
        if (body.note !== undefined) { updates.push('note = ?'); binds.push((body.note || '').trim() || null); }
        if (body.recurrence !== undefined) {
          if (!['once', 'mensuelle', 'trimestrielle', 'annuelle'].includes(body.recurrence)) return json({ error: 'Récurrence invalide' }, 400);
          updates.push('recurrence = ?'); binds.push(body.recurrence === 'once' ? null : body.recurrence);
        }
        if (body.category !== undefined) {
          if (body.category !== null && !['morale', 'physique'].includes(body.category)) return json({ error: 'Catégorie invalide' }, 400);
          updates.push('category = ?'); binds.push(body.category || null);
        }
        if (body.export_scope !== undefined) {
          if (body.export_scope !== null && !Array.isArray(body.export_scope)) return json({ error: 'Portée export invalide' }, 400);
          if (Array.isArray(body.export_scope) && body.export_scope.some((s: any) => !EXPORT_STATUSES.includes(s))) return json({ error: 'Portée export invalide' }, 400);
          updates.push('export_scope = ?'); binds.push(parseExportScope(body.export_scope));
        }
        if (body.done !== undefined) toggleDone = !!body.done;

        if (toggleDone !== undefined) {
          if (row.recurrence) {
            if (!occ) return json({ error: 'Date d\'occurrence requise pour une échéance récurrente' }, 400);
            if (toggleDone) {
              await env.DB.prepare('INSERT OR REPLACE INTO org_alert_dones (alert_id, due_date, organization_id) VALUES (?, ?, ?)').bind(row.id, occ, user.organization_id).run();
            } else {
              await env.DB.prepare('DELETE FROM org_alert_dones WHERE alert_id = ? AND due_date = ?').bind(row.id, occ).run();
            }
          } else {
            updates.push('done = ?'); binds.push(toggleDone ? 1 : 0);
          }
        }

        if (updates.length > 0) {
          await env.DB.prepare(`UPDATE org_fiscal_alerts SET ${updates.join(', ')} WHERE id = ?`).bind(...binds, orgAlertMatch[1]).run();
        } else if (toggleDone === undefined) {
          return json({ error: 'Rien à modifier' }, 400);
        }

        if (toggleDone !== undefined) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'alert_toggled\', \'alert\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgAlertMatch[1], JSON.stringify({ title: row.title, done: toggleDone ? 1 : 0, occurrence: row.recurrence ? occ : null })).run();
        }
        const fresh = await env.DB.prepare('SELECT * FROM org_fiscal_alerts WHERE id = ?').bind(orgAlertMatch[1]).first();
        return json(fresh);
      }

      if (orgAlertMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const row = await env.DB.prepare('SELECT * FROM org_fiscal_alerts WHERE id = ? AND organization_id = ?').bind(orgAlertMatch[1], user.organization_id).first() as any;
        if (!row) return json({ error: 'Échéance introuvable' }, 404);
        if (!isSupervisor(user.role) && (!row.dossier_id || !await orgCanAccessDossier(user, row.dossier_id))) return json({ error: 'Accès refusé' }, 403);
        await env.DB.prepare('DELETE FROM org_alert_dones WHERE alert_id = ?').bind(orgAlertMatch[1]).run();
        await env.DB.prepare('DELETE FROM org_fiscal_alerts WHERE id = ?').bind(orgAlertMatch[1]).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'alert_deleted\', \'alert\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, orgAlertMatch[1], JSON.stringify({ title: row.title, due_date: row.due_date })).run();
        return json({ ok: true });
      }

      // --- ORG: NOTIFICATIONS INTERNES (relances automatiques) ---
      if (path === '/api/org/notifications' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        await ensureNotifications(env, user.organization_id);
        const { results } = await env.DB.prepare('SELECT id, dossier_id, message, read, created_at FROM org_notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50').bind(user.id).all();
        const unread = await env.DB.prepare('SELECT COUNT(*) as n FROM org_notifications WHERE user_id = ? AND read = 0').bind(user.id).first() as any;
        return json({ notifications: results, unread: Number(unread?.n || 0) });
      }

      if (path === '/api/org/notifications/read' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const body = await request.json() as any;
        if (body.all) {
          await env.DB.prepare('UPDATE org_notifications SET read = 1 WHERE user_id = ? AND read = 0').bind(user.id).run();
          return json({ ok: true, unread: 0 });
        }
        const id = String(body.id || '').trim();
        if (!id) return json({ error: 'id requis' }, 400);
        const row = await env.DB.prepare('SELECT id FROM org_notifications WHERE id = ? AND user_id = ?').bind(id, user.id).first();
        if (!row) return json({ error: 'Notification introuvable' }, 404);
        await env.DB.prepare('UPDATE org_notifications SET read = 1 WHERE id = ?').bind(id).run();
        const unread = await env.DB.prepare('SELECT COUNT(*) as n FROM org_notifications WHERE user_id = ? AND read = 0').bind(user.id).first() as any;
        return json({ ok: true, unread: Number(unread?.n || 0) });
      }

      // --- ORG: RAPPORT MENSUEL (synthèse exportable : état des dossiers + heures + échéances) ---
      if (path === '/api/org/reports/monthly' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const sp = new URL(request.url).searchParams;
        const nowTn = new Date(Date.now() + 3600000);
        const curYear = nowTn.getUTCFullYear();
        const curMonth = nowTn.getUTCMonth() + 1;
        const exercice = Number(sp.get('exercice')) || curYear;
        const month = Math.min(12, Math.max(1, Number(sp.get('month')) || curMonth));
        const p2 = (n: number) => String(n).padStart(2, '0');
        const mStart = `${exercice}-${p2(month)}-01`;
        const mEnd = `${exercice}-${p2(month)}-${p2(new Date(Date.UTC(exercice, month, 0)).getUTCDate())}`;
        const mNext = month === 12 ? `${exercice + 1}-01-01` : `${exercice}-${p2(month + 1)}-01`;
        const todayStr = nowTn.toISOString().slice(0, 10);
        // Retards = en retard à la date de rapport (passé) ou à aujourd'hui (mois courant)
        const lateCutoff = mEnd < todayStr ? mNext : todayStr;
        const MONTHS = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
        const isSup = isSupervisor(user.role);
        // Périmètre : expert = tout le cabinet ; comptable = dossiers assignés + renforts actifs
        const scope = isSup ? '' : ` AND (` + dossierComp() + ` = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now'))))`;
        const scopeBinds = isSup ? [] : [user.id, user.id];

        const { results: dRows } = await env.DB.prepare(
          `SELECT d.id, d.status, d.exercice, c.name as client_name, ` + ancientSql('d') + ` as is_ancient FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND d.exercice = ?${scope} ORDER BY c.name`
        ).bind(user.organization_id, exercice, ...scopeBinds).all();

        const { results: tRows } = await env.DB.prepare(
          `SELECT t.dossier_id, COUNT(*) as total, SUM(CASE WHEN t.status = 'fait' THEN 1 ELSE 0 END) as done FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND d.exercice = ? AND t.hidden = 0 AND t.label != '${ANCIENT_TASK_LABEL}'${scope} GROUP BY t.dossier_id`
        ).bind(user.organization_id, exercice, ...scopeBinds).all();
        const tByD = new Map((tRows as any[]).map(r => [String(r.dossier_id), r]));

        const { results: docRows } = await env.DB.prepare(
          `SELECT e.dossier_id, COUNT(*) as total, SUM(CASE WHEN e.received = 1 THEN 1 ELSE 0 END) as received FROM org_expected_documents e JOIN org_dossiers d ON e.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND d.exercice = ?${scope} GROUP BY e.dossier_id`
        ).bind(user.organization_id, exercice, ...scopeBinds).all();
        const docByD = new Map((docRows as any[]).map(r => [String(r.dossier_id), r]));

        // Heures du mois (jour local TN = started_at + 60 min) ; le comptable n'a que les siennes
        const hFrom = ` FROM org_time_entries te JOIN org_dossiers d ON te.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND d.exercice = ? AND te.stopped_at IS NOT NULL AND datetime(te.started_at, '+60 minutes') >= ? AND datetime(te.started_at, '+60 minutes') < ?${isSup ? '' : ' AND te.user_id = ?'}${scope}`;
        const hBinds = [user.organization_id, exercice, mStart, mNext, ...(isSup ? [] : [user.id]), ...scopeBinds];
        const { results: hDRows } = await env.DB.prepare(`SELECT te.dossier_id, COALESCE(SUM(te.duration_seconds), 0) as secs${hFrom} GROUP BY te.dossier_id`).bind(...hBinds).all();
        const hByD = new Map((hDRows as any[]).map(r => [String(r.dossier_id), Number(r.secs) || 0]));
        const { results: hURows } = await env.DB.prepare(
          `SELECT te.user_id, u.full_name, COALESCE(SUM(te.duration_seconds), 0) as secs, COUNT(*) as entries FROM org_time_entries te JOIN org_users u ON te.user_id = u.id JOIN org_dossiers d ON te.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND d.exercice = ? AND te.stopped_at IS NOT NULL AND datetime(te.started_at, '+60 minutes') >= ? AND datetime(te.started_at, '+60 minutes') < ?${isSup ? '' : ' AND te.user_id = ?'}${scope} GROUP BY te.user_id, u.full_name ORDER BY secs DESC`
        ).bind(...hBinds).all();

        const { results: lateRows } = await env.DB.prepare(
          `SELECT t.label, t.due_date, t.status, t.dossier_id, c.name || ' (' || d.exercice || ')' as dossier_label FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND d.exercice = ? AND t.hidden = 0 AND t.status != 'fait' AND t.due_date IS NOT NULL AND t.due_date < ?${scope} ORDER BY t.due_date ASC LIMIT 200`
        ).bind(user.organization_id, exercice, lateCutoff, ...scopeBinds).all();

        // Qualite du mois : verifications vs renvois en correction (audit_log, taches de l'exercice)
        let qRows: any[] = [];
        try {
          const res = await env.DB.prepare(
            `SELECT a.action, COUNT(*) as n FROM org_audit_log a JOIN org_tasks t ON a.target_id = t.id JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE a.organization_id = ? AND c.deleted_at IS NULL AND d.exercice = ? AND a.action IN ('task_verified','task_returned') AND a.created_at >= ? AND a.created_at < ?${scope} GROUP BY a.action`
          ).bind(user.organization_id, exercice, mStart, mNext, ...scopeBinds).all();
          qRows = res.results as any[];
        } catch { qRows = []; }

        // Échéances dont une occurrence tombe dans le mois (expansion des récurrences)
        let aScope = '';
        const aBinds: any[] = [user.organization_id];
        if (!isSup) {
          aScope = ` AND a.dossier_id IS NOT NULL AND EXISTS (SELECT 1 FROM org_dossiers da JOIN org_clients ca ON da.client_id = ca.id WHERE da.id = a.dossier_id AND da.status = 'en_cours' AND (` + dossierComp('da', 'ca') + ` = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = da.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')))))`;
          aBinds.push(user.id, user.id);
        }
        const { results: aRows } = await env.DB.prepare(`SELECT a.id, a.title, a.due_date, a.recurrence, a.months, a.done, a.dossier_id FROM org_fiscal_alerts a WHERE a.organization_id = ?${aScope} ORDER BY a.due_date ASC`).bind(...aBinds).all();
        const dones = new Set<string>();
        const alertIds = (aRows as any[]).map(r => String(r.id));
        for (let i = 0; i < alertIds.length; i += 50) {
          const chunk = alertIds.slice(i, i + 50);
          const { results: dres } = await env.DB.prepare(`SELECT alert_id, due_date FROM org_alert_dones WHERE alert_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
          for (const d of dres as any[]) dones.add(`${d.alert_id}|${d.due_date}`);
        }
        const dLabel = new Map((dRows as any[]).map(r => [String(r.id), String(r.client_name) + ' (' + r.exercice + ')']));
        const alerts: any[] = [];
        for (const r of aRows as any[]) {
          const base = { id: r.id, title: r.title, dossier_id: r.dossier_id, dossier_label: r.dossier_id ? (dLabel.get(String(r.dossier_id)) || null) : null };
          if (!r.recurrence) {
            if (String(r.due_date) >= mStart && String(r.due_date) <= mEnd) alerts.push({ ...base, due_date: r.due_date, done: !!r.done });
            continue;
          }
          const [, am, ad] = String(r.due_date).split('-').map(Number);
          let monthsArr: number[];
          if (r.months) { try { monthsArr = JSON.parse(r.months); } catch { monthsArr = []; } }
          else if (r.recurrence === 'mensuelle') monthsArr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
          else if (r.recurrence === 'trimestrielle') monthsArr = [am, (am + 2) % 12 + 1, (am + 5) % 12 + 1, (am + 8) % 12 + 1];
          else monthsArr = [am];
          if (!monthsArr.includes(month)) continue;
          const dim = new Date(Date.UTC(exercice, month, 0)).getUTCDate();
          const iso = `${exercice}-${p2(month)}-${p2(Math.min(ad, dim))}`;
          alerts.push({ ...base, due_date: iso, done: dones.has(`${r.id}|${iso}`) });
        }
        alerts.sort((a, b) => a.due_date.localeCompare(b.due_date));

        let tasksTotal = 0, tasksDone = 0, docsTotal = 0, docsReceived = 0, hoursSec = 0;
        const dossierList = (dRows as any[]).map(d => {
          const t = tByD.get(String(d.id)) as any;
          const doc = docByD.get(String(d.id)) as any;
          const tt = Number(t?.total || 0), td = Number(t?.done || 0);
          const dt = Number(doc?.total || 0), dr = Number(doc?.received || 0);
          const hs = hByD.get(String(d.id)) || 0;
          const late = (lateRows as any[]).filter(x => String(x.dossier_id) === String(d.id)).length;
          tasksTotal += tt; tasksDone += td; docsTotal += dt; docsReceived += dr; hoursSec += hs;
          return { id: d.id, client_name: d.client_name, exercice: d.exercice, status: d.status, tasks_total: tt, tasks_done: td, tasks_late: late, docs_total: dt, docs_received: dr, hours_seconds: hs, progress: d.is_ancient ? null : (tt ? Math.round(td / tt * 1000) / 10 : 0) };
        });

        const qualVerified = qRows.filter(r => r.action === 'task_verified').reduce((s, r) => s + Number(r.n), 0);
        const qualReturned = qRows.filter(r => r.action === 'task_returned').reduce((s, r) => s + Number(r.n), 0);
        const qualTotal = qualVerified + qualReturned;

        // Heures normales du mois : norme journaliere de chaque utilisateur
        // (org_users.hours_norm_seconds, defaut 8h30) x jours ouvres. Le mois
        // courant ne compte que les jours deja passes, sinon tout le monde
        // parait en deficit des le 1er du mois.
        let workdays = 0;
        {
          const end = mEnd < todayStr ? mEnd : todayStr;
          if (end >= mStart) {
            const d = new Date(mStart + 'T00:00:00Z');
            const stop = new Date(end + 'T00:00:00Z');
            while (d <= stop) {
              const dow = d.getUTCDay();
              if (dow !== 0 && dow !== 6) workdays++;
              d.setUTCDate(d.getUTCDate() + 1);
            }
          }
        }
        const NORM_DEFAULT = 30600;
        const { results: normRows } = await env.DB.prepare(
          "SELECT id, full_name, hours_norm_seconds FROM org_users WHERE organization_id = ? AND is_active = 1 AND role IN ('comptable','expert','manager') ORDER BY full_name"
        ).bind(user.organization_id).all();
        // Temps interne du mois (reunions, informatique...) : il fait partie de la
        // journee, donc il entre dans le total compare a la norme.
        const { results: intRows } = await env.DB.prepare(
          "SELECT user_id, COALESCE(SUM(duration_seconds),0) as secs FROM org_internal_time_entries WHERE organization_id = ? AND stopped_at IS NOT NULL AND datetime(started_at, '+60 minutes') >= ? AND datetime(started_at, '+60 minutes') < ? GROUP BY user_id"
        ).bind(user.organization_id, mStart, mNext).all();
        const intByUser = new Map((intRows as any[]).map(r => [String(r.user_id), Number(r.secs) || 0]));
        const hByUser = new Map((hURows as any[]).map(r => [String(r.user_id), r]));
        const people = (normRows as any[]).filter(p => isSup || String(p.id) === String(user.id));
        const hoursByUser = people.map(p => {
          const h: any = hByUser.get(String(p.id));
          const dossierSec = Number(h?.secs) || 0;
          const internalSec = intByUser.get(String(p.id)) || 0;
          const normDay = Number(p.hours_norm_seconds) > 0 ? Number(p.hours_norm_seconds) : NORM_DEFAULT;
          return {
            user_id: p.id,
            full_name: p.full_name,
            seconds: dossierSec,
            internal_seconds: internalSec,
            total_seconds: dossierSec + internalSec,
            entries: Number(h?.entries) || 0,
            norm_day_seconds: normDay,
            norm_seconds: normDay * workdays,
          };
        }).sort((a, b) => b.total_seconds - a.total_seconds);
        const normTotal = hoursByUser.reduce((s, u) => s + u.norm_seconds, 0);
        const totalHoursAll = hoursByUser.reduce((s, u) => s + u.total_seconds, 0);

        return json({
          exercice, month, month_label: `${MONTHS[month - 1]} ${exercice}`,
          generated_at: new Date().toISOString(),
          scope: isSup ? 'cabinet' : 'comptable',
          totals: {
            dossiers: dossierList.length,
            dossiers_clos: dossierList.filter(d => d.status === 'clos').length,
            tasks_total: tasksTotal, tasks_done: tasksDone,
            progress: tasksTotal ? Math.round(tasksDone / tasksTotal * 1000) / 10 : 0,
            tasks_late: (lateRows as any[]).length,
            docs_total: docsTotal, docs_received: docsReceived,
            hours_seconds: hoursSec,
            hours_total_seconds: totalHoursAll,
            hours_internal_seconds: Math.max(0, totalHoursAll - hoursSec),
            hours_norm_seconds: normTotal,
            hours_tolerance_seconds: 1800,
            workdays,
            alerts_due: alerts.length, alerts_done: alerts.filter(a => a.done).length,
            verify_done: qualVerified, verify_returned: qualReturned,
            verify_score: qualTotal > 0 ? Math.round(qualVerified / qualTotal * 100) : null,
          },
          hours_by_user: hoursByUser,
          dossiers: dossierList,
          alerts,
          late_tasks: (lateRows as any[]).map(x => ({ label: x.label, due_date: x.due_date, status: x.status, dossier_label: x.dossier_label })),
        });
      }

      // --- ORG: EXPERT — COMPTABLES ---
      if (path === '/api/org/comptables' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        // Exercice affiche (selecteur du dashboard expert) : quand il est
        // fourni, les cartes comptables parlent de CET exercice seul — sinon
        // le passage a 2026 (dossiers clotures) affichait 0 % partout parce
        // que les requetes ne connaissaient que les dossiers en_cours (2027).
        // Sans parametre (autres appelants), comportement historique inchange.
        const exerciceRaw = Number(new URL(request.url).searchParams.get('exercice'));
        const exercice = Number.isInteger(exerciceRaw) && exerciceRaw > 0 ? exerciceRaw : undefined;
        const { results } = await env.DB.prepare("SELECT id, full_name, email, is_active, created_at, last_seen_at, role, role_label, CASE WHEN ? THEN hourly_cost_cents ELSE NULL END AS hourly_cost_cents FROM org_users WHERE organization_id = ? AND role IN ('comptable','expert','manager') ORDER BY full_name").bind(isSupervisor(user.role) ? 1 : 0, user.organization_id).all();
        // Presence : derniere activite (< 3 min = connecte) + heures pointees du jour (journée locale TN = UTC+1)
        const { results: dayRows } = await env.DB.prepare("SELECT user_id, COALESCE(SUM(duration_seconds),0) AS secs FROM org_time_entries WHERE stopped_at IS NOT NULL AND started_at >= datetime('now','start of day','-60 minutes') GROUP BY user_id").all();
        const dayByUser = new Map((dayRows as any[]).map(r => [r.user_id, r.secs]));
        // Temps interne (reunion, informatique, ...) pointe aujourd'hui
        const { results: internalDayRows } = await env.DB.prepare("SELECT user_id, COALESCE(SUM(duration_seconds),0) AS secs FROM org_internal_time_entries WHERE stopped_at IS NOT NULL AND started_at >= datetime('now','start of day','-60 minutes') GROUP BY user_id").all();
        const internalDayByUser = new Map((internalDayRows as any[]).map(r => [r.user_id, r.secs]));
        // Chrono en cours (1 requete pour tout le cabinet) : on ramene aussi le
        // libelle de la tâche pour afficher « ce qu'elle fait maintenant » sur la
        // carte elle-meme, sans ouvrir sa fiche (LEFT JOIN : un chrono ne doit pas
        // disparaitre si la tâche a ete supprimee).
        const { results: running } = await env.DB.prepare('SELECT te.user_id, te.task_id, te.started_at, t.label AS task_label, t.dossier_id AS dossier_id FROM org_time_entries te LEFT JOIN org_tasks t ON t.id = te.task_id WHERE te.stopped_at IS NULL').all();
        const { results: runningInternal } = await env.DB.prepare('SELECT user_id, started_at, category AS task_label FROM org_internal_time_entries WHERE stopped_at IS NULL').all();
        const runByUser = new Map<string, any>();
        for (const r of running as any[]) runByUser.set(r.user_id, r);
        for (const r of runningInternal as any[]) if (!runByUser.has(r.user_id)) runByUser.set(r.user_id, { ...r, task_label: r.task_label || 'Temps interne', dossier_id: null });
        const nowS = Math.floor(Date.now() / 1000);
        const parseUtc = (s: any) => s ? Math.floor(Date.parse(String(s).replace(' ', 'T') + 'Z') / 1000) : 0;
        // Norme par utilisateur (defaut 8h30 = 30600s) — Abla manager = 8h
        const { results: normRows } = await env.DB.prepare('SELECT id, hours_norm_seconds FROM org_users WHERE organization_id = ?').bind(user.organization_id).all();
        const normByUser = new Map((normRows as any[]).map(r => [r.id, Number(r.hours_norm_seconds) > 0 ? Number(r.hours_norm_seconds) : 30600]));
        const dowTn = new Date(Date.now() + 3600000).getUTCDay();
        const normSecFor = (uid: string) => (dowTn !== 0 && dowTn !== 6) ? (normByUser.get(uid) || 30600) : 0;
        // 2 requetes groupees au lieu de 2 par comptable (19 requetes pour 8
        // comptables) : le plafond CPU du Worker gratuit se partage entre les
        // requetes concurrentes d'un isolat, d'ou des 503 "error code: 1102".
        const clientsByUid = new Map<string, any[]>();
        {
          // Ordre des binds = ordre des ? dans le SQL : exercice (dans le ON
          // du LEFT JOIN) AVANT organisation_id (dans le WHERE).
          const binds: any[] = [];
          const joinExercice = exercice !== undefined ? ' AND d.exercice = ?' : '';
          if (exercice !== undefined) binds.push(exercice);
          binds.push(user.organization_id);
          const { results: rows } = await env.DB.prepare("SELECT " + dossierComp() + " as uid, c.id, d.cached_progress, " + ancientSql('d') + " as is_ancient FROM org_clients c LEFT JOIN org_dossiers d ON d.client_id = c.id" + (exercice !== undefined ? joinExercice : " AND d.status = 'en_cours'") + " WHERE c.organization_id = ? AND c.deleted_at IS NULL AND " + dossierComp() + " IS NOT NULL").bind(...binds).all();
          for (const r of rows as any[]) {
            const list = clientsByUid.get(r.uid);
            if (list) list.push(r); else clientsByUid.set(r.uid, [r]);
          }
        }
        const tasksByUid = new Map<string, any[]>();
        {
            const taskBinds: any[] = [user.organization_id];
            if (exercice !== undefined) taskBinds.push(exercice);
            const { results: rows } = await pgAll(env, "SELECT " + dossierComp() + " as uid, t.label, t.status, t.export_scope, t.month, t.due_date, c.export_status, d.exercice, d.status AS dossier_status FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND c.deleted_at IS NULL AND " + dossierComp() + " IS NOT NULL" + (exercice !== undefined ? ' AND d.exercice = ?' : " AND d.status = 'en_cours'") + " AND t.hidden = 0", ...taskBinds);
          for (const r of rows as any[]) {
            const list = tasksByUid.get(r.uid);
            if (list) list.push(r); else tasksByUid.set(r.uid, [r]);
          }
        }
        // Qualite : verifications vs renvois en correction par comptable (depuis audit_log)
        const qualByUid = new Map<string, { verified: number; returned: number }>();
        {
          const { results: rows } = await pgAll(env, "SELECT t.done_by as uid, a.action, COUNT(*) as n FROM org_audit_log a JOIN org_tasks t ON a.target_id = t.id WHERE a.organization_id = ? AND a.action IN ('task_verified','task_returned') AND t.done_by IS NOT NULL GROUP BY t.done_by, a.action", user.organization_id);
          for (const r of rows as any[]) {
            const q = qualByUid.get(r.uid) || { verified: 0, returned: 0 };
            if (r.action === 'task_verified') q.verified += Number(r.n); else q.returned += Number(r.n);
            qualByUid.set(r.uid, q);
          }
        }
        const enriched = results.map((c: any) => {
          const clients = clientsByUid.get(c.id) || [];
          const taskStats = tasksByUid.get(c.id) || [];
          const today = new Date().toISOString().slice(0, 10);
          const s = { total: 0, fait: 0, en_cours: 0, bloque_client: 0, overdue: 0 };
          // Verification : compteurs volontairement HORS perimetre d'export et HORS
          // perimetre de mois. Une tâche rendue par le comptable doit etre validee
          // quel que soit son mois (et la file « a verifier » de l'expert, elle,
          // n'est filtree ni par mois ni par export) : les deux nombres doivent
          // parler du meme ensemble, sinon le taux affiche est faux.
          const vc = { validated: 0, pending: 0 };
          for (const t of taskStats as any[]) {
            if (t.status === 'fait') vc.validated++; else if (t.status === 'a_verifier') vc.pending++;
            // Tâche unique d'exercice ancien : jamais dans l'avancement
            if (t.label === ANCIENT_TASK_LABEL) continue;
            if (!exportScopeKeeps(t.export_scope, t.export_status)) continue;
            if (!inDashboardScope(t.month, t.exercice)) continue;
            s.total++; if (t.status === 'fait') s.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') s.en_cours++; else if (t.status === 'bloque_client') s.bloque_client++;
            // Retard : uniquement sur un dossier encore en cours — un exercice
            // passe/cloture afficherait sinon des milliers de « retards » fantomes.
            if (t.dossier_status === 'en_cours' && t.status !== 'fait' && t.due_date && String(t.due_date).slice(0, 10) < today) s.overdue++;
          }
          const runRow = runByUser.get(c.id);
          const runStart = parseUtc(runRow?.started_at);
          // Garde-fou : l'affichage ne depasse jamais le plafond du jour.
          const runElapsed = Math.max(0, runStart ? nowS - runStart : 0);
          const ownNorm = normSecFor(c.id);
          const ownCap = ownNorm > 0 ? ownNorm + DAY_TOLERANCE_SECONDS : null;
          const qual = qualByUid.get(c.id) || { verified: 0, returned: 0 };
          const qualTotal = qual.verified + qual.returned;
          // Moyenne : les dossiers d'exercice ancien (avancement « — ») sont exclus
          // du numerateur ET du denominateur
          const progRows = clients.filter((cl: any) => !cl.is_ancient);
          return { ...c, role: c.role_label || c.role, client_count: clients.length, avg_progress: progRows.length > 0 ? Math.round(progRows.reduce((sum: number, cl: any) => sum + (cl.cached_progress || 0), 0) / progRows.length * 10) / 10 : 0, task_stats: s,
            verify_counts: vc,
            active_timer: runRow ? { task_label: runRow.task_label || 'Tâche', started_at: runRow.started_at, dossier_id: runRow.dossier_id || null, task_id: runRow.task_id || null, elapsed_seconds: ownCap === null ? runElapsed : Math.min(runElapsed, ownCap), over_limit: ownCap !== null && runElapsed > ownCap } : null,
            verify_stats: { verified: qual.verified, returned: qual.returned, score: qualTotal > 0 ? Math.round((qual.verified / qualTotal) * 100) : null },
            online: parseUtc(c.last_seen_at) >= nowS - 180,
            worked_today_seconds: Math.min((Number(dayByUser.get(c.id)) || 0) + (Number(internalDayByUser.get(c.id)) || 0) + runElapsed, ownCap === null ? Infinity : ownCap),
            norm_seconds: ownNorm };
        });
        return json(enriched);
      }

      if (path === '/api/org/comptables' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const { full_name, email, password, role, hourly_cost_cents } = await request.json() as any;
        if (!full_name || !email || !password) return json({ error: 'Nom, email et mot de passe requis' }, 400);
        if (password.length < 12) return json({ error: 'Le mot de passe doit faire au moins 12 caractères' }, 400);
        if (role !== undefined && !['comptable', 'manager', 'expert'].includes(role)) return json({ error: 'Rôle invalide (comptable, manager ou expert)' }, 400);
        if (hourly_cost_cents !== undefined && hourly_cost_cents !== null && (!Number.isInteger(hourly_cost_cents) || hourly_cost_cents < 0 || hourly_cost_cents > 100000000)) return json({ error: 'Coût horaire invalide (centimes)' }, 400);
        const existing = await env.DB.prepare('SELECT id FROM org_users WHERE email = ?').bind(email).first();
        if (existing) return json({ error: 'Cet email est déjà utilisé' }, 409);
        const effRole: string = ['manager', 'expert'].includes(role) ? role : 'comptable';
        const id = genId();
        const salt = crypto.randomUUID().slice(0, 16);
        const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + password));
        const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
        await env.DB.prepare('INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role, role_label, must_change_password, hourly_cost_cents) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)').bind(id, user.organization_id, full_name, email, salt + ':' + hashHex, effRole === 'comptable' ? 'comptable' : 'expert', effRole === 'manager' ? 'manager' : null, hourly_cost_cents ?? null).run();
        if (effRole !== 'comptable') {
          await env.DB.prepare("INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, 'user_role_changed', 'user', ?, ?)").bind(genId(), user.organization_id, user.id, user.full_name, id, JSON.stringify({ old: 'comptable', new: effRole, created: true })).run();
        }
        return json({ id, full_name, email, role: effRole }, 201);
      }

      const orgCompToggleMatch = path.match(/^\/api\/org\/comptables\/([^/]+)$/);
      if (orgCompToggleMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const { is_active, full_name, email, password, role, hourly_cost_cents } = await request.json() as any;
        const target = await env.DB.prepare("SELECT id, role, role_label, is_active, hourly_cost_cents FROM org_users WHERE id = ? AND organization_id = ? AND role IN ('comptable','expert','manager')").bind(orgCompToggleMatch[1], user.organization_id).first() as any;
        if (!target) return json({ error: 'Comptable non trouvé' }, 404);
        if (target.id === user.id) return json({ error: 'Impossible de modifier son propre compte' }, 400);
        if (hourly_cost_cents !== undefined && hourly_cost_cents !== null && (!Number.isInteger(hourly_cost_cents) || hourly_cost_cents < 0 || hourly_cost_cents > 100000000)) return json({ error: 'Coût horaire invalide (centimes)' }, 400);
        const curEff: string = target.role_label || target.role;
        let newEff: string | null = null;
        if (role !== undefined) {
          if (!['comptable', 'manager', 'expert'].includes(role)) return json({ error: 'Rôle invalide (comptable, manager ou expert)' }, 400);
          newEff = role;
        }
        // Garde-fou : il doit rester au moins un superviseur actif (expert/manager)
        const willBeSupervisor = newEff !== null ? newEff !== 'comptable' : target.role === 'expert';
        const willBeActive = is_active !== undefined ? !!is_active : !!target.is_active;
        if (target.role === 'expert' && !(willBeSupervisor && willBeActive)) {
          const { results: sups } = await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND role = 'expert' AND is_active = 1 AND id != ?").bind(user.organization_id, target.id).all();
          if (sups.length === 0) return json({ error: 'Impossible : au moins un superviseur (expert/manager) doit rester actif' }, 400);
        }
        const sets: string[] = [];
        const binds: any[] = [];
        if (is_active !== undefined) { sets.push('is_active = ?'); binds.push(is_active ? 1 : 0); }
        if (hourly_cost_cents !== undefined) { sets.push('hourly_cost_cents = ?'); binds.push(hourly_cost_cents === null || hourly_cost_cents === '' ? null : Number(hourly_cost_cents)); }
        if (newEff !== null) {
          sets.push('role = ?', 'role_label = ?');
          binds.push(newEff === 'comptable' ? 'comptable' : 'expert', newEff === 'manager' ? 'manager' : null);
        }
        if (full_name !== undefined) {
          const name = String(full_name).trim();
          if (!name) return json({ error: 'Nom requis' }, 400);
          sets.push('full_name = ?');
          binds.push(name);
        }
        if (email !== undefined) {
          const mail = String(email).trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return json({ error: 'Email invalide' }, 400);
          const existing = await env.DB.prepare('SELECT id FROM org_users WHERE email = ? AND id != ?').bind(mail, orgCompToggleMatch[1]).first();
          if (existing) return json({ error: 'Cet email est déjà utilisé' }, 409);
          sets.push('email = ?');
          binds.push(mail);
        }
        if (password !== undefined && password !== null && password !== '') {
          if (password.length < 12) return json({ error: 'Le mot de passe doit faire au moins 12 caractères' }, 400);
          const salt = crypto.randomUUID().slice(0, 16);
          const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + password));
          const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
          sets.push('password_hash = ?', 'must_change_password = 1');
          binds.push(salt + ':' + hashHex);
        }
        if (sets.length === 0) return json({ error: 'Aucun champ à mettre à jour' }, 400);
        await env.DB.prepare(`UPDATE org_users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, orgCompToggleMatch[1]).run();
        if (hourly_cost_cents !== undefined) {
          await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'hourly_cost_updated', 'user', target.id, JSON.stringify({ old_hourly_cost_cents: target.hourly_cost_cents ?? null, new_hourly_cost_cents: hourly_cost_cents === null || hourly_cost_cents === '' ? null : Number(hourly_cost_cents) })).run();
        }
        if (newEff !== null && newEff !== curEff) {
          await env.DB.prepare("INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, 'user_role_changed', 'user', ?, ?)").bind(genId(), user.organization_id, user.id, user.full_name, target.id, JSON.stringify({ old: curEff, new: newEff })).run();
        }
        return json({ ok: true, role: newEff ?? curEff });
      }

      // --- ORG: DELETE USER (expert + manager) — pour supprimer un compte de test/jetable ---
      if (orgCompToggleMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        if (orgCompToggleMatch[1] === user.id) return json({ error: 'Impossible de supprimer son propre compte' }, 400);
        const target = await env.DB.prepare("SELECT id, role, full_name, email FROM org_users WHERE id = ? AND organization_id = ?").bind(orgCompToggleMatch[1], user.organization_id).first() as any;
        if (!target) return json({ error: 'Compte non trouvé' }, 404);
        // Garde-fou : il doit rester au moins un superviseur actif
        if (target.role === 'expert') {
          const { results: sups } = await env.DB.prepare("SELECT id FROM org_users WHERE organization_id = ? AND role = 'expert' AND is_active = 1 AND id != ?").bind(user.organization_id, target.id).all();
          if (sups.length === 0) return json({ error: 'Impossible : au moins un superviseur doit rester actif' }, 400);
        }
        const { n: assigned } = await env.DB.prepare('SELECT COUNT(*) as n FROM org_clients WHERE assigned_comptable_id = ? AND deleted_at IS NULL').bind(target.id).first() as any;
        if (assigned > 0) return json({ error: `Impossible : ${assigned} client(s) sont assignés à ce compte` }, 409);
        await env.DB.prepare('DELETE FROM org_time_entries WHERE user_id = ?').bind(target.id).run();
        await env.DB.prepare('DELETE FROM org_audit_log WHERE target_id = ? AND target_type = ?').bind(target.id, 'user').run();
        await env.DB.prepare('DELETE FROM org_users WHERE id = ?').bind(target.id).run();
        await env.DB.prepare("INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, 'user_deleted', 'user', ?, ?)").bind(genId(), user.organization_id, user.id, user.full_name, target.id, JSON.stringify({ email: target.email, full_name: target.full_name })).run();
        return json({ ok: true, deleted: target.email });
      }

      // --- ORG: EXPERT — COMPTABLE DETAIL ---
      if (path.match(/^\/api\/org\/comptables\/([^/]+)\/detail$/) && method === 'GET') {
        const compId = path.match(/^\/api\/org\/comptables\/([^/]+)\/detail$/)![1];
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        // Comptable info
        const comptable = await env.DB.prepare('SELECT id, full_name, email, is_active, created_at, last_seen_at FROM org_users WHERE id = ? AND organization_id = ?').bind(compId, user.organization_id).first() as any;
        if (!comptable) return json({ error: 'Comptable non trouvé' }, 404);
        // All dossiers assigned to this comptable
        const { results: dossiers } = await env.DB.prepare('SELECT d.*, ' + ancientSql('d') + ' as is_ancient, c.name as client_name FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE ' + dossierComp() + ' = ? AND c.organization_id = ? ORDER BY d.exercice DESC, c.name').bind(compId, user.organization_id).all();
        // Enrich dossiers with task stats
        // Une seule requete pour toutes les taches (au lieu d'une par dossier) : le
        // plafond CPU du Worker gratuit (10 ms) est depasse par le N+1 et la fiche
        // renvoyait une erreur 503 -> "Comptable non trouve" cote front.
        const tasksByDossier = new Map<string, any[]>();
        for (const d of dossiers as any[]) tasksByDossier.set(d.id, []);
        for (const chunk of chunkIds((dossiers as any[]).map((d: any) => d.id))) {
          if (!chunk.length) continue;
          const { results: taskRows } = await env.DB.prepare(
            `SELECT t.dossier_id, t.label, t.status, t.export_scope, t.month, c.export_status, COALESCE(t.total_time_seconds, 0) as total_time FROM org_tasks t JOIN org_dossiers d2 ON t.dossier_id = d2.id JOIN org_clients c ON d2.client_id = c.id WHERE t.hidden = 0 AND t.dossier_id IN (${chunk.map(() => '?').join(',')})`,
          ).bind(...chunk).all();
          for (const row of taskRows as any[]) {
            const list = tasksByDossier.get(row.dossier_id);
            if (list) list.push(row);
          }
        }
        const enrichedDossiers = (dossiers as any[]).map((d: any) => {
          const tasks = tasksByDossier.get(d.id) || [];
          const s = { total: 0, fait: 0, en_cours: 0, bloque_client: 0 };
          let totalTime = 0;
          for (const t of tasks as any[]) {
            if (!exportScopeKeeps(t.export_scope, t.export_status)) continue;
            // Temps passe : toutes periodes confondues ; avancement : mois ecoules
            totalTime += t.total_time || 0;
            // Tâche unique d'exercice ancien : heures comptées, avancement non
            if (t.label === ANCIENT_TASK_LABEL) continue;
            if (!monthInScope(t.month, d.exercice)) continue;
            s.total++; if (t.status === 'fait') s.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') s.en_cours++; else if (t.status === 'bloque_client') s.bloque_client++;
          }
          return { ...d, task_stats: s, progress: d.is_ancient ? null : (s.total > 0 ? Math.round(s.fait / s.total * 1000) / 10 : 0), total_time_seconds: totalTime };
        });
        // All tasks modified by this comptable
        const { results: myTasks } = await env.DB.prepare('SELECT t.*, d.exercice, c.name as client_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE t.updated_by = ? AND t.hidden = 0 ORDER BY t.updated_at DESC LIMIT 50').bind(compId).all();
        // All notes written by this comptable
        const { results: myNotes } = await env.DB.prepare('SELECT n.*, d.exercice, c.name as client_name FROM org_notes n JOIN org_dossiers d ON n.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT 50').bind(compId).all();
        // Time entries breakdown
        const { results: timeEntries } = await env.DB.prepare("SELECT te.*, COALESCE(t.label, 'Tâche supprimée') as task_label, d.exercice, c.name as client_name FROM org_time_entries te LEFT JOIN org_tasks t ON te.task_id = t.id JOIN org_dossiers d ON te.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE te.user_id = ? ORDER BY te.started_at DESC").bind(compId).all();
        const totalTimeEntries = timeEntries.reduce((sum: number, te: any) => sum + (te.duration_seconds || 0), 0);
        // Temps interne (reunions, informatique...) : compte dans les heures personnelles du comptable
        const internalRow = await env.DB.prepare('SELECT COALESCE(SUM(duration_seconds), 0) AS secs FROM org_internal_time_entries WHERE user_id = ? AND stopped_at IS NOT NULL').bind(compId).first() as any;
        const totalInternalSeconds = Number(internalRow?.secs) || 0;
        // Time by dossier : temps TOTAL cumulé sur chaque dossier (toutes personnes — chrono, auto-stop, saisie manuelle)
        const timeByDossier: Record<string, { client_name: string; exercice: number; seconds: number }> = {};
        const { results: taskTimes } = await env.DB.prepare('SELECT t.dossier_id, COALESCE(SUM(t.total_time_seconds), 0) as seconds, d.exercice, c.name as client_name FROM org_tasks t JOIN org_dossiers d ON t.dossier_id = d.id JOIN org_clients c ON d.client_id = c.id WHERE ' + dossierComp() + ' = ? AND c.organization_id = ? GROUP BY t.dossier_id, d.exercice, c.name HAVING COALESCE(SUM(t.total_time_seconds), 0) > 0').bind(compId, user.organization_id).all();
        for (const tt of taskTimes as any[]) {
          timeByDossier[tt.dossier_id] = { client_name: tt.client_name, exercice: tt.exercice, seconds: tt.seconds };
        }
        // Audit log (last 50 actions)
        const { results: auditLog } = await env.DB.prepare('SELECT * FROM org_audit_log WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').bind(compId).all();
        // Active timer
        const activeTimer = timeEntries.find((te: any) => !te.stopped_at);
        // KPIs
        const totalDossiers = enrichedDossiers.length;
        const enCoursDossiers = enrichedDossiers.filter(d => d.status === 'en_cours').length;
        // Avancement moyen : exclut les dossiers d'exercice ancien (progress null)
        const progDossiers = enrichedDossiers.filter(d => d.progress !== null);
        const avgProgress = progDossiers.length > 0 ? Math.round(progDossiers.reduce((s, d) => s + (d.progress || 0), 0) / progDossiers.length * 10) / 10 : 0;
        const tasksDone = myTasks.filter(t => t.status === 'fait').length;
        const totalNotes = myNotes.length;
        const blockedTasks = enrichedDossiers.reduce((s, d) => s + (d.task_stats?.bloque_client || 0), 0);
        return json({
          comptable,
          dossiers: enrichedDossiers,
          recent_tasks: myTasks,
          recent_notes: myNotes,
          time_entries: timeEntries,
          time_by_dossier: Object.values(timeByDossier),
          total_time_seconds: totalTimeEntries,
          internal_time_seconds: totalInternalSeconds,
          total_with_internal_seconds: totalTimeEntries + totalInternalSeconds,
          audit_log: auditLog,
          active_timer: activeTimer || null,
          kpis: { total_dossiers: totalDossiers, en_cours: enCoursDossiers, avg_progress: avgProgress, tasks_done: tasksDone, total_notes: totalNotes, blocked_tasks: blockedTasks },
        });
      }

      // --- ORG: EXPERT — ALL DOSSIERS ---
      if (path === '/api/org/dossiers' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const includeCost = new URL(request.url).searchParams.get('cost') === '1';
        // Securite au chargement : ouverture du nouvel exercice si le cron du 1er janvier a rate
        await ensureCurrentExercice(env, user.organization_id);
        const exParam = new URL(request.url).searchParams.get('exercice');
        const exSel = exParam ? Number(exParam) : null;
        const { results } = await env.DB.prepare(`SELECT d.*, ` + ancientSql('d') + ` as is_ancient, c.name as client_name, c.export_status, u.full_name as comptable_name, u.id as comptable_id FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id LEFT JOIN org_users u ON ` + dossierComp() + ` = u.id WHERE c.organization_id = ? AND c.deleted_at IS NULL${exSel ? ' AND d.exercice = ?' : ''} ORDER BY d.exercice DESC, c.name`).bind(user.organization_id, ...(exSel ? [exSel] : [])).all();
        // UNE requete pour les taches de tous les dossiers, au lieu d'une par
        // dossier (70 requetes pour 69 dossiers). Le plafond CPU du Worker
        // gratuit (10 ms) se partage entre les requetes concurrentes d'un
        // isolat : ce N+1 produisait des 503 "error code: 1102".
        const tasksByDossier = new Map<string, any[]>();
        for (const d of results as any[]) tasksByDossier.set(d.id, []);
        for (const chunk of chunkIds(results.map((d: any) => d.id))) {
          if (!chunk.length) continue;
          const { results: tasks } = await env.DB.prepare(
            `SELECT t.id, t.dossier_id, t.label, t.status, t.export_scope, t.month, t.norm_seconds, COALESCE(t.total_time_seconds, 0) as total_time FROM org_tasks t WHERE t.hidden = 0 AND t.dossier_id IN (${chunk.map(() => '?').join(',')})`,
          ).bind(...chunk).all();
          for (const t of tasks as any[]) tasksByDossier.get(t.dossier_id)!.push(t);
        }
        const enriched = results.map((d: any) => {
          const tasks = tasksByDossier.get(d.id) || [];
          const s = { total: 0, fait: 0, en_cours: 0, bloque_client: 0 };
          let totalTime = 0;
          for (const t of tasks as any[]) {
            if (!exportScopeKeeps(t.export_scope, d.export_status)) continue;
            // Temps passe : mesure reelle du travail, toutes periodes confondues
            totalTime += t.total_time || 0;
            // Tâche unique d'exercice ancien : heures comptées, avancement non
            if (t.label === ANCIENT_TASK_LABEL) continue;
            // Avancement : mois ecoules + mois en cours (voir monthInScope)
            if (!monthInScope(t.month, d.exercice, currentMonthTn, currentYearTn)) continue;
            s.total++; if (t.status === 'fait') s.fait++; else if (t.status === 'en_cours' || t.status === 'a_faire' || t.status === 'a_verifier') s.en_cours++; else if (t.status === 'bloque_client') s.bloque_client++;
          }
          return { ...d, task_stats: s, progress: d.is_ancient ? null : (s.total > 0 ? Math.round(s.fait / s.total * 1000) / 10 : 0), total_time_seconds: totalTime };
        });
        const actualHoursByDossier = new Map<string, Map<string, { full_name: string; seconds: number; hourly_cost_cents: number | null }>>();
        const partByDossier = new Map<string, { entreprise: number; comptable: number }>();
        const customNormsByDossier = new Map<string, Map<string, number>>();
        const billingByDossier = new Map<string, any>();
        for (const chunk of chunkIds((results as any[]).map((d: any) => d.id))) {
          if (!chunk.length) continue;
          const marks = chunk.map(() => '?').join(',');
          const [{ results: norms }, { results: billings }] = await Promise.all([
            env.DB.prepare(`SELECT dossier_id, task_label, norm_seconds FROM org_dossier_task_norms WHERE dossier_id IN (${marks})`).bind(...chunk).all(),
            env.DB.prepare(`SELECT dossier_id, quoted_cents, invoiced_cents, collected_cents, note, updated_at FROM org_dossier_billing WHERE dossier_id IN (${marks})`).bind(...chunk).all(),
          ]);
          for (const n of norms as any[]) {
            const byLabel = customNormsByDossier.get(n.dossier_id) || new Map<string, number>();
            byLabel.set(n.task_label, Number(n.norm_seconds));
            customNormsByDossier.set(n.dossier_id, byLabel);
          }
          for (const b of billings as any[]) billingByDossier.set(b.dossier_id, b);
        }
        if (includeCost) {
          const taskIds = (results as any[]).flatMap((d: any) => (tasksByDossier.get(d.id) || []).map((t: any) => t.id));
          const costsByDossier = new Map<string, { seconds: number; cost_cents: number; complete: boolean }>();
          for (const chunk of chunkIds(taskIds)) {
            if (!chunk.length) continue;
            const { results: entries } = await env.DB.prepare(
              `SELECT te.dossier_id, te.task_id, te.user_id, te.duration_seconds, 'comptable' AS task_part, u.full_name, u.role, u.role_label, u.hourly_cost_cents FROM org_time_entries te JOIN org_users u ON u.id = te.user_id LEFT JOIN org_tasks t ON t.id = te.task_id WHERE te.stopped_at IS NOT NULL AND te.dossier_id IN (${chunk.map(() => '?').join(',')})`,
            ).bind(...chunk).all();
            for (const e of entries as any[]) {
              const people = actualHoursByDossier.get(e.dossier_id) || new Map();
              const person = people.get(e.user_id) || { full_name: e.full_name, role: e.role_label || e.role, seconds: 0, hourly_cost_cents: e.hourly_cost_cents == null ? null : Number(e.hourly_cost_cents) };
              person.seconds += Number(e.duration_seconds) || 0;
              people.set(e.user_id, person);
              actualHoursByDossier.set(e.dossier_id, people);
              const prev = costsByDossier.get(e.dossier_id) || { seconds: 0, cost_cents: 0, complete: true };
              const secs = Number(e.duration_seconds) || 0;
              prev.seconds += secs;
              if (e.hourly_cost_cents == null) prev.complete = false;
              else if (prev.complete) prev.cost_cents += Math.round(Number(e.hourly_cost_cents) * secs / 3600);
              costsByDossier.set(e.dossier_id, prev);
              const p = partByDossier.get(e.dossier_id) || { entreprise: 0, comptable: 0 };
              p.comptable += secs;
              partByDossier.set(e.dossier_id, p);
            }
          }
          for (const d of enriched as any[]) {
            const c = costsByDossier.get(d.id);
            d.time_cost_cents = c?.complete ? (c?.cost_cents || 0) : null;
            d.time_cost_complete = !!c && c.complete;
            d.time_by_part = { entreprise: 0, comptable: partByDossier.get(d.id)?.comptable || 0 };
            const people = actualHoursByDossier.get(d.id) || new Map();
            d.time_by_person = [...people.entries()].map(([user_id, p]) => ({ user_id, ...p, cost_cents: p.hourly_cost_cents == null ? null : Math.round(p.hourly_cost_cents * p.seconds / 3600) }));
            d.task_norm_seconds_total = (tasksByDossier.get(d.id) || []).reduce((sum: number, t: any) => sum + (Number(customNormsByDossier.get(d.id)?.get(t.label) ?? t.norm_seconds) || 0), 0);
            d.billing = billingByDossier.get(d.id) || null;
          }
        } else {
          for (const d of enriched as any[]) {
            d.time_by_part = { entreprise: 0, comptable: 0 };
            d.time_cost_cents = null;
            d.time_cost_complete = false;
            d.time_by_person = [];
            d.task_norm_seconds_total = (tasksByDossier.get(d.id) || []).reduce((sum: number, t: any) => sum + (Number(customNormsByDossier.get(d.id)?.get(t.label) ?? t.norm_seconds) || 0), 0);
            d.billing = billingByDossier.get(d.id) || null;
          }
        }
        return json(enriched);
      }

      // Saisie honoraires client : superviseurs uniquement. Coût salarial reste calcul séparé.
      const orgBillingMatch = path.match(/^\/api\/org\/dossiers\/([^/]+)\/billing$/);
      if (orgBillingMatch && method === 'PUT') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert/manager' }, 403);
        const dossierId = orgBillingMatch[1];
        const dossier = await env.DB.prepare('SELECT d.id FROM org_dossiers d JOIN org_clients c ON c.id = d.client_id WHERE d.id = ? AND c.organization_id = ?').bind(dossierId, user.organization_id).first();
        if (!dossier) return json({ error: 'Dossier non trouvé' }, 404);
        const body = await request.json() as any;
        const money = (v: any, label: string) => {
          if (v === undefined || v === null || v === '') return null;
          const n = Number(v);
          if (!Number.isSafeInteger(n) || n < 0 || n > 100000000000) throw new Error(`${label} invalide`);
          return n;
        };
        let invoiced: number | null;
        try {
          invoiced = money(body.invoiced_cents, 'Facturé');
        } catch (e: any) { return json({ error: e.message }, 400); }
        const note = body.note == null ? null : String(body.note).trim().slice(0, 500);
        const old = await env.DB.prepare('SELECT invoiced_cents, note FROM org_dossier_billing WHERE dossier_id = ?').bind(dossierId).first() as any;
        await env.DB.prepare("INSERT INTO org_dossier_billing (dossier_id, invoiced_cents, note, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(dossier_id) DO UPDATE SET invoiced_cents=excluded.invoiced_cents, note=excluded.note, updated_by=excluded.updated_by, updated_at=excluded.updated_at").bind(dossierId, invoiced, note, user.id).run();
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'dossier_billing_updated', 'dossier', dossierId, JSON.stringify({ old: old || null, new: { invoiced_cents: invoiced, note } })).run();
        return json({ ok: true, billing: { dossier_id: dossierId, invoiced_cents: invoiced, note } });
      }

      // --- ORG: RECHERCHE GLOBALE (clients, dossiers, taches, documents, notes) ---
      if (path === '/api/org/search' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const q = (new URL(request.url).searchParams.get('q') || '').trim();
        const empty = { q, clients: [], dossiers: [], tasks: [], documents: [], notes: [] };
        if (q.length < 2) return json(empty);
        const like = `%${q}%`;
        const sup = isSupervisor(user.role);
        // Portee : expert/manager = tout le cabinet ; comptable = clients assignes + renforts actifs
        const scopeCli = sup ? '' : ' AND (c.assigned_comptable_id = ? OR EXISTS (SELECT 1 FROM org_dossiers dd JOIN org_dossier_grants g ON g.dossier_id = dd.id WHERE dd.client_id = c.id AND g.granted_to = ? AND ' + ORG_GRANT_ACTIVE + '))';
        const scopeDos = sup ? '' : ' AND (' + dossierComp() + ' = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND ' + ORG_GRANT_ACTIVE + '))';

        const bC: any[] = [user.organization_id, like, like, ...(sup ? [] : [user.id, user.id])];
        const { results: clients } = await env.DB.prepare(
          `SELECT c.id, c.name, c.matricule_fiscal,
             (SELECT d.id FROM org_dossiers d WHERE d.client_id = c.id ORDER BY (d.status = 'en_cours') DESC, d.exercice DESC LIMIT 1) as dossier_id,
             (SELECT d.exercice FROM org_dossiers d WHERE d.client_id = c.id ORDER BY (d.status = 'en_cours') DESC, d.exercice DESC LIMIT 1) as exercice
           FROM org_clients c WHERE c.organization_id = ? AND c.deleted_at IS NULL AND (c.name LIKE ? OR c.matricule_fiscal LIKE ?)${scopeCli}
           ORDER BY c.name LIMIT 6`
        ).bind(...bC).all();

        const bD: any[] = [user.organization_id, like, like, ...(sup ? [] : [user.id, user.id])];
        const { results: dossiers } = await env.DB.prepare(
          `SELECT d.id, d.exercice, d.status, d.cached_progress, ` + ancientSql('d') + ` as is_ancient, c.name as client_name
           FROM org_dossiers d JOIN org_clients c ON c.id = d.client_id
           WHERE c.organization_id = ? AND (c.name LIKE ? OR d.id LIKE ?)${scopeDos}
           ORDER BY (d.status = 'en_cours') DESC, d.exercice DESC, c.name LIMIT 6`
        ).bind(...bD).all();

        const bT: any[] = [user.organization_id, like, ...(sup ? [] : [user.id, user.id, user.id])];
        const { results: tasks } = await env.DB.prepare(
          `SELECT t.id, t.label, t.status, t.month, t.due_date, t.dossier_id, c.name as client_name, d.exercice
           FROM org_tasks t JOIN org_dossiers d ON d.id = t.dossier_id JOIN org_clients c ON c.id = d.client_id
           WHERE c.organization_id = ? AND t.label LIKE ? AND t.hidden = 0
           ${sup ? '' : 'AND (' + dossierComp() + ' = ? OR EXISTS (SELECT 1 FROM org_task_collaborators tc WHERE tc.task_id = t.id AND tc.user_id = ?) OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND ' + ORG_GRANT_ACTIVE + '))'}
           ORDER BY (d.status = 'en_cours') DESC, d.exercice DESC, t.order_index LIMIT 6`
        ).bind(...bT).all();

        const bO: any[] = [user.organization_id, like, ...(sup ? [] : [user.id, user.id])];
        const { results: documents } = await env.DB.prepare(
          `SELECT o.id, o.label, o.task_id, o.dossier_id, o.received, c.name as client_name, d.exercice
           FROM org_expected_documents o JOIN org_dossiers d ON d.id = o.dossier_id JOIN org_clients c ON c.id = d.client_id
           WHERE c.organization_id = ? AND o.label LIKE ?${scopeDos}
           ORDER BY (d.status = 'en_cours') DESC, o.label LIMIT 6`
        ).bind(...bO).all();

        const bN: any[] = [user.organization_id, like, ...(sup ? [] : [user.id, user.id])];
        const { results: notes } = await env.DB.prepare(
          `SELECT n.id, substr(n.content, 1, 90) as content, n.dossier_id, n.created_at, c.name as client_name, d.exercice
           FROM org_notes n JOIN org_dossiers d ON d.id = n.dossier_id JOIN org_clients c ON c.id = d.client_id
           WHERE c.organization_id = ? AND n.content LIKE ?${scopeDos}
           ORDER BY n.created_at DESC LIMIT 6`
        ).bind(...bN).all();

        return json({ q, clients, dossiers, tasks, documents, notes });
      }

      // --- ORG: EXERCICES DISPONIBLES (selecteur du dashboard) ---
      if (path === '/api/org/exercices' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        await ensureCurrentExercice(env, user.organization_id);
        const access = isSupervisor(user.role)
          ? 'c.organization_id = ?'
          : "(c.organization_id = ? AND (" + dossierComp() + " = ? OR EXISTS (SELECT 1 FROM org_dossier_grants g WHERE g.dossier_id = d.id AND g.granted_to = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > datetime('now')))))";
        const binds: any[] = isSupervisor(user.role) ? [user.organization_id] : [user.organization_id, user.id, user.id];
        const { results } = await env.DB.prepare(`SELECT DISTINCT d.exercice FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE ${access} ORDER BY d.exercice DESC`).bind(...binds).all();
        const exercices: number[] = (results as any[]).map(r => Number(r.exercice)).filter(n => Number.isInteger(n));
        const y = new Date(Date.now() + 3600000).getUTCFullYear();
        if (!exercices.includes(y)) exercices.unshift(y);
        return json({ exercices });
      }

      // --- ORG: ROLLOVER EXERCICE (expert/manager) — manuel + tests ---
      // Corps optionnel : { year?: number, client_id?: string }
      // sans year : annee courante (meme logique que le cron / la securite au chargement)
      if (path === '/api/org/exercices/rollover' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        if (!isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const body = (await request.json().catch(() => ({}))) as any;
        const year = body?.year ? Number(body.year) : null;
        if (year && (!Number.isInteger(year) || year < 2000 || year > 2100)) return json({ error: 'Année invalide' }, 400);
        const res = await rolloverExercices(env, {
          orgId: user.organization_id,
          source: 'manual',
          targetYear: year || undefined,
          clientId: body?.client_id || undefined,
          actorId: user.id,
          actorName: user.full_name,
        });
        return json(res);
      }

      // --- ORG: TEMPLATES ---
      if (path === '/api/org/templates' && method === 'GET') {
        const user = await verifyOrgToken(request);
        if (!user) return json({ error: 'Non autorisé' }, 401);
        const { results } = await env.DB.prepare('SELECT t.*, u.full_name as assigned_comptable_name, cl.name as client_name FROM org_task_templates t LEFT JOIN org_users u ON t.assigned_comptable_id = u.id LEFT JOIN org_clients cl ON t.client_id = cl.id WHERE t.organization_id = ? ORDER BY t.order_index').bind(user.organization_id).all();
        for (const t of results as any[]) {
          let ids: string[] = [];
          try { ids = t.client_ids ? JSON.parse(t.client_ids) : []; } catch { ids = []; }
          t.client_ids = Array.isArray(ids) ? ids : [];
        }
        return json(results);
      }
      if (path === '/api/org/templates' && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const { label, requires_document, assigned_comptable_id, frequency, export_scope, month, client_id, norm_seconds, part } = await request.json() as any;
        if (!label) return json({ error: 'Libellé requis' }, 400);
        if (export_scope !== undefined && export_scope !== null && !Array.isArray(export_scope)) return json({ error: 'Portée export invalide' }, 400);
        if (Array.isArray(export_scope) && export_scope.some((s: any) => !EXPORT_STATUSES.includes(s))) return json({ error: 'Portée export invalide' }, 400);
        if (month !== undefined && month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) return json({ error: 'Mois invalide (1 à 12)' }, 400);
        if (norm_seconds !== undefined && norm_seconds !== null && (!Number.isInteger(norm_seconds) || norm_seconds < 60 || norm_seconds > 86400 * 30)) return json({ error: 'Norme invalide (de 1 minute à 30 jours)' }, 400);
        if (part !== undefined && part !== null && part !== 'comptable') return json({ error: 'La partie disponible est Comptable' }, 400);
        if (frequency !== undefined && frequency !== 'mensuelle' && frequency !== 'trimestrielle' && frequency !== 'annuelle') {
          return json({ error: 'Fréquence invalide' }, 400);
        }
        if (client_id !== undefined && client_id !== null) {
          const cl = await env.DB.prepare('SELECT id FROM org_clients WHERE id = ? AND organization_id = ?').bind(client_id, user.organization_id).first();
          if (!cl) return json({ error: 'Client introuvable' }, 400);
        }
        const tmplFreq = frequency === 'mensuelle' || frequency === 'trimestrielle' ? frequency : 'annuelle';
        if (assigned_comptable_id) {
          const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = ? OR role_label = 'manager')").bind(assigned_comptable_id, user.organization_id, 'comptable').first();
          if (!comp) return json({ error: 'Comptable introuvable' }, 400);
        }
        const maxOrder = await env.DB.prepare('SELECT MAX(order_index) as mx FROM org_task_templates WHERE organization_id = ?').bind(user.organization_id).first() as any;
        const id = genId();
        await env.DB.prepare('INSERT INTO org_task_templates (id, organization_id, label, order_index, requires_document, assigned_comptable_id, frequency, export_scope, month, client_id, norm_seconds, part) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, user.organization_id, label, (maxOrder?.mx || 0) + 1, requires_document ? 1 : 0, assigned_comptable_id || null, tmplFreq, export_scope === undefined ? null : parseExportScope(export_scope), month ?? null, client_id || null, norm_seconds ?? null, part || 'comptable').run();
        return json({ id, label, assigned_comptable_id: assigned_comptable_id || null, frequency: tmplFreq, export_scope: export_scope === undefined ? null : parseExportScope(export_scope), month: month ?? null, client_id: client_id || null, norm_seconds: norm_seconds ?? null, part: part || 'comptable' }, 201);
      }
      const orgTmplMatch = path.match(/^\/api\/org\/templates\/([^/]+)$/);
      if (orgTmplMatch && method === 'PATCH') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const { assigned_comptable_id, label, requires_document, frequency, export_scope, month, client_id, client_ids, norm_seconds, part } = await request.json() as any;
        const tmpl = await env.DB.prepare('SELECT * FROM org_task_templates WHERE id = ? AND organization_id = ?').bind(orgTmplMatch[1], user.organization_id).first() as any;
        if (!tmpl) return json({ error: 'Modèle non trouvé' }, 404);
        if (month !== undefined && month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) return json({ error: 'Mois invalide (1 à 12)' }, 400);
        if (norm_seconds !== undefined && norm_seconds !== null && (!Number.isInteger(norm_seconds) || norm_seconds < 60 || norm_seconds > 86400 * 30)) return json({ error: 'Norme invalide (de 1 minute à 30 jours)' }, 400);
        if (part !== undefined && part !== null && part !== 'comptable') return json({ error: 'La partie disponible est Comptable' }, 400);
        if (export_scope !== undefined && export_scope !== null && !Array.isArray(export_scope)) return json({ error: 'Portée export invalide' }, 400);
        if (Array.isArray(export_scope) && export_scope.some((s: any) => !EXPORT_STATUSES.includes(s))) return json({ error: 'Portée export invalide' }, 400);
        if (client_id !== undefined && client_id !== null) {
          const cl = await env.DB.prepare('SELECT id FROM org_clients WHERE id = ? AND organization_id = ?').bind(client_id, user.organization_id).first();
          if (!cl) return json({ error: 'Client introuvable' }, 400);
        }
        if (client_ids !== undefined) {
          if (!Array.isArray(client_ids) || client_ids.some((id: any) => typeof id !== 'string')) return json({ error: 'Liste d’entreprises invalide' }, 400);
          const ids = [...new Set(client_ids as string[])];
          if (ids.length) {
            const { results: validClients } = await env.DB.prepare(`SELECT id FROM org_clients WHERE organization_id = ? AND id IN (${ids.map(() => '?').join(',')})`).bind(user.organization_id, ...ids).all();
            if ((validClients as any[]).length !== ids.length) return json({ error: 'Une entreprise sélectionnée est introuvable' }, 400);
          }
        }
        if (assigned_comptable_id !== undefined && assigned_comptable_id !== null) {
          const comp = await env.DB.prepare("SELECT id FROM org_users WHERE id = ? AND organization_id = ? AND (role = ? OR role_label = 'manager')").bind(assigned_comptable_id, user.organization_id, 'comptable').first();
          if (!comp) return json({ error: 'Comptable introuvable' }, 400);
        }
        const updates: string[] = [];
        const binds: any[] = [];
        if (assigned_comptable_id !== undefined) { updates.push('assigned_comptable_id = ?'); binds.push(assigned_comptable_id || null); }
        if (label !== undefined && label.trim()) { updates.push('label = ?'); binds.push(label.trim()); }
        if (requires_document !== undefined) { updates.push('requires_document = ?'); binds.push(requires_document ? 1 : 0); }
        if (client_id !== undefined) { updates.push('client_id = ?'); binds.push(client_id || null); }
        if (client_ids !== undefined) {
          const ids = [...new Set(client_ids as string[])];
          updates.push('client_ids = ?'); binds.push(ids.length ? JSON.stringify(ids) : null);
          // An older single-company filter must not override the multi-select.
          if (client_id === undefined) { updates.push('client_id = ?'); binds.push(null); }
        }
        if (frequency !== undefined) {
          if (frequency !== 'mensuelle' && frequency !== 'trimestrielle' && frequency !== 'annuelle') return json({ error: 'Fréquence invalide' }, 400);
          updates.push('frequency = ?'); binds.push(frequency);
          // Une tache mensuelle/trimestrielle ne reste pas rattachee a un mois unique
          if (month === undefined && frequency !== 'annuelle') { updates.push('month = ?'); binds.push(null); }
        }
        if (export_scope !== undefined) { updates.push('export_scope = ?'); binds.push(parseExportScope(export_scope)); }
        if (month !== undefined) { updates.push('month = ?'); binds.push(month || null); }
        if (norm_seconds !== undefined) { updates.push('norm_seconds = ?'); binds.push(norm_seconds || null); }
        if (part !== undefined) { updates.push('part = ?'); binds.push('comptable'); }
        if (updates.length === 0) return json({ error: 'Rien à modifier' }, 400);
        binds.push(orgTmplMatch[1], user.organization_id);
        await env.DB.prepare(`UPDATE org_task_templates SET ${updates.join(', ')} WHERE id = ? AND organization_id = ?`).bind(...binds).run();
        // Propagate changed template attributes to matching tasks already present
        // in dossiers for the selected companies. Keep task progress/status/time.
        const propagatePart = client_ids !== undefined || client_id !== undefined || norm_seconds !== undefined || frequency !== undefined || month !== undefined;
        if (propagatePart) {
          const latest = await env.DB.prepare('SELECT * FROM org_task_templates WHERE id = ? AND organization_id = ?').bind(orgTmplMatch[1], user.organization_id).first() as any;
          let targetClientIds: string[] = [];
          try { targetClientIds = latest.client_ids ? JSON.parse(latest.client_ids) : []; } catch { targetClientIds = []; }
          if (!Array.isArray(targetClientIds) || !targetClientIds.length) targetClientIds = latest.client_id ? [latest.client_id] : [];
          const targetIds = [...new Set([...(targetClientIds || []), ...(client_ids || []), ...(client_id ? [client_id] : [])])];
          if (targetIds.length) {
            for (const ids of chunkIds(targetIds)) {
              if (!ids.length) continue;
              const marks = ids.map(() => '?').join(',');
              const taskUpdates: string[] = ['part = ?'];
              const taskBinds: any[] = ['comptable'];
              if (norm_seconds !== undefined) { taskUpdates.push('norm_seconds = ?'); taskBinds.push(latest.norm_seconds ?? null); }
              if (frequency !== undefined || month !== undefined) {
                const months: (number | null)[] = latest.month ? [latest.month]
                  : latest.frequency === 'mensuelle' ? [1,2,3,4,5,6,7,8,9,10,11,12]
                  : latest.frequency === 'trimestrielle' ? [1,4,7,10]
                  : [null];
                const keepMonths = new Set(months.map(value => value ?? 0));
                const { results: oldTasks } = await env.DB.prepare(`SELECT id, month FROM org_tasks WHERE label = ? AND dossier_id IN (SELECT d.id FROM org_dossiers d WHERE d.client_id IN (${marks}))`).bind(latest.label, ...ids).all();
                for (const oldTask of oldTasks as any[]) {
                  if (keepMonths.has(Number(oldTask.month) || 0)) continue;
                  const hasTime = await env.DB.prepare('SELECT 1 AS found FROM org_time_entries WHERE task_id = ? LIMIT 1').bind(oldTask.id).first();
                  if (hasTime) continue; // Never remove a task that already contains time entries.
                  await env.DB.prepare('DELETE FROM org_expected_documents WHERE task_id = ?').bind(oldTask.id).run();
                  await env.DB.prepare('DELETE FROM org_tasks WHERE id = ?').bind(oldTask.id).run();
                }
                const insertMonths = months.filter(value => !((oldTasks as any[]).some(oldTask => (Number(oldTask.month) || 0) === (value ?? 0))));
                for (const clientId of ids) {
                  const { results: openDossiers } = await env.DB.prepare("SELECT d.id, d.exercice FROM org_dossiers d JOIN org_clients c ON c.id = d.client_id WHERE d.status = 'en_cours' AND c.id = ? AND c.organization_id = ?").bind(clientId, user.organization_id).all();
                  for (const dossierRow of openDossiers as any[]) for (const insertMonth of months) {
                    const exists = await env.DB.prepare('SELECT 1 AS found FROM org_tasks WHERE dossier_id = ? AND label = ? AND COALESCE(month, 0) = COALESCE(?, 0)').bind(dossierRow.id, latest.label, insertMonth).first();
                    if (exists) continue;
                    const newTaskId = genId();
                    const hidden = latest.label === 'Reporting mensuel' ? 1 : 0;
                    await env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, norm_seconds, part) VALUES (?, ?, ?, 'a_faire', ?, ?, ?, ?, ?, ?, datetime('now'), ?, 'comptable')").bind(newTaskId, dossierRow.id, latest.label, latest.requires_document, latest.order_index, latest.assigned_comptable_id || null, insertMonth, latest.export_scope || null, hidden, latest.norm_seconds ?? null).run();
                    if (latest.requires_document) {
                      const monthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
                      const docLabel = insertMonth ? `${latest.label} — ${monthNames[insertMonth - 1]} ${dossierRow.exercice}` : latest.label;
                      await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received) VALUES (?, ?, ?, ?, 0)').bind(genId(), dossierRow.id, newTaskId, docLabel).run();
                    }
                  }
                }
              }
              taskBinds.push(latest.label, ...ids);
              if (norm_seconds !== undefined || client_ids !== undefined || client_id !== undefined) {
                await env.DB.prepare(`UPDATE org_tasks SET ${taskUpdates.join(', ')} WHERE label = ? AND dossier_id IN (SELECT d.id FROM org_dossiers d WHERE d.client_id IN (${marks}))`).bind(...taskBinds).run();
              }
            }
          }
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'template_updated', 'template', orgTmplMatch[1], JSON.stringify({ assigned_comptable_id: assigned_comptable_id !== undefined ? (assigned_comptable_id || null) : undefined, label, requires_document, frequency, month, client_id, client_ids, norm_seconds, part })).run();
        return json({ ok: true });
      }
      const orgTmplMultiMatch = path.match(/^\/api\/org\/templates\/([^/]+)\/companies$/);
      if (orgTmplMultiMatch && method === 'PUT') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const tmpl = await env.DB.prepare('SELECT id, organization_id, part FROM org_task_templates WHERE id = ? AND organization_id = ?').bind(orgTmplMultiMatch[1], user.organization_id).first() as any;
        if (!tmpl) return json({ error: 'Modèle non trouvé' }, 404);
        const body = await request.json() as any;
        if (!Array.isArray(body?.client_ids) || body.client_ids.some((id: any) => typeof id !== 'string')) return json({ error: 'Liste d’entreprises invalide' }, 400);
        const ids = [...new Set(body.client_ids as string[])];
        if (!ids.length) return json({ error: 'Sélectionnez au moins une entreprise' }, 400);
        if (ids.length) {
          const { results: validClients } = await env.DB.prepare(`SELECT id FROM org_clients WHERE organization_id = ? AND id IN (${ids.map(() => '?').join(',')})`).bind(user.organization_id, ...ids).all();
          if ((validClients as any[]).length !== ids.length) return json({ error: 'Une entreprise sélectionnée est introuvable' }, 400);
        }
        await env.DB.prepare('UPDATE org_task_templates SET client_ids = ?, client_id = ? WHERE id = ? AND organization_id = ?').bind(ids.length ? JSON.stringify(ids) : null, ids[0] || null, tmpl.id, user.organization_id).run();
        if (ids.length) {
          for (const chunk of chunkIds(ids)) {
            if (!chunk.length) continue;
            const marks = chunk.map(() => '?').join(',');
            await env.DB.prepare(`UPDATE org_tasks SET part = 'comptable' WHERE label = (SELECT label FROM org_task_templates WHERE id = ?) AND dossier_id IN (SELECT d.id FROM org_dossiers d WHERE d.client_id IN (${marks}))`).bind(tmpl.id, ...chunk).run();
          }
        }
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, 'template_companies_updated', 'template', tmpl.id, JSON.stringify({ client_ids: ids })).run();
        return json({ ok: true, client_ids: ids });
      }
      const orgTmplApplyMatch = path.match(/^\/api\/org\/templates\/([^/]+)\/apply$/);
      if (orgTmplApplyMatch && method === 'POST') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        const tmpl = await env.DB.prepare('SELECT * FROM org_task_templates WHERE id = ? AND organization_id = ?').bind(orgTmplApplyMatch[1], user.organization_id).first() as any;
        if (!tmpl) return json({ error: 'Modèle non trouvé' }, 404);
        // Dossiers encore ouverts (scope du cabinet, ou du client cible si le modele en a un)
        let dSql = "SELECT d.id, d.exercice FROM org_dossiers d JOIN org_clients c ON d.client_id = c.id WHERE c.organization_id = ? AND d.status = 'en_cours'";
        const dBinds: any[] = [user.organization_id];
        let targetIds: string[] = [];
        try { targetIds = tmpl.client_ids ? JSON.parse(tmpl.client_ids) : []; } catch { targetIds = []; }
        if (Array.isArray(targetIds) && targetIds.length) { dSql += ` AND c.id IN (${targetIds.map(() => '?').join(',')})`; dBinds.push(...targetIds); }
        else if (tmpl.client_id) { dSql += ' AND c.id = ?'; dBinds.push(tmpl.client_id); }
        dSql += ' ORDER BY c.name LIMIT 500';
        const { results: dRows } = await env.DB.prepare(dSql).bind(...dBinds).all();
        const months: (number | null)[] = tmpl.month ? [tmpl.month] :
          tmpl.frequency === 'mensuelle' ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] :
          tmpl.frequency === 'trimestrielle' ? [1, 4, 7, 10] :
          [null];
        const orgMonthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
        let created = 0;
        for (const d of dRows as any[]) {
          for (const m of months) {
            const exists = await env.DB.prepare('SELECT 1 AS x FROM org_tasks WHERE dossier_id = ? AND label = ? AND COALESCE(month, 0) = COALESCE(?, 0)').bind(d.id, tmpl.label, m).first();
            if (exists) {
              await env.DB.prepare("UPDATE org_tasks SET part = 'comptable', norm_seconds = ? WHERE dossier_id = ? AND label = ? AND COALESCE(month, 0) = COALESCE(?, 0)").bind(tmpl.norm_seconds ?? null, d.id, tmpl.label, m).run();
              continue;
            }
            const taskId = genId();
            const hidden = tmpl.label === 'Reporting mensuel' ? 1 : 0;
            await env.DB.prepare("INSERT INTO org_tasks (id, dossier_id, label, status, requires_document, order_index, assigned_comptable_id, month, export_scope, hidden, created_at, norm_seconds, part) VALUES (?, ?, ?, 'a_faire', ?, ?, ?, ?, ?, ?, datetime('now'), ?, 'comptable')").bind(taskId, d.id, tmpl.label, tmpl.requires_document, tmpl.order_index, tmpl.assigned_comptable_id || null, m, tmpl.export_scope || null, hidden, tmpl.norm_seconds ?? null).run();
            if (tmpl.requires_document) {
              const docLabel = m ? `${tmpl.label} — ${orgMonthNames[m - 1]} ${d.exercice}` : tmpl.label;
              await env.DB.prepare('INSERT INTO org_expected_documents (id, dossier_id, task_id, label, received) VALUES (?, ?, ?, ?, 0)').bind(genId(), d.id, taskId, docLabel).run();
            }
            created++;
          }
          await orgRecalcProgress(env.DB, d.id);
        }
        const dossiers = (dRows as any[]).length;
        await env.DB.prepare('INSERT INTO org_audit_log (id, organization_id, user_id, user_name, action, target_type, target_id, details) VALUES (?, ?, ?, ?, \'template_applied\', \'template\', ?, ?)').bind(genId(), user.organization_id, user.id, user.full_name, tmpl.id, JSON.stringify({ label: tmpl.label, created, dossiers })).run();
        return json({ ok: true, created, dossiers });
      }
      if (orgTmplMatch && method === 'DELETE') {
        const user = await verifyOrgToken(request);
        if (!user || !isSupervisor(user.role)) return json({ error: 'Réservé au rôle expert' }, 403);
        await env.DB.prepare('DELETE FROM org_task_templates WHERE id = ? AND organization_id = ?').bind(orgTmplMatch[1], user.organization_id).run();
        return json({ ok: true });
      }

      // --- ORG: SEED DATA ---
      if (path === '/api/org/seed' && method === 'POST') {
        // Check if already seeded
        const existing = await env.DB.prepare('SELECT id FROM organizations LIMIT 1').first();
        if (existing) return json({ ok: true, msg: 'Already seeded' });

        // Create organization
        const orgId = 'org_cabinet_001';
        await env.DB.prepare('INSERT INTO organizations (id, name) VALUES (?, ?)').bind(orgId, 'EUREX').run();

        // Helper to create password hash
        const makeHash = async (pwd: string) => {
          const salt = crypto.randomUUID().slice(0, 16);
          const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pwd));
          const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
          return salt + ':' + hashHex;
        };

        // Users
        // Les mots de passe ne sont plus ecrits en dur : le depot est PUBLIC,
        // et un mot de passe pousse dans l'historique git est perdu pour
        // toujours. Ils doivent venir de l'environnement (wrangler secret) ;
        // a defaut la graine est refusee plutot que de creer des comptes
        // aux identifiants connus de tous.
        const seedEnv = env as any;
        const seedExpert = seedEnv.SEED_EXPERT_PASSWORD as string | undefined;
        const seedManager = seedEnv.SEED_MANAGER_PASSWORD as string | undefined;
        const seedComp = seedEnv.SEED_COMP_PASSWORD as string | undefined;
        if (!seedExpert || !seedManager || !seedComp) {
          return json({
            error: 'Grainement refuse : SEED_EXPERT_PASSWORD, SEED_MANAGER_PASSWORD et SEED_COMP_PASSWORD doivent etre fournis via "wrangler secret put".',
          }, 400);
        }
        const expertHash = await makeHash(seedExpert);
        const managerHash = await makeHash(seedManager);
        const comp1Hash = await makeHash(seedComp);
        const comp2Hash = await makeHash(seedComp);

        await env.DB.prepare('INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)').bind('user_expert_001', orgId, 'Omar', 'expert@eurex.tn', expertHash, 'expert').run();
        // Manager : rôle expert stocké (CHECK DB) + role_label 'manager' pour l'affichage
        await env.DB.prepare('INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role, role_label) VALUES (?, ?, ?, ?, ?, ?, ?)').bind('user_manager_001', orgId, 'Abla', 'manager@eurex.tn', managerHash, 'expert', 'manager').run();
        await env.DB.prepare('INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)').bind('user_comp_001', orgId, 'Ahmed Ben Ali', 'ahmed@eurex.tn', comp1Hash, 'comptable').run();
        await env.DB.prepare('INSERT INTO org_users (id, organization_id, full_name, email, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)').bind('user_comp_002', orgId, 'Fatma Trabelsi', 'fatma@eurex.tn', comp2Hash, 'comptable').run();

        // Task templates (order, requiresDoc, frequency, exportScope, month force)
        const templates: [string, number, number, string, string | null, number | null][] = [
          ['SAISIE Comptable et ERB', 1, 1, 'mensuelle', null, null],
          ['Dépôt DMI', 2, 0, 'mensuelle', null, null],
          ['Reporting mensuel', 3, 0, 'mensuelle', null, null],
          ['Préparation paie du mois', 4, 0, 'mensuelle', null, null],
          ['Préparation des certificats TEJ', 5, 0, 'mensuelle', null, null],
          ['Préparation déclaration CNSS trimestrielle', 6, 0, 'trimestrielle', null, null],
          ['Préparation et dépôt déclaration chiffre d\'affaire en suspension de TVA', 7, 0, 'trimestrielle', '["exportatrice","semi_exportatrice"]', null],
          ['Préparation et dépôt déclaration des achats en suspension de TVA', 8, 0, 'trimestrielle', '["exportatrice","semi_exportatrice"]', null],
          ['Préparation Etats financiers annuels', 9, 0, 'annuelle', null, null],
          ['Dépôt AP 1', 10, 0, 'annuelle', null, 6],
          ['Dépôt AP 2', 11, 0, 'annuelle', null, 9],
          ['Dépôt AP 3', 12, 0, 'annuelle', null, 12],
          ['Dépôt IS provisoire', 13, 0, 'annuelle', null, null],
          ['Dépôt IS définitive', 14, 0, 'annuelle', null, null],
          ['Dépôt de la déclaration employeur', 15, 0, 'annuelle', null, null],
          ['Préparation et dépôt de la liasse fiscale', 16, 0, 'annuelle', null, null],
          ['Renouvellement Autorisation d\'achat en suspension de TVA', 17, 0, 'annuelle', '["exportatrice","semi_exportatrice"]', null],
          ['Visa bon de commande en suspension de TVA', 18, 0, 'annuelle', '["exportatrice","semi_exportatrice"]', null],
          ['Préparation PV AGO approbation EF n-1', 19, 0, 'annuelle', null, null],
          ['Dépôt des EF n-1 et du PV AGO au RNE', 20, 0, 'annuelle', null, null],
        ];
        for (const [label, order, requiresDoc, freq, scope, month] of templates) {
          await env.DB.prepare('INSERT INTO org_task_templates (id, organization_id, label, order_index, requires_document, frequency, export_scope, month) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(genId(), orgId, label, order, requiresDoc, freq, scope, month).run();
        }

        // Clients
        const clients = [
          ['client_001', 'ANIMAL CITY', '1234567/H', 'user_comp_001', 'contact@animalcity.tn'],
          ['client_002', 'PROYASH METROPOLI', '2345678/A', 'user_comp_001', 'proyash@metropoli.tn'],
          ['client_003', 'TECH SOLUTIONS SARL', '3456789/B', 'user_comp_001', 'tech@solutions.tn'],
          ['client_004', 'CONSTRUCTION DELTA', '4567890/C', 'user_comp_002', 'delta@construction.tn'],
          ['client_005', 'RESTAURANT LE PALAIS', '5678901/D', 'user_comp_002', 'palais@restaurant.tn'],
        ] as const;
        for (const [id, name, mf, compId, email] of clients) {
          await env.DB.prepare('INSERT INTO org_clients (id, organization_id, assigned_comptable_id, name, matricule_fiscal, contact_email) VALUES (?, ?, ?, ?, ?, ?)').bind(id, orgId, compId, name, mf, email).run();
        }

        // Dossiers + tasks
        const dossierData = [
          { id: 'doss_001', clientId: 'client_001', status: 'en_cours', tasks: ['fait','fait','fait','fait','fait','a_faire','a_faire','a_faire','a_faire'] },
          { id: 'doss_002', clientId: 'client_002', status: 'en_cours', tasks: ['fait','fait','fait','bloque_client','a_faire','a_faire','a_faire','a_faire','a_faire'], blocked: [3] },
          { id: 'doss_003', clientId: 'client_003', status: 'en_cours', tasks: ['fait','fait','fait','fait','fait','fait','fait','a_faire','a_faire'] },
          { id: 'doss_004', clientId: 'client_004', status: 'en_cours', tasks: ['fait','bloque_client','bloque_client','a_faire','a_faire','a_faire','a_faire','a_faire','a_faire'], blocked: [1,2] },
          { id: 'doss_005', clientId: 'client_005', status: 'en_cours', tasks: ['fait','fait','fait','fait','a_faire','a_faire','a_faire','a_faire','a_faire'] },
        ];
        for (const dd of dossierData) {
          await env.DB.prepare('INSERT INTO org_dossiers (id, client_id, exercice, status) VALUES (?, ?, 2026, ?)').bind(dd.id, dd.clientId, dd.status).run();
          for (let i = 0; i < templates.length; i++) {
            const status = dd.tasks[i] || 'a_faire';
            const reason = (dd.blocked && dd.blocked.includes(i)) ? 'Document manquant — en attente client' : null;
            const freq = templates[i][3];
            if (freq === 'mensuelle') {
              // Tâche mensuelle : le statut du seed se place sur le mois courant (Septembre),
              // les 11 autres mois restent à faire.
              await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, blocked_reason, order_index, month, export_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, 9, ?, datetime(\'now\'))').bind(genId(), dd.id, templates[i][0], status, reason, i + 1, templates[i][4]).run();
              for (let m = 1; m <= 12; m++) {
                if (m === 9) continue;
                await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, order_index, month, export_scope, created_at) VALUES (?, ?, ?, \'a_faire\', ?, ?, ?, datetime(\'now\'))').bind(genId(), dd.id, templates[i][0], i + 1, m, templates[i][4]).run();
              }
            } else if (freq === 'trimestrielle') {
              // Tâche trimestrielle : Janv, Avr, Juil, Oct
              for (const m of [1, 4, 7, 10]) {
                await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, blocked_reason, order_index, month, export_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))').bind(genId(), dd.id, templates[i][0], status, reason, i + 1, m, templates[i][4]).run();
              }
            } else {
              const forcedMonth = templates[i][5];
              if (forcedMonth) {
                // Modele rattache a un mois precis (ex: Depots AP 1/2/3)
                await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, blocked_reason, order_index, month, export_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))').bind(genId(), dd.id, templates[i][0], status, reason, i + 1, forcedMonth, templates[i][4]).run();
              } else {
                await env.DB.prepare('INSERT INTO org_tasks (id, dossier_id, label, status, blocked_reason, order_index, export_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))').bind(genId(), dd.id, templates[i][0], status, reason, i + 1, templates[i][4]).run();
              }
            }
          }
        }
        // Portée export des tâches suspension TVA (seed) : exportatrices + semi-exportatrices
        const seedScope = '["exportatrice","semi_exportatrice"]';
        await env.DB.prepare('UPDATE org_task_templates SET export_scope = ? WHERE organization_id = ? AND label LIKE \'%suspension%\' AND label LIKE \'%TVA%\'').bind(seedScope, orgId).run();
        await env.DB.prepare('UPDATE org_tasks SET export_scope = ? WHERE label LIKE \'%suspension%\' AND label LIKE \'%TVA%\'').bind(seedScope).run();
        // Update cached progress
        for (const dd of dossierData) {
          await orgRecalcProgress(env.DB, dd.id);
        }

        // Ne renvoie jamais les mots de passe : l'API ne doit pas servir de
        // canal d'exposition, meme pour un compte cree a l'instant.
        return json({ ok: true, msg: 'Seeded', note: 'Mots de passe fournis par l environnement, jamais renvoyes.' });
      }

      return json({ error: 'Not found: ' + path }, 404);
    } finally {
      releaseSupabaseConn(env);
    }
  };

    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (e: any) {
        // D1 a epuise son quota de lignes lues : bascule automatique sur
        // Supabase puis rejoue. La requete qui a touche le plafond est la seule
        // a pouvoir echouer (et encore, seulement si son corps ne peut pas etre
        // rejoue) ; toutes les suivantes passeront par Supabase.
        if (attempt === 0 && (await failoverToSupabase(e, env))) {
          if (buffered !== null || request.method === 'GET' || request.method === 'HEAD') {
            if (buffered) request = buffered.fresh();
            continue;
          }
          return json({ error: 'Bascule vers Supabase effectuée : cette requête n’a pas pu être rejouée (fichier trop volumineux). Renvoyez-la.' }, 503);
        }
        return json({ error: e?.message || 'Internal error' }, 500);
      }
    }
  },
  // Cron 1er janvier (00:15 UTC) : passage automatique au nouvel exercice
  // cloture forcee du dossier n-1 + ouverture de l'exercice courant pour chaque client.
  // Cron quotidien (00:05 UTC) : resync Supabase -> D1 puis retour sur D1.
  // Il n'y a plus de copie D1 -> eurex-db-copy la nuit : Supabase tient ce role
  // depuis 2026-10-11, en continu et de facon interrogable. L'operation reste
  // disponible a la main via POST /internal/sync-copy.
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Keep-alive pur : reveille Supabase (la gratuite se met en pause apres
    // 7 jours d'inactivite). Rythme q6h en plus du cron journalier 00:05.
    // Garde-fou chrono + keep-alive. Le tir de 17:11 UTC tombe a 18:11 Tunis :
    // les chronos encore ouverts sont arretes a 18:00 pile (stopped_at recalcule).
    // 00:11 UTC sert de filet de securite pour ceux lances la veille au soir.
    if (event.cron === '11 0,6,12,17 * * *') {
      ctx.waitUntil(keepSupabaseAwake(env));
      ctx.waitUntil((async () => {
        try {
          const st = await backendState(env);
          const active = applyBackend(env, st.mode, st.dual);
          const n = await enforceChronoLimits(active.DB, {});
          if (n) console.log('chrono guard: ' + n + ' chrono(s) recadre(s)');
        } catch (e) {
          console.error('chrono guard', e);
        } finally {
          releaseSupabaseConn(env);
        }
      })());
      return;
    }
    // Retour sur D1 : le quota gratuit se remet a zero a 00:00 UTC, on attend
    // donc 00:05 pour refaire le point. Traite avant le test backend, puisque
    // c'est justement le mode supabase que ce cron est cote a resoudre.
    if (event.cron === '5 0 * * *') {
      ctx.waitUntil(keepSupabaseAwake(env));
      ctx.waitUntil(resyncAndFlipBack(env));
      return;
    }
    // Cron 1er janvier : passage automatique au nouvel exercice. Le handler
    // scheduled recoit env.DB = binding D1 brut : on applique le meme choix de
    // moteur que fetch (applyBackend) pour ecrire sur la base active — le
    // traducteur SQL porte les requetes PG quand le backend est supabase.
    // L'ancien `if (backend === 'supabase') return` ignorait ce cron en mode
    // supabase et laissait tout le travail au rattrapage paresseux
    // (ensureCurrentExercice) : la premiere personne qui ouvrait l'app le
    // 1er janvier payait la latence du passage. Le rattrapage reste en place
    // (idempotent) si le cron echoue. Les deux crons precedents (keep-alive,
    // resync) sortent deja ci-dessus.
    if (event.cron === '15 0 1 1 *') {
      ctx.waitUntil((async () => {
        const state = await backendState(env);
        const active = applyBackend(env, state.mode, state.dual);
        try {
          await rolloverAllOrganizations(active);
        } finally {
          releaseSupabaseConn(active);
        }
      })());
    }
  },
};

// Copie integrale D1 -> COPY_DB (eurex-db-copy), appelee a la main par
// POST /internal/sync-copy. Chaque table est vidée puis réécrite — INSERT en
// paquets (limite de 100 paramètres liés par requête). Les tables internes d1_*
// ne sont pas copiées. N'EST PLUS DECLENCHEE PAR UN CRON depuis 2026-10-11 :
// Supabase fournit une copie complete tenue a jour en continu.
async function syncToCopy(env: Env): Promise<{ tables: number; rows: number }> {
  if (!env.COPY_DB) throw new Error('COPY_DB non configuré');
  const { results: tblRows } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'd1_*' AND name NOT GLOB '_cf_*' ORDER BY name").all();
  let rows = 0;
  for (const t of tblRows as any[]) {
    const name = String(t.name);
    const { results } = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
    const data = results as any[];
    await env.COPY_DB.prepare(`DELETE FROM "${name}"`).run();
    if (!data.length) continue;
    // Colonnes déclarées explicitement : l'ordre des lignes de SELECT * n'a pas d'importance
    const cols = Object.keys(data[0]);
    const colSql = cols.map(c => `"${c}"`).join(', ');
    const ph = '(' + cols.map(() => '?').join(', ') + ')';
    const insertSql = `INSERT INTO "${name}" (${colSql}) VALUES ${ph}`;
    let batch: any[] = [];
    for (const row of data) {
      batch.push(env.COPY_DB.prepare(insertSql).bind(...cols.map(c => row[c] ?? null)));
      if (batch.length >= 50) { await env.COPY_DB.batch(batch); rows += batch.length; batch = []; }
    }
    if (batch.length) { await env.COPY_DB.batch(batch); rows += batch.length; }
  }
  return { tables: (tblRows as any[]).length, rows };
}

// --- FISC ECRITURES GENERATOR ---
function generateFISCecritures(dmi: any, dossierId: string, societeId: string) {
  const { retenue_salaires, css, retenue_loyers, retenue_marches, tfp_du, foprolos_du, timbre_fiscal, tcl_du, total_general, tva_collectee, tva_deductible, tva_report_precedent, tva_resultat, tva_signe, mois, annee } = dmi;

  if (!total_general || total_general <= 0) return { error: 'total_general invalide' };

  const formatDate = (m: number, y: number) => `${y}-${String(m).padStart(2, '0')}-21`;
  const datePiece = formatDate(mois, annee);
  const numeroDoc = `DMI ${String(mois).padStart(2, '0')}-${String(annee).slice(-2)}`;

  const entries: any[] = [];
  const add = (compte: string, sens: string, montant: number, libelle: string, tresorerie?: string) => {
    if (Math.abs(montant) > 0.001) {
      entries.push({ dossier_id: dossierId, societe_id: societeId, journal_code: 'FISC', date_operation: datePiece, date_piece: datePiece, numero_doc: numeroDoc, libelle, compte, sens, montant: Math.round(montant * 1000) / 1000, tresorerie: tresorerie || null });
    }
  };

  // Piece A
  add('457100', 'D', total_general, 'Constatation oblig fiscales');
  if ((retenue_salaires || 0) > 0) add('432100', 'C', retenue_salaires, 'retenue salaires');
  if ((css || 0) > 0) add('432101', 'C', css, 'CSS');
  if ((retenue_loyers || 0) > 0) add('432300', 'C', retenue_loyers, 'retenue loyers');
  if ((retenue_marches || 0) > 0) add('432400', 'C', retenue_marches, 'retenue marches');
  if ((tfp_du || 0) > 0) add('437300', 'C', tfp_du, 'TFP');
  if ((foprolos_du || 0) > 0) add('437200', 'C', foprolos_du, 'FOPROLOS');
  if ((timbre_fiscal || 0) > 0) add('437500', 'C', timbre_fiscal, 'timbre fiscal');
  if ((tcl_du || 0) > 0) add('437400', 'C', tcl_du, 'TCL');
  if ((tva_resultat || 0) > 0) add('436510', 'C', tva_resultat, 'TVA resultat');

  // Piece B - TFP
  if ((tfp_du || 0) > 0) { add('661100', 'D', tfp_du, 'TFP'); add('437300', 'C', tfp_du, 'TFP'); }

  // Piece C - FOPROLOS
  if ((foprolos_du || 0) > 0) { add('661200', 'D', foprolos_du, 'FOPROLOS'); add('437200', 'C', foprolos_du, 'FOPROLOS'); }

  // Piece D - TCL
  if ((tcl_du || 0) > 0) { add('661300', 'D', tcl_du, 'TCL'); add('437400', 'C', tcl_du, 'TCL'); }

  // Piece E - RECLASS TVA
  if ((tva_collectee || 0) > 0) add('436710', 'D', tva_collectee, 'TVA collectee');
  if ((tva_deductible || 0) > 0) add('436660', 'C', tva_deductible, 'TVA deductible');
  if ((tva_report_precedent || 0) > 0) {
    if (tva_signe === 'ف') {
      add('436670', 'D', tva_report_precedent, 'TVA report precedent');
    } else {
      add('436670', 'C', tva_report_precedent, 'TVA report precedent');
    }
  }
  if ((tva_resultat || 0) > 0) {
    if (tva_signe === 'ب') {
      add('436510', 'C', tva_resultat, 'TVA resultat');
    } else {
      add('436510', 'D', tva_resultat, 'TVA resultat');
    }
  }

  return { entries, dmi };
}

// ===== EF AI VERIFICATION =====
async function handleEFVerify(request: Request, env: Env): Promise<Response> {
  const b = await request.json() as any;
  const { actif, passif, resultat, sig, flux, nomSociete, anneeN, balanceN, balanceN1 } = b;

  const actifTotal = ((actif?.immoIncorpBrut || 0) - (actif?.immoIncorpAmort || 0)) +
    ((actif?.immoCorpBrut || 0) - (actif?.immoCorpAmort || 0)) +
    ((actif?.immoFinancBrut || 0) - (actif?.immoFinancProv || 0)) +
    (actif?.autresActifsNonCourants || 0) +
    ((actif?.stocks || 0) - (actif?.stocksProv || 0)) +
    ((actif?.clients || 0) - (actif?.clientsProv || 0)) +
    (actif?.autresActifsCourants || 0) + (actif?.tresorerie || 0);

  const passifTotal = (passif?.capitalSocial || 0) + (passif?.reserves || 0) +
    (passif?.resultatsReportes || 0) + (passif?.resultatExercice || 0) +
    (passif?.emprunts || 0) + (passif?.autresPassifsFinanciers || 0) +
    (passif?.provisions || 0) + (passif?.fournisseurs || 0) +
    (passif?.autresPassifsCourants || 0) + (passif?.concoursBancaires || 0);

  // Fix sign convention: products (70x) are negative in balance (credit), charges (60x) are positive (debit)
  // AI expects: products positive, charges positive, result = products - charges
  const totalProdAbs = Math.abs((resultat?.revenus || 0)) + Math.abs((resultat?.autresProduitsExploit || 0));
  const totalChargesAbs = Math.abs((resultat?.achatsConsommes || 0)) + Math.abs((resultat?.chargesPersonnel || 0)) +
    Math.abs((resultat?.dotationsAmort || 0)) + Math.abs((resultat?.autresChargesExploit || 0));
  const totalProd = totalProdAbs;
  const totalCharges = totalChargesAbs;
  const resExploit = totalProd - totalCharges;
  const chargesFinNettes = Math.abs((resultat?.chargesFinancieres || 0)) - Math.abs((resultat?.produitsPlacements || 0));
  const resAvantImpot = resExploit - chargesFinNettes + Math.abs((resultat?.autresGainsOrdinaires || 0)) - Math.abs((resultat?.autresPertesOrdinaires || 0));
  const resNet = resAvantImpot - Math.abs((resultat?.impotBenefices || 0)) + (resultat?.elementsExtraordinaires || 0);

  const margeComm = Math.abs((sig?.ventesMarchandises || 0)) - Math.abs((sig?.cAchatMarchandises || 0));
  const prodExercice = Math.abs((sig?.revenus || 0)) + Math.abs((sig?.productionStockee || 0));
  const margeBrute = margeComm + prodExercice - Math.abs((sig?.achatsConsommes || 0));
  const VABrute = margeBrute + Math.abs((sig?.subventionExploit || 0)) + Math.abs((sig?.autresChargesExternes || 0));
  const EBE = VABrute - Math.abs((sig?.impotsTaxes || 0)) - Math.abs((sig?.chargesPersonnel || 0));

  // Build balance summary for AI context
  const buildBalanceSummary = (bal: any[], label: string) => {
    if (!bal || bal.length === 0) return '';
    const top = bal.filter((l: any) => Math.abs(l.solde || 0) > 100)
      .sort((a: any, b: any) => Math.abs(b.solde || 0) - Math.abs(a.solde || 0))
      .slice(0, 40);
    return `\nBALANCE ${label} (top comptes):\n${top.map((l: any) => `  ${l.compte} ${l.libelle || ''}: D=${l.debit || 0} C=${l.credit || 0} solde=${l.solde || 0}`).join('\n')}`;
  };

  const prompt = `Expert comptable tunisien PCG. Verifie ces EF de "${nomSociete || '?'}" exercice ${anneeN || 2025}.

BILAN: Actif=${Math.round(actifTotal*1000)/1000}, Passif+CP=${Math.round(passifTotal*1000)/1000}, Ecart=${Math.round((actifTotal - passifTotal)*1000)/1000}
PASSIF: Capital=${passif?.capitalSocial||0}, Reserves=${passif?.reserves||0}, ResExercice=${passif?.resultatExercice||0}
RESULTAT: Produits=${totalProd}, Charges=${totalCharges}, ResExploit=${resExploit}, ResNet=${resNet}
SIG: MargeComm=${margeComm}, MargeBrute=${margeBrute}, VA=${VABrute}, EBE=${EBE}
${buildBalanceSummary(balanceN, `${anneeN}`)}
${buildBalanceSummary(balanceN1, `${(anneeN || 2025) - 1}`)}

Verifie UNIQUEMENT ces regles:
1) Actif ≈ Passif+CP (ecart max 1 dinar)
2) Non-compensation: pas de compensation charges/produits
3) Classification: immo 2x=non-courant, stocks 3x/clients 41/fournisseurs 40=courant
4) Verifie que les totaux des bilans correspondent aux comptes de la balance
5) Verifie que les produits et charges correspondent aux comptes 70x/60x de la balance

IMPORTANT: Ne verifie PAS les formules de calcul (MargeComm, MargeBrute, etc). Verifie UNIQUEMENT la coherence interne avec la balance. Si tout est OK, mets errors=[].
Reponds JSON: {"ok":bool,"errors":[],"summary":"2-3 lignes"} UNIQUEMENT JSON.`;

  try {
    const aiResponse = await runAI(env, {
      messages: [
        { role: 'system', content: `Tu es un expert comptable tunisien PCG. Tu réponds UNIQUEMENT en JSON valide, jamais de texte ni de code. ${FISCAL_NOTES}` },
        { role: 'user', content: prompt },
      ],
      maxTokens: 1000,
      temperature: 0.1,
    });
    const rawResponse = aiResponse?.response || '';
    let responseStr = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
    let parsed;
    try {
      parsed = JSON.parse(responseStr);
      if (!parsed.errors) throw new Error('no errors');
    } catch {
      try {
        const jsonMatch = responseStr.match(/\{[\s\S]*\}/);
        parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { ok: false, summary: responseStr.substring(0, 200), errors: [], suggestions: [] };
      } catch {
        parsed = { ok: false, summary: responseStr.substring(0, 200), errors: [], suggestions: [] };
      }
    }
    return json({ ok: true, ...parsed });
  } catch (e: any) {
    return json({ error: 'AI error: ' + e.message }, 500);
  }
}

// ============================================================
// EF — AI TAB AMT GENERATION
// ============================================================
async function handleEFTabAmt(request: Request, env: Env): Promise<Response> {
  const b = await request.json() as any;
  const { balanceN, balanceN1, immob, nomSociete, anneeN } = b;

  const immoLines = (balanceN || []).filter((l: any) => l.compte?.startsWith('22') && Math.abs(l.solde || 0) > 0);
  const amortLines = (balanceN || []).filter((l: any) => l.compte?.startsWith('28') && Math.abs(l.solde || 0) > 0);
  const immoIncorp = (balanceN || []).filter((l: any) => l.compte?.startsWith('21') && Math.abs(l.solde || 0) > 0);
  const amortIncorp = (balanceN || []).filter((l: any) => l.compte?.startsWith('281') && Math.abs(l.solde || 0) > 0);

  const immoLinesN1 = (balanceN1 || []).filter((l: any) => l.compte?.startsWith('22') && Math.abs(l.solde || 0) > 0);
  const amortLinesN1 = (balanceN1 || []).filter((l: any) => l.compte?.startsWith('28') && Math.abs(l.solde || 0) > 0);

  const immoDetail = immoLines.map((l: any) => {
    const code = l.compte;
    const trySwap = '28' + code.slice(2);
    const amort = amortLines.find((a: any) => a.compte === trySwap);
    const n1 = immoLinesN1.find((n: any) => n.compte === code);
    const amortN1 = amortLinesN1.find((a: any) => a.compte === trySwap);
    return {
      code, libelle: l.libelle || l.compte, vbN: Math.abs(l.solde),
      amortN: amort ? Math.abs(amort.solde) : 0,
      vbN1: n1 ? Math.abs(n1.solde) : 0,
      amortN1: amortN1 ? Math.abs(amortN1.solde) : 0,
    };
  });

  const immoIncorpDetail = immoIncorp.map((l: any) => {
    const amort = amortIncorp.find((a: any) => a.compte === '28' + l.compte.slice(2));
    const n1 = (balanceN1 || []).find((n: any) => n.compte === l.compte);
    const amortN1 = (balanceN1 || []).filter((a: any) => a.compte?.startsWith('281')).find((a: any) => a.compte === '28' + l.compte.slice(2));
    return {
      code: l.compte, libelle: l.libelle || l.compte, vbN: Math.abs(l.solde),
      amortN: amort ? Math.abs(amort.solde) : 0,
      vbN1: n1 ? Math.abs(n1.solde) : 0,
      amortN1: amortN1 ? Math.abs(amortN1.solde) : 0,
    };
  });

  const prompt = `Tu es un expert comptable tunisien PCG. Genere le TABLEAU DES IMMOBILISATIONS ET AMORTISSEMENTS pour "${nomSociete || '?'}" exercice ${anneeN || 2025}.

DONNEES EXACTES DE LA BALANCE (applique les regles PCG):
${immoIncorpDetail.length > 0 ? immoIncorpDetail.map((l: any) => `Compte ${l.code} "${l.libelle}": VBouverture_N1=${l.vbN1}, Amort_N1=${l.amortN1}, VBcloture_N=${l.vbN}, Amort_N=${l.amortN}`).join('\n') : 'Aucune immo incorporelle'}
${immoDetail.length > 0 ? immoDetail.map((l: any) => `Compte ${l.code} "${l.libelle}": VBouverture_N1=${l.vbN1}, Amort_N1=${l.amortN1}, VBcloture_N=${l.vbN}, Amort_N=${l.amortN}`).join('\n') : 'Aucune immo corporelle'}
${(balanceN || []).filter((l: any) => l.compte?.startsWith('25') && Math.abs(l.solde || 0) > 0).map((l: any) => `Compte ${l.compte} "${l.libelle}": VBcloture_N=${Math.abs(l.solde)}`).join('\n') || 'Aucune immo financiere'}

REGLES PCG ( applique exactement):
- VB_N (cloture) = valeur brute a la fin de l'exercice (compte 22x debit)
- VB_N1 (ouverture) = valeur brute N-1 (compte 22x N-1)
- Amort_N (cloture) = amortissements cumules fin N (compte 28x credit)
- Amort_N1 (ouverture) = amortissements cumules N-1 (compte 28x N-1)
- Acquisitions = VB_N - VB_N1 + Cessions (si pas de cessions, acq = VB_N - VB_N1)
- Dotations = Amort_N - Amort_N1 + Regul (si pas de regul, dot = Amort_N - Amort_N1)
- VCN = VB_N - Amort_N
- Les immobilisations incorporelles (21x): vbN1, amortN1, vbN, amortN viennent des comptes 21x et 281x
- Les immobilisations corporelles (22x): vbN1, amortN1, vbN, amortN viennent des comptes 22x et 282x/284x/292x/293x/294x
- Les immobilisations financieres (25x-26x): vbN des comptes 25x/26x, amort des 295x/296x/297x

IMPORTANT: Utilise les MONTANTS EXACTS donnes ci-dessus. Ne calcule pas, ne cherche pas, ne guess pas. Copie les valeurs exactes de la balance.

Reponds UNIQUEMENT en JSON. Format:
{"lignes":[{"cat":"nom du compte","vbN":montant,"acq":0,"ces":0,"dot":0,"reg":0,"vbN1":montant,"amortN1":montant}],"summary":"description"}
Chaque ligne = 1 compte 22x individuel. Ajoute les lignes totaux: "Immobilisations incorporelles", "Immobilisations corporelles (total)", "Immobilisations financieres", "GRAND TOTAL".
Pour les totaux: somme les lignes individuelles.
Reponds UNIQUEMENT avec le JSON, rien d'autre.`;

  try {
    const aiResponse = await runAI(env, {
      messages: [
        { role: 'system', content: `Tu es un expert comptable. Tu réponds UNIQUEMENT en JSON valide, jamais de texte ni de code. ${FISCAL_NOTES}` },
        { role: 'user', content: prompt },
      ],
      maxTokens: 2000,
      temperature: 0.1,
    });
    const rawResponse = aiResponse?.response || '';
    let responseStr = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
    let parsed;
    try {
      parsed = JSON.parse(responseStr);
      if (!parsed.lignes) throw new Error('no lignes');
    } catch {
      try {
        const jsonMatch = responseStr.match(/\{[\s\S]*"lignes"[\s\S]*\}/);
        parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { lignes: [], summary: responseStr.substring(0, 200) };
      } catch {
        parsed = { lignes: [], summary: responseStr.substring(0, 200) };
      }
    }
    return json({ ok: true, ...parsed });
  } catch (e: any) {
    return json({ error: 'AI error: ' + e.message }, 500);
  }
}
