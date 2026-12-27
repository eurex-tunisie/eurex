// ============================================================================
// SUITE MULTI-AI GATEWAY — mission du 27/12/2026
// ============================================================================
// Couvre les exigences de la mission non couvertes par ai-suite.test.ts
// (20 compta + 20 fiscalite + 15 audit y sont deja) :
//   - 10 tests de FALLBACK (indisponibilite, timeout, auth, boucle, config)
//   - 10 tests de SECURITE/CONFIDENTIALITE (secrets, rate-limit, PII,
//     roles, kill-switch, absence de fournisseur payant)
//
// Chaque test enregistre Question / Attendu / Obtenu / PASS-FAIL /
// Explication / Gravite dans test/reports/ai-gateway-report.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../src/index.ts';
import {
  runGateway, detectTask, maskPII, checkRateLimit, normalizeConfig,
  getStatus, testProvider, saveConfig, loadConfig, isQuotaBlocked,
  PROVIDERS, DEFAULT_CONFIG, RL_MAX,
  type GatewayEnv, type ProviderId,
} from '../src/aiGateway.ts';

type Gravite = 'critique' | 'majeur' | 'mineur';
interface Resultat {
  id: string; categorie: string; question: string; attendu: string;
  obtenu: string; resultat: 'PASS' | 'FAIL'; explication: string; gravite: Gravite;
}
const resultats: Resultat[] = [];

const ici = dirname(fileURLToPath(import.meta.url));

function enregistre(id: string, categorie: string, question: string, attendu: string,
  obtenu: string, ok: boolean, explication: string, gravite: Gravite): void {
  resultats.push({ id, categorie, question, attendu, obtenu, resultat: ok ? 'PASS' : 'FAIL', explication, gravite });
}

// --- Faux KV en memoire (interface DOCS_KV) --------------------------------
function fakeKV(): { get: (k: string) => Promise<string | null>; put: (k: string, v: string, o?: any) => Promise<void>; store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.has(k) ? store.get(k)! : null,
    put: async (k: string, v: string) => { store.set(k, v); },
  };
}

// --- Faux adaptateurs reseau ----------------------------------------------
function fakeFetch(script: (url: string, init: any) => { status?: number; body?: any; throw?: string }): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    calls.push(u);
    const r = script(u, init);
    if (r.throw) throw new Error(r.throw);
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      text: async () => JSON.stringify(r.body ?? {}),
      json: async () => r.body ?? {},
    } as any;
  }) as any;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const MSG = [{ role: 'user' as const, content: 'bonjour' }];

function envWith(overrides: any): GatewayEnv {
  return { ...overrides } as GatewayEnv;
}

// ===========================================================================
// 1. FALLBACK (10 tests)
// ===========================================================================

test('F01 [critique] fallback : CF KO (quota) -> worker de secours, switched=true', async () => {
  const env = envWith({
    AI: { run: async () => { throw new Error('4006 daily free allocation exhausted'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: fakeKV(),
  });
  const f = fakeFetch(() => ({ body: { ok: true, response: 'reponse secours' } }));
  try {
    const r = await runGateway(env, { messages: MSG });
    const ok = r.response === 'reponse secours' && r.source === 'fallback-workers' && r.switched === true;
    enregistre('F01', 'fallback', 'CF KO (quota) -> worker de secours ?', 'source=fallback-workers, switched=true',
      `source=${r.source} switched=${r.switched}`, ok, 'bascule non signalee ou mauvais fournisseur', 'critique');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F02 [critique] fallback : timeout du modele principal -> secondaire repond', async () => {
  const env = envWith({
    // CF ne repond jamais : le timeout du gateway doit le faire sauter.
    AI: { run: () => new Promise(() => { /* jamais resolu */ }) },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: fakeKV(),
  });
  const f = fakeFetch(() => ({ body: { ok: true, response: 'apres timeout' } }));
  try {
    const r = await runGateway(env, { messages: MSG }, { timeoutMs: 50 });
    const ok = r.response === 'apres timeout' && r.source === 'fallback-workers'
      && r.attempts[0].ok === false && /timeout/.test(r.attempts[0].error || '');
    enregistre('F02', 'fallback', 'Timeout du modele principal -> secondaire ?', 'switch apres timeout, 1er attempt en echec',
      `source=${r.source} attempt0=${r.attempts[0].error?.slice(0, 40)}`, ok, 'timeout non detecte', 'critique');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F03 [majeur] fallback : erreur auth (401) -> fournisseur suivant, pas de boucle', async () => {
  const env = envWith({
    AI: { run: async () => { throw new Error('401 unauthorized: bad api key'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: fakeKV(),
  });
  const f = fakeFetch(() => ({ body: { ok: true, response: 'ok apres 401' } }));
  try {
    const r = await runGateway(env, { messages: MSG });
    // Chaque fournisseur est essaye UNE seule fois : pas de repetition.
    const providers = r.attempts.map(a => a.provider);
    const unique = new Set(providers).size === providers.length;
    const ok = r.response === 'ok apres 401' && unique && r.attempts.length <= 3;
    enregistre('F03', 'fallback', 'Erreur auth 401 -> suivant sans boucle ?', '1 essai par fournisseur, reponse du 2e',
      `attempts=${providers.join(',')}`, ok, 'boucle de retry ou arret premature', 'majeur');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F04 [critique] fallback : mode Manuel -> defaut + secondaire SEULEMENT', async () => {
  const kv = fakeKV();
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', GROQ_API_KEY: 'k',
    DOCS_KV: kv,
  });
  // Config manuelle : cloudflare defaut, gemini secondaire.
  await kv.put('ai/config', JSON.stringify({ mode: 'manual', defaultId: 'cloudflare', secondaryId: 'gemini' }));
  const f = fakeFetch((url) => {
    if (url.includes('generativelanguage')) return { body: { choices: [{ message: { content: 'gemini repond' } }] } };
    throw new Error('appel inattendu en mode manuel: ' + url);
  });
  try {
    const r = await runGateway(env, { messages: MSG });
    const providers = r.attempts.map(a => a.provider);
    // workers de secours (configure) ne doit PAS etre essay : hors ordre manuel.
    const ok = r.source === 'gemini' && !providers.includes('fallback-workers') && !providers.includes('openrouter');
    enregistre('F04', 'fallback', 'Mode Manuel : seulement defaut+secondaire ?', 'ordre restreint a 2 fournisseurs',
      `attempts=${providers.join(',')}`, ok, 'deroute vers un 3e fournisseur en mode manuel', 'critique');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F05 [majeur] fallback : fournisseur desactive (config) ignore', async () => {
  const kv = fakeKV();
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: kv,
  });
  await kv.put('ai/config', JSON.stringify({ mode: 'auto', defaultId: 'cloudflare', secondaryId: 'fallback-workers', disabled: ['fallback-workers'] }));
  const f = fakeFetch(() => { throw new Error('le desactive ne doit pas etre appele'); });
  try {
    await assert.rejects(() => runGateway(env, { messages: MSG }), (e: Error) => {
      // fallback-workers desactive : on retombe sur les autres (aucun configure -> erreur)
      const ok = !/fallback-workers: /.test(e.message) || /bloque|desactive/.test(e.message);
      enregistre('F05', 'fallback', 'Fournisseur desactive ignore ?', 'jamais appele (ou signale comme inactif)',
        e.message.slice(0, 120), ok, 'le fournisseur desactive a ete appele', 'majeur');
      return true;
    });
  } finally { f.restore(); }
});

test('F06 [majeur] fallback : quota epuise -> bloque jusqu au lendemain (KV)', async () => {
  const kv = fakeKV();
  const env = envWith({
    AI: { run: async () => { throw new Error('429 rate limit exceeded'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: kv,
  });
  const f = fakeFetch(() => ({ body: { ok: true, response: 'secours ok' } }));
  try {
    await runGateway(env, { messages: MSG });
    const blocked = await isQuotaBlocked(env, 'cloudflare');
    // 2e appel : cloudflare ne doit plus etre tente (0 attempt CF).
    const r2 = await runGateway(env, { messages: MSG });
    const cfAttempts = r2.attempts.filter(a => a.provider === 'cloudflare').length;
    const ok = blocked === true && cfAttempts === 0;
    enregistre('F06', 'fallback', 'Quota 429 -> bloque jusqu a lendemain ?', 'KV ai/quota=1, 2e appel sans essai CF',
      `blocked=${blocked} cfAttempts2=${cfAttempts}`, ok, 'quota non bloque : retry inutile a chaque appel', 'majeur');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F07 [majeur] fallback : contexte de conversation preserve lors du changement', async () => {
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: fakeKV(),
  });
  const conversation = [
    { role: 'system' as const, content: 'systeme' },
    { role: 'user' as const, content: 'question 1' },
    { role: 'assistant' as const, content: 'reponse 1' },
    { role: 'user' as const, content: 'question 2' },
  ];
  let received: any = null;
  const f = fakeFetch((url, init) => {
    received = JSON.parse(init.body);
    return { body: { ok: true, response: 'suite' } };
  });
  try {
    const r = await runGateway(env, { messages: conversation });
    const ok = r.response === 'suite'
      && received?.messages?.length === conversation.length
      && received.messages[received.messages.length - 1].content === 'question 2';
    enregistre('F07', 'fallback', 'Contexte preserve lors du changement de modele ?', 'historique integral transmis au 2e fournisseur',
      `messagesRecus=${received?.messages?.length ?? 0}`, ok, 'contexte perdu au changement', 'majeur');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('F08 [mineur] fallback : tous KO -> erreur listant chaque cause', async () => {
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o',
    DOCS_KV: fakeKV(),
  });
  const f = fakeFetch(() => { throw new Error('reseau KO'); });
  try {
    await assert.rejects(() => runGateway(env, { messages: MSG }), (e: Error) => {
      const ok = /cloudflare:.*CF KO/.test(e.message) && /gemini:/.test(e.message) && /openrouter:/.test(e.message);
      enregistre('F08', 'fallback', 'Tout KO -> diagnostic complet ?', 'erreur listant chaque fournisseur',
        e.message.slice(0, 150), ok, 'diagnostic incomplet (impossible a deboguer)', 'mineur');
      return ok;
    });
  } finally { f.restore(); }
});

test('F09 [majeur] routage : detection du type de question (compta/fiscal/audit/general)', async () => {
  const cases: Array<[string, string]> = [
    ['Passe cette ecriture : D 370000 / C 401', 'compta'],
    ['Quel est le taux d IS en Tunisie 2026 ?', 'fiscal'],
    ['Audit ISA : comment evaluer les risques de fraude ?', 'audit'],
    ['Bonjour, comment ca va ?', 'general'],
    ['TVA deductible sur facture fournisseur', 'fiscal'],
    ['Balance desequilibree, que faire ?', 'compta'],
  ];
  const wrong = cases.filter(([q, want]) => detectTask(q) !== want)
    .map(([q, want]) => `${q} -> ${detectTask(q)} (voulu ${want})`);
  const ok = wrong.length === 0;
  enregistre('F09', 'fallback', 'Detection du type de question ?', 'bonne classe pour 6 questions',
    ok ? '6/6' : wrong.join(' ; '), ok, 'routage par tache inutilisable', 'majeur');
  assert.ok(ok, wrong.join(' ; '));
});

test('F10 [mineur] config : ids inconnus rejetes a la normalisation', async () => {
  const cfg = normalizeConfig({
    mode: 'manual', defaultId: 'payant-externe', secondaryId: 'groq',
    disabled: ['mistral', 'groq'], taskModels: { fiscal: 'huggingface', compta: 'ollama' },
  });
  const ok = cfg.defaultId === 'cloudflare'      // id impose ignore -> defaut
    && cfg.secondaryId === 'groq'                 // id valide conserve
    && cfg.disabled.length === 1 && cfg.disabled[0] === 'groq'
    && !cfg.taskModels.fiscal                     // id inconnu jete
    && cfg.taskModels.compta === 'ollama';
  enregistre('F10', 'fallback', 'Validation de la config (ids inconnus) ?', 'ids invalides jetes, valides conserves',
    JSON.stringify({ d: cfg.defaultId, s: cfg.secondaryId, dis: cfg.disabled, t: cfg.taskModels }),
    ok, 'un fournisseur impose inconnu passerait la config', 'mineur');
  assert.ok(ok);
});

// ===========================================================================
// 2. SECURITE ET CONFIDENTIALITE (10 tests)
// ===========================================================================

test('S01 [critique] statut IA : refuse sans token, 403 sans role expert', async () => {
  const env = { AI: { run: async () => ({ response: 'x' }) }, DOCS_KV: fakeKV() } as any;
  const noAuth = await worker.fetch(new Request('https://api.test/api/ai/status'), env);
  const fakeAuth = await worker.fetch(new Request('https://api.test/api/ai/status', {
    headers: { Authorization: 'Bearer jeton.invalide.signature' },
  }), env);
  const ok = noAuth.status === 401 || noAuth.status === 403 ? fakeAuth.status === 403 || fakeAuth.status === 401 : false;
  // Sans token : refus (401/403) ; avec token bidon : refus egalement.
  const okFinal = (noAuth.status === 401 || noAuth.status === 403)
    && (fakeAuth.status === 401 || fakeAuth.status === 403);
  enregistre('S01', 'securite', 'GET /api/ai/status sans auth ?', '401/403 (jeton invalide rejete)',
    `sansToken=${noAuth.status} jetonBidon=${fakeAuth.status}`, okFinal, 'acces ouvert a la config IA', 'critique');
  assert.ok(okFinal);
  void ok;
});

test('S02 [critique] config IA : POST refuse sans token expert', async () => {
  const env = { AI: { run: async () => ({ response: 'x' }) }, DOCS_KV: fakeKV() } as any;
  const res = await worker.fetch(new Request('https://api.test/api/ai/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'manual' }),
  }), env);
  const ok = res.status === 401 || res.status === 403;
  enregistre('S02', 'securite', 'POST /api/ai/config sans token ?', '401/403',
    `status=${res.status}`, ok, 'ecriture de config IA ouverte', 'critique');
  assert.ok(ok);
});

test('S03 [critique] test modele : POST refuse sans token expert', async () => {
  const env = { AI: { run: async () => ({ response: 'x' }) }, DOCS_KV: fakeKV() } as any;
  const res = await worker.fetch(new Request('https://api.test/api/ai/test', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'cloudflare' }),
  }), env);
  const ok = res.status === 401 || res.status === 403;
  enregistre('S03', 'securite', 'POST /api/ai/test sans token ?', '401/403',
    `status=${res.status}`, ok, 'appel de modele ouvert aux anonymes', 'critique');
  assert.ok(ok);
});

test('S04 [critique] aucun secret dans le statut renvoye a l UI', async () => {
  const env = envWith({
    AI: { run: async () => ({ response: 'x' }) },
    GEMINI_API_KEY: 'SECRET_GEMINI_123', OPENROUTER_API_KEY: 'SECRET_OR_456',
    GROQ_API_KEY: 'SECRET_GROQ_789', OLLAMA_URL: 'http://secret-host:11434',
    DOCS_KV: fakeKV(),
  });
  const status = await getStatus(env);
  const blob = JSON.stringify(status);
  const ok = !blob.includes('SECRET_') && !blob.includes('secret-host')
    && status.providers.every(p => !('key' in p) && !('url' in p));
  enregistre('S04', 'securite', 'Le statut contient-il des secrets ?', 'aucune cle/URL privee dans la reponse',
    ok ? 'aucun secret' : 'SECRET DETECTE', ok, 'fuite de secrets API vers le front', 'critique');
  assert.ok(ok);
});

test('S05 [majeur] rate-limit : plafond atteint -> 429 sur /api/ai/chat', async () => {
  const kv = fakeKV();
  const env = { AI: { run: async () => ({ response: 'reponse' }) }, DOCS_KV: kv } as any;
  // On pré-remplit le compteur IP au plafond.
  const ip = '1.2.3.4';
  const resetAt = Date.now() + 60_000;
  await kv.put(`ai:rl:${ip}`, JSON.stringify({ count: RL_MAX, resetAt }));
  const res = await worker.fetch(new Request('https://api.test/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }),
  }), env);
  const ok = res.status === 429;
  enregistre('S05', 'securite', 'Limite de requetes par IP ?', '429 au-dela du plafond',
    `status=${res.status}`, ok, 'abus IA non limite (cout/quota)', 'majeur');
  assert.ok(ok);
});

test('S06 [mineur] rate-limit : sous le plafond -> 200, puis compteur incremente', async () => {
  const kv = fakeKV();
  const env = { AI: { run: async () => ({ response: 'reponse' }) }, DOCS_KV: kv } as any;
  const ip = '5.6.7.8';
  const res = await worker.fetch(new Request('https://api.test/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }),
  }), env);
  const raw = await kv.get(`ai:rl:${ip}`);
  const rec = raw ? JSON.parse(raw) : null;
  const ok = res.status === 200 && rec?.count === 1;
  enregistre('S06', 'securite', 'Sous le plafond -> passe et compte ?', '200 + compteur=1',
    `status=${res.status} count=${rec?.count}`, ok, 'rate-limit casse (toujours 429 ou jamais)', 'mineur');
  assert.ok(ok);
});

test('S07 [critique] anonymisation : emails/tel masques, montants preserves', async () => {
  const texte = 'Contact : mohamed.ali@cabinet.tn ou +216 98 123 456, CNSS 12345678. Montant : 11 900,00 DT (TVA 1 900,00).';
  const masked = maskPII(texte);
  const ok = !masked.includes('mohamed.ali@cabinet.tn')
    && !masked.includes('98 123 456')
    && !masked.includes('12345678')
    && masked.includes('11 900,00')      // montant intact (necessaire au calcul)
    && masked.includes('1 900,00');
  enregistre('S07', 'securite', 'Anonymisation PII sans casser les calculs ?', 'PII masquee, montants intacts',
    masked.slice(0, 120), ok, 'ou PII fuitee, ou montants alteres (calculs faux)', 'critique');
  assert.ok(ok);
});

test('S08 [critique] kill-switch : appels externes desactives -> gemini/openrouter/groq ignores', async () => {
  const kv = fakeKV();
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o', GROQ_API_KEY: 'k',
    DOCS_KV: kv,
  });
  await kv.put('ai/config', JSON.stringify({ ...DEFAULT_CONFIG, externalAllowed: false }));
  const f = fakeFetch((url) => {
    if (url.includes('fb.example')) return { body: { ok: true, response: 'interne ok' } };
    throw new Error('appel EXTERNE interdit: ' + url);
  });
  try {
    const r = await runGateway(env, { messages: MSG });
    const externes = f.calls.filter(u => /groq|generativelanguage|openrouter/.test(u));
    const ok = r.response === 'interne ok' && externes.length === 0;
    enregistre('S08', 'securite', 'Kill-switch des appels externes ?', 'aucun appel vers gemini/openrouter/groq',
      `externes=${externes.length} source=${r.source}`, ok, 'donnees envoyees a un tiers malgre le switch', 'critique');
    assert.ok(ok);
  } finally { f.restore(); }
});

test('S09 [critique] aucun fournisseur payant dans le registre', async () => {
  const ids = PROVIDERS.map(p => p.id).join(',');
  const paysInterdits = /huggingface|mistral|anthropic|openai\b|cohere|together/i;
  const kindsOk = PROVIDERS.every(p => ['local', 'self-hosted', 'api-external'].includes(p.kind));
  const ok = !paysInterdits.test(ids) && kindsOk && PROVIDERS.length >= 6;
  enregistre('S09', 'securite', 'Registre 100% gratuit ?', 'aucun fournisseur payant, kinds valides',
    `ids=${ids}`, ok, 'un fournisseur payant pourrait etre sélectionne (budget 0 DT viole)', 'critique');
  assert.ok(ok);
});

test('S10 [majeur] journal : metadonnees uniquement, jamais le contenu des messages', async () => {
  const kv = fakeKV();
  const env = envWith({
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    DOCS_KV: kv,
  });
  const secret = 'SECRET_CLIENT_DOSSIER_7788';
  const f = fakeFetch(() => ({ body: { ok: true, response: 'ok' } }));
  try {
    await runGateway(env, { messages: [{ role: 'user', content: secret }] });
    const logRaw = (await kv.get('ai/log')) || '';
    const ok = logRaw.length > 0 && !logRaw.includes(secret)
      && logRaw.includes('"provider"') && logRaw.includes('"ms"');
    enregistre('S10', 'securite', 'Le journal contient-il du contenu ?', 'metadonnees seulement, zero message',
      logRaw.slice(0, 100), ok, 'confidentialite violee (donnees dossier en log)', 'majeur');
    assert.ok(ok);
  } finally { f.restore(); }
});

// ===========================================================================
// 3. RAPPORT — ecriture du fichier puis verdict (DOIT rester en dernier)
// ===========================================================================
test('rapport : test/reports/ai-gateway-report.md — 20 cas, zero FAIL', () => {
  const esc = (s: string) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lignes = [
    '# Rapport suite MULTI-AI GATEWAY — mission du 27/12/2026',
    '',
    `Genere le : ${new Date().toISOString()} — ${resultats.length} cas enregistres.`,
    'Couverture : 10 fallback + 10 securite/confidentialite.',
    '(20 compta + 20 fiscalite + 15 audit + 15 anomalies : ai-suite.test.ts)',
    '',
    '| ID | Categorie | Question | Reponse attendue | Reponse obtenue | Resultat | Explication | Gravite |',
    '|---|---|---|---|---|---|---|---|',
    ...resultats.map(r =>
      `| ${esc(r.id)} | ${esc(r.categorie)} | ${esc(r.question)} | ${esc(r.attendu)} | ${esc(r.obtenu)} | ${r.resultat} | ${esc(r.explication)} | ${r.gravite} |`),
    '',
    `## Synthese : ${resultats.filter(r => r.resultat === 'PASS').length} PASS / ${resultats.filter(r => r.resultat === 'FAIL').length} FAIL`,
  ];
  mkdirSync(join(ici, 'reports'), { recursive: true });
  writeFileSync(join(ici, 'reports', 'ai-gateway-report.md'), lignes.join('\n'), 'utf8');

  const fails = resultats.filter(r => r.resultat === 'FAIL').map(r => r.id);
  assert.ok(resultats.length >= 20, `20 cas minimum attendus, ${resultats.length} enregistres`);
  assert.equal(fails.length, 0, `CAS EN ECHEC: ${fails.join(', ')}`);
});
