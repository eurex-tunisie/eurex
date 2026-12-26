// La chaine de repli IA (src/ai.ts) doit BASCULER et seulement si l'etape
// precedente echoue : Cloudflare -> workers de secours -> Gemini -> OpenRouter.
//
// Le point delicate est l'ordre : si Cloudflare repond, AUCUN autre
// fournisseur ne doit etre appele ( sinon on brule le quota gratuit des
// autres pour rien, et on expose les cles a chaque requete ).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAI, toChatFallbackUrl, hasImage, type AIMessage } from '../src/ai.ts';

const MSG: AIMessage[] = [{ role: 'user', content: 'bonjour' }];

// Enregistre les appels reseau et repond selon une script donnee.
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

// Cloudflare repond toujours bien : aucun autre fournisseur sollicite.
test('chain : Cloudflare ok -> ni workers, ni Gemini, ni OpenRouter', async () => {
  const env: any = {
    AI: { run: async () => ({ response: 'reponse CF' }) },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    GEMINI_API_KEY: 'g',
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch(() => { throw new Error('ne doit pas etre appele'); });
  try {
    const r = await runAI(env, { messages: MSG });
    assert.equal(r.response, 'reponse CF');
    assert.equal(r.source, 'cloudflare');
    assert.equal(f.calls.length, 0, 'aucun appel reseau si Cloudflare repond');
  } finally { f.restore(); }
});

// Quota Cloudflare epuise -> on BASCULE sur le worker de secours.
test('chain : quota CF epuise -> worker de secours', async () => {
  const env: any = {
    AI: { run: async () => { throw new Error('4006 daily free allocation exhausted'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    GEMINI_API_KEY: 'g',
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch(() => ({ body: { ok: true, response: 'reponse FB' } }));
  try {
    const r = await runAI(env, { messages: MSG });
    assert.equal(r.response, 'reponse FB');
    assert.equal(r.source, 'fallback-workers');
    assert.equal(f.calls.length, 1);
  } finally { f.restore(); }
});

// Workers KO ET pas de cle Gemini -> OpenRouter sert (Gemini saute, pas de cle).
test('chain : ni CF ni workers, Gemini absent -> OpenRouter', async () => {
  const env: any = {
    AI: { run: async () => { throw new Error('quota'); } },
    AI_FALLBACK_URLS: '',
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch((url) => {
    if (url.includes('openrouter')) return { body: { choices: [{ message: { content: 'reponse OR' } }] } };
    throw new Error('pas d autre appel attendu');
  });
  try {
    const r = await runAI(env, { messages: MSG });
    assert.equal(r.response, 'reponse OR');
    assert.equal(r.source, 'openrouter');
  } finally { f.restore(); }
});

// Cle Gemini presente mais 429 (rate limit free tier) -> on passe a OpenRouter.
test('chain : Gemini 429 -> OpenRouter (le rate limit ne tue pas la chaine)', async () => {
  const env: any = {
    AI: { run: async () => { throw new Error('quota'); } },
    GEMINI_API_KEY: 'g',
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch((url) => {
    if (url.includes('generativelanguage')) return { status: 429, body: { error: 'RESOURCE_EXHAUSTED' } };
    if (url.includes('openrouter')) return { body: { choices: [{ message: { content: 'OR ici' } }] } };
    throw new Error('url inattendue: ' + url);
  });
  try {
    const r = await runAI(env, { messages: MSG });
    assert.equal(r.response, 'OR ici');
    assert.equal(r.source, 'openrouter');
  } finally { f.restore(); }
});

// Tout KO : l'erreur doit REPORTER chaque cause, sinon le diagnostic est
// impossible (on ne sait pas laquelle des 4 etapes a echoue).
test('chain : tout echoue -> erreur listant chaque etape', async () => {
  const env: any = {
    AI: { run: async () => { throw new Error('CF KO'); } },
    AI_FALLBACK_URLS: 'https://fb.example.workers.dev/api/achats/ai',
    GEMINI_API_KEY: 'g',
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch(() => { throw new Error('reseau KO'); });
  try {
    await assert.rejects(() => runAI(env, { messages: MSG }), (e: Error) => {
      assert.match(e.message, /cloudflare:.*CF KO/);
      assert.match(e.message, /gemini:/);
      assert.match(e.message, /openrouter:/);
      return true;
    });
  } finally { f.restore(); }
});

// La cle Gemini ne doit JAMAIS partir si elle n'est pas definie : sinon la
// chaine tenterait un appel non autorise a chaque requete.
test('chain : sans cle Gemini, aucun appel vers Google', async () => {
  const env: any = {
    AI: { run: async () => { throw new Error('quota'); } },
    GEMINI_API_KEY: undefined,
    OPENROUTER_API_KEY: 'o',
  };
  const f = fakeFetch((url) => {
    assert.ok(!url.includes('generativelanguage'), 'Google ne doit pas etre appele sans cle');
    return { body: { choices: [{ message: { content: 'ok' } }] } };
  });
  try {
    await runAI(env, { messages: MSG });
  } finally { f.restore(); }
});

// L'URL du worker de secours est historiquement .../api/achats/ai ; la chaine
// generique appelle /api/ai/chat sur le meme worker. Sans cette substitution,
// le worker de secours recevrait {messages} sur un endpoint qui attend
// {prompt} et repondrait 400 — le repli serait silencieusement inutilisable.
test('toChatFallbackUrl : reecrit /api/achats/ai en /api/ai/chat', () => {
  assert.equal(
    toChatFallbackUrl('https://fb.example.workers.dev/api/achats/ai'),
    'https://fb.example.workers.dev/api/ai/chat'
  );
  assert.equal(
    toChatFallbackUrl('https://fb.example.workers.dev/api/achats/ai/'),
    'https://fb.example.workers.dev/api/ai/chat'
  );
});

test('toChatFallbackUrl : une URL deja en /api/ai/chat est intacte', () => {
  assert.equal(
    toChatFallbackUrl('https://fb.example.workers.dev/api/ai/chat'),
    'https://fb.example.workers.dev/api/ai/chat'
  );
});

// Une conversation SANS image ne doit pas declencher les modeles vision
// (plus lents, quota different) ; AVEC image, si.
test('hasImage detecte image_url', () => {
  assert.equal(hasImage(MSG), false);
  assert.equal(hasImage([{
    role: 'user',
    content: [
      { type: 'text', text: 'lis ca' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ],
  }]), true);
});
