import { describe, it, expect, vi, afterEach } from 'vitest';
import { SNOW_THEME_EXPIRES_AT, isSnowThemeActive } from '../snowTheme';

// Fenêtre calendaire du thème neige : actif jusqu'au 3 janvier 2027 à
// 23h59 (heure de Tunisie, UTC+1), inactif dès le 4 janvier 2027 00h00.
afterEach(() => {
  vi.useRealTimers();
});

describe('thème neige — fenêtre d activation', () => {
  it('actif aujourd hui', () => {
    expect(isSnowThemeActive(Date.UTC(2026, 11, 23, 12))).toBe(true);
    expect(isSnowThemeActive(Date.UTC(2026, 11, 31, 23, 59))).toBe(true);
  });

  it('actif jusqu au 3 janvier 2027 23:59:59.999 heure de Tunisie', () => {
    // 23:59:59.999 à Tunis (UTC+1) = 22:59:59.999 UTC
    expect(isSnowThemeActive(Date.UTC(2027, 0, 3, 22, 59, 59, 999))).toBe(true);
    expect(isSnowThemeActive(Date.UTC(2027, 0, 3, 22, 59))).toBe(true);
  });

  it('inactif des le 4 janvier 2027 00:00:00 heure de Tunisie', () => {
    // 00:00:00 du 4 janvier à Tunis = 23:00:00 UTC du 3 janvier
    expect(isSnowThemeActive(Date.UTC(2027, 0, 3, 23, 0, 0, 0))).toBe(false);
    expect(isSnowThemeActive(Date.UTC(2027, 0, 4, 0, 0))).toBe(false);
    expect(isSnowThemeActive(Date.UTC(2027, 0, 15))).toBe(false);
  });

  it('la constante vaut minuit tunisien du 4 janvier (UTC+1)', () => {
    expect(SNOW_THEME_EXPIRES_AT).toBe(Date.UTC(2027, 0, 3, 23, 0, 0, 0));
  });

  it('par defaut lit l horloge systeme (jamais localStorage)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-03T22:59:00Z')); // 23:59 à Tunis
    expect(isSnowThemeActive()).toBe(true);
    vi.setSystemTime(new Date('2027-01-03T23:00:00Z')); // 00:00 du 4 à Tunis
    expect(isSnowThemeActive()).toBe(false);
  });
});
