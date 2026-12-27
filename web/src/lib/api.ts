const BASE = import.meta.env.VITE_API_URL || 'https://eurex-api.ezzinesalim21.workers.dev/api';

async function req<T>(path: string, opts?: RequestInit): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { headers: { 'Content-Type': 'application/json', ...opts?.headers }, ...opts });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Erreur ${r.status}`);
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('text/csv')) return r.text() as any;
  return r.json();
}

export const api = {
  seed: () => req<any>('/seed', { method: 'POST' }),
  dashboard: () => req<any>('/dashboard'),
  getSocietes: () => req<any[]>('/societes'),
  createSociete: (d: any) => req<any>('/societes', { method: 'POST', body: JSON.stringify(d) }),
  deleteSociete: (id: string) => req<any>(`/societes/${id}`, { method: 'DELETE' }),
  getJournaux: (sid: string) => req<any[]>(`/societes/${sid}/journaux`),
  getDossiers: (sid: string) => req<any[]>(`/societes/${sid}/dossiers`),
  createDossier: (sid: string, d: any) => req<any>(`/societes/${sid}/dossiers`, { method: 'POST', body: JSON.stringify(d) }),
  getDossier: (did: string) => req<any>(`/dossiers/${did}`),
  deleteDossier: (did: string) => req<any>(`/dossiers/${did}`, { method: 'DELETE' }),
  updateDossier: (did: string, nom: string) => req<any>(`/dossiers/${did}`, { method: 'PATCH', body: JSON.stringify({ nom }) }),
  getPieces: (did: string) => req<any[]>(`/dossiers/${did}/pieces`),
  getEcritures: (did: string, journal?: string) => req<any[]>(`/dossiers/${did}/ecritures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
  addEcriture: (did: string, d: any) => req<any>(`/dossiers/${did}/ecritures`, { method: 'POST', body: JSON.stringify(d) }),
  importEcritures: (did: string, journal_code: string, rows: any[], mode: 'replace' | 'append' = 'replace') => req<any>(`/dossiers/${did}/ecritures/import`, { method: 'POST', body: JSON.stringify({ journal_code, rows, mode }) }),
  deleteEcriture: (eid: string) => req<any>(`/ecritures/${eid}`, { method: 'DELETE' }),
  deleteAllEcritures: (did: string, journal?: string) => req<any>(`/dossiers/${did}/ecritures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`, { method: 'DELETE' }),
  exportCSV: (did: string, journal?: string) => req<string>(`/dossiers/${did}/export${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
  getFactures: (did: string, journal?: string) => req<any[]>(`/dossiers/${did}/factures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
  addFacture: (did: string, d: any) => req<any>(`/dossiers/${did}/factures`, { method: 'POST', body: JSON.stringify(d) }),
  updateFacture: (fid: string, d: any) => req<any>(`/factures/${fid}`, { method: 'PATCH', body: JSON.stringify(d) }),
  deleteFacture: (fid: string) => req<any>(`/factures/${fid}`, { method: 'DELETE' }),
  deleteAllFactures: (did: string, journal?: string) => req<any>(`/dossiers/${did}/factures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`, { method: 'DELETE' }),
  getExcluded: (did: string, journal?: string) => req<any[]>(`/dossiers/${did}/excluded${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
  generateVTJC: (did: string, journal: 'VT J.C' | 'VT C' = 'VT J.C') => req<any>(`/dossiers/${did}/generate-vtjc`, { method: 'POST', body: JSON.stringify({ journal }) }),
  generateCasse: (did: string) => req<any>(`/dossiers/${did}/generate-casse`, { method: 'POST' }),
  getRapport: (did: string, journal?: string) => req<any[]>(`/dossiers/${did}/rapport${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
  deleteRapport: (did: string, journal?: string) => req<any>(`/dossiers/${did}/rapport${journal ? '?journal=' + encodeURIComponent(journal) : ''}`, { method: 'DELETE' }),
  uploadRapport: (did: string, rows: any[], journal?: string) => req<any>(`/dossiers/${did}/rapport`, { method: 'POST', body: JSON.stringify({ rows, journal }) }),

  // Client-side PDF processing: send extracted text to Worker
  processVTC: (did: string, text: string) => req<any>(`/dossiers/${did}/process-vtc`, { method: 'POST', body: JSON.stringify({ text }) }),
  processFISC: (did: string, dmi: any) => req<any>(`/dossiers/${did}/process-fisc`, { method: 'POST', body: JSON.stringify({ dmi }) }),

  verifyAI: (did: string) => req<any>(`/dossiers/${did}/verify-ai`, { method: 'POST', body: '{}' }),

  // --- BAUD ---
  baud: {
    getSocietes: () => req<any[]>('/baud/societes'),
    createSociete: (d: any) => req<any>('/baud/societes', { method: 'POST', body: JSON.stringify(d) }),
    deleteSociete: (id: string) => req<any>(`/baud/societes/${id}`, { method: 'DELETE' }),
    updateSociete: (id: string, d: any) => req<any>(`/baud/societes/${id}`, { method: 'PUT', body: JSON.stringify(d) }),
    getSalaries: (sid: string) => req<any[]>(`/baud/societes/${sid}/salaries`),
    createSalary: (sid: string, d: any) => req<any>(`/baud/societes/${sid}/salaries`, { method: 'POST', body: JSON.stringify(d) }),
    updateSalary: (id: string, d: any) => req<any>(`/baud/salaries/${id}`, { method: 'PUT', body: JSON.stringify(d) }),
    getRubriques: (sid: string) => req<any[]>(`/baud/societes/${sid}/rubriques`),
    upsertRubrique: (sid: string, d: any) => req<any>(`/baud/societes/${sid}/rubriques`, { method: 'POST', body: JSON.stringify(d) }),
    getDossiers: (sid: string) => req<any[]>(`/baud/societes/${sid}/dossiers`),
    createDossier: (sid: string, d: any) => req<any>(`/baud/societes/${sid}/dossiers`, { method: 'POST', body: JSON.stringify(d) }),
    getDossier: (did: string) => req<any>(`/baud/dossiers/${did}`),
    deleteDossier: (did: string) => req<any>(`/baud/dossiers/${did}`, { method: 'DELETE' }),
    updateDossier: (did: string, nom: string) => req<any>(`/baud/dossiers/${did}`, { method: 'PATCH', body: JSON.stringify({ nom }) }),
    upload: (did: string, filename: string, lignes: any[]) => req<any>(`/baud/dossiers/${did}/upload`, { method: 'POST', body: JSON.stringify({ filename, lignes }) }),
    extract: (did: string) => req<any>(`/baud/dossiers/${did}/extract`, { method: 'POST' }),
    getLignes: (did: string) => req<any[]>(`/baud/dossiers/${did}/lignes`),
    updateLigne: (id: string, d: any) => req<any>(`/baud/lignes/${id}`, { method: 'PUT', body: JSON.stringify(d) }),
    valider: (did: string) => req<any>(`/baud/dossiers/${did}/valider`, { method: 'POST' }),
    exportGA: (did: string) => req<any>(`/baud/dossiers/${did}/export`, { method: 'POST' }),
    getExports: (did: string) => req<any[]>(`/baud/dossiers/${did}/exports`),
    downloadExport: async (eid: string) => {
      const r = await fetch(`${BASE}/baud/exports/${eid}/download`);
      if (!r.ok) throw new Error('Download failed');
      return r.blob();
    },
    getCorrections: (sid: string) => req<any[]>(`/baud/societes/${sid}/corrections`),
    deleteCorrection: (cid: string) => req<any>(`/baud/corrections/${cid}`, { method: 'DELETE' }),
  },

  // --- SCANFLASH ---
  scan: {
    getSocietes: () => req<any[]>('/scan/societes'),
    createSociete: (d: any) => req<any>('/scan/societes', { method: 'POST', body: JSON.stringify(d) }),
    deleteSociete: (id: string) => req<any>(`/scan/societes/${id}`, { method: 'DELETE' }),
    getDossiers: (sid: string) => req<any[]>(`/scan/societes/${sid}/dossiers`),
    createDossier: (sid: string, d: any) => req<any>(`/scan/societes/${sid}/dossiers`, { method: 'POST', body: JSON.stringify(d) }),
    getDossier: (did: string) => req<any>(`/scan/dossiers/${did}`),
    deleteDossier: (did: string) => req<any>(`/scan/dossiers/${did}`, { method: 'DELETE' }),
    updateDossier: (did: string, nom: string) => req<any>(`/scan/dossiers/${did}`, { method: 'PATCH', body: JSON.stringify({ nom }) }),
    getFactures: (did: string) => req<any[]>(`/scan/dossiers/${did}/factures`),
    addFacture: (did: string, d: any) => req<any>(`/scan/dossiers/${did}/factures`, { method: 'POST', body: JSON.stringify(d) }),
    deleteAllFactures: (did: string) => req<any>(`/scan/dossiers/${did}/factures`, { method: 'DELETE' }),
    getEcritures: (did: string, journal?: string) => req<any[]>(`/scan/dossiers/${did}/ecritures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
    addEcriture: (did: string, d: any) => req<any>(`/scan/dossiers/${did}/ecritures`, { method: 'POST', body: JSON.stringify(d) }),
    deleteAllEcritures: (did: string, journal?: string) => req<any>(`/scan/dossiers/${did}/ecritures${journal ? '?journal=' + encodeURIComponent(journal) : ''}`, { method: 'DELETE' }),
    deleteEcriture: (eid: string) => req<any>(`/scan/ecritures/${eid}`, { method: 'DELETE' }),
    generate: (did: string) => req<any>(`/scan/dossiers/${did}/generate`, { method: 'POST', body: '{}' }),
    exportCSV: (did: string, journal?: string) => req<string>(`/scan/dossiers/${did}/export${journal ? '?journal=' + encodeURIComponent(journal) : ''}`),
    exportXLSX: async (did: string) => {
      const res = await fetch(`${BASE}/scan/dossiers/${did}/export-xlsx`);
      if (!res.ok) throw new Error('Export XLSX failed');
      return await res.blob();
    },
    cleanup: (did: string) => req<any>(`/scan/dossiers/${did}/cleanup`, { method: 'POST', body: '{}' }),
    verifyAI: (did: string) => req<any>(`/scan/dossiers/${did}/verify-ai`, { method: 'POST', body: '{}' }),
    fixTVA: (did: string) => req<any>(`/scan/dossiers/${did}/fix-tva`, { method: 'POST', body: '{}' }),
    // Rattachement des PDF aux factures : le numero FAC/AVR du nom de fichier
    // est matche sur factures_scan.numero, le chemin complet stocke dans pdf_path.
    linkPdfs: (did: string, paths: string[]) =>
      req<{ linked: number; details: { numero: string; pdf_path: string }[]; missing: string[]; unparsed: string[] }>(
        `/scan/dossiers/${did}/link-pdfs`, { method: 'POST', body: JSON.stringify({ paths }) }),
  },
  ef: {
    verify: (data: any, signal?: AbortSignal) => req<any>('/ef/verify', { method: 'POST', body: JSON.stringify(data), signal }),
    tabAmt: (data: any, signal?: AbortSignal) => req<any>('/ef/tab-amt', { method: 'POST', body: JSON.stringify(data), signal }),
  },
  // Mascotte interactive : conversation avec l'assistant EUREX (Workers AI)
  // "source"/"model"/"switched" additifs (Multi-AI) : le widget affiche
  // le modele utilise ; le contrat { ok, reply } d'origine est conserve.
  mascotChat: (message: string, history: { role: 'user' | 'assistant'; content: string }[] = []) =>
    req<{ ok: boolean; reply: string; source?: string; model?: string; switched?: boolean }>('/mascot/chat', {
      method: 'POST',
      body: JSON.stringify({ message, history }),
    }),
};
