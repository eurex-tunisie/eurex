// Contrôle d'inactivité (productivité) : pendant qu UN chrono tourne, si
// l'utilisateur ne bouge plus la sourie ni le clavier au-delà du seuil, les
// secondes inactives sont envoyées à l'API (POST /org/timer/idle) et
// décrémentent la productivité de « Mes heures » :
//     productivité = (réalisé - inactif) / norme
//
// Règle de calcul — l'inactivité commence au plus tard à :
//     max(fenêtre non signalée, dernière activité + seuil, début du chrono)
// La fenêtre non signalée évite de compter deux fois le même intervalle.

// Seuil de grace : moins de 2 min sans bouger = pause normale, pas d'inactivité.
export const IDLE_THRESHOLD_MS = 120_000;

// Cadence d'envoi du tracker (tick toutes les minutes).
export const IDLE_TICK_MS = 60_000;

// Secondes inactives dans [windowStart, now] (tous en ms, Date.now()).
//   - windowStart    : début de la fenêtre encore non signalée à l'API ;
//   - lastActivity   : dernier événement souris/clavier/écran ;
//   - startedAt      : début du chrono actif (l'inactivité d'avant ne compte pas) ;
//   - thresholdMs    : durée de grâce avant de commencer à décompter.
export function idleSecondsIn(
  windowStart: number,
  lastActivity: number,
  now: number,
  startedAt: number | null = null,
  thresholdMs: number = IDLE_THRESHOLD_MS,
): number {
  const idleStart = Math.max(windowStart, lastActivity + thresholdMs, startedAt ?? 0);
  return Math.max(0, Math.floor((now - idleStart) / 1000));
}
