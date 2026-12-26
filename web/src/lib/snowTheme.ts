// ============================================================================
// Thème Neige EUREX — automatique, sans bouton, toutes les pages.
// ============================================================================
// Règles produit :
//   • Activation automatique à chaque chargement (AccessGate comprise) :
//     aucune UI d'activation/désactivation.
//   • Actif jusqu'au 3 janvier 2027 à 23h59 (heure de Tunisie) ; à partir du
//     4 janvier 2027 00h00 (UTC+1) : animation arrêtée, flocons supprimés,
//     design d'origine restauré.
//   • La fenêtre est recalculée à CHARGEMENT, au RETOUR D'ONGLET
//     (visibilitychange + focus + pageshow, y compris retour de bfcache) et
//     toutes les 30 s — jamais via localStorage : l'horloge du client fait
//     seule foi.
//   • À l'expiration : RAF annulé, écouteurs retirés, <canvas> + <style>
//     retirés (nettoyage complet des ressources).
// Technique : un seul canvas plein écran (pointer-events: none, z-index très
// haut), flocons en 3 profondeurs avec parallaxe, sprites de cristaux
// pré-rendus (glow « cuit » → zéro coût par image), rafales de vent
// sinusoidales, scintillement de la couche lointaine, halo bleu pour rester
// lisibles sur le fond clair EUREX. prefers-reduced-motion → image statique
// (zéro animation). Mobile : densité selon la surface, devicePixelRatio
// plafonné, boucle en pause quand l'onglet est masqué.
// ============================================================================

// Limite : 4 janvier 2027 00:00:00 heure de Tunisie (UTC+1, pas d'heure
// d'été) = 3 janvier 2027 23:00:00 UTC. Actif tant que now < cette limite,
// donc jusqu'au 3 janvier 23:59:59.999 tunisien inclus.
export const SNOW_THEME_EXPIRES_AT = Date.UTC(2027, 0, 3, 23, 0, 0, 0);

/** Vrai tant qu'on est dans la fenêtre calendaire du thème neige. */
export function isSnowThemeActive(now: number = Date.now()): boolean {
  return now < SNOW_THEME_EXPIRES_AT;
}

// --- Moteur (aucun accès DOM au niveau module : importable en test node) ---

const STYLE_ID = 'eurex-snow-style';
const ROOT_ID = 'eurex-snow-root';
const TICK_MS = 30_000; // revérification périodique de l'expiration
const MAX_DPR = 1.5; // plafond devicePixelRatio (perf : moins de pixels à peindre)
const MIN_FRAME_MS = 33; // ~30 i/s : suffisant pour une neige lente, 2x moins de GPU
const TAU = Math.PI * 2;

interface Flake {
  x: number;
  y: number;
  size: number; // diamètre visible (px)
  layer: 0 | 1 | 2; // 0 = lointain, 1 = moyen, 2 = proche (cristal)
  vy: number; // vitesse de chute (px/s)
  swayAmp: number; // amplitude du balancement (px)
  swayFreq: number; // fréquence du balancement (rad/s)
  phase: number;
  rot: number; // rotation (rad)
  spin: number; // vitesse de rotation (rad/s)
  tw: number; // phase de scintillement
  sprite: number; // index du sprite (couche proche)
}

interface Runtime {
  stopped: boolean;
  root: HTMLDivElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  sprites: HTMLCanvasElement[];
  flakes: Flake[];
  w: number;
  h: number;
  raf: number; // 0 = boucle arrêtée
  tick: number; // id de l'intervalle d'expiration
  t: number; // ms d'animation accumulés
  last: number; // dernier timestamp RAF
  tint: CanvasGradient | null;
  reduced: boolean;
  motion: MediaQueryList | null;
  resizeTimer: number;
  onVis: () => void;
  onWake: () => void;
  onResize: () => void;
  onMotion: () => void;
  onBlur: () => void;
}

let runtime: Runtime | null = null;

// Cristal à 6 branches : tracé une fois hors écran, glow inclus.
function makeCrystal(size: number, spread: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  const d = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  c.width = Math.max(1, Math.round(size * d));
  c.height = Math.max(1, Math.round(size * d));
  const g = c.getContext('2d')!;
  g.scale(d, d);
  const r = size / 2 - 2;
  g.translate(size / 2, size / 2);
  g.strokeStyle = '#ffffff';
  g.lineCap = 'round';
  g.lineWidth = Math.max(1.4, size * 0.055);
  g.shadowColor = 'rgba(120, 170, 235, 0.95)';
  g.shadowBlur = size * 0.17;
  for (let i = 0; i < 6; i++) {
    g.rotate(Math.PI / 3);
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(0, -r);
    // barbes : deux paires sur la branche principale
    const t1 = r * 0.55;
    const t2 = r * 0.78;
    g.moveTo(0, -t1);
    g.lineTo(-r * 0.26 * spread, -t1 - r * 0.18);
    g.moveTo(0, -t1);
    g.lineTo(r * 0.26 * spread, -t1 - r * 0.18);
    g.moveTo(0, -t2);
    g.lineTo(-r * 0.18 * spread, -t2 - r * 0.13);
    g.moveTo(0, -t2);
    g.lineTo(r * 0.18 * spread, -t2 - r * 0.13);
    g.stroke();
  }
  g.beginPath();
  g.arc(0, 0, Math.max(1.6, size * 0.06), 0, TAU);
  g.fillStyle = '#ffffff';
  g.fill();
  return c;
}

// Étoile de neige stylisée (variété « fun » : 6 branches simples, plus épaises)
function makeStar(size: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  const d = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  c.width = Math.max(1, Math.round(size * d));
  c.height = Math.max(1, Math.round(size * d));
  const g = c.getContext('2d')!;
  g.scale(d, d);
  const r = size / 2 - 3;
  g.translate(size / 2, size / 2);
  g.strokeStyle = '#ffffff';
  g.lineCap = 'round';
  g.lineWidth = Math.max(2, size * 0.11);
  g.shadowColor = 'rgba(120, 170, 235, 0.95)';
  g.shadowBlur = size * 0.2;
  g.beginPath();
  for (let i = 0; i < 6; i++) {
    g.rotate(Math.PI / 3);
    g.moveTo(0, 0);
    g.lineTo(0, -r);
  }
  g.stroke();
  g.beginPath();
  g.arc(0, 0, Math.max(2, size * 0.09), 0, TAU);
  g.fillStyle = '#ffffff';
  g.fill();
  return c;
}

function buildSprites(): HTMLCanvasElement[] {
  return [makeCrystal(72, 1), makeCrystal(72, 0.7), makeCrystal(88, 1.1), makeStar(56)];
}

function makeFlakes(w: number, h: number): Flake[] {
  const cap = w < 700 ? 60 : 110; // mobile : moins de flocons
  const total = Math.max(30, Math.min(cap, Math.floor((w * h) / 15000)));
  const nFar = Math.round(total * 0.46);
  const nMid = Math.round(total * 0.33);
  const flakes: Flake[] = [];
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);
  const put = (layer: 0 | 1 | 2) => {
    const f: Flake = {
      x: Math.random() * w,
      y: Math.random() * (h + 80) - 40,
      size: 2,
      layer,
      vy: 20,
      swayAmp: 4,
      swayFreq: 0.4,
      phase: Math.random() * TAU,
      rot: Math.random() * TAU,
      spin: 0,
      tw: Math.random() * TAU,
      sprite: Math.floor(Math.random() * 4),
    };
    if (layer === 0) {
      f.size = rnd(1.2, 2.4);
      f.vy = rnd(15, 28);
      f.swayAmp = rnd(3, 7);
      f.swayFreq = rnd(0.25, 0.6);
    } else if (layer === 1) {
      f.size = rnd(3, 6);
      f.vy = rnd(30, 52);
      f.swayAmp = rnd(5, 11);
      f.swayFreq = rnd(0.35, 0.75);
    } else {
      f.size = rnd(14, 34);
      f.vy = rnd(48, 82);
      f.swayAmp = rnd(8, 16);
      f.swayFreq = rnd(0.3, 0.6);
      f.spin = rnd(-0.5, 0.5);
    }
    flakes.push(f);
  };
  for (let i = 0; i < nFar; i++) put(0);
  for (let i = 0; i < nMid; i++) put(1);
  while (flakes.length < total) put(2);
  return flakes;
}

function applySize(rt: Runtime): void {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  rt.w = w;
  rt.h = h;
  rt.canvas.width = Math.floor(w * dpr);
  rt.canvas.height = Math.floor(h * dpr);
  rt.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Ciel froid très léger en haut (immobile, retiré avec le thème)
  const g = rt.ctx.createLinearGradient(0, 0, 0, h * 0.32);
  g.addColorStop(0, 'rgba(196, 224, 255, 0.17)');
  g.addColorStop(1, 'rgba(196, 224, 255, 0)');
  rt.tint = g;
  for (const f of rt.flakes) if (f.x > w) f.x = Math.random() * w;
}

function paint(rt: Runtime): void {
  const { ctx, w, h } = rt;
  ctx.clearRect(0, 0, w, h);
  if (rt.tint) {
    ctx.fillStyle = rt.tint;
    ctx.fillRect(0, 0, w, h * 0.32);
  }
  const t = rt.t;
  // Halo bleu pâle des petits flocons : un seul chemin + un seul fill()
  // (les flocons blancs restent visibles sur le fond gris clair EUREX).
  ctx.fillStyle = 'rgba(148, 188, 236, 0.5)';
  ctx.beginPath();
  for (const f of rt.flakes) {
    if (f.layer === 2) continue;
    const r = f.size + 1.4;
    ctx.moveTo(f.x + r, f.y);
    ctx.arc(f.x, f.y, r, 0, TAU);
  }
  ctx.fill();
  // Noyaux blancs
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  for (const f of rt.flakes) {
    if (f.layer === 2) continue;
    ctx.moveTo(f.x + f.size, f.y);
    ctx.arc(f.x, f.y, f.size, 0, TAU);
  }
  ctx.fill();
  // Cristaux pré-rendus (couche proche) : rotation douce + scintillement
  for (const f of rt.flakes) {
    if (f.layer !== 2) continue;
    ctx.globalAlpha = 0.82 + 0.18 * Math.sin(t * 0.0011 + f.phase);
    ctx.save();
    ctx.translate(f.x, f.y);
    ctx.rotate(f.rot);
    ctx.drawImage(rt.sprites[f.sprite], -f.size / 2, -f.size / 2, f.size, f.size);
    ctx.restore();
  }
  // Scintillement de la couche lointaine (alpha variable)
  ctx.globalAlpha = 1;
}

function boot(): void {
  if (runtime || !isSnowThemeActive()) return;
  if (typeof document === 'undefined' || !document.body) return;
  // Instance orphène éventuelle (rechargement HMR) : on repart proprement
  document.getElementById(ROOT_ID)?.remove();
  document.getElementById(STYLE_ID)?.remove();

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent =
    `#${ROOT_ID}{position:fixed;inset:0;width:100%;height:100%;` +
    `pointer-events:none;z-index:2147483000;contain:layout paint}` +
    `#${ROOT_ID}>canvas{display:block;width:100%;height:100%}`;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = ROOT_ID;
  root.setAttribute('aria-hidden', 'true');
  const canvas = document.createElement('canvas');
  root.appendChild(canvas);
  document.body.appendChild(root);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    root.remove();
    style.remove();
    return;
  }

  const motion =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  const rt: Runtime = {
    stopped: false,
    root,
    canvas,
    ctx,
    sprites: buildSprites(),
    flakes: makeFlakes(window.innerWidth, window.innerHeight),
    w: 0,
    h: 0,
    raf: 0,
    tick: 0,
    t: 0,
    last: 0,
    tint: null,
    reduced: !!motion?.matches,
    motion,
    resizeTimer: 0,
    onVis: () => {},
    onWake: () => {},
    onResize: () => {},
    onMotion: () => {},
    onBlur: () => {},
  };
  runtime = rt;
  applySize(rt);

  const onFrame = (now: number) => {
    if (rt.stopped) return;
    // Cadence plafonnee a ~30 i/s : la neige est lente, on ne peint pas plus
    // souvent que necessaire (la moitie du cout GPU/CPU).
    if (now - rt.last < MIN_FRAME_MS - 1) {
      rt.raf = requestAnimationFrame(onFrame);
      return;
    }
    const dtMs = Math.min(now - rt.last, 100); // clamp après micro-pause
    rt.last = now;
    rt.t += dtMs;
    const dt = dtMs / 1000;
    // Rafales de vent : deux sinus lents superposés (sensation de souffle)
    const wind =
      (Math.sin(rt.t / 9500) * 0.65 + Math.sin(rt.t / 27000 + 1.3) * 0.35) * 16;
    for (const f of rt.flakes) {
      const lw = f.layer === 2 ? 1.35 : f.layer === 1 ? 1 : 0.55;
      f.y += f.vy * dt;
      f.x += (wind * lw + Math.sin(rt.t * 0.001 * f.swayFreq + f.phase) * f.swayAmp) * dt;
      f.rot += f.spin * dt;
      if (f.y - f.size > rt.h) {
        f.y = -f.size - Math.random() * 60;
        f.x = Math.random() * rt.w;
      } else if (f.x < -50) {
        f.x = rt.w + 40;
      } else if (f.x > rt.w + 50) {
        f.x = -40;
      }
    }
    paint(rt);
    rt.raf = requestAnimationFrame(onFrame);
  };

  const startLoop = () => {
    if (rt.stopped || rt.reduced || rt.raf) return;
    rt.last = performance.now();
    rt.raf = requestAnimationFrame(onFrame);
  };
  const pauseLoop = () => {
    if (rt.raf) {
      cancelAnimationFrame(rt.raf);
      rt.raf = 0;
    }
  };

  // Point unique de revérification : expiration (nettoyage complet) ou
  // retour d'onglet (reprise de la boucle si le thème est toujours valide).
  const onWake = () => {
    if (rt.stopped) return;
    if (!isSnowThemeActive()) {
      stop();
      return;
    }
    if (document.hidden) return;
    if (rt.reduced) {
      if (rt.t === 0) paint(rt); // image statique déjà peinte
    } else {
      startLoop();
    }
  };
  const onVis = () => {
    if (document.hidden) pauseLoop();
    else onWake();
  };
  // Fenetre perdue de vue (autre appli au premier plan) : on arrete de peindre,
  // reprise automatique au focus (deja lie a onWake).
  const onBlur = () => pauseLoop();
  const onResize = () => {
    if (rt.resizeTimer) window.clearTimeout(rt.resizeTimer);
    rt.resizeTimer = window.setTimeout(() => {
      rt.resizeTimer = 0;
      if (rt.stopped) return;
      applySize(rt);
      if (rt.reduced) paint(rt);
    }, 140);
  };
  const onMotion = () => {
    if (rt.stopped) return;
    rt.reduced = !!rt.motion?.matches;
    if (rt.reduced) {
      pauseLoop();
      rt.t = 0;
      paint(rt); // préférence « réduire les animations » : image fixe
    } else {
      startLoop();
    }
  };
  rt.onVis = onVis;
  rt.onWake = onWake;
  rt.onResize = onResize;
  rt.onMotion = onMotion;
  rt.onBlur = onBlur;

  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('focus', onWake);
  window.addEventListener('blur', onBlur);
  window.addEventListener('pageshow', onWake); // retour de bfcache (mobile)
  window.addEventListener('resize', onResize);
  if (rt.motion) {
    if (typeof rt.motion.addEventListener === 'function') rt.motion.addEventListener('change', onMotion);
    else (rt.motion as unknown as { addListener: (f: () => void) => void }).addListener(onMotion);
  }
  rt.tick = window.setInterval(onWake, TICK_MS);

  if (rt.reduced) paint(rt); // image statique, aucune animation
  else startLoop();
}

/** Nettoyage complet : boucle, écouteurs, intervalle, DOM et CSS. */
function stop(): void {
  const rt = runtime;
  if (!rt) return;
  rt.stopped = true;
  if (rt.raf) cancelAnimationFrame(rt.raf);
  if (rt.tick) window.clearInterval(rt.tick);
  if (rt.resizeTimer) window.clearTimeout(rt.resizeTimer);
  document.removeEventListener('visibilitychange', rt.onVis);
  window.removeEventListener('focus', rt.onWake);
  window.removeEventListener('blur', rt.onBlur);
  window.removeEventListener('pageshow', rt.onWake);
  window.removeEventListener('resize', rt.onResize);
  if (rt.motion) {
    if (typeof rt.motion.removeEventListener === 'function') rt.motion.removeEventListener('change', rt.onMotion);
    else (rt.motion as unknown as { removeListener: (f: () => void) => void }).removeListener(rt.onMotion);
  }
  rt.root.remove();
  document.getElementById(STYLE_ID)?.remove();
  runtime = null;
}

/**
 * Démarre le thème neige si (et seulement si) on est dans la fenêtre
 * calendaire. À appeler une fois par chargement de page (main.tsx) : SPA ou
 * page complète, AccessGate comprise. Idempotent.
 */
export function initSnowTheme(): void {
  if (typeof document === 'undefined') return;
  boot();
}
