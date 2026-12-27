// ============================================================
// AI GATEWAY — selection Multi-AI + fallback informe (0 DT)
// ============================================================
//
// Couche centrale au-dessus de la chaine gratuite existante
// (src/ai.ts, conservee intacte pour les autres endpoints) :
//   - adaptateurs independants : cloudflare, fallback-workers,
//     gemini, openrouter (existants) + groq, ollama (nouveaux)
//   - config en KV (ai/config) : mode auto/manuel, defaut,
//     secondaire, modeles par tache, anonymisation, kill-switch
//     des appels externes
//   - fallback UNIQUEMENT sur erreur technique (timeout, reseau,
//     quota, 5xx, auth) : une reponse "incorrecte" ne declenche
//     jamais de changement de fournisseur (etape de verification
//     humaine requise avant tout changement qualitatif)
//   - quota gratuit epuise -> fournisseur bloque jusqu'au lendemain
//     (KV ai/quota:<id>, TTL fin de journee UTC)
//   - journal technique (KV ai/log, 50 entrees) : fournisseur,
//     modele, tache, duree, statut — JAMAIS le contenu des
//     conversations ni les secrets (regle de confidentialite)
//
// Aucun fournisseur PAYANT n'existe dans ce registre : Hugging Face
// Inference Providers et Mistral API en sont exclus a dessein
// (free = 0 credit, pay-as-you-go). "Ne jamais basculer vers un
// modele payant" est donc structurellement vrai ici.

import {
  runCloudflare, runFallbackWorkers, runGemini, runOpenRouter,
  hasImage, CF_TEXT_MODEL, CF_VISION_MODELS,
  DEFAULT_GEMINI_MODEL, DEFAULT_OPENROUTER_MODELS,
  type AIMessage, type AIRunOptions, type AIEnv,
} from './ai.ts';

// ------------------------------------------------------------
// Types publics
// ------------------------------------------------------------
export type ProviderId =
  | 'cloudflare' | 'fallback-workers' | 'gemini'
  | 'openrouter' | 'groq' | 'ollama';

// local = meme machine ; self-heberge = serveur/infra que l'on controle ;
// api-external = service tiers (free tier).
export type ProviderKind = 'local' | 'self-hosted' | 'api-external';

export type TaskId = 'compta' | 'fiscal' | 'audit' | 'general';

export interface GatewayEnv extends AIEnv {
  DOCS_KV?: any;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;
}

export interface GatewayConfig {
  mode: 'auto' | 'manual';
  defaultId: ProviderId;
  secondaryId: ProviderId;
  disabled: ProviderId[];
  // Modele prefere par type de question (mode auto uniquement).
  taskModels: Partial<Record<TaskId, ProviderId>>;
  // Anonymisation des PII (emails, tel. internationaux) avant envoi
  // aux fournisseurs externes. Les montants ne sont PAS masques :
  // ils sont nécessaires au calcul (limite documentee).
  anonymize: boolean;
  // Kill-switch : false = seuls les fournisseurs non-externes tournent.
  externalAllowed: boolean;
}

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  cost: string;
  configured: boolean;
  enabled: boolean;
  quotaBlocked: boolean;
}

export interface AttemptInfo {
  provider: ProviderId;
  model: string;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface GatewayResult {
  response: string;
  source: ProviderId;
  model: string;
  switched: boolean;          // vrai si le 1er fournisseur n'a pas repondu
  attempts: AttemptInfo[];
}

export interface LogEntry {
  ts: string;
  provider: ProviderId;
  model: string;
  task: TaskId | 'n/a';
  ms: number;
  ok: boolean;
  error?: string;
}

// ------------------------------------------------------------
// Registre des adaptateurs
// ------------------------------------------------------------
export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  cost: string;
  configured: (env: GatewayEnv) => boolean;
  run: (env: GatewayEnv, opts: AIRunOptions) => Promise<string>;
  model: (env: GatewayEnv, opts?: AIRunOptions) => string;
}

// Modele Groq par defaut (free tier, verifie en production le
// 27/12/2026 : llama-3.3-70b versatille n'existe plus sur le compte,
// gpt-oss-120b repond en ~850 ms avec les bons comptes D/C).
const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
// Ollama : modele local par defaut, surchargeable par OLLAMA_MODEL.
const OLLAMA_DEFAULT_MODEL = 'llama3.2';

async function runGroq(env: GatewayEnv, opts: AIRunOptions): Promise<string> {
  const key = env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY absent');
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.GROQ_MODEL || GROQ_DEFAULT_MODEL,
      messages: opts.messages,
      max_tokens: opts.maxTokens ?? 2000,
      temperature: opts.temperature ?? 0.1,
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`Groq ${res.status}: ${body}`);
  }
  const data = await res.json() as any;
  const out = data?.choices?.[0]?.message?.content;
  if (typeof out === 'string' && out.trim()) return out;
  throw new Error('Groq: reponse vide');
}

async function runOllama(env: GatewayEnv, opts: AIRunOptions): Promise<string> {
  const base = env.OLLAMA_URL;
  if (!base) throw new Error('OLLAMA_URL absent');
  // Endpoint compatible OpenAI d'Ollama (/v1/chat/completions).
  const res = await fetch(`${base.replace(/\/+$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.OLLAMA_MODEL || OLLAMA_DEFAULT_MODEL,
      messages: opts.messages,
      max_tokens: opts.maxTokens ?? 2000,
      temperature: opts.temperature ?? 0.1,
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`Ollama ${res.status}: ${body}`);
  }
  const data = await res.json() as any;
  const out = data?.choices?.[0]?.message?.content;
  if (typeof out === 'string' && out.trim()) return out;
  throw new Error('Ollama: reponse vide');
}

export const PROVIDERS: ProviderAdapter[] = [
  {
    id: 'cloudflare', label: 'Cloudflare Workers AI', kind: 'self-hosted',
    cost: 'Gratuit — 10 000 neurons/jour',
    configured: (env) => !!env.AI,
    run: (env, opts) => runCloudflare(env, opts),
    model: (env, opts) =>
      opts && hasImage(opts.messages) ? CF_VISION_MODELS[0] : CF_TEXT_MODEL,
  },
  {
    id: 'fallback-workers', label: 'Workers EUREX de secours', kind: 'self-hosted',
    cost: 'Gratuit — 2e compte Cloudflare',
    configured: (env) => !!(env.AI_FALLBACK_URLS || '').trim(),
    run: (env, opts) => runFallbackWorkers(env, opts),
    model: () => 'worker-secours',
  },
  {
    id: 'gemini', label: 'Google Gemini', kind: 'api-external',
    cost: 'Gratuit — free tier ~300 req/jour',
    configured: (env) => !!env.GEMINI_API_KEY,
    run: (env, opts) => runGemini(env, opts),
    model: (env) => env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  },
  {
    id: 'openrouter', label: 'OpenRouter (modeles :free)', kind: 'api-external',
    cost: 'Gratuit — modeles :free ~50 req/jour',
    configured: (env) => !!env.OPENROUTER_API_KEY,
    run: (env, opts) => runOpenRouter(env, opts),
    model: (env) => env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODELS[0],
  },
  {
    id: 'groq', label: 'Groq', kind: 'api-external',
    cost: 'Gratuit — free tier (quota journalier)',
    configured: (env) => !!env.GROQ_API_KEY,
    run: (env, opts) => runGroq(env, opts),
    model: (env) => env.GROQ_MODEL || GROQ_DEFAULT_MODEL,
  },
  {
    id: 'ollama', label: 'Ollama (local)', kind: 'local',
    cost: 'Gratuit — ressources machine locale',
    configured: (env) => !!env.OLLAMA_URL,
    run: (env, opts) => runOllama(env, opts),
    model: (env) => env.OLLAMA_MODEL || OLLAMA_DEFAULT_MODEL,
  },
];

function adapter(id: ProviderId): ProviderAdapter {
  const a = PROVIDERS.find(p => p.id === id);
  if (!a) throw new Error(`fournisseur inconnu: ${id}`);
  return a;
}

// ------------------------------------------------------------
// Configuration (KV ai/config)
// ------------------------------------------------------------
const CONFIG_KEY = 'ai/config';
const LOG_KEY = 'ai/log';
const LOG_MAX = 50;
const QUOTA_PREFIX = 'ai/quota:';
const RL_PREFIX = 'ai:rl:';

export const DEFAULT_CONFIG: GatewayConfig = {
  mode: 'auto',
  defaultId: 'cloudflare',
  secondaryId: 'fallback-workers',
  disabled: [],
  taskModels: {},
  anonymize: false,
  externalAllowed: true,
};

function isProviderId(v: unknown): v is ProviderId {
  return typeof v === 'string' && PROVIDERS.some(p => p.id === v);
}

// Valide et normalise une config partielle (rejet des ids inconnus :
// un id impose ne pourrait pas correspondre a un adaptateur reel).
export function normalizeConfig(raw: any): GatewayConfig {
  const cfg: GatewayConfig = { ...DEFAULT_CONFIG, disabled: [], taskModels: {} };
  if (!raw || typeof raw !== 'object') return cfg;
  if (raw.mode === 'manual' || raw.mode === 'auto') cfg.mode = raw.mode;
  if (isProviderId(raw.defaultId)) cfg.defaultId = raw.defaultId;
  if (isProviderId(raw.secondaryId)) cfg.secondaryId = raw.secondaryId;
  if (Array.isArray(raw.disabled)) cfg.disabled = raw.disabled.filter(isProviderId);
  if (raw.taskModels && typeof raw.taskModels === 'object') {
    for (const t of ['compta', 'fiscal', 'audit', 'general'] as TaskId[]) {
      if (isProviderId(raw.taskModels[t])) cfg.taskModels[t] = raw.taskModels[t];
    }
  }
  cfg.anonymize = raw.anonymize === true;
  cfg.externalAllowed = raw.externalAllowed !== false;
  return cfg;
}

export async function loadConfig(env: GatewayEnv): Promise<GatewayConfig> {
  if (!env.DOCS_KV) return { ...DEFAULT_CONFIG };
  try {
    const raw = await env.DOCS_KV.get(CONFIG_KEY);
    return raw ? normalizeConfig(JSON.parse(raw)) : { ...DEFAULT_CONFIG };
  } catch {
    // KV illisible : on retombe sur la config par defaut (comportement
    // identique a avant Multi-AI) plutot que de bloquer le chat.
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(env: GatewayEnv, raw: any): Promise<GatewayConfig> {
  const cfg = normalizeConfig(raw);
  if (!env.DOCS_KV) throw new Error('KV indisponible');
  await env.DOCS_KV.put(CONFIG_KEY, JSON.stringify(cfg));
  return cfg;
}

// ------------------------------------------------------------
// Quota epuise -> bloque jusqu'a minuit UTC (TTL KV)
// ------------------------------------------------------------
function quotaKey(id: ProviderId): string { return QUOTA_PREFIX + id; }

export async function isQuotaBlocked(env: GatewayEnv, id: ProviderId): Promise<boolean> {
  if (!env.DOCS_KV) return false;
  try { return (await env.DOCS_KV.get(quotaKey(id))) === '1'; }
  catch { return false; }
}

async function blockQuota(env: GatewayEnv, id: ProviderId): Promise<void> {
  if (!env.DOCS_KV) return;
  try {
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    const ttl = Math.max(60, Math.floor((midnight - Date.now()) / 1000));
    await env.DOCS_KV.put(quotaKey(id), '1', { expirationTtl: ttl });
  } catch { /* KV indisponible : on reessaiera au prochain appel */ }
}

// Erreur de quota / rate limit / allouation epuisee.
function isQuotaError(msg: string): boolean {
  return /429|4006|resource_exhausted|rate.?limit|too many requests|quota|allocation epuisee|daily free/i.test(msg);
}

// ------------------------------------------------------------
// Journal technique (sans contenu confidentiel)
// ------------------------------------------------------------
export async function pushLog(env: GatewayEnv, entry: LogEntry): Promise<void> {
  if (!env.DOCS_KV) return;
  try {
    const raw = await env.DOCS_KV.get(LOG_KEY);
    const list: LogEntry[] = raw ? JSON.parse(raw) : [];
    list.unshift(entry);
    await env.DOCS_KV.put(LOG_KEY, JSON.stringify(list.slice(0, LOG_MAX)));
  } catch { /* journalisation best-effort */ }
}

export async function readLog(env: GatewayEnv): Promise<LogEntry[]> {
  if (!env.DOCS_KV) return [];
  try {
    const raw = await env.DOCS_KV.get(LOG_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

// ------------------------------------------------------------
// Limitation de requetes (par IP, fenetre glissante 10 min)
// ------------------------------------------------------------
export const RL_MAX = 120;
export const RL_WINDOW_MS = 10 * 60 * 1000;

// Retourne false si la limite est atteinte. Horloge injectable pour
// les tests (now). Sans KV : pas de limite (mode test local).
export async function checkRateLimit(
  env: GatewayEnv, ip: string, now = Date.now(),
): Promise<boolean> {
  if (!env.DOCS_KV) return true;
  const key = RL_PREFIX + ip;
  try {
    const raw = await env.DOCS_KV.get(key);
    const rec = raw ? JSON.parse(raw) : { count: 0, resetAt: 0 };
    if (now >= rec.resetAt) {
      await env.DOCS_KV.put(key, JSON.stringify({ count: 1, resetAt: now + RL_WINDOW_MS }),
        { expirationTtl: Math.ceil(RL_WINDOW_MS / 1000) });
      return true;
    }
    if (rec.count >= RL_MAX) return false;
    await env.DOCS_KV.put(key, JSON.stringify({ count: rec.count + 1, resetAt: rec.resetAt }),
      { expirationTtl: Math.ceil((rec.resetAt - now) / 1000) });
    return true;
  } catch { return true; } // KV KO : on ne bloque pas les utilisateurs
}

// ------------------------------------------------------------
// Anonymisation (optionnelle) — PII avant envoi externe
// ------------------------------------------------------------
export function maskPII(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    // Telephones tunisiens uniquement (+216 / 00216, 8 chiffres) : les
    // montants et dates restent intacts (necessaires au calcul).
    .replace(/(?:\+216|00216)[\s.-]?\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b/g, '[tel]')
    .replace(/\bCNSS[\s:]*\d{6,8}\b/gi, 'CNSS [numero]');
}

function anonymizeMessages(messages: AIMessage[]): AIMessage[] {
  return messages.map(m => {
    if (typeof m.content === 'string') return { ...m, content: maskPII(m.content) };
    return {
      ...m,
      content: m.content.map(p =>
        p.type === 'text' && p.text ? { ...p, text: maskPII(p.text) } : p),
    };
  });
}

// ------------------------------------------------------------
// Detection du type de question (routage auto)
// ------------------------------------------------------------
// Heuristique lexicale legere : elle ne choisit qu'un MODELE parmi
// des modeles tous gratuits — aucune decision metier n'en decoule.
// Les prompts métier (EXPERTISE_SYSTEM, FISCAL_NOTES) restent
// imposes cote serveur quelle que soit la reponse.
export function detectTask(text: string): TaskId {
  const t = (text || '').toLowerCase();
  if (/\b(isa|audit|controle interne|contrôle interne|risque|piste d'?audit|sécurité des systemes)\b/.test(t)) return 'audit';
  if (/\b(is\b|irpp|tva|fodec|retenue|ras\b|cnss|css\b|declarat|déclarat|impôt|impot|liasse|echeance|échéance|lf ?20|fiscal)\b/.test(t)) return 'fiscal';
  if (/\b(ecriture|écriture|compte|balance|lettrage|plan comptable|debit|débit|credit|crédit|facture|amortissement|immobilisation|stock|tva collectee)\b/.test(t)) return 'compta';
  return 'general';
}

// ------------------------------------------------------------
// Timeout par tentative (evite de figer le chat)
// ------------------------------------------------------------
export const ATTEMPT_TIMEOUT_MS = 30_000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${ms}ms (${label})`)), ms);
    p.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); },
    );
  });
}

// ------------------------------------------------------------
// Construction de l'ordre d'essai
// ------------------------------------------------------------
function buildOrder(
  cfg: GatewayConfig, env: GatewayEnv, task: TaskId | undefined, vision: boolean,
): ProviderId[] {
  const eligible = (id: ProviderId): boolean => {
    const a = adapter(id);
    if (cfg.disabled.includes(id)) return false;
    if (!a.configured(env)) return false;
    // Kill-switch des appels externes : seuls local/self-hosted tournent.
    if (!cfg.externalAllowed && a.kind === 'api-external') return false;
    // Sans modele vision configure, on n'essaie pas un fournisseur qui
    // recevrait une image qu'il ne saurait pas lire.
    if (vision && (id === 'groq' || id === 'ollama')) return false;
    return true;
  };

  if (cfg.mode === 'manual') {
    // Manuel : defaut puis secondaire, rien d'autre (choix explicite
    // de l'operateur — pas de deroute silencieux vers un 3e fournisseur).
    return [cfg.defaultId, cfg.secondaryId].filter(
      (id, i, arr) => eligible(id) && arr.indexOf(id) === i);
  }

  const order: ProviderId[] = [];
  const push = (id: ProviderId | undefined) => {
    if (id && eligible(id) && !order.includes(id)) order.push(id);
  };
  // Auto : la tache d'abord (si un modele est affecte), puis defaut,
  // secondaire, puis tous les autres actifs dans l'ordre canonique.
  push(task ? cfg.taskModels[task] : undefined);
  push(cfg.defaultId);
  push(cfg.secondaryId);
  for (const p of PROVIDERS) push(p.id);
  return order;
}

// ------------------------------------------------------------
// Point d'entree : le gateway
// ------------------------------------------------------------
export interface GatewayOptions {
  task?: TaskId;
  // Surchargeable pour les tests (timeout court) — defaut 30 s.
  timeoutMs?: number;
}

export async function runGateway(
  env: GatewayEnv, opts: AIRunOptions, g: GatewayOptions = {},
): Promise<GatewayResult> {
  const cfg = await loadConfig(env);
  const vision = hasImage(opts.messages);
  const order = buildOrder(cfg, env, g.task, vision);
  const timeoutMs = g.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const attempts: AttemptInfo[] = [];
  const errors: string[] = [];

  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    const a = adapter(id);

    if (await isQuotaBlocked(env, id)) {
      errors.push(`${id}: quota epuise (bloque jusqu'a demain)`);
      continue;
    }

    const model = a.model(env, opts);
    // Anonymisation optionnelle : uniquement pour les fournisseurs
    // externes (les donnees restent sur notre infra sinon).
    const sendOpts: AIRunOptions = (cfg.anonymize && a.kind === 'api-external')
      ? { ...opts, messages: anonymizeMessages(opts.messages) }
      : opts;

    const t0 = Date.now();
    try {
      const response = await withTimeout(a.run(env, sendOpts), timeoutMs, id);
      const ms = Date.now() - t0;
      attempts.push({ provider: id, model, ms, ok: true });
      // Journal : metadonnees seulement, jamais le contenu.
      await pushLog(env, {
        ts: new Date().toISOString(), provider: id, model,
        task: g.task || 'n/a', ms, ok: true,
      });
      return {
        response, source: id, model,
        switched: i > 0, attempts,
      };
    } catch (e: any) {
      const msg = String(e?.message || e);
      const ms = Date.now() - t0;
      attempts.push({ provider: id, model, ms, ok: false, error: msg.slice(0, 300) });
      errors.push(`${id}: ${msg}`);
      await pushLog(env, {
        ts: new Date().toISOString(), provider: id, model,
        task: g.task || 'n/a', ms, ok: false, error: msg.slice(0, 300),
      });
      // Quota epuise -> on bloque ce fournisseur jusqu'a demain (pas de
      // nouvelle tentative inutile qui brulerait du temps a chaque appel).
      if (isQuotaError(msg)) await blockQuota(env, id);
      // Une seule tentative par fournisseur par requete : jamais de
      // boucle infinie, meme si le meme fournisseur echoue deux fois.
    }
  }

  // Tous les fournisseurs ont echoue (ou sont inactifs) : on reporte
  // CHAQUE cause pour que le diagnostic soit possible.
  if (errors.length === 0) errors.push('aucun fournisseur configure/actif');
  throw new Error(`IA indisponible — ${errors.join(' | ')}`);
}

// ------------------------------------------------------------
// Statut pour l'UI (Parametres > IA) — jamais de secrets
// ------------------------------------------------------------
export async function getStatus(env: GatewayEnv): Promise<{
  config: GatewayConfig;
  providers: ProviderStatus[];
  log: LogEntry[];
  allQuotasExhausted: boolean;
}> {
  const cfg = await loadConfig(env);
  const log = await readLog(env);
  const providers: ProviderStatus[] = [];
  for (const p of PROVIDERS) {
    const quotaBlocked = await isQuotaBlocked(env, p.id);
    const configured = p.configured(env);
    providers.push({
      id: p.id, label: p.label, kind: p.kind, cost: p.cost,
      configured,
      enabled: configured && !cfg.disabled.includes(p.id) && !quotaBlocked,
      quotaBlocked,
    });
  }
  // Avertissement "tous quotas epuises" : aucun fournisseur non-bloque
  // et configure ne subsiste.
  const alive = providers.filter(p => p.configured && !p.quotaBlocked && !cfg.disabled.includes(p.id));
  return { config: cfg, providers, log, allQuotasExhausted: alive.length === 0 };
}

// Test ponctuel d'un fournisseur (bouton "Tester" de l'UI).
export async function testProvider(
  env: GatewayEnv, id: ProviderId, timeoutMs = 15_000,
): Promise<{ ok: boolean; ms: number; model?: string; error?: string }> {
  const a = adapter(id);
  if (!a.configured(env)) return { ok: false, ms: 0, error: 'non configure (secret absent)' };
  const t0 = Date.now();
  try {
    await withTimeout(
      a.run(env, { messages: [{ role: 'user', content: 'ping' }], maxTokens: 8, temperature: 0 }),
      timeoutMs, id);
    return { ok: true, ms: Date.now() - t0, model: a.model(env) };
  } catch (e: any) {
    return { ok: false, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 300) };
  }
}
