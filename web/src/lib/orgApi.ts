import type { VerifyCounts } from './orgVerify';

const BASE = import.meta.env.VITE_API_URL || 'https://eurex-api.ezzinesalim21.workers.dev/api';

function getToken(): string | null {
  return localStorage.getItem('eurex_org_token');
}

async function req<T>(path: string, opts?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...opts?.headers as any };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const r = await fetch(`${BASE}${path}`, { ...opts, headers });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `Erreur ${r.status}`);
  }
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('text/csv')) return r.text() as any;
  return r.json();
}

export interface OrgClient {
  id: string;
  name: string;
  matricule_fiscal: string | null;
  person_type?: string | null;
  export_status?: string | null;
  assigned_comptable_id: string | null;
  comptable_name: string | null;
  contact_email: string | null;
  contact_phone?: string | null;
  dossier_actuel: OrgDossier | null;
  task_stats: { total: number; fait: number; en_cours: number; bloque_client: number };
  // File de validation : taches faites/en attente de validation, tous mois et
  // hors perimetre d'export confondus (une tache rendue doit etre validee).
  verify_counts?: VerifyCounts;
  doc_stats: { total: number; received: number };
  /** Avancement : null = dossier d'exercice ancien (affiché « — », hors KPI) */
  progress: number | null;
}

export interface OrgDossier {
  id: string;
  client_id: string;
  client_name: string;
  matricule_fiscal: string | null;
  contact_email?: string | null;
    person_type?: string | null;
    export_status?: string | null;
    client_comptable_id?: string | null;
    dossier_comptable_id?: string | null;
    comptable_id?: string | null;
    comptable_name?: string | null;
    exercice: number;
  status: string;
  cached_progress: number;
  opened_at: string;
  closed_at: string | null;
  tasks: OrgTask[];
  documents: OrgDocument[];
  notes: OrgNote[];
  task_stats: { total: number; fait: number; en_cours: number; bloque_client: number };
  doc_stats: { total: number; received: number };
  can_close: boolean;
  can_force_close: boolean;
  block_reasons: string[];
  /** Avancement : null = dossier d'exercice ancien (affiché « — », hors KPI) */
  progress: number | null;
  time_entries: any[];
  time_by_user: { user_name: string; seconds: number }[];
  time_by_part?: { entreprise: number; comptable: number };
  // Renvoye par /api/org/dossiers (liste) : somme des temps de toutes les
  // taches du dossier. Absent de la reponse unitaire.
  total_time_seconds?: number;
  time_cost_cents?: number | null;
  time_cost_complete?: boolean;
  time_by_person?: { user_id: string; full_name: string; role: string; seconds: number; hourly_cost_cents: number | null; cost_cents: number | null }[];
  billing?: { dossier_id: string; quoted_cents: number | null; invoiced_cents: number | null; collected_cents: number | null; note: string | null } | null;
  is_granted?: boolean;
  grants?: OrgGrant[];
  running_timers?: OrgRunningTimer[];
  // Garde-fou chrono : plafond du jour (norme + 30 mn) et reste disponible
  time_guard?: TimeGuard;
  // Tâche optionnelle « Reporting mensuel » : état masqué/restaurable du dossier
  reporting?: { total: number; hidden: number };
}

// Chronos actifs du dossier : 1 par comptable (plusieurs en parallele sur une tache)
export interface OrgRunningTimer {
  task_id: string;
  user_id: string;
  started_at: string;
  user_name: string;
}

// Garde-fou chrono (plafond norme + 30 mn, coupure 18:00). day_seconds =
// pointages deja arretes aujourd'hui (le chrono en cours n'y est pas).
export interface TimeGuard {
  day_seconds: number;
  norm_day_seconds: number;
  cap_seconds: number | null;
  remaining_seconds: number | null;
  tolerance_seconds: number;
}

export interface OrgGrant {
  id: string;
  dossier_id: string;
  granted_to: string;
  granted_to_name?: string | null;
  granted_by?: string;
  granted_by_name?: string | null;
  reason?: string | null;
  days: number;
  expires_at: string;
  created_at: string;
  revoked_at?: string | null;
}

export interface OrgGrantRow extends OrgGrant {
  client_id: string;
  client_name: string;
  exercice: number;
  status: string;
  granted_by_name?: string | null;
}

export interface OrgMyGrant {
  id: string;
  dossier_id: string;
  client_id: string;
  reason: string | null;
  days: number;
  expires_at: string;
  created_at: string;
  exercice: number;
  status: string;
  client_name: string;
  granted_by_name: string | null;
}

export interface OrgHoursDay {
  date: string;
  dow: number;
  worked_seconds: number;
  norm_seconds: number;
  missing_seconds: number;
  overtime_seconds: number;
  rest: boolean;
  is_today: boolean;
}

export interface OrgHoursMonth {
  month: number;
  worked_seconds: number;
  norm_seconds: number;
  missing_seconds: number;
  overtime_seconds: number;
  is_current: boolean;
}

export interface OrgMyHours {
  view: string;
  exercice?: number | null;
  days: OrgHoursDay[];
  months: OrgHoursMonth[] | null;
  today: OrgHoursDay;
  totals: { worked_seconds: number; norm_seconds: number; missing_seconds: number; overtime_seconds: number; net_missing_seconds: number; surplus_seconds: number };
  online: boolean;
  today_dow: number;
  extra_worked_seconds?: number;
  extra_days?: { date: string; worked_seconds: number }[];
}

export interface OrgTask {
  id: string;
  dossier_id: string;
  label: string;
  status: 'a_faire' | 'en_cours' | 'a_verifier' | 'fait' | 'bloque_client';
  blocked_reason: string | null;
  requires_document: number;
  order_index: number;
  month: number | null;
  updated_at: string;
  total_time_seconds: number;
  norm_seconds?: number | null;
  dossier_norm_seconds?: number | null;
  effective_norm_seconds?: number | null;
  // Motif de retard : tâche terminée APRÈS la norme (module Cabinet)
  late_reason?: string | null;
  part?: 'entreprise' | 'comptable' | null;
  time_cost_cents?: number | null;
  timer_started_at: string | null;
  timer_user_id: string | null;
  updated_by_name: string | null;
  verified_by_name: string | null;
  verified_by_role: string | null;
  assigned_comptable_id: string | null;
  assigned_comptable_name: string | null;
  due_date: string | null;
  verify_due_at?: string | null;
  // Qui a travaille la tache (celui qui l'a passee en verification, ou l'expert si fait direct)
  done_by?: string | null;
  done_by_name?: string | null;
  // Comptables taguees sur cette tache (collaboration inter-comptables)
  collaborators?: OrgTaskCollaborator[];
}

export interface OrgTaskCollaborator {
  user_id: string;
  full_name: string;
  added_by?: string | null;
  added_by_name?: string | null;
}

export interface OrgCollabCandidate {
  id: string;
  full_name: string;
  has_access: boolean;
}

// Taches en attente de verification (feed expert/manager)
export interface OrgVerifyTask {
  id: string;
  label: string;
  status: string;
  verify_due_at: string | null;
  verify_left_hours: number | null;
  due_date: string | null;
  created_at: string;
  updated_at: string;
  dossier_id: string;
  exercice: number;
  client_name: string;
  done_by: string | null;
  done_by_name: string | null;
}

export interface OrgRecentTask {
  id: string;
  label: string;
  status: OrgTask['status'];
  created_at: string;
  due_date: string | null;
  days_left: number | null;
  dossier_id: string;
  exercice: number;
  dossier_status: string;
  client_name: string;
  // Collaboration : tache ou je suis tague + qui m'a tague
  is_tagged?: boolean;
  tagged_by_name?: string | null;
}

// Tag recu (collaboration) — pour le toast temps reel + la carte dashboard
export interface OrgRecentTag {
  task_id: string;
  tagged_at: string;
  task_label: string;
  task_status: string;
  dossier_id: string;
  exercice: number;
  client_name: string;
  tagged_by_name: string | null;
  // Pointage direct depuis la carte Collaboration
  my_seconds?: number;
  my_timer_started_at?: string | null;
}

// Taches transverses (page Mes taches) — filtres status/retard/assignation
export interface OrgMyTask {
  id: string;
  label: string;
  status: OrgTask['status'];
  blocked_reason: string | null;
  due_date: string | null;
  days_left: number | null;
  verify_due_at: string | null;
  created_at: string;
  updated_at: string;
  dossier_id: string;
  exercice: number;
  dossier_status: string;
  client_name: string;
  assigned_comptable_id: string | null;
  assigned_comptable_name: string | null;
  done_by: string | null;
  // Collaboration : tache ou je suis tague + qui m'a tague
  is_tagged?: boolean;
  tagged_by_name?: string | null;
}

export interface OrgAuditEntry {
  id: string;
  user_id: string | null;
  user_name: string | null;
  action: string;
  target_type: string;
  target_id: string;
  details: string | null;
  created_at: string;
}

export interface OrgAlert {
  id: string;
  title: string;
  due_date: string;
  lead_days: number;
  done: number;
  note: string | null;
  recurrence?: string | null;
  category?: string | null;
  export_scope?: string[] | null;
  dossier_id: string | null;
  dossier_label: string | null;
  created_by_name: string | null;
  created_at?: string;
}

export interface OrgAlertTask {
  id: string;
  label: string;
  due_date: string;
  status: string;
  dossier_id: string;
  dossier_label: string;
  assigned_comptable_id: string | null;
  export_scope?: string[] | null;
}

export interface OrgAlertFeed {
  alerts: OrgAlert[];
  tasks: OrgAlertTask[];
}

export interface OrgDocument {
  id: string;
  dossier_id: string;
  task_id: string | null;
  label: string;
  received: number;
  received_at: string | null;
  received_note: string | null;
  file_r2_key: string | null;
  file_name: string | null;
  file_type: string | null;
  file_size: number | null;
  url: string | null;
}

export interface OrgNote {
  id: string;
  dossier_id: string;
  user_id: string;
  user_name: string;
  content: string;
  created_at: string;
}

export interface OrgComptable {
  id: string;
  full_name: string;
  email: string;
  is_active: number;
  role?: 'comptable' | 'manager' | 'expert';
  hourly_cost_cents?: number | null;
  client_count: number;
  avg_progress: number;
  task_stats: { total: number; fait: number; en_cours: number; bloque_client: number; overdue?: number };
  // validated = tâches deja validees par l'expert ; pending = tâches rendues
  // « a verifier ». Tous mois confondus (une tâche rendue doit etre validee).
  verify_counts?: VerifyCounts;
  verify_stats?: { verified: number; returned: number; score: number | null };
  // Chrono en cours : ce qu'elle fait maintenant (null = ne travaille pas)
  active_timer?: { task_label: string; started_at: string; dossier_id?: string | null; task_id?: string | null } | null;
  last_seen_at?: string | null;
  online?: boolean;
  worked_today_seconds?: number;
  norm_seconds?: number;
}

export type OrgFrequency = 'mensuelle' | 'trimestrielle' | 'annuelle';

export interface OrgTemplate {
  id: string;
  label: string;
  order_index: number;
  requires_document: number;
  frequency: OrgFrequency;
  // Modele rattache a un mois precis (ex: Depots AP 1/2/3) — un seul exemplaire, dans ce mois
  month?: number | null;
  assigned_comptable_id: string | null;
  assigned_comptable_name: string | null;
  // Modele rattache a UN client (null = tous les dossiers du cabinet)
  client_id?: string | null;
  client_ids?: string[];
  client_name?: string | null;
  norm_seconds?: number | null;
  part?: 'entreprise' | 'comptable' | null;
}

export interface TimelineEvent {
  date: string;
  type: string;
  icon: string;
  label: string;
  actor: string;
  details: any;
}

export const orgApi = {
  // Clients — exercice optionnel : dossier de cet exercice (tous statuts), sans lui = dernier en_cours
  getClients: (exercice?: number | null) => req<OrgClient[]>(`/org/clients${exercice ? `?exercice=${exercice}` : ''}`),
  createClient: (d: any) => req<any>('/org/clients', { method: 'POST', body: JSON.stringify(d) }),
  // Import en masse de clients (CSV parsé côté UI) : création + dossier(s) optionnel(s)
  importClients: (payload: { clients: any[]; create_dossier?: boolean; exercice?: number }) =>
    req<{
      created: { line: number; name: string; id: string; dossier_id: string | null }[];
      skipped: { line: number; name: string; reason: string }[];
      errors: { line: number; name: string; error: string }[];
      warnings: { line: number; name: string; error: string }[];
      counts: { created: number; dossiers: number; skipped: number; errors: number; warnings: number };
      exercice: number | null;
    }>('/org/clients/import', { method: 'POST', body: JSON.stringify(payload) }),
    reassignClient: (id: string, comptableId: string) =>
      req<any>(`/org/clients/${id}/reassign`, { method: 'PATCH', body: JSON.stringify({ assigned_comptable_id: comptableId }) }),
    reassignDossier: (dossierId: string, comptableId: string | null) =>
      req<any>(`/org/dossiers/${dossierId}`, { method: 'PATCH', body: JSON.stringify({ assigned_comptable_id: comptableId }) }),
    updateClient: (id: string, patch: { person_type?: string | null; export_status?: string | null }) =>
      req<any>(`/org/clients/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    // Modification des infos du client (expert + manager) : nom, matricule, contacts
    updateClientInfo: (id: string, patch: { name?: string; matricule_fiscal?: string | null; contact_email?: string | null; contact_phone?: string | null }) =>
      req<any>(`/org/clients/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    // Suppression d'un client + tous ses dossiers (expert + manager)
    deleteClient: (id: string, hard = false) =>
      req<{ ok: boolean; deleted?: string; trashed?: string }>(`/org/clients/${id}${hard ? '?hard=1' : ''}`, { method: 'DELETE' }),
    // Corbeille 30 jours (soft-delete)
    getTrashClients: () =>
      req<any[]>('/org/clients/trash'),
    restoreClient: (id: string) =>
      req<{ ok: boolean; restored: string }>(`/org/clients/${id}/restore`, { method: 'PATCH' }),
    // Portail client (lien public)
    portalToken: (clientId: string) =>
      req<{ token: string }>(`/org/clients/${clientId}/portal-token`, { method: 'POST' }),
    getPublicPortal: (token: string) =>
      req<{ client_name: string; dossier: { exercice: number; progress: number | null } | null; docs: { label: string; received: number }[]; docs_received: number; docs_total: number }>(`/org/public/client/${token}`),
    // Suppression d'un compte utilisateur (expert + manager) — comptes de test/jetables
    deleteComptable: (id: string) => req<{ ok: boolean; deleted: string }>(`/org/comptables/${id}`, { method: 'DELETE' }),

  // Dossiers
  getClientDossiers: (clientId: string) => req<OrgDossier[]>(`/org/clients/${clientId}/dossiers`),
  getDossier: (id: string) => req<OrgDossier>(`/org/dossiers/${id}`),
  createDossier: (clientId: string, exercice: number, assignedComptableId?: string) =>
    req<any>(`/org/clients/${clientId}/dossiers`, { method: 'POST', body: JSON.stringify({ exercice, assigned_comptable_id: assignedComptableId || null }) }),
  duplicateDossier: (dossierId: string, body: { exercice?: number; client_id?: string } = {}) =>
    req<{ id: string; tasks: number; docs: number }>(`/org/dossiers/${dossierId}/duplicate`, { method: 'POST', body: JSON.stringify(body) }),
  remindDocs: (dossierId: string, docCount: number) =>
    req<{ ok: boolean }>(`/org/dossiers/${dossierId}/remind`, { method: 'POST', body: JSON.stringify({ channel: 'email', doc_count: docCount }) }),
  closeDossier: (id: string, force?: boolean, justification?: string) =>
    req<any>(`/org/dossiers/${id}/close`, { method: 'PATCH', body: JSON.stringify({ force, justification }) }),

  // Renfort (grants d'accès temporaire à un dossier)
  createGrant: (dossierId: string, body: { granted_to: string; days: number; reason: string }) =>
    req<OrgGrant>(`/org/dossiers/${dossierId}/grants`, { method: 'POST', body: JSON.stringify(body) }),
  getGrants: (dossierId: string) => req<OrgGrant[]>(`/org/dossiers/${dossierId}/grants`),
  revokeGrant: (dossierId: string, grantId: string) =>
    req<{ ok: boolean }>(`/org/dossiers/${dossierId}/grants/${grantId}`, { method: 'DELETE' }),
  getGrantsAll: () => req<OrgGrantRow[]>('/org/grants'),
  getMyGrants: () => req<OrgMyGrant[]>('/org/grants/mine'),

  // Collaboration : taguer un comptable sur une tache (acces auto au dossier)
  listCollabCandidates: (dossierId: string) =>
    req<OrgCollabCandidate[]>(`/org/dossiers/${dossierId}/collaborators/eligible`),
  addCollaborator: (dossierId: string, taskId: string, userId: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}/collaborators`, { method: 'POST', body: JSON.stringify({ user_id: userId }) }),
  removeCollaborator: (dossierId: string, taskId: string, userId: string) =>
    req<{ ok: boolean; grant_revoked: boolean }>(`/org/dossiers/${dossierId}/tasks/${taskId}/collaborators/${userId}`, { method: 'DELETE' }),
  // Mes heures : vues jours (7j) / mois / annee / historique complet — exercice optionnel
  getMyHours: (view: 'days' | 'month' | 'year' | 'all' = 'days', exercice?: number | null) =>
    req<OrgMyHours>(`/org/me/hours?view=${view}${exercice ? `&exercice=${exercice}` : ''}`),
  // Heures d'un comptable (expert) — fiche comptable, memes vues
  getComptableHours: (userId: string, view: 'days' | 'month' | 'year' | 'all' = 'days', exercice?: number | null) =>
    req<OrgMyHours>(`/org/comptables/${userId}/hours?view=${view}${exercice ? `&exercice=${exercice}` : ''}`),
  // Détail des heures d'un jour (expert) — historique complet jour par jour
  getComptableHoursDay: (userId: string, date: string) =>
    req<{ user: { id: string; full_name: string }; date: string; task_entries: any[]; internal_entries: any[] }>(`/org/comptables/${userId}/hours/day?date=${encodeURIComponent(date)}`),

  // Export CSV des heures (CSV « ; » + BOM) : mes heures (comptable) / tout le cabinet ou un comptable (expert)
  exportHoursCsv: (opts: { exercice?: number | null; user_id?: string; dossier_id?: string; year?: number; month?: number } = {}) => {
    const p = new URLSearchParams();
    if (opts.exercice) p.set('exercice', String(opts.exercice));
    if (opts.year) p.set('year', String(opts.year));
    if (opts.month) p.set('month', String(opts.month));
    if (opts.user_id) p.set('user_id', opts.user_id);
    if (opts.dossier_id) p.set('dossier_id', opts.dossier_id);
    const qs = p.toString();
    return req<string>(`/org/hours/export${qs ? `?${qs}` : ''}`);
  },
  // Rapport mensuel (synthese exportable) : perimetre gere par l'API (expert = cabinet, comptable = ses dossiers)
  getMonthlyReport: (exercice: number, month: number) =>
    req<any>(`/org/reports/monthly?exercice=${exercice}&month=${month}`),

  // Telechargement navigateur d'un CSV (blob -> ancre)
  downloadCsv: (csv: string, filename: string) => {
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  },
  // Nouvelles tâches des dossiers accessibles (dashboard) — exercice optionnel
  getMyRecentTasks: (days: number = 30, exercice?: number | null) =>
    req<{ tasks: OrgRecentTask[]; days: number }>(`/org/me/tasks/recent?days=${days}${exercice ? `&exercice=${exercice}` : ''}`),
  // Tags recus (collaboration) — toast 2j + carte dashboard 30j
  getRecentTags: (days: number = 2) =>
    req<{ tags: OrgRecentTag[]; days: number }>(`/org/me/tags/recent?days=${days}`),
  // Taches transverses filtrables (page Mes taches)
  getMyTasks: (params: { status?: string; overdue?: boolean; mine?: boolean; exercice?: number | null; q?: string; limit?: number } = {}) => {
    const p = new URLSearchParams();
    if (params.status) p.set('status', params.status);
    if (params.overdue) p.set('overdue', '1');
    if (params.mine) p.set('mine', '1');
    if (params.exercice) p.set('exercice', String(params.exercice));
    if (params.q) p.set('q', params.q);
    if (params.limit) p.set('limit', String(params.limit));
    const qs = p.toString();
    return req<{ tasks: OrgMyTask[] }>(`/org/me/tasks${qs ? `?${qs}` : ''}`);
  },
  // Mes chronos actifs (comptable) : taches en cours de chronometrage
  getMyTimesheet: (date?: string) =>
    req<{ monday: string; sunday: string; days: { date: string; total_seconds: number; tasks: { task_id: string; task_label: string; dossier_id: string; client_name: string; seconds: number }[]; internal: { category: string; seconds: number }[] }[] }>(`/org/me/timesheet${date ? `?date=${date}` : ''}`),
  // Temps interne (reunion, informatique) : hors dossier client, compte dans Mes heures
  startInternalTime: (category: 'reunion' | 'informatique', note?: string) =>
    req<{ ok: boolean; entry_id: string; category: string; started_at: string }>('/org/internal-time/start', { method: 'POST', body: JSON.stringify({ category, note }) }),
  stopInternalTime: (category?: 'reunion' | 'informatique') =>
    req<{ ok: boolean; duration_seconds: number }>('/org/internal-time/stop', { method: 'POST', body: JSON.stringify(category ? { category } : {}) }),
  manualInternalTime: (category: 'reunion' | 'informatique', seconds: number, note?: string) =>
    req<{ ok: boolean; entry_id: string; duration_seconds: number }>('/org/internal-time/manual', { method: 'POST', body: JSON.stringify({ category, seconds, note }) }),
  getActiveInternalTimers: () =>
    req<{ timers: { id: string; category: string; started_at: string; note: string | null }[]; day_seconds?: number; norm_day_seconds?: number; cap_seconds?: number | null; remaining_seconds?: number | null; tolerance_seconds?: number; just_stopped?: boolean }>('/org/internal-time/active'),
  // Categories de temps interne (reunion, informatique + personnalisees)
  getInternalTimeCategories: () =>
    req<{ categories: { code: string; label: string; created_by: string | null; deletable: boolean }[] }>('/org/internal-time/categories'),
  createInternalTimeCategory: (label: string) =>
    req<{ ok: boolean; code: string; label: string }>('/org/internal-time/categories', { method: 'POST', body: JSON.stringify({ label }) }),
  deleteInternalTimeCategory: (code: string) =>
    req<{ ok: boolean }>(`/org/internal-time/categories/${encodeURIComponent(code)}`, { method: 'DELETE' }),
  // Taches en attente de verification (expert/manager) + validation en un clic
  getTasksToVerify: (exercice?: number | null) =>
    req<{ tasks: OrgVerifyTask[] }>(`/org/tasks/verify${exercice ? `?exercice=${exercice}` : ''}`),
  // Retour en correction motivé (expert/manager) : a_verifier -> en_cours + notification
  returnTask: (dossierId: string, taskId: string, reason: string) =>
    req<{ ok: boolean; progress: number }>(`/org/dossiers/${dossierId}/tasks/${taskId}/return`, { method: 'POST', body: JSON.stringify({ reason }) }),
  // Exercices presents sur les dossiers accessibles (options du selecteur du dashboard)
  getExercices: () => req<{ exercices: number[] }>('/org/exercices'),
  // Passage au nouvel exercice (auto : cron 1er janvier + securite au chargement)
  rolloverExercices: (body: { year?: number; client_id?: string } = {}) =>
    req<{ year: number; created: any[]; closed: any[] }>('/org/exercices/rollover', { method: 'POST', body: JSON.stringify(body) }),
  // Validation d'une tache (expert/manager) : note facultative + temps passe en minutes
  // + comptables taguees presents a la verification (le temps est pointe pour eux aussi)
  verifyTask: (dossierId: string, taskId: string, opts: { note?: string; minutes?: number; comptables?: string[] } = {}) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'fait',
        verify_note: opts.note?.trim() || '',
        verify_seconds: Math.round((opts.minutes ?? 5) * 60),
        verify_comptables: opts.comptables || [],
      }),
    }),
  // Annulation d'une validation : la tache repasse en verification (pointage et note retires)
  unverifyTask: (dossierId: string, taskId: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ status: 'a_verifier' }) }),

  // Tasks
  updateTask: (dossierId: string, taskId: string, status: string, blocked_reason?: string, late_reason?: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ status, blocked_reason, late_reason }) }),
  assignTask: (dossierId: string, taskId: string, assignedComptableId: string | null) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ assigned_comptable_id: assignedComptableId }) }),
  renameTask: (dossierId: string, taskId: string, label: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ label }) }),
  deleteTask: (dossierId: string, taskId: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'DELETE' }),
  deleteTimeEntry: (dossierId: string, entryId: string) =>
    req<any>(`/org/dossiers/${dossierId}/time-entries/${entryId}`, { method: 'DELETE' }),
  updateTimeEntry: (dossierId: string, entryId: string, patch: { duration_seconds?: number; note?: string | null }) =>
    req<any>(`/org/dossiers/${dossierId}/time-entries/${entryId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  addTask: (dossierId: string, label: string, assignedComptableId?: string | null, month?: number | null) =>
    req<any>(`/org/dossiers/${dossierId}/tasks`, { method: 'POST', body: JSON.stringify({ label, assigned_comptable_id: assignedComptableId || null, month: month ?? null }) }),
  setTaskDue: (dossierId: string, taskId: string, dueDate: string | null) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ due_date: dueDate }) }),
  setTaskVerifyDue: (dossierId: string, taskId: string, hours: number) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ verify_due_hours: hours }) }),

  // Tâche optionnelle « Reporting mensuel » : masquer (compteurs exclus) / restaurer
  hideReporting: (dossierId: string) =>
    req<{ ok: boolean; count: number; reporting: { total: number; hidden: number } }>(`/org/dossiers/${dossierId}/reporting/hide`, { method: 'POST' }),
  restoreReporting: (dossierId: string) =>
    req<{ ok: boolean; count: number; created: number; reporting: { total: number; hidden: number } }>(`/org/dossiers/${dossierId}/reporting/restore`, { method: 'POST' }),

  // Recherche globale (clients, dossiers, taches, documents, notes)
  search: (q: string) =>
    req<{ q: string; clients: any[]; dossiers: Array<{ id: string; exercice: number; status: string; cached_progress: number; is_ancient?: boolean; client_name: string }>; tasks: any[]; documents: any[]; notes: any[] }>(`/org/search?q=${encodeURIComponent(q)}`),

  // Fiscal alerts (échéances)
  getAlerts: (dossierId?: string) =>
    req<OrgAlertFeed>(`/org/alerts${dossierId ? `?dossier_id=${dossierId}` : ''}`),
  createAlert: (data: { title: string; due_date: string; lead_days?: number; recurrence?: string; category?: string | null; dossier_id?: string | null; export_scope?: string[] | null; note?: string }) =>
    req<OrgAlert>('/org/alerts', { method: 'POST', body: JSON.stringify(data) }),
  updateAlert: (id: string, patch: { title?: string; due_date?: string; lead_days?: number; done?: boolean; note?: string; recurrence?: string; category?: string | null; export_scope?: string[] | null; occurrence?: string }) =>
    req<OrgAlert>(`/org/alerts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteAlert: (id: string) =>
    req<{ ok: boolean }>(`/org/alerts/${id}`, { method: 'DELETE' }),

  // Notifications internes (relances automatiques)
  getNotifications: () =>
    req<{ notifications: any[]; unread: number }>('/org/notifications'),
  readNotification: (id: string) =>
    req<{ ok: boolean; unread: number }>('/org/notifications/read', { method: 'POST', body: JSON.stringify({ id }) }),
  readAllNotifications: () =>
    req<{ ok: boolean; unread: number }>('/org/notifications/read', { method: 'POST', body: JSON.stringify({ all: true }) }),

  // Documents
  updateDocument: (dossierId: string, docId: string, received: boolean, note?: string) =>
    req<any>(`/org/dossiers/${dossierId}/documents/${docId}`, { method: 'PATCH', body: JSON.stringify({ received, received_note: note ?? null }) }),
  setDocumentUrl: (dossierId: string, docId: string, url: string | null) =>
    req<any>(`/org/dossiers/${dossierId}/documents/${docId}`, { method: 'PATCH', body: JSON.stringify({ url }) }),
  addDocument: (dossierId: string, data: { task_id?: string | null; label: string; url?: string | null; received?: boolean }) =>
    req<OrgDocument>(`/org/dossiers/${dossierId}/documents`, { method: 'POST', body: JSON.stringify(data) }),
  uploadDocument: async (dossierId: string, taskId: string | null, files: File[]): Promise<OrgDocument[]> => {
    const fd = new FormData();
    for (const f of files) fd.append('file', f);
    if (taskId) fd.append('task_id', taskId);
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const r = await fetch(`${BASE}/org/dossiers/${dossierId}/documents/file`, { method: 'POST', headers, body: fd });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `Erreur ${r.status}`);
    }
    return r.json();
  },
  fetchDocumentBlob: async (dossierId: string, docId: string): Promise<Blob> => {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    // KV : propagation possible après écriture → 2 nouvelles tentatives sur 404
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${BASE}/org/dossiers/${dossierId}/documents/${docId}/file`, { headers });
      if (r.ok) return r.blob();
      if (r.status !== 404 || attempt === 2) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || `Erreur ${r.status}`);
      }
      await new Promise(res => setTimeout(res, 1200 * (attempt + 1)));
    }
    throw new Error('Fichier introuvable');
  },
  deleteDocument: (dossierId: string, docId: string) =>
    req<any>(`/org/dossiers/${dossierId}/documents/${docId}`, { method: 'DELETE' }),

  // Notes
  addNote: (dossierId: string, content: string) =>
    req<any>(`/org/dossiers/${dossierId}/notes`, { method: 'POST', body: JSON.stringify({ content }) }),
  updateNote: (dossierId: string, noteId: string, content: string) =>
    req<any>(`/org/dossiers/${dossierId}/notes/${noteId}`, { method: 'PATCH', body: JSON.stringify({ content }) }),
  deleteNote: (dossierId: string, noteId: string) =>
    req<any>(`/org/dossiers/${dossierId}/notes/${noteId}`, { method: 'DELETE' }),

  // Timer
  startTimer: (dossierId: string, taskId: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}/timer/start`, { method: 'POST' }),
    stopTimer: (dossierId: string, taskId: string) =>
      req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}/timer/stop`, { method: 'POST' }),
  addTaskTime: (dossierId: string, taskId: string, seconds: number, note?: string) =>
    req<any>(`/org/dossiers/${dossierId}/tasks/${taskId}/time`, { method: 'POST', body: JSON.stringify({ seconds, note }) }),
  getTimers: (dossierId: string) =>
    req<{ entries: any[]; tasks: any[] }>(`/org/dossiers/${dossierId}/timers`),
  getMyTimers: () =>
    req<{ timers: { task_id: string; started_at: string; task_label: string; dossier_id: string; client_name: string; exercice: number }[] }>('/org/me/timers'),
  // Controle d'inactivite : secondes sans sourie/clavier pendant un chrono
  // (decrementent la productivite de Mes heures)
  reportIdle: (seconds: number) =>
    req<{ ok: boolean; idle_seconds?: number; ignored?: string }>('/org/timer/idle', { method: 'POST', body: JSON.stringify({ seconds }) }),

  // Timeline
  getTimeline: (dossierId: string) => req<TimelineEvent[]>(`/org/dossiers/${dossierId}/timeline`),
  getAuditLog: (dossierId: string) => req<OrgAuditEntry[]>(`/org/dossiers/${dossierId}/audit`),

  // Expert-only
  getComptables: (exercice?: number | null) => req<OrgComptable[]>(`/org/comptables${exercice ? `?exercice=${exercice}` : ''}`),
  // Multi-AI (Parametres > IA) : statut, config et test des fournisseurs.
  // Reserves expert/manager cote serveur ; aucun secret n'est renvoye.
  getAIStatus: () => req<{
    config: {
      mode: 'auto' | 'manual';
      defaultId: string; secondaryId: string;
      disabled: string[];
      taskModels: Record<string, string>;
      anonymize: boolean; externalAllowed: boolean;
    };
    providers: { id: string; label: string; kind: string; cost: string; configured: boolean; enabled: boolean; quotaBlocked: boolean }[];
    log: { ts: string; provider: string; model: string; task: string; ms: number; ok: boolean; error?: string }[];
    allQuotasExhausted: boolean;
  }>('/ai/status'),
  saveAIConfig: (cfg: unknown) => req<any>('/ai/config', { method: 'POST', body: JSON.stringify(cfg) }),
  testAIProvider: (id: string) => req<{ ok: boolean; ms: number; model?: string; error?: string }>('/ai/test', { method: 'POST', body: JSON.stringify({ id }) }),
  getComptableDetail: (id: string) => req<any>(`/org/comptables/${id}/detail`),
  createComptable: (d: { full_name: string; email: string; password: string; role: 'comptable' | 'manager' | 'expert'; hourly_cost_cents?: number | null }) => req<any>('/org/comptables', { method: 'POST', body: JSON.stringify(d) }),
  getDossierCost: (dossierId: string) => req<{ time_cost_by_user: { user_id: string; full_name: string; role: string | null; role_label: string | null; seconds: number; hourly_cost_cents: number | null; cost_cents: number | null }[]; total_time_cost_cents: number | null; time_cost_complete: boolean }>(`/org/dossiers/${dossierId}/cost`),
  upsertDossierBilling: (dossierId: string, body: { invoiced_cents: number | null; note: string | null }) =>
    req<any>(`/org/dossiers/${dossierId}/billing`, { method: 'PUT', body: JSON.stringify(body) }),
  upsertDossierTaskNorm: (dossierId: string, taskLabel: string, norm_seconds: number | null) =>
    req<any>(`/org/dossiers/${dossierId}/norms`, { method: 'PUT', body: JSON.stringify({ task_label: taskLabel, norm_seconds }) }),
  getNormsAudit: () => req<{ id: string; user_id: string; user_name: string | null; created_at: string; dossier_id: string | null; client_name: string | null; task_label: string | null; norm_seconds: number | null }[]>('/org/norms/audit'),
  getNormsOverages: () => req<{ task_id: string; task_label: string; dossier_id: string; exercice: number | string; task_month: number | null; client_name: string; total_time_seconds: number; effective_norm: number; gap_seconds: number; over_since_days: number | null; late_reason: string | null; assigned_name: string | null; dossier_comptable_name: string | null; done_by_name: string | null; workers: string[] }[]>('/org/norms/overages'),
  toggleComptable: (id: string, isActive: boolean) =>
    req<any>(`/org/comptables/${id}`, { method: 'PATCH', body: JSON.stringify({ is_active: isActive }) }),
  updateComptable: (id: string, patch: { full_name?: string; email?: string; password?: string; role?: 'comptable' | 'manager' | 'expert'; hourly_cost_cents?: number | null }) =>
    req<any>(`/org/comptables/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  updateProfile: (patch: { full_name?: string; email?: string }) =>
    req<any>('/org/auth/me', { method: 'PATCH', body: JSON.stringify(patch) }),
  getAllDossiers: (exercice?: number | null, includeCost = false) => req<any[]>(`/org/dossiers${exercice ? `?exercice=${exercice}` : ''}${exercice ? '&' : '?'}cost=${includeCost ? '1' : '0'}`),

  // Templates
  getTemplates: () => req<OrgTemplate[]>('/org/templates'),
  createTemplate: (label: string, requiresDocument: boolean, assignedComptableId?: string | null, frequency?: OrgFrequency, month?: number | null, clientId?: string | null, normSeconds?: number | null) =>
    req<any>('/org/templates', { method: 'POST', body: JSON.stringify({ label, requires_document: requiresDocument, assigned_comptable_id: assignedComptableId || null, frequency: frequency || 'annuelle', month: month ?? null, client_id: clientId || null, norm_seconds: normSeconds ?? null, part: 'comptable' }) }),
  updateTemplate: (id: string, patch: { assigned_comptable_id?: string | null; frequency?: OrgFrequency; month?: number | null; client_id?: string | null; client_ids?: string[]; requires_document?: boolean; norm_seconds?: number | null; part?: 'entreprise' | 'comptable' }) =>
    req<any>(`/org/templates/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  // Application retroactive du modele aux dossiers encore ouverts (idempotent)
  applyTemplate: (id: string) =>
    req<{ ok: boolean; created: number; dossiers: number }>(`/org/templates/${id}/apply`, { method: 'POST' }),
  deleteTemplate: (id: string) => req<any>(`/org/templates/${id}`, { method: 'DELETE' }),
};
