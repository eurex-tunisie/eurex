// URL de l'API CONTROLE FISCAL
// - surchargee par VITE_CF_API_URL (meme mecanisme que VITE_API_URL cote EUREX)
// - sinon : le Worker Cloudflare, en dev local comme en production
//
// NB : l'ancien pointeur local (127.0.0.1:8787) ciblait l'API EUREX, pas celle
// de CONTROLE FISCAL : /api/auth/login, /api/travaux, /api/annees, ... y
// repondaient 404 et les pages se remplissaient de vide.
const FALLBACK = 'https://controle-fiscal-api.salim-ezzine.workers.dev';

const fromEnv = import.meta.env.VITE_CF_API_URL as string | undefined;

export const API_URL = (fromEnv || FALLBACK).replace(/\/+$/, '');

import { getSession } from './auth';

// fetch authentifié : ajoute le Bearer token sur toutes les routes /api/
export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const session = getSession();
  const headers = new Headers(options.headers);
  if (session?.token) headers.set('Authorization', `Bearer ${session.token}`);
  return fetch(url, { ...options, headers });
}
