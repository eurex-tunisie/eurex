// Contrôle d'inactivité (productivité) : pendant qu un chrono tourne, absence
// de sourie/clavier au-delà du seuil → secondes signalées à l'API
// (POST /org/timer/idle) et décomptées de la productivité de Mes heures.
import { describe, it, expect } from 'vitest';
import layout from '../OrgLayout.tsx?raw';
import tracker from '../../../components/IdleTracker.tsx?raw';
import mesHeures from '../../../components/MesHeures.tsx?raw';
import orgApiSrc from '../../../lib/orgApi.ts?raw';
import { idleSecondsIn, IDLE_THRESHOLD_MS } from '../../../lib/idle';

describe('idleSecondsIn : fenêtre d inactivité', () => {
  const T = 1_000_000_000_000;

  it('grace : moins de 2 min sans activite = 0 seconde', () => {
    expect(IDLE_THRESHOLD_MS).toBe(120_000);
    expect(idleSecondsIn(T, T + 60_000, T + 119_999)).toBe(0);
  });

  it('au dela du seuil, compte depuis derniere activite + seuil', () => {
    // 5 min sans bouger → 5 min - 2 min de grâce = 180 s
    expect(idleSecondsIn(T, T, T + 300_000)).toBe(180);
  });

  it('la fenêtre déjà signalée borne le début', () => {
    // fenêtre à +240 s, dernière activité à 0 → début réel = +240 s
    expect(idleSecondsIn(T + 240_000, T, T + 300_000)).toBe(60);
  });

  it('l inactivité d avant le début du chrono ne compte pas', () => {
    // chrono démarré à +30 s, dernière activité bien avant → 30 s seulement
    expect(idleSecondsIn(T, T - 600_000, T + 60_000, T + 30_000)).toBe(30);
  });

  it('jamais négatif (activité récente ou horloge en avance)', () => {
    expect(idleSecondsIn(T + 999_999, T + 999_999, T)).toBe(0);
    expect(idleSecondsIn(T, T + 500_000, T + 100_000)).toBe(0);
  });

  it('seuil de grâce paramétrable', () => {
    expect(idleSecondsIn(T, T, T + 10_000, null, 5_000)).toBe(5);
  });
});

describe('câblage source : tracker → API → productivité', () => {
  it('OrgLayout monte le IdleTracker', () => {
    expect(layout).toContain("import IdleTracker from '../../components/IdleTracker'");
    expect(layout).toContain('<IdleTracker />');
  });

  it('le tracker écoute sourie/clavier et l état de l onglet', () => {
    for (const ev of ['pointermove', 'keydown', 'wheel', 'touchstart']) {
      expect(tracker).toContain(`'${ev}'`);
    }
    expect(tracker).toContain("document.visibilityState !== 'visible'");
    expect(tracker).toContain('orgApi.getMyTimers()');
    expect(tracker).toContain('orgApi.reportIdle(secs)');
    expect(tracker).toContain('windowStartRef.current = now');
  });

  it('orgApi expose reportIdle vers /org/timer/idle', () => {
    expect(orgApiSrc).toContain("req<{ ok: boolean; idle_seconds?: number; ignored?: string }>('/org/timer/idle'");
  });

  it('productivite : (realise - inactif) / norme, jamais negatif', () => {
    expect(mesHeures).toContain('const idle = data.reduce((s: number, d: any) => s + (d?.idle_seconds || 0), 0)');
    expect(mesHeures).toContain('Math.max(0, worked - idle)');
    expect(mesHeures).toContain('(productive / norm) * 100');
    // l inactif est affiche sous la productivite
    expect(mesHeures).toContain('⚠ inactif');
  });
});
