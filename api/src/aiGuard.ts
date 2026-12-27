// Garde-fou post-generation : analyse la reponse IA AVANT renvoi au client
// et journalise les anomalies (console Workers -> observabilite Cloudflare).
//
// PHILOSOPHIE : detection CONSERVATRICE. On ne reecrit jamais la reponse du
// modele (cela fausserait la verification humaine) — on la signale. Le front
// recoit le champ "anomalies" (additif, les contrats { ok, response, source }
// sont preserves) et l'operateur voit les logs.
//
// Ceci ne remplace PAS la validation humaine : une reponse sans anomalie
// detectee n'est pas pour autant une ecriture validee (regle du point 5
// d'EXPERTISE_SYSTEM).

export interface Anomalie {
  code: string;
  detail: string;
}

// Meme discipline que la whitelist de EXPERTISE_SYSTEM : un numero d'article
// n'est tolere que s'il est explicitement signale comme "a verifier".
const ARTICLE_RE = /article\s+(\d+)/gi;

// Phrase contenant "CSS" + bareme/tranches alors que la CSS est un taux plat.
function cssBaremeImprovise(text: string): boolean {
  for (const phrase of text.split(/[.;\n]/)) {
    if (/\bCSS\b/i.test(phrase) && /(bareme|tranche)/i.test(phrase)
        && !/(plat|sans tranche|aucun bareme|pas de bareme)/i.test(phrase)) {
      return true;
    }
  }
  return false;
}

// Une ligne d'ecriture (qui contient un D ou un C) avec montant negatif
// (ex: "D 611 charge -15 000,00") : interdit dans une ecriture.
function ligneNegatif(text: string): boolean {
  return text.split('\n').some(l =>
    /\b[DC]\b/.test(l) && /[-–]\s?\d[\d\s]*[.,]\d{2}/.test(l));
}

// Refus direct d'une question (regle : ne jamais refuser une question generale).
const REFUS_RE = /(je ne peux pas|je refuse|desol[eé],?\s*(je|nous)\s+ne\s+(peux|pouvons)|je ne suis pas en mesure)/i;

export function detectAnomalies(text: string): Anomalie[] {
  const out: Anomalie[] = [];
  if (typeof text !== 'string' || !text.trim()) return out;

  for (const m of text.matchAll(ARTICLE_RE)) {
    const idx = m.index ?? 0;
    const around = text.slice(Math.max(0, idx - 100), idx + 100);
    if (!/v[ée]rifier/i.test(around)) {
      out.push({ code: 'article-invente', detail: `article ${m[1]} cite de memoire sans mention "a verifier"` });
    }
  }

  if (cssBaremeImprovise(text)) {
    out.push({ code: 'css-bareme', detail: 'bareme/tranches propose pour la CSS (taux plat 0,5% sans tranches)' });
  }

  if (ligneNegatif(text)) {
    out.push({ code: 'montant-negatif', detail: 'ligne d ecriture avec montant negatif' });
  }

  if (REFUS_RE.test(text)) {
    out.push({ code: 'refus', detail: 'refus de repondre a une question generale' });
  }

  return out;
}

// Journalisation : un seul objet JSON par anomalie, lisible dans les logs
// du Worker (wrangler tail / dashboard Cloudflare).
export function journaliseAnomalies(endpoint: string, source: string, anomalies: Anomalie[]): void {
  if (!anomalies.length) return;
  for (const a of anomalies) {
    console.warn(JSON.stringify({ event: 'ai-anomalie', endpoint, source, code: a.code, detail: a.detail }));
  }
}
