import { describe, expect, it } from 'vitest';

import { normalizeLocalPath } from './localPath';

describe('normalizeLocalPath', () => {
  it('garde un chemin absolu sur le lecteur reseau', () => {
    expect(normalizeLocalPath('Z:\\Dossiers\\2026\\a.pdf')).toBe('Z:\\Dossiers\\2026\\a.pdf');
  });

  it('nettoie les guillemets et le prefixe en double', () => {
    expect(normalizeLocalPath('Z:\\"Z:\\LOGAWIN\\EXERCICE\\2026\\FISCAL\\DMI 01-26.pdf"'))
      .toBe('Z:\\LOGAWIN\\EXERCICE\\2026\\FISCAL\\DMI 01-26.pdf');
  });

  it('accepte un chemin UNC', () => {
    expect(normalizeLocalPath('\\\\serveur\\partage\\a.pdf')).toBe('\\\\serveur\\partage\\a.pdf');
  });

  it('corrige un UNC colle derriere le prefixe Z:', () => {
    expect(normalizeLocalPath('Z:\\\\serveur\\partage\\a.pdf')).toBe('\\\\serveur\\partage\\a.pdf');
  });

  it('prefixe un chemin relatif', () => {
    expect(normalizeLocalPath('Dossiers\\2026\\a.pdf')).toBe('Z:\\Dossiers\\2026\\a.pdf');
  });

  it('retourne une chaine vide pour une saisie vide', () => {
    expect(normalizeLocalPath('   ')).toBe('');
  });
});
