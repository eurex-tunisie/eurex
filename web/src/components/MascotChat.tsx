import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Send, X } from 'lucide-react';
import { api } from '../lib/api';
import Mascot3D from './Mascot3D';
import wavingPoster from '../assets/mascot/waving-poster.png';

/**
 * Euri — mascotte EUREX interactive, widget flottant sur toutes les pages.
 * - Avatar 3D (GLB) : clip 'idle' en continu, 'wave' quand le chat est ouvert
 * - Deplaçable : glisser l'avatar ou tu veux (position memorisee), clic = chat
 * - prefers-reduced-motion : image fixe, aucune animation
 * - Panneau de chat qui suit l'avatar (toujours dans le viewport)
 */
type Msg = { role: 'user' | 'assistant'; content: string; model?: string };

const GREETING: Msg = {
  role: 'assistant',
  content: "Salut ! Je suis Euri, la mascotte d'EUREX. Comment puis-je t'aider ?",
};

const AVATAR = 132; // taille de l'avatar (px)
const MARGIN = 16; // marge par rapport aux bords
const POS_KEY = 'euri_pos';

type Pos = { x: number; y: number };

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

function loadPos(): Pos | null {
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Pos;
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
  } catch {
    /* position illisible : on repart du defaut */
  }
  return null;
}

export default function MascotChat() {
  const [open, setOpen] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([GREETING]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [tilt, setTilt] = useState({ x: 0, y: 0 });
  const [pos, setPos] = useState<Pos | null>(loadPos);
  const [vp, setVp] = useState(() => ({
    w: typeof window === 'undefined' ? 1280 : window.innerWidth,
    h: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mq.matches);
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Taille du viewport (position par defaut + debordement du panneau)
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Escape ferme le panneau
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // Defilement auto vers le bas a chaque nouveau message
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, busy, open]);

  // Focus sur le champ de saisie a l'ouverture
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    const next: Msg[] = [...msgs, { role: 'user', content: text }];
    setMsgs(next);
    setInput('');
    setBusy(true);
    try {
      const history = next.slice(0, -1).slice(-10);
      const { reply, model } = await api.mascotChat(text, history);
      // "model" additif : affiche sous la reponse (mission Multi-AI).
      setMsgs((m) => [...m, { role: 'assistant', content: reply, model }]);
    } catch {
      setMsgs((m) => [
        ...m,
        { role: 'assistant', content: 'Je ne peux pas joindre le serveur pour le moment. Reessayes dans un instant.' },
      ]);
    } finally {
      setBusy(false);
    }
  };

  // Ancre de l'avatar (position memorisee ou coin bas-droit)
  const anchor = pos ?? { x: vp.w - MARGIN - AVATAR, y: vp.h - MARGIN - AVATAR };

  // Le panneau s'ouvre au-dessus de l'avatar, ou en dessous si pas de place ;
  // il reste toujours dans le viewport.
  const panel = useMemo(() => {
    const w = Math.min(360, vp.w - 32);
    const h = Math.min(480, vp.h - 140);
    const left = clamp(anchor.x + AVATAR - w, 8, Math.max(8, vp.w - w - 8));
    let top = anchor.y - h - 12;
    if (top < 8) top = anchor.y + AVATAR + 12; // pas de place au-dessus
    top = clamp(top, 8, Math.max(8, vp.h - h - 8));
    return { w, h, left, top };
  }, [anchor.x, anchor.y, vp.w, vp.h]);

  // --- Glisser-deplacer de l'avatar ---
  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || reduced) return;
    const r = e.currentTarget.getBoundingClientRect();
    dragRef.current = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: r.left,
      oy: r.top,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 5) return; // seuil : distinguer clic / glisse
    d.moved = true;
    setTilt({ x: 0, y: 0 });
    setPos({
      x: clamp(d.ox + dx, MARGIN, Math.max(MARGIN, vp.w - MARGIN - AVATAR)),
      y: clamp(d.oy + dy, MARGIN, Math.max(MARGIN, vp.h - MARGIN - AVATAR)),
    });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || d.id !== e.pointerId) return;
    if (d.moved) {
      suppressClickRef.current = true; // le clic suivant est un glissement
      setPos((p) => {
        try {
          if (p) localStorage.setItem(POS_KEY, JSON.stringify(p));
        } catch {
          /* stockage indisponible : la position reste pour la session */
        }
        return p;
      });
    }
  };

  const onAvatarClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setOpen((o) => !o);
  };

  return (
    <>
      {/* Panneau de chat : suit l'avatar, toujours dans le viewport */}
      {open && (
        <div
          role="dialog"
          aria-label="Chat avec Euri, la mascotte EUREX"
          className="fixed z-40 card flex flex-col overflow-hidden"
          style={{ left: panel.left, top: panel.top, width: panel.w, height: panel.h, boxShadow: 'var(--shadow-modal)' }}
        >
          {/* En-tete */}
          <header
            className="flex items-center gap-2.5 px-3 py-2.5 border-b shrink-0"
            style={{ borderColor: 'var(--separator)' }}
          >
            <span
              className="w-9 h-9 rounded-full overflow-hidden shrink-0 block"
              style={{ border: '2px solid var(--accent)' }}
            >
              <img src={wavingPoster} alt="" className="w-full h-full object-cover" draggable={false} />
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold leading-tight">Euri</p>
              <p className="text-[11px] leading-tight flex items-center gap-1" style={{ color: 'var(--label-3)' }}>
                <span className="w-1.5 h-1.5 rounded-full inline-block" style={{ background: 'var(--green)' }} />
                Mascotte EUREX · En ligne
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Fermer le chat"
              className="icon-btn"
            >
              <X size={16} />
            </button>
          </header>

          {/* Messages */}
          <div
            ref={listRef}
            className="flex-1 overflow-y-auto px-3 py-3 space-y-2"
            aria-live="polite"
          >
            {msgs.map((m, i) => (
              <div key={i} className={m.role === 'user' ? 'max-w-[85%] ml-auto' : 'max-w-[85%]'}>
                <div
                  className={`px-3 py-2 rounded-2xl text-sm leading-snug whitespace-pre-wrap break-words ${
                    m.role === 'user' ? 'ml-auto' : ''
                  }`}
                  style={
                    m.role === 'user'
                      ? { background: 'var(--accent)', color: '#fff' }
                      : { background: 'var(--accent-soft)', color: 'var(--label)' }
                  }
                >
                  {m.content}
                </div>
                {/* Badge modele utilise (Multi-AI) : discret, sous la reponse */}
                {m.role === 'assistant' && m.model && (
                  <div className="text-[9px] text-right text-gray-400 mt-0.5 pr-1 select-none" title="Modèle ayant généré cette réponse">
                    {m.model}
                  </div>
                )}
              </div>
            ))}
            {busy && (
              <div
                className="max-w-[85%] px-3 py-2 rounded-2xl text-sm"
                style={{ background: 'var(--accent-soft)', color: 'var(--label-3)' }}
              >
                …
              </div>
            )}
          </div>

          {/* Saisie */}
          <form
            onSubmit={send}
            className="flex items-center gap-2 px-3 py-2.5 border-t shrink-0"
            style={{ borderColor: 'var(--separator)' }}
          >
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Écris ton message…"
              maxLength={2000}
              aria-label="Message pour la mascotte"
              className="flex-1 min-w-0 px-3 py-2 rounded-full text-sm border outline-none"
              style={{
                borderColor: 'var(--separator)',
                background: 'var(--bg)',
                color: 'var(--label)',
              }}
            />
            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Envoyer le message"
              className="icon-btn disabled:opacity-40"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              <Send size={15} />
            </button>
          </form>
        </div>
      )}

      {/* Avatar 3D : glisser = deplacer, clic = ouvrir/fermer le chat */}
      <button
        type="button"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onClick={onAvatarClick}
        onMouseMove={(e) => {
          // Effet 3D : legere inclinaison vers le curseur (pas pendant un glisse)
          if (reduced || dragRef.current) return;
          const r = e.currentTarget.getBoundingClientRect();
          const px = (e.clientX - r.left) / r.width - 0.5;
          const py = (e.clientY - r.top) / r.height - 0.5;
          setTilt({ x: -py * 14, y: px * 14 });
        }}
        onMouseLeave={() => setTilt({ x: 0, y: 0 })}
        aria-expanded={open}
        aria-label={open ? 'Fermer le chat avec Euri' : 'Parler avec Euri, la mascotte EUREX'}
        title="Parler avec Euri (glisse pour deplacer)"
        className="fixed z-40 cursor-grab active:cursor-grabbing p-0 border-0 block
                   focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        style={{
          left: anchor.x,
          top: anchor.y,
          width: AVATAR,
          height: AVATAR,
          background: 'transparent',
          touchAction: 'none', // le doigt glisse l'avatar au lieu de scroller
          transform: `perspective(420px) rotateX(${tilt.x}deg) rotateY(${tilt.y}deg)`,
          transition: 'transform 0.15s ease-out',
        }}
      >
        <Mascot3D clip={busy ? 'thinking' : open ? 'wave' : 'idle'} reduced={reduced} />
        <span
          className="absolute bottom-1 right-1 w-3 h-3 rounded-full"
          style={{ background: 'var(--green)', boxShadow: '0 0 0 2px var(--bg)' }}
          aria-hidden="true"
        />
      </button>
    </>
  );
}
