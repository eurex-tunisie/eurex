// ============================================================
// CHAINE D'APPEL IA MULTI-FOURNISSEURS (tous gratuits)
// ============================================================
//
// Ordre d'appel — chaque etape ne se declenche que si la precedente echoue :
//   1. Cloudflare Workers AI  — binding AI du Worker (10 000 neurons/jour)
//   2. Workers de secours     — AI_FALLBACK_URLS (2e compte Cloudflare)
//   3. Google Gemini          — GEMINI_API_KEY   (free tier, ~300 req/jour)
//   4. OpenRouter             — OPENROUTER_API_KEY (modeles :free, 50 req/jour)
//
// Hugging Face est absent A DESSEIN : son Inference Providers est
// pay-as-you-go depuis 2025 (free = 0 credit), ce n'est donc pas un
// repli gratuit — voir huggingface.co/docs/api-inference/en/pricing.
//
// Le format des messages est OpenAI (role/content) : les 4 fournisseurs
// l'acceptent tel quel, y compris les images en image_url.

export interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface AIMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface AIRunOptions {
  messages: AIMessage[];
  maxTokens?: number;
  temperature?: number;
}

export type AISource = 'cloudflare' | 'fallback-workers' | 'gemini' | 'openrouter';

export interface AIRunResult {
  response: string;
  source: AISource;
}

// Sous-ensemble de Env requis par la chaine (evite un import circulaire
// avec index.ts, qui lui-meme importe ce module).
export interface AIEnv {
  AI?: { run: (model: string, opts: any) => Promise<any> };
  AI_FALLBACK_URLS?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
}

// Exports : le gateway Multi-AI (src/aiGateway.ts) reutilise ces modeles
// pour afficher "quel modele a repondu" sans les dupliquer.
export const CF_TEXT_MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
export const CF_VISION_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.2-11b-vision-instruct',
];

// Free tier Google : les modeles Flash-Lite. Surchargeables par variable
// d'environnement GEMINI_MODEL si Google change la catalogue.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';

// Modeles OpenRouter suffixes :free (prix prompt/completion = 0).
// Essayes dans l'ordre : le premier disponible sert, les autres si rate-limit.
export const DEFAULT_OPENROUTER_MODELS = [
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'z-ai/glm-5.3:free',
];

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

function errText(e: unknown): string {
  return String((e as any)?.message || e || 'erreur inconnue');
}

/** Vrai si la conversation contient au moins une image. */
export function hasImage(messages: AIMessage[]): boolean {
  return messages.some(m =>
    Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')
  );
}

// ------------------------------------------------------------
// 1. Cloudflare Workers AI (binding du Worker)
// ------------------------------------------------------------
export async function runCloudflare(env: AIEnv, opts: AIRunOptions): Promise<string> {
  const vision = hasImage(opts.messages);
  const models = vision ? CF_VISION_MODELS : [CF_TEXT_MODEL];
  let lastErr: unknown = new Error('aucun modele Cloudflare disponible');

  for (const model of models) {
    try {
      // Accord de licence une seule fois pour les modeles Meta (vision).
      if (vision) { try { await env.AI!.run(model, { prompt: 'agree' }); } catch { /* deja accepte */ } }
      const r = await env.AI!.run(model, {
        messages: opts.messages,
        max_tokens: opts.maxTokens ?? 2000,
        temperature: opts.temperature ?? 0.1,
      });
      const out = r?.response ?? r?.result?.response;
      if (typeof out === 'string' && out.trim()) return out;
      if (out !== undefined && out !== null) return JSON.stringify(out);
      lastErr = new Error('reponse Cloudflare vide');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------
// 2. Workers de secours (2e compte Cloudflare = 2e quota)
// ------------------------------------------------------------
// AI_FALLBACK_URLS pointe historiquement vers /api/achats/ai du worker
// de secours. La chaine generique appelle /api/ai/chat sur le meme worker :
// on remplace le suffixe pour ne pas casser la configuration existante.
export function toChatFallbackUrl(url: string): string {
  return url.replace(/\/api\/achats\/ai\/?$/, '/api/ai/chat');
}

export async function runFallbackWorkers(env: AIEnv, opts: AIRunOptions): Promise<string> {
  const urls = (env.AI_FALLBACK_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (urls.length === 0) throw new Error('AI_FALLBACK_URLS absent');

  let lastErr: unknown = new Error('aucun worker de secours repond');
  for (const raw of urls) {
    try {
      const res = await fetch(toChatFallbackUrl(raw), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: opts.messages,
          max_tokens: opts.maxTokens ?? 2000,
          temperature: opts.temperature ?? 0.1,
        }),
      });
      if (!res.ok) { lastErr = new Error(`worker ${res.status}`); continue; }
      const data = await res.json() as any;
      const out = data?.response;
      if (typeof out === 'string' && out.trim()) return out;
      lastErr = new Error('reponse worker vide');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------
// 3. Google Gemini (free tier) — compatible OpenAI
// ------------------------------------------------------------
export async function runGemini(env: AIEnv, opts: AIRunOptions): Promise<string> {
  const key = env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY absent');

  const res = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      messages: opts.messages,
      max_tokens: opts.maxTokens ?? 2000,
      temperature: opts.temperature ?? 0.1,
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`Gemini ${res.status}: ${body}`);
  }
  const data = await res.json() as any;
  const out = data?.choices?.[0]?.message?.content;
  if (typeof out === 'string' && out.trim()) return out;
  throw new Error('Gemini: reponse vide');
}

// ------------------------------------------------------------
// 4. OpenRouter (modeles :free)
// ------------------------------------------------------------
export async function runOpenRouter(env: AIEnv, opts: AIRunOptions): Promise<string> {
  const key = env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY absent');

  const models = env.OPENROUTER_MODEL
    ? [env.OPENROUTER_MODEL]
    : DEFAULT_OPENROUTER_MODELS;

  let lastErr: unknown = new Error('aucun modele OpenRouter disponible');
  for (const model of models) {
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          // Anonyme : on n'expose ni le site ni l'app sur les classements.
          'X-OpenRouter-App-Visibility': 'hidden',
        },
        body: JSON.stringify({
          model,
          messages: opts.messages,
          max_tokens: opts.maxTokens ?? 2000,
          temperature: opts.temperature ?? 0.1,
        }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        lastErr = new Error(`OpenRouter ${model} ${res.status}: ${body}`);
        continue;
      }
      const data = await res.json() as any;
      const out = data?.choices?.[0]?.message?.content;
      if (typeof out === 'string' && out.trim()) return out;
      lastErr = new Error(`OpenRouter ${model}: reponse vide`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------
// Point d'entree : la chaine complete
// ------------------------------------------------------------
export async function runAI(env: AIEnv, opts: AIRunOptions): Promise<AIRunResult> {
  const errors: string[] = [];

  if (env.AI) {
    try {
      return { response: await runCloudflare(env, opts), source: 'cloudflare' };
    } catch (e) { errors.push(`cloudflare: ${errText(e)}`); }
  } else {
    errors.push('cloudflare: binding AI absent');
  }

  try {
    return { response: await runFallbackWorkers(env, opts), source: 'fallback-workers' };
  } catch (e) { errors.push(`workers: ${errText(e)}`); }

  try {
    return { response: await runGemini(env, opts), source: 'gemini' };
  } catch (e) { errors.push(`gemini: ${errText(e)}`); }

  try {
    return { response: await runOpenRouter(env, opts), source: 'openrouter' };
  } catch (e) { errors.push(`openrouter: ${errText(e)}`); }

  throw new Error(`IA indisponible — ${errors.join(' | ')}`);
}
