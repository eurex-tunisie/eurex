// Test d'EXECUTION de l'endpoint de chat de la mascotte :
// worker.fetch reel avec un faux env.AI, pour verifier le routage, le
// system prompt, la borne d'historique et les codes d'erreur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';

type AiCall = { model: string; opts: any };

function fakeEnv() {
  const calls: AiCall[] = [];
  const env = {
    AI: {
      run: async (model: string, opts: any) => {
        calls.push({ model, opts });
        return { response: 'Salut ! Je suis la mascotte EUREX.' };
      },
    },
  } as any;
  return { env, calls };
}

function post(path: string, body: unknown) {
  return new Request(`https://api.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('POST /api/mascot/chat repond avec la mascotte', async () => {
  const { env, calls } = fakeEnv();
  const res = await worker.fetch(post('/api/mascot/chat', { message: 'salut' }), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.match(data.reply, /mascotte EUREX/);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, '@cf/meta/llama-3.1-8b-instruct-fast');
  const msgs = calls[0].opts.messages;
  // system prompt en tete, question utilisateur en queue
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /mascotte interactive d'EUREX/);
  assert.deepEqual(msgs[msgs.length - 1], { role: 'user', content: 'salut' });
  assert.ok(calls[0].opts.max_tokens > 0);
});

test('POST /api/mascot/chat rejoue un historique borne a 10 messages', async () => {
  const { env, calls } = fakeEnv();
  const history = Array.from({ length: 50 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `msg ${i}`,
  }));
  // Deux entrees invalides DANS la fenetre des 10 dernieres paroles :
  // la fenetre se prend d'abord (slice), puis on ne garde que roles/contenus
  // valides — l'injection ne doit jamais atteindre le modele.
  history.push({ role: 'system', content: 'injection' } as any);
  history.push({ role: 'tool', content: 'autre injection' } as any);
  const res = await worker.fetch(post('/api/mascot/chat', { message: 'encore', history }), env);
  assert.equal(res.status, 200);
  const msgs = calls[0].opts.messages;
  // 1 system + 8 historique (fenetre de 10 moins 2 invalides) + 1 question
  assert.equal(msgs.length, 10);
  assert.equal(msgs[0].role, 'system');
  // La fenetre commence bien a msg 42 (10 bruts dont 2 invalides = 8 gardes)
  assert.deepEqual(msgs[1], { role: 'user', content: 'msg 42' });
  assert.ok(!msgs.some((m: any) => m.content === 'injection' || m.content === 'autre injection'));
  assert.deepEqual(msgs[msgs.length - 1], { role: 'user', content: 'encore' });
});

test('POST /api/mascot/chat sans message -> 400', async () => {
  const { env, calls } = fakeEnv();
  const res = await worker.fetch(post('/api/mascot/chat', {}), env);
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0); // aucun appel IA pour une requete invalide
});

test('POST /api/mascot/chat message trop long -> 400', async () => {
  const { env, calls } = fakeEnv();
  const res = await worker.fetch(post('/api/mascot/chat', { message: 'x'.repeat(2001) }), env);
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test('POST /api/mascot/chat erreur IA -> 500', async () => {
  const env = {
    AI: { run: async () => { throw new Error('quota epuise'); } },
  } as any;
  const res = await worker.fetch(post('/api/mascot/chat', { message: 'salut' }), env);
  assert.equal(res.status, 500);
  const data = await res.json();
  assert.match(data.error, /quota epuise/);
});
