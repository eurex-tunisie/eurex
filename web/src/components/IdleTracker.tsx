// Contrôle d'inactivité (productivité) : monté dans OrgLayout, il écoute la
// sourie/le clavier pendant que UN chrono tourne et signale à l'API les
// secondes sans activité (au-delà du seuil de grâce). Ces secondes stockées
// sur l'entrée décrémentent la productivité de « Mes heures ».
//
// Règles :
//   - onglet caché  : rien n'est signalé (l'utilisateur peut travailler
//                     ailleurs — le temps passé dans un autre onglet n'est
//                     jamais pénalisé) ;
//   - aucun chrono  : la fenêtre est remise à zéro (rien à décompter) ;
//   - meilleur effort : une panneau réseau ne doit jamais casser la page.
import { useEffect, useRef } from 'react';
import { orgApi } from '../lib/orgApi';
import { idleSecondsIn, IDLE_TICK_MS } from '../lib/idle';

const EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

export default function IdleTracker() {
  const lastActivityRef = useRef(0);
  const windowStartRef = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    const now0 = Date.now();
    lastActivityRef.current = now0;
    windowStartRef.current = now0;

    const onActivity = () => { lastActivityRef.current = Date.now(); };
    for (const ev of EVENTS) window.addEventListener(ev, onActivity, { passive: true, capture: true });

    // Retour d'onglet caché : on repart proprement (le temps caché n'est pas pénalisé)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        lastActivityRef.current = now;
        windowStartRef.current = now;
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    const tick = async () => {
      if (busyRef.current) return;              // jamais deux rapports en parallèle
      if (document.visibilityState !== 'visible') return;
      busyRef.current = true;
      try {
        const r = await orgApi.getMyTimers();
        const timers = r.timers || [];
        const now = Date.now();
        if (timers.length === 0) {
          // Aucun chrono actif : rien à décompter, la fenêtre repart à zéro
          windowStartRef.current = now;
          return;
        }
        // Début du chrono (stocké en UTC sans suffixe par SQLite)
        const raw = String(timers[0]?.started_at || '');
        const parsed = raw ? new Date(raw.endsWith('Z') ? raw : raw + 'Z').getTime() : NaN;
        const startedAt = Number.isFinite(parsed) ? parsed : null;
        const secs = idleSecondsIn(windowStartRef.current, lastActivityRef.current, now, startedAt);
        windowStartRef.current = now;
        if (secs >= 1) await orgApi.reportIdle(secs);   // best-effort
      } catch {
        /* la productivité ne doit jamais faire échouer la page */
      } finally {
        busyRef.current = false;
      }
    };

    const iv = setInterval(tick, IDLE_TICK_MS);
    return () => {
      clearInterval(iv);
      for (const ev of EVENTS) window.removeEventListener(ev, onActivity, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return null;
}
