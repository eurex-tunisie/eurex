import { useEffect, useRef, useState } from 'react';
import { MessageCircle, X, Send, Sparkles, Loader2 } from 'lucide-react';
import { sendChat, getLastChatError, type ChatMsg } from '../lib/aiChat';

// Suggestions d'ouverture (comptabilite tunisienne) — evite l'ecran vide.
const SUGGESTIONS = [
  'Comment passer la TVA 19% d\'une facture d\'achat ?',
  'Qu\'est-ce que le FODEC et où le comptabiliser ?',
  'Rédiger l\'écriture d\'une facture de loyer avec timbre',
];

// L'historique envoye au serveur est deja borne la-bas (20 messages /
// 6 000 car.) ; on garde en memoire un peu plus pour l'affichage.
const MAX_DISPLAYED = 60;

export default function AIChat() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll a chaque nouveau message.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, loading, open]);

  async function ask(text: string) {
    const content = text.trim();
    if (!content || loading) return;
    setError('');
    const next: ChatMsg[] = [...messages, { role: 'user', content }];
    setMessages(next);
    setInput('');
    setLoading(true);
    try {
      const r = await sendChat(next.slice(-20));
      if (r) {
        setMessages(m => [...m, { role: 'assistant', content: r.response }]);
      } else {
        setError(getLastChatError() || 'L\'assistant n\'a pas répondu.');
      }
    } finally {
      setLoading(false);
    }
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        title="Assistant comptable IA"
        className="fixed bottom-5 right-5 z-50 w-14 h-14 rounded-full bg-blue-600 hover:bg-blue-700 text-white shadow-lg flex items-center justify-center transition-all hover:scale-105"
      >
        <MessageCircle size={24} />
      </button>
    );
  }

  return (
    <div className="fixed bottom-5 right-5 z-50 w-[22rem] sm:w-96 max-h-[80vh] flex flex-col bg-white rounded-2xl shadow-2xl border border-gray-200 overflow-hidden">
      {/* En-tete */}
      <div className="bg-blue-600 text-white px-4 py-3 flex items-center gap-2 shrink-0">
        <Sparkles size={16} />
        <div className="flex-1">
          <p className="text-sm font-semibold">Assistant comptable</p>
          <p className="text-[10px] text-blue-200">EUREX — aide PCG, TVA, écritures</p>
        </div>
        <button onClick={() => setOpen(false)} className="p-1 hover:bg-blue-700 rounded-lg transition-colors" title="Fermer">
          <X size={16} />
        </button>
      </div>

      {/* Messages */}
      <div ref={listRef} className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5 bg-gray-50 min-h-[12rem]">
        {messages.length === 0 && (
          <div className="space-y-2">
            <p className="text-xs text-gray-500 text-center mt-2">
              Posez votre question en comptabilité tunisienne (PCG) :
            </p>
            {SUGGESTIONS.map(s => (
              <button
                key={s}
                onClick={() => ask(s)}
                className="w-full text-left text-xs px-3 py-2 rounded-xl bg-white border border-gray-200 text-gray-700 hover:border-blue-300 hover:bg-blue-50 transition-colors"
              >
                {s}
              </button>
            ))}
          </div>
        )}

        {messages.map((m, i) => (
          <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] px-3 py-2 text-sm whitespace-pre-wrap break-words rounded-2xl ${
                m.role === 'user'
                  ? 'bg-blue-600 text-white rounded-br-md'
                  : 'bg-white border border-gray-200 text-gray-800 rounded-bl-md'
              }`}
            >
              {m.content}
            </div>
          </div>
        ))}

        {loading && (
          <div className="flex justify-start">
            <div className="bg-white border border-gray-200 px-3 py-2 rounded-2xl rounded-bl-md flex items-center gap-2 text-gray-400 text-xs">
              <Loader2 size={13} className="animate-spin" />
              Réflexion...
            </div>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-600 text-xs px-3 py-2 rounded-xl">
            {error}
          </div>
        )}
      </div>

      {/* Saisie */}
      <form
        onSubmit={e => { e.preventDefault(); ask(input); }}
        className="border-t border-gray-200 px-3 py-2.5 flex items-center gap-2 bg-white shrink-0"
      >
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder="Votre question..."
          className="flex-1 text-sm px-3 py-2 rounded-xl border border-gray-200 focus:border-blue-400 focus:outline-none"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="p-2 rounded-xl bg-blue-600 text-white disabled:opacity-40 hover:bg-blue-700 transition-colors"
          title="Envoyer"
        >
          <Send size={16} />
        </button>
      </form>
    </div>
  );
}
