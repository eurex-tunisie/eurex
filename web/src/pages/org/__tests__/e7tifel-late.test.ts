// Module Cabinet e7tifel — variante « APRÈS la norme ».
// Quand le temps dépasse la norme, la boîte « motif du retard » est obligatoire ;
// une fois le motif enregistré, la vidéo DÉDIÉE (retard.mp4, hors du pool
// aléatoire v1…vN) se joue. Vérifie le câblage source.
import { describe, it, expect } from 'vitest';
import dossier from '../OrgDossierPage.tsx?raw';
import overlay from '../../../components/E7tifel.tsx?raw';
import { E7TIFEL_VIDEOS, E7TIFEL_LATE_VIDEO, e7tifelPickIndex } from '../../../lib/e7tifel';

describe('e7tifel après la norme : vidéo dédiée après le motif', () => {
  it('la vidéo du retard est une constante distincte du pool aléatoire', () => {
    expect(E7TIFEL_LATE_VIDEO).toBe('retard.mp4');
    // jamais tirée au sort parmi v1…vN
    for (let i = 0; i < 200; i++) {
      const n = e7tifelPickIndex();
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(E7TIFEL_VIDEOS);
    }
  });

  it("l'overlay accepte la variante late et joue la vidéo dédiée", () => {
    expect(overlay).toContain('late?: boolean');
    expect(overlay).toContain('E7TIFEL_LATE_VIDEO');
    expect(overlay).toContain('e7tifel/${E7TIFEL_LATE_VIDEO}');
    // légende dédiée (pas « Terminé dans les temps » pour un retard)
    expect(overlay).toContain('indiqué le motif du retard');
  });

  it('confirmLate joue la vidéo du retard APRÈS enregistrement du motif', () => {
    const start = dossier.indexOf('const confirmLate');
    expect(start).toBeGreaterThan(-1);
    const block = dossier.slice(start, start + 900);
    // updateTask avec le motif AVANT l ouverture de la vidéo
    expect(block).toMatch(/updateTask\([\s\S]*'fait'[\s\S]*reason[\s\S]*\)/);
    expect(block).toContain('setE7tifelLate(true)');
    expect(block.indexOf('setE7tifelLate(true)')).toBeGreaterThan(block.indexOf('updateTask'));
    expect(block).toContain('setShowE7tifel(true)');
  });

  it('la célébration « dans les temps » réinitialise la variante', () => {
    expect(dossier).toContain("decision === 'video') { setE7tifelLate(false); setShowE7tifel(true)");
  });

  it('le rendu transmet la variante au composant', () => {
    expect(dossier).toContain('<E7tifel late={e7tifelLate}');
  });
});
