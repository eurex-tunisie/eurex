import { describe, expect, it } from 'vitest';

import { avancementDossier, cleObjectif, OBJECTIFS_DEFAUT } from './avancement';

describe('avancement d’un dossier', () => {
  it('compte les reçus RCUE enregistrés (avec ou sans PDF)', () => {
    const a = avancementDossier(
      { societe_id: 's1', type_travail: 'DMI', nb_recues: 3 },
      {}
    );
    expect(a.realise).toBe(3);
    expect(a.objectif).toBe(12);
    expect(a.pourcent).toBe(25);
    expect(a.termine).toBe(false);
  });

  it('compte un reçu avec PDF et chemin réseau une seule fois', () => {
    const a = avancementDossier({ societe_id: 's1', type_travail: 'DMI', nb_recues: 1 }, {});
    expect(a.realise).toBe(1);
    expect(a.objectif).toBe(12);
  });

  it('gère un objectif 0 ponctuel sans pourcentage', () => {
    const objectifs = { [cleObjectif('s1', 'CNSS')]: 0 };
    const a = avancementDossier({ societe_id: 's1', type_travail: 'CNSS', nb_recues: 4 }, objectifs);
    expect(a.sansObjectif).toBe(true);
    expect(a.pourcent).toBe(0);
  });

  it('utilise les objectifs par société quand ils sont fournis', () => {
    const objectifs = { [cleObjectif('s2', 'AP')]: 5 };
    const a = avancementDossier({ societe_id: 's2', type_travail: 'AP', nb_recues: 5 }, objectifs);
    expect(a.objectif).toBe(5);
    expect(a.pourcent).toBe(100);
    expect(a.termine).toBe(true);
  });

  it('garde les objectifs par défaut 12 DMI / 4 CNSS / 3 AP / 1 IS', () => {
    expect(OBJECTIFS_DEFAUT).toEqual({ DMI: 12, AP: 3, CNSS: 4, IS: 1 });
  });
});
