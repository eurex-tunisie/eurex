// Contrat dropdown <-> API (bug « Comptable introuvable » à la création) :
// le dropdown « Nouveau dossier » est alimenté par dashTeam = comptable +
// manager (rôle effectif renvoyé par /org/comptables). L'API doit accepter
// exactement ce set — testé côté API dans comptable-assign.test.ts.
import { describe, it, expect } from 'vitest';
import dashboard from '../OrgDashboardExpert.tsx?raw';
import orgApiSrc from '../../../lib/orgApi.ts?raw';

describe('dashTeam : le dropdown de création offre comptable + manager', () => {
  it('filtre dTeam = comptable OU manager (rôle effectif role_label || role)', () => {
    expect(dashboard).toContain("const dashTeam = (cs: OrgComptable[]) => cs.filter(c => c.role === 'comptable' || c.role === 'manager')");
  });

  it('le modal Nouveau dossier n exclut pas le manager (filtre is_active seul)', () => {
    expect(dashboard).toContain('{comptables.filter(c => c.is_active).map(c => (');
  });

  it('la création envoie le comptable choisi à createDossier', () => {
    expect(dashboard).toContain('await orgApi.createDossier(clientId, newExercice, newDossierComp)');
    expect(dashboard).toContain("alert('Comptable requis : sélectionnez le comptable du dossier')");
  });

  it('l import reçoit la même liste (dashTeam) que l API valide maintenant', () => {
    expect(dashboard).toContain('<ClientsImport comptables={comptables} onImported={fetchDashboard} />');
  });
});

describe('getComptables : source unique du rôle effectif', () => {
  it('orgApi.getComptables lit /org/comptables (role = role_label || role côté API)', () => {
    expect(orgApiSrc).toContain("getComptables: (exercice?: number | null) => req<OrgComptable[]>(`/org/comptables${exercice ? `?exercice=${exercice}` : ''}`)");
  });
});
