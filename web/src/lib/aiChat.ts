// Client de l'assistant comptable (POST /api/ai/chat).
//
// Le system prompt est cote serveur : on n'envoie que les messages
// role=user/assistant. L'historique est borne (20 messages / 6 000 car.)
// cote serveur aussi — inutile de le dupliquer ici.
//
// "source" indique l'etape de la chaine qui a repondu (cloudflare,
// fallback-workers, gemini, openrouter) — sert au diagnostic quand
// une reponse arrive lente ou rate-limitee.

const BASE = import.meta.env.VITE_API_URL || 'https://eurex-api.ezzinesalim21.workers.dev/api';

export interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatResult {
  response: string;
  source: string;
}

let lastChatError = '';

export function getLastChatError(): string {
  return lastChatError;
}

export async function sendChat(messages: ChatMsg[]): Promise<ChatResult | null> {
  try {
    const res = await fetch(`${BASE}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
    });
    const data = await res.json();
    if (!data.ok || typeof data.response !== 'string') {
      lastChatError = typeof data.error === 'string' ? data.error : 'Réponse IA indisponible';
      return null;
    }
    lastChatError = '';
    return { response: data.response, source: String(data.source || '') };
  } catch (e: any) {
    lastChatError = e?.message || 'Connexion impossible';
    return null;
  }
}
