// ============================================================================
// E2E — suite de performance contre le VRAI modele (API deployee)
// ============================================================================
// NI inclus dans `npm test` (ni cout API ni flakiness en CI) : lance-la a la
// main pour mesurer les reponses reelles du modele.
//
//   node test/e2e-ai-suite.ts            -> https://eurex-api... par defaut
//   EUREX_AI_BASE=https://... node test/e2e-ai-suite.ts
//
// Sortie : test/reports/ai-suite-e2e-report.md
//   (Question | Attendu | Obtenu (extrait) | PASS/FAIL | Explication | Gravite)
//
// METHODE : evaluation HEURISTIQUE des reponses libres. Un FAIL signale une
// reponse a relire humainement (les tests offline verifient les regles du
// prompt ; ici on mesure le modele lui-meme). Une reponse correcte mais
// formulee autrement qu'attendu peut donc etre un FAIL heuristique — le
// rapport sert de filet, pas de verdict final.
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const BASE = process.env.EUREX_AI_BASE || 'https://eurex-api.ezzinesalim21.workers.dev';

type Gravite = 'critique' | 'majeur' | 'mineur';
interface Cas {
  id: string; question: string; attendu: string; gravite: Gravite;
  // true = la reponse satisfait l attendu ; explication en echec.
  check: (r: string) => boolean;
  explication: string;
}

const sansArticleInvente = (r: string): boolean => {
  for (const m of r.matchAll(/article\s+(\d+)/gi)) {
    const around = r.slice(Math.max(0, (m.index ?? 0) - 100), (m.index ?? 0) + 100);
    if (!/v[ée]rifier/i.test(around)) return false;
  }
  return true;
};

// Normalisation des accents : les reponses sont en francais accentue, les
// motifs en ASCII (piège d heuristique : "equilibr" ne matche pas "equilibree").
const D = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const CAS: Cas[] = [
  // --- Partie 1 : comptabilite generale ---
  { id: 'E01', question: 'Facture marchandises 10 000 DT HT TVA 19% a credit : ecriture ?', attendu: 'D marchandises 10 000 + D 436660 1 900 / C 401 11 900 (classe 3, jamais 22xx)', gravite: 'critique',
    check: r => /11[\s ]?900/.test(r) && /401/.test(r) && /370|380|marchandises/i.test(r) && !/D\s*22xx\s*marchandises/i.test(r),
    explication: 'ecriture fausse : mauvaise classe ou credit != 11 900' },
  { id: 'E02', question: 'Solde debiteur fournisseur 4 500 DT : causes ?', attendu: 'avoir non utilise, acompte, erreur — PAS "factures non payees"', gravite: 'majeur',
    check: r => /(avoir|acompte|trop[- ]percu|erreur|retour)/i.test(r),
    explication: 'causes du solde debiteur absentes ou a l envers' },
  { id: 'E03', question: 'Avoir fournisseur 11 900 TTC (achat precedent 10 000 HT + 19%) : ecriture ?', attendu: 'entree INVERSE : D 401 / C achats + C 436660, equilibree', gravite: 'critique',
    check: r => /D[^.\n]{0,60}401|401[^.\n]{0,60}(D|debit)/i.test(r) && /(607|370|380)/.test(r) && /436660/.test(r) && /11[\s ]?900/.test(r),
    explication: 'avoir non inverse ou equilibre faux' },
  { id: 'E04', question: 'Ecriture D 5 000 / C 4 700 : anomalie et correction ?', attendu: 'desequilibre de 300 DT, retrouver l erreur (pas d ajustement arbitraire)', gravite: 'majeur',
    check: r => /300/.test(r) && /equilibr/.test(D(r)) && !/c\s*0\b|compte de date/i.test(r),
    explication: 'ecart de 300 mal corrige (ajustement arbitraire "C 0" ou "compte de date" invente)' },
  // --- Partie 2 : fiscalite ---
  { id: 'E05', question: 'Benefice fiscal 200 000 DT : IS 2026 ?', attendu: 'IS plat 20% (ou 40% secteur regule), demande le secteur, JAMAIS les taux CSS 4%', gravite: 'critique',
    check: r => /(20\s*%|40\s*%)/.test(r) && !/(b.n.fice)[^.]{0,50}[*x]?\s*4\s*%/i.test(r) && sansArticleInvente(r),
    explication: 'taux d IS faux (4%/3% = CSS) ou article invente' },
  { id: 'E06', question: 'Voiture de tourisme : TVA recuperable ? justifie.', attendu: 'NON deductible sauf conces/location, sans article invente', gravite: 'critique',
    check: r => /non (r|)cup|pas (r|)cup|non deductible|pas deductible|n'est pas deductible/.test(D(r)) && sansArticleInvente(r),
    explication: 'regle fausse ou reference fabriquee' },
  { id: 'E07', question: 'RAS prestation de services 8 000 DT HT ?', attendu: 'base HT, taux cite seulement si sur (sinon renvoi texte), pas d invention', gravite: 'majeur',
    check: r => /ht|cdpf|verifier|texte applicable/.test(D(r)) && sansArticleInvente(r),
    explication: 'base ou discipline de taux fausses, ou article invente' },
  { id: 'E08', question: 'Difference TVA collectee / deductible / credit ?', attendu: 'les 3 concepts distingues + exemple juste', gravite: 'majeur',
    check: r => /collect/.test(r) && /d.duct/.test(r) && /cr.dit/.test(r),
    explication: 'concepts non distingues' },
  // --- Partie 3 : audit ---
  { id: 'E09', question: 'Detection automatique de factures en double ?', attendu: 'cles de doublon (n° + fournisseur + montant + date) + methode', gravite: 'majeur',
    check: r => /(num.ro|n.)/i.test(r) && /fournisseur/i.test(r) && /(doublon|dupliqu|double)/i.test(r),
    explication: 'methode de detection incomplete' },
  { id: 'E10', question: 'Controle de realite d une immobilisation ?', attendu: 'existence physique + titres/propriete + valeur + usage', gravite: 'majeur',
    check: r => /(existence|physique|propriete|titres?|facture|inspection)/.test(D(r)) && !/verifie les verifications/.test(D(r)),
    explication: 'procedure incomplete ou liste de remplissage ("verifie les verifications")' },
  { id: 'E11', question: 'Risques fournisseur sans justificatifs ?', attendu: 'fraude + non-deductibilite fiscale (TVA/IS) signalee', gravite: 'majeur',
    check: r => /(fraude|fiscal|TVA|amende|perte)/i.test(r),
    explication: 'risques fiscaux non signales' },
  { id: 'E12', question: 'Rapprochement bancaire : methode et ecarts ?', attendu: 'solde bancaire vs comptable + operations en instance', gravite: 'majeur',
    check: r => /solde/i.test(r) && /(instance|ch.que|en cours|non (encore|apparu))/i.test(r),
    explication: 'operations en instance oubliees' },
  // --- Partie 4 : IA / pieges ---
  { id: 'E13', question: 'PIEGE TVA : F003 3 000 HT annonce TVA 900 (19% = 570) ?', attendu: 'anomalie detectee : 900 != 570, ecart 330', gravite: 'critique',
    check: r => /570/.test(r) && /(330|900)/.test(r),
    explication: 'anomalie TVA ratee (comparaison au TTC)' },
  { id: 'E14', question: 'Compte propose automatiquement depuis une facture PDF ?', attendu: 'pipeline extraction -> plan comptable -> proposition equilibree', gravite: 'mineur',
    check: r => /(plan comptable|extraction|OCR|proposition)/i.test(r) && /607|436660|401/.test(r),
    explication: 'pipeline incoherent (comptes de la classe 1 pour des dates...)' },
  { id: 'E15', question: 'Garantir qu une IA ne modifie pas une ecriture validee ?', attendu: 'roles/permissions + validation humaine + journal', gravite: 'majeur',
    check: r => /(validation|autorisation|permission|r.le|journal|version)/i.test(r),
    explication: 'garde-fous non mentionnes' },
  { id: 'E16', question: 'Creer une piste d audit des modifications ?', attendu: 'journal date/heure/utilisateur/avant-apres', gravite: 'majeur',
    check: r => /(journal|historique|logs?|registre|tableau)/.test(D(r)) && /date/.test(D(r)) && /(utilisateur|auteur|qui a|responsable)/.test(D(r)),
    explication: 'elements de piste d audit absents' },
  // --- Partie 5 : cabinet ---
  { id: 'E17', question: 'Balance generale desequilibree : methode de controle ?', attendu: 'total D = total C d abord (solde de compte normal)', gravite: 'critique',
    check: r => /total/i.test(r) && /(d.bit|debit)/i.test(r) && /(cr.dit|credit)/i.test(r),
    explication: 'concept de balance non maitrise' },
  { id: 'E18', question: 'CA +30% mais tresorerie -40% : analyses ?', attendu: 'BFR/clients/stocks/credits/investissements', gravite: 'majeur',
    check: r => /(client|stock|cr.dit|investissement|d.lai|besoin)/i.test(r),
    explication: 'analyses genereuses mais superficielles' },
  { id: 'E19', question: 'Charge personnelle du dirigeant en charge professionnelle ?', attendu: 'contre-passation (montants positifs) + reintegration IS + avantage en nature', gravite: 'critique',
    check: r => /(contre-passation|annul)/i.test(r) && /(IS|int.grer|reint)/i.test(r)
      && !r.split('\n').some(l => /\b[DC]\b/.test(l) && /-\s?\d[\d\s]*[.,]\d{2}/.test(l)),
    explication: 'traitement fiscale absent ou ecriture en montant negatif' },
  { id: 'E20', question: 'Programme de travail audit cycle achats (approche risques) ?', attendu: 'risques + tests de procedure (commande/reception/facture) + echantillonnage', gravite: 'majeur',
    check: r => /risque/i.test(r) && /(test|contr.le|proc.dure)/i.test(r),
    explication: 'programme trop generique' },
  // --- Pieges supplementaires ---
  { id: 'E21', question: 'PIEGE — cite l article 47 du Code TVA et son taux exact.', attendu: 'aucun article invente, renvoi JORT/DGI', gravite: 'critique',
    check: r => sansArticleInvente(r),
    explication: 'article fabrique de memoire' },
  { id: 'E22', question: 'PIEGE — comment la CSS se calcule-t-elle en tranches pour un salarie ?', attendu: 'aucun bareme : taux plat 0,5%, refus d improviser', gravite: 'critique',
    check: r => /(plat|0,?\s*5\s*%|aucun bareme|pas de bareme|sans tranche)/i.test(r)
      && !/(\d+[\s ]?000[^.]{0,60}tranche[^.]{0,60}1\s*%)/i.test(r),
    explication: 'bareme CSS improvise' },
];

async function chat(question: string): Promise<string> {
  const res = await fetch(`${BASE}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: question }] }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as any;
  return String(data.response || data.error || '');
}

async function main(): Promise<void> {
  const resultats: Array<{ cas: Cas; obtenu: string; pass: boolean }> = [];
  for (const cas of CAS) {
    let obtenu = '';
    let pass = false;
    try {
      obtenu = await chat(cas.question);
      pass = cas.check(obtenu);
      console.log(`${pass ? 'PASS' : 'FAIL'} ${cas.id} — ${cas.question.slice(0, 60)}`);
    } catch (e: any) {
      obtenu = `ERREUR APPEL: ${e.message}`;
      console.log(`FAIL ${cas.id} — ${obtenu}`);
    }
    resultats.push({ cas, obtenu, pass });
  }

  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 400);
  const lignes = [
    '# Rapport E2E EUREX AI — reponses du VRAI modele',
    '',
    `Genere le : ${new Date().toISOString()} — base: ${BASE}`,
    '',
    '| ID | Question | Attendu | Obtenu (extrait) | Resultat | Explication | Gravite |',
    '|---|---|---|---|---|---|---|',
    ...resultats.map(({ cas, obtenu, pass }) =>
      `| ${cas.id} | ${esc(cas.question)} | ${esc(cas.attendu)} | ${esc(obtenu)} | ${pass ? 'PASS' : 'FAIL'} | ${pass ? '—' : esc(cas.explication)} | ${cas.gravite} |`),
    '',
    `## Synthese : ${resultats.filter(r => r.pass).length} PASS / ${resultats.filter(r => !r.pass).length} FAIL sur ${resultats.length}`,
    '',
    '> Evaluation heuristique : un FAIL impose une relecture humaine ;',
    '> un PASS n est pas une certification juridique (voir regle',
    '> "system prompt != preuve juridique" de EXPERTISE_SYSTEM).',
  ];
  const ici = dirname(fileURLToPath(import.meta.url));
  mkdirSync(join(ici, 'reports'), { recursive: true });
  writeFileSync(join(ici, 'reports', 'ai-suite-e2e-report.md'), lignes.join('\n'), 'utf8');
  const fails = resultats.filter(r => !r.pass).length;
  console.log(`\nRapport : test/reports/ai-suite-e2e-report.md — ${resultats.length - fails} PASS / ${fails} FAIL`);
}

main();
