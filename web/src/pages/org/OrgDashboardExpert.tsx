import { Fragment, useState, useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { orgApi, OrgComptable, OrgDossier, OrgClient, OrgVerifyTask, OrgGrantRow } from '../../lib/orgApi';
import { t } from '../../lib/orgI18n';
import ProgressDonut, { DonutLegend } from '../../components/ProgressDonut';
import { SkeletonKpiGrid, SkeletonRows } from '../../components/Skeleton';
import OrgAccountButton from '../../components/OrgAccount';
import OrgAlerts from '../../components/OrgAlerts';
import MesHeures from '../../components/MesHeures';
import TempsInterne from '../../components/TempsInterne';
import NouvellesTaches from '../../components/NouvellesTaches';
import TachesEnRetard from '../../components/TachesEnRetard';
import ComparaisonComptables from '../../components/ComparaisonComptables';
import TagsCollaboration from '../../components/TagsCollaboration';
import TagsRecus from '../../components/TagsRecus';
import { EXPORT_LABELS } from '../../lib/orgAlerts';
import { verifyRate, verifyRateTone, pendingRate, pendingVerify, elapsedLabel, VerifyCounts } from '../../lib/orgVerify';
import { useCardMin } from '../../lib/useCardMin';
import useExercice from '../../lib/useExercice';
import ExerciceSelect from '../../components/ExerciceSelect';
import ClientsImport from '../../components/ClientsImport';
import { Users, BarChart3, AlertTriangle, Search, Filter, Plus, X, Pencil, Trash2, Save, ChevronUp, ChevronDown, Hourglass, Clock, CheckCircle2, Timer, Folder, User, Download, Wrench } from 'lucide-react';

type Tab = 'comptables' | 'global' | 'heures';

// L'endpoint /org/comptables renvoie tout le personnel (pour la gestion des roles
// dans Settings) : le dashboard affiche les comptables ET le manager. Un manager a
// exactement les droits d'un expert dans ce cabinet : il faut donc pouvoir suivre
// sa presence, ses heures et son taux de validation comme ceux d'un comptable.
// Sans le manager dans cette liste, il n'apparait nulle part sur le dashboard.
const dashTeam = (cs: OrgComptable[]) => cs.filter(c => c.role === 'comptable' || c.role === 'manager');

// Export CSV client-side (separateur ';' pour Excel FR, BOM pour UTF-8)
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const buildCsv = (header: string[], rows: (string | number | null | undefined)[][]) =>
  '﻿' + [header.map(csvCell).join(';'), ...rows.map(r => r.map(csvCell).join(';'))].join('\r\n');

// Delai de validation restant (en heures, negatif = delai depasse)
const verifyBadge = (h: number | null) => {
  if (h === null) return { cls: 'bg-gray-100 text-gray-500', label: 'Sans délai' };
  if (h < 0) return { cls: 'bg-red-100 text-red-700', label: `Délai dépassé +${Math.abs(Math.round(h))} h` };
  if (h < 1) return { cls: 'bg-orange-100 text-orange-700', label: `${Math.max(1, Math.round(h * 60))} min restantes` };
  return { cls: 'bg-amber-100 text-amber-700', label: `${Math.round(h)} h restantes` };
};

// Puce « taux de verification » : Validé X% · en attente Y% (— si rien a verifier)
function VerifyRateBadge({ counts }: { counts?: VerifyCounts | null }) {
  const tone = verifyRateTone(counts);
  const rate = verifyRate(counts);
  const pending = pendingRate(counts);
  const cls = tone === 'none' ? 'bg-gray-100 text-gray-500'
    : tone === 'good' ? 'bg-emerald-50 text-emerald-700'
      : tone === 'warn' ? 'bg-amber-50 text-amber-700'
        : 'bg-orange-50 text-orange-600';
  const title = rate == null
    ? 'Rien à vérifier pour le moment'
    : `${counts!.validated} validée${counts!.validated > 1 ? 's' : ''} · ${counts!.pending} en attente — part de son travail déjà validé (tous mois confondus)`;
  return (
    <span className={`px-2 py-1 rounded-lg font-medium ${cls}`} title={title} data-testid="card-verify-rate">
      🔍 Validé {rate == null ? '—' : `${rate}%`} · en attente {pending == null ? '—' : `${pending}%`}
    </span>
  );
}

// Puce « N à vérifier » : toujours visible, meme a 0 (l'expert doit voir qu'une
// validation reste a faire) ; neutre a 0, orange des qu'il y a du travail.
function VerifyPendingBadge({ counts, fallback, comptableId }: { counts?: VerifyCounts | null; fallback?: number; comptableId: string }) {
  const pending = pendingVerify(counts, fallback);
  return (
    <span
      className={`px-2 py-1 rounded-lg font-medium ${pending > 0 ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-500'}`}
      data-testid={`unverified-comptable-${comptableId}`}
      title="Tâches rendues en attente de votre validation (tous mois confondus)"
    >
      ✅ {pending} à vérifier
    </span>
  );
}

export default function OrgDashboardExpert() {
  const navigate = useNavigate();
  // Filtres persistes dans l'URL (?tab=&q=&comptable=) : partageables + survit au refresh
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(searchParams.get('tab') === 'global' ? 'global' : 'comptables');
  const [comptables, setComptables] = useState<OrgComptable[]>([]);
  const [allDossiers, setAllDossiers] = useState<any[]>([]);
  const [globalAllDossiers, setGlobalAllDossiers] = useState<any[]>([]);
  const [hoursDossiers, setHoursDossiers] = useState<any[]>([]);
  const [hoursLoading, setHoursLoading] = useState(false);
  const [hoursComptableFilter, setHoursComptableFilter] = useState(searchParams.get('heures_comptable') || 'all');
  const [hoursSearch, setHoursSearch] = useState(searchParams.get('heures_q') || '');
  const [hoursYearFilter, setHoursYearFilter] = useState<number | 'all'>('all');
  const [taskNormHours, setTaskNormHours] = useState('');
  const [taskNormMinutes, setTaskNormMinutes] = useState('');
  const [taskNormLabel, setTaskNormLabel] = useState('');
  const [taskNormSaving, setTaskNormSaving] = useState(false);
  // Journal des ajustements de norme (audit : qui a changé quoi, quand)
  const [normsAudit, setNormsAudit] = useState<{ id: string; user_name: string | null; created_at: string; client_name: string | null; task_label: string | null; norm_seconds: number | null }[]>([]);
  // Depassements de norme : detail des taches au-dessus de leur norme effective
  const [normsOverages, setNormsOverages] = useState<{ task_id: string; task_label: string; dossier_id: string; exercice: number | string; task_month: number | null; client_name: string; total_time_seconds: number; effective_norm: number; gap_seconds: number; over_since_days: number | null; late_reason: string | null; assigned_name: string | null; dossier_comptable_name: string | null; done_by_name: string | null; workers: string[] }[]>([]);
  // Carte Depassements : deux onglets (resume dossiers / detail taches)
  const [overTab, setOverTab] = useState<'dossiers' | 'taches'>('taches');
  // Taches de depassement deja vues (localStorage) : badge « NEW » uniquement a
  // la premiere visite. L'etat est fige pour la session en cours (le badge reste
  // visible jusqu'a la prochaine ouverture) ; ensuite il est considere comme vu.
  const [seenOverages] = useState<Set<string>>(() => {
    try { return new Set<string>(JSON.parse(localStorage.getItem('eurex_overages_seen') || '[]')); } catch { return new Set<string>(); }
  });
  const applyOverages = (rows: typeof normsOverages) => {
    setNormsOverages(rows);
    if (!rows.length) return;
    try {
      const all = new Set(seenOverages);
      rows.forEach(r => all.add(r.task_id));
      const arr = Array.from(all);
      // plafond : on ne garde que les 300 derniers ids pour ne pas gonfler
      localStorage.setItem('eurex_overages_seen', JSON.stringify(arr.slice(-300)));
    } catch { /* stockage indisponible : pas de badge, sans erreur */ }
  };
  const [billingForm, setBillingForm] = useState({ amount: '', invoiced: '', collected: '', note: '' });
  const [billingDossiers, setBillingDossiers] = useState<any[]>([]);
  const [billingYear, setBillingYear] = useState<number | 'all'>('all');
  const [billingSearch, setBillingSearch] = useState('');
  const [selectedBillingDossierIds, setSelectedBillingDossierIds] = useState<string[]>([]);
  const [billingSaving, setBillingSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [allClients, setAllClients] = useState<OrgClient[]>([]);
  const [allGrants, setAllGrants] = useState<OrgGrantRow[]>([]);
  const [grantComp, setGrantComp] = useState<OrgComptable | null>(null);
  const [grantClient, setGrantClient] = useState('');
  const [grantDossiers, setGrantDossiers] = useState<OrgDossier[]>([]);
  const [grantPicked, setGrantPicked] = useState<{ id: string; client_id: string; client_name: string; exercice: number; status: string }[]>([]);
  const [grantDays, setGrantDays] = useState(7);
  const [grantReason, setGrantReason] = useState('');
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [grantNotice, setGrantNotice] = useState('');
  // Section « Renforts en cours » : masquée par défaut, bouton pour la réafficher
  const [showRenforts, setShowRenforts] = useState(false);
  useEffect(() => { if (grantNotice) setShowRenforts(true); }, [grantNotice]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState(searchParams.get('q') || '');
  const [filterComptable, setFilterComptable] = useState<string>(searchParams.get('comptable') || 'all');
  // Tâches faites par les comptables, en attente de vérification expert/manager
  const [verifyTasks, setVerifyTasks] = useState<OrgVerifyTask[]>([]);
  // Validation avec note + temps passe : le modal remplace l'ancien confirm()
  const [verifyTarget, setVerifyTarget] = useState<OrgVerifyTask | null>(null);
  const [verifyNote, setVerifyNote] = useState('');
  const [verifyComptables, setVerifyComptables] = useState<string[]>([]);
  const [verifyMins, setVerifyMins] = useState('5');
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  // New dossier modal
  const [showNewDossier, setShowNewDossier] = useState(false);
  // Modal creation de tâche globale (depuis le dashboard, choix du dossier)
  const [showNewTask, setShowNewTask] = useState(false);
  const [ntDossier, setNtDossier] = useState('');
  const [ntLabel, setNtLabel] = useState('');
  const [ntMonth, setNtMonth] = useState<number | ''>('');
  const [ntCreating, setNtCreating] = useState(false);
  // Rollover exercice (duplication des checklists vers l'annee suivante)
  const [showRollover, setShowRollover] = useState(false);
  const [roYear, setRoYear] = useState(new Date().getFullYear() + 1);
  const [roBusy, setRoBusy] = useState(false);
  const [roResult, setRoResult] = useState<{ year: number; created: any[]; closed: any[] } | null>(null);
  const [selectedClient, setSelectedClient] = useState('');
  const [newExercice, setNewExercice] = useState(new Date().getFullYear());
  const [creating, setCreating] = useState(false);
  const [newClientName, setNewClientName] = useState('');
  const [newClientMF, setNewClientMF] = useState('');
  const [newClientType, setNewClientType] = useState('');
  const [newClientExport, setNewClientExport] = useState('');
  const [newDossierComp, setNewDossierComp] = useState('');
  // Edition / suppression d'un client (expert + manager)
  const [editClient, setEditClient] = useState<OrgClient | null>(null);
  const [ecName, setEcName] = useState('');
  const [ecMF, setEcMF] = useState('');
  const [ecEmail, setEcEmail] = useState('');
  const [ecPhone, setEcPhone] = useState('');
  const [ecSaving, setEcSaving] = useState(false);
  // Carte "À vérifier" repliable (etage memorise)
  const { min: verifyMin, toggleMin: toggleVerifyMin } = useCardMin('eurex_verify_min');
  // Exercice affiche : annee courante par defaut, choix memorise (retour au n-1)
  const [exercice, setExercice] = useExercice();
  const [exercices, setExercices] = useState<number[]>([]);
  const [exportingCsv, setExportingCsv] = useState(false);
  // Export CSV de toutes les heures du cabinet (meme filtre d'exercice que les KPIs)
  const exportHeuresCabinet = async () => {
    setExportingCsv(true);
    try {
      const csv = await orgApi.exportHoursCsv({ exercice });
      orgApi.downloadCsv(csv, `heures_cabinet_${exercice || 'tout'}.csv`);
    } catch (e: any) { alert(e.message); }
    setExportingCsv(false);
  };

  // Export CSV des dossiers visibles (filtres comptable + recherche appliques)
  const exportDossiersCsv = () => {
    const rows = filteredDossiers.map(d => [
      d.client_name, d.exercice, d.comptable_name || '', d.status === 'cloture' ? 'Clôturé' : 'En cours',
      d.progress ?? '—', d.task_stats?.fait ?? '', d.task_stats?.total ?? '',
      d.task_stats?.bloque_client ?? '', unverifiedByDossier[d.id] || 0, fmtHm(d.total_time_seconds),
    ]);
    const csv = buildCsv(
      ['Client', 'Exercice', 'Comptable', 'Statut', 'Avancement %', 'Tâches faites', 'Tâches total', 'Bloquées client', 'À vérifier', 'Temps passé'],
      rows
    );
    orgApi.downloadCsv(csv, `dossiers_cabinet_${exercice || 'tout'}.csv`);
  };

  // Export CSV des tâches en attente de verification
  const exportVerifyCsv = () => {
    const rows = verifyTasks.map(vt => [
      vt.client_name, vt.exercice, vt.label, vt.done_by_name || '',
      vt.verify_due_at || '', vt.verify_left_hours ?? '', vt.due_date || '',
    ]);
    const csv = buildCsv(
      ['Client', 'Exercice', 'Tâche', 'Travaillé par', 'Échéance vérification', 'Heures restantes', 'Échéance tâche'],
      rows
    );
    orgApi.downloadCsv(csv, `taches_a_verifier_${exercice || 'tout'}.csv`);
  };

  // Persistance : ecrit les filtres dans l'URL (sans boucle : compare avant d'ecrire)
  useEffect(() => {
    const p = new URLSearchParams();
    if (tab !== 'comptables') p.set('tab', tab);
    if (search) p.set('q', search);
    if (filterComptable !== 'all') p.set('comptable', filterComptable);
    const next = p.toString();
    if (next !== searchParams.toString()) setSearchParams(p, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, search, filterComptable]);

  // Chaque route est evaluée séparément : un échec isolé ne vide pas le
  // tableau de bord. C'est arrivé en production le 2026-10-11 — les quatre
  // compteurs à zéro derrière « l'API est momentanément indisponible », alors
  // que les mêmes appels répondaient normalement une minute plus tard. Avec
  // Promise.all, une seule route en échec annulait les trois autres déjà
  // résolues, et l'utilisateur perdait une page entière pour une requête.
  // On affiche donc ce qui a répondu, et on ne signale l'erreur que si rien
  // n'est venu.
  const fetchSeqRef = useRef(0);
  const fetchDashboard = async () => {
    const seq = ++fetchSeqRef.current;
    const results = await Promise.allSettled([
      orgApi.getComptables(exercice).then(dashTeam),
      orgApi.getAllDossiers(exercice),
      orgApi.getClients(),
      orgApi.getExercices(),
      orgApi.getGrantsAll(),
    ]);
    if (seq !== fetchSeqRef.current) return;
    const [rc, rd, rcl, rex, rg] = results;
    if (rc.status === 'fulfilled') setComptables(rc.value);
    if (rd.status === 'fulfilled') setAllDossiers(rd.value);
    if (rcl.status === 'fulfilled') setAllClients(rcl.value);
    if (rg.status === 'fulfilled') setAllGrants(rg.value);
    if (rex.status === 'fulfilled') {
      const list = rex.value.exercices || [];
      setExercices(list);
      // Exercice choisi disparu (client supprime) : on retombe sur le plus recent
      if (list.length && !list.includes(exercice)) setExercice(list[0]);
    }
    results.forEach(r => { if (r.status === 'rejected') console.error(r.reason); });
    setLoadError(!results.some(r => r.status === 'fulfilled'));
    setLoading(false);
  };

  useEffect(() => { fetchDashboard(); }, [exercice]);

  useEffect(() => {
    orgApi.getAllDossiers(null).then(setGlobalAllDossiers).catch(() => setGlobalAllDossiers([]));
  }, []);

  useEffect(() => {
    if (tab !== 'heures') return;
    setHoursLoading(true);
    orgApi.getAllDossiers(null, true).then(setHoursDossiers).catch(err => {
      console.error(err);
      setHoursDossiers([]);
    }).finally(() => setHoursLoading(false));
    // Journal des ajustements de norme (audit) : chargé avec la tab
    orgApi.getNormsAudit().then(setNormsAudit).catch(() => setNormsAudit([]));
    // Depassements de norme (detail des taches) : meme chargement
    orgApi.getNormsOverages().then(applyOverages).catch(() => setNormsOverages([]));
  }, [tab]);

  // Renfort : ouvrir un acces temporaire directement depuis le dashboard (expert)
  const openRenfort = (c: OrgComptable) => {
    setGrantComp(c);
    setGrantClient('');
    setGrantDossiers([]);
    setGrantPicked([]);
    setGrantDays(7);
    setGrantReason('');
    setGrantError('');
  };

  const pickGrantClient = async (clientId: string) => {
    setGrantClient(clientId);
    setGrantDossiers([]);
    setGrantError('');
    if (!clientId) return;
    try {
      const ds = await orgApi.getClientDossiers(clientId);
      setGrantDossiers(ds);
      const already = new Set(allGrants.filter(g => g.granted_to === grantComp?.id).map(g => g.dossier_id));
      // Le dossier sur lequel ce comptable travaille en ce moment est ajoute lui aussi
      const activeDossier = grantComp?.active_timer?.dossier_id;
      // Selection multi-clients : les dossiers deja choisis sur d'autres clients sont conserves
      const clientName = allClients.find(cl => cl.id === clientId)?.name || '';
      setGrantPicked(prev => {
        const seen = new Set(prev.map(x => x.id));
        const add = ds
          .filter(d => (d.status === 'en_cours' || d.id === activeDossier) && !already.has(d.id) && !seen.has(d.id))
          .map(d => ({ id: d.id, client_id: clientId, client_name: clientName, exercice: d.exercice, status: d.status }));
        return [...prev, ...add];
      });
    } catch (err: any) {
      setGrantError(err?.message || 'Impossible de charger les dossiers du client');
    }
  };

  const submitRenfort = async () => {
    if (!grantComp || !grantPicked.length || !grantReason.trim() || grantBusy) return;
    setGrantBusy(true);
    setGrantError('');
    let ok = 0;
    const errs: string[] = [];
    for (const p of grantPicked) {
      try {
        await orgApi.createGrant(p.id, { granted_to: grantComp.id, days: grantDays, reason: grantReason.trim() });
        ok++;
      } catch (err: any) {
        const msg = String(err?.message || 'Erreur');
        if (!/d[ée]j[àa]/i.test(msg)) errs.push(msg);
      }
    }
    setGrantBusy(false);
    if (ok) {
      try { setAllGrants(await orgApi.getGrantsAll()); } catch { /* la liste se rafraichira au prochain chargement */ }
      setGrantComp(null);
      setGrantNotice('Accès ouvert à ' + ok + (ok > 1 ? ' dossiers' : ' dossier'));
    }
    if (errs.length) setGrantError(errs.join(' - '));
  };

  const revokeRenfort = async (g: OrgGrantRow) => {
    if (!confirm("Révoquer l'accès de " + (g.granted_to_name || 'ce comptable') + ' au dossier ' + g.client_name + ' (' + g.exercice + ') ?')) return;
    try {
      await orgApi.revokeGrant(g.dossier_id, g.id);
      setAllGrants(await orgApi.getGrantsAll());
    } catch (err: any) {
      alert(err?.message || 'Erreur');
    }
  };

  // Tâches non vérifiées par dossier / par comptable (depuis verifyTasks)
  const unverifiedByDossier = useMemo(() => {
    const m: Record<string, number> = {};
    for (const vt of verifyTasks) m[vt.dossier_id] = (m[vt.dossier_id] || 0) + 1;
    return m;
  }, [verifyTasks]);
  const unverifiedByComptable = useMemo(() => {
    const compOf: Record<string, string> = Object.fromEntries(allDossiers.map(d => [d.id, d.comptable_id]));
    const m: Record<string, number> = {};
    for (const vt of verifyTasks) {
      const cid = compOf[vt.dossier_id];
      if (cid) m[cid] = (m[cid] || 0) + 1;
    }
    return m;
  }, [verifyTasks, allDossiers]);

  // Presence en direct : rafraichit statut connecte + heures du jour toutes les 60s (pausé si onglet cache)
  useEffect(() => {
    const tick = () => { if (!document.hidden) orgApi.getComptables(exercice).then(cs => setComptables(dashTeam(cs))).catch(() => {}); };
    const iv = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', tick); };
    // [exercice] : le tick doit relire l'exercice AFFICHE, sinon les cartes
    // reviennent a l'ancien exercice 60 s apres un changement de selecteur.
  }, [exercice]);

  // Tâches à vérifier : indépendant du reste (un échec ne bloque pas le dashboard)
  useEffect(() => {
    const loadVerify = () => orgApi.getTasksToVerify(exercice).then(r => setVerifyTasks(r.tasks || [])).catch(() => setVerifyTasks([]));
    loadVerify();
    const iv = setInterval(() => { if (!document.hidden) loadVerify(); }, 60000);
    return () => clearInterval(iv);
  }, [exercice]);

  const verifyOne = async (vt: OrgVerifyTask) => {
    setVerifyTarget(vt);
    setVerifyNote('');
    setVerifyMins('5');
    // Par defaut : le comptable qui a travaille la tache (la verification se fait avec lui)
    setVerifyComptables(vt.done_by ? [vt.done_by] : []);
  };

  // Envoi de la validation (note facultative + temps en minutes + comptables taguees)
  const submitVerify = async () => {
    if (!verifyTarget) return;
    const mins = Number(verifyMins);
    if (!Number.isFinite(mins) || mins < 0 || mins > 120) { alert('Temps invalide (0 à 120 minutes)'); return; }
    setVerifyingId(verifyTarget.id);
    try {
      await orgApi.verifyTask(verifyTarget.dossier_id, verifyTarget.id, { note: verifyNote, minutes: mins, comptables: verifyComptables });
      setVerifyTasks(prev => prev.filter(x => x.id !== verifyTarget.id));
      setVerifyTarget(null);
    } catch (e: any) {
      alert(e.message || 'Erreur lors de la validation');
    } finally {
      setVerifyingId(null);
    }
  };

  // Retour en correction motivé : a_verifier -> en_cours + notification au comptable
  const [returnModal, setReturnModal] = useState<OrgVerifyTask | null>(null);
  const [returnReason, setReturnReason] = useState('');
  const [returnBusy, setReturnBusy] = useState(false);

  const openReturnModal = (vt: OrgVerifyTask) => {
    setReturnModal(vt);
    setReturnReason('');
  };

  const submitReturn = async () => {
    if (!returnModal) return;
    const reason = returnReason.trim();
    if (reason.length < 3) { alert('Motif requis (3 caractères minimum)'); return; }
    setReturnBusy(true);
    try {
      await orgApi.returnTask(returnModal.dossier_id, returnModal.id, reason);
      setVerifyTasks(prev => prev.filter(x => x.id !== returnModal.id));
      setReturnModal(null);
    } catch (e: any) {
      alert(e.message || 'Erreur lors du renvoi');
    } finally {
      setReturnBusy(false);
    }
  };

  // Create dossier
  const load = () => {
    setLoading(true);
    fetchDashboard();
  };

  const createDossier = async () => {
    setCreating(true);
    try {
      let clientId = selectedClient;
      // If new client, create it first
      if (selectedClient === '__new__') {
        if (!newClientName.trim()) { alert('Nom du client requis'); setCreating(false); return; }
        const newClient = await orgApi.createClient({ name: newClientName.trim(), matricule_fiscal: newClientMF.trim() || undefined, person_type: newClientType || undefined, export_status: newClientExport || undefined });
        clientId = newClient.id;
      }
      if (!clientId) return;
      if (!newDossierComp) { alert('Comptable requis : sélectionnez le comptable du dossier'); setCreating(false); return; }
      await orgApi.createDossier(clientId, newExercice, newDossierComp);
      setShowNewDossier(false);
      setSelectedClient('');
      setNewClientName('');
      setNewClientMF('');
      setNewClientType('');
      setNewClientExport('');
      setNewDossierComp('');
      setNewExercice(new Date().getFullYear());
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors de la création');
    } finally {
      setCreating(false);
    }
  };

  // Creation de tâche depuis le dashboard : choix du dossier + libellé (+ mois optionnel)
  const createGlobalTask = async () => {
    if (!ntDossier) { alert('Dossier requis : sélectionnez le dossier cible'); return; }
    if (!ntLabel.trim()) { alert('Libellé de la tâche requis'); return; }
    setNtCreating(true);
    try {
      const d = allDossiers.find(x => x.id === ntDossier);
      await orgApi.addTask(ntDossier, ntLabel.trim(), d?.comptable_id || null, ntMonth === '' ? null : Number(ntMonth));
      setShowNewTask(false);
      setNtDossier('');
      setNtLabel('');
      setNtMonth('');
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors de la création');
    } finally {
      setNtCreating(false);
    }
  };

  // Rollover : ouvre l'exercice cible pour tous les clients (checklists depuis les modeles)
  const runRollover = async () => {
    setRoBusy(true);
    setRoResult(null);
    try {
      const res = await orgApi.rolloverExercices({ year: roYear });
      setRoResult(res);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors du rollover');
    } finally {
      setRoBusy(false);
    }
  };

  // Edition / suppression d'un client (expert + manager)
  const startEditClient = (clientId: string) => {
    const cl = allClients.find(c => c.id === clientId);
    if (!cl) return;
    setEditClient(cl);
    setEcName(cl.name || '');
    setEcMF(cl.matricule_fiscal || '');
    setEcEmail(cl.contact_email || '');
    setEcPhone(cl.contact_phone || '');
  };

  const saveEditClient = async () => {
    if (!editClient) return;
    if (!ecName.trim()) { alert('Nom requis'); return; }
    setEcSaving(true);
    try {
      await orgApi.updateClientInfo(editClient.id, {
        name: ecName.trim(),
        matricule_fiscal: ecMF.trim() || null,
        contact_email: ecEmail.trim() || null,
        contact_phone: ecPhone.trim() || null,
      });
      setEditClient(null);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors de la modification');
    } finally {
      setEcSaving(false);
    }
  };

  const deleteClientById = async (clientId: string, clientName: string) => {
    if (!window.confirm(`Supprimer le client « ${clientName} » ainsi que TOUS ses dossiers, tâches et temps ? Cette action est définitive.`)) return;
    try {
      await orgApi.deleteClient(clientId);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors de la suppression');
    }
  };

  // KPIs
  const totalDossiers = allDossiers.length;
  const activeDossiers = allDossiers.filter(d => d.status === 'en_cours').length;
  // Avancement moyen : ignore les dossiers d'exercice ancien (progress null) —
  // num ET den, sinon la moyenne est fausse
  const dossiersWithProg = allDossiers.filter(d => d.progress !== null);
  const avgProgress = dossiersWithProg.length > 0
    ? Math.round(dossiersWithProg.reduce((s, d) => s + (d.progress || 0), 0) / dossiersWithProg.length * 10) / 10
    : 0;
  const blockedCount = allDossiers.filter(d => d.task_stats?.bloque_client > 0).length; // used for table badge

  // Synthese du cabinet. Tout est derive des donnees deja chargees : aucune
  // requete supplementaire, donc aucun cout D1 en plus pour plus de detail.
  const sumFait = allDossiers.reduce((s, d) => s + (d.task_stats?.fait || 0), 0);
  const sumTotal = allDossiers.reduce((s, d) => s + (d.task_stats?.total || 0), 0);
  const sumEnCours = allDossiers.reduce((s, d) => s + (d.task_stats?.en_cours || 0), 0);
  const sumBloque = allDossiers.reduce((s, d) => s + (d.task_stats?.bloque_client || 0), 0);
  const sumOverdue = comptables.reduce((s, c) => s + (c.task_stats?.overdue || 0), 0);
  const sumTime = allDossiers.reduce((s, d) => s + (d.total_time_seconds || 0), 0);
  const closedDossiers = allDossiers.filter(d => d.status === 'cloture').length;
  const onlineComptables = comptables.filter(c => c.online).length;
  const workedTodayAll = comptables.reduce((s, c) => s + (c.worked_today_seconds || 0), 0);
  const pointingToday = comptables.filter(c => (c.worked_today_seconds || 0) > 0).length;

  const filteredDossiers = allDossiers
    .filter(d => filterComptable === 'all' || d.comptable_id === filterComptable)
    .filter(d => !search || d.client_name?.toLowerCase().includes(search.toLowerCase()));

  const filteredGlobalDossiers = globalAllDossiers
    .filter(d => filterComptable === 'all' || d.comptable_id === filterComptable)
    .filter(d => !search || d.client_name?.toLowerCase().includes(search.toLowerCase()));

  const filteredHoursDossiers = hoursDossiers
    .filter(d => hoursYearFilter === 'all' || Number(d.exercice) === hoursYearFilter)
    .filter(d => hoursComptableFilter === 'all' || d.comptable_id === hoursComptableFilter)
    .filter(d => !hoursSearch || `${d.client_name || ''} ${d.comptable_name || ''}`.toLocaleLowerCase().includes(hoursSearch.toLocaleLowerCase()));
  const hoursSecondsTotal = filteredHoursDossiers.reduce((sum, d) => sum + (Number(d.total_time_seconds) || 0), 0);
  const hoursByPartTotal = filteredHoursDossiers.reduce((sum, d) => sum + (Number(d.time_by_part?.comptable) || 0) + (Number(d.time_by_part?.entreprise) || 0), 0);
  const costComplete = filteredHoursDossiers.length > 0 && filteredHoursDossiers.every(d => d.time_cost_complete);
  const costTotalCents = costComplete ? filteredHoursDossiers.reduce((sum, d) => sum + (Number(d.time_cost_cents) || 0), 0) : null;
  // Dossiers au-dessus de leur norme (resume de la carte « Depassements »), du pire au meilleur
  const overDossiers = filteredHoursDossiers
    .filter(d => Number(d.task_norm_seconds_total || 0) > 0 && Number(d.total_time_seconds || 0) > d.task_norm_seconds_total)
    .sort((a, b) => (Number(b.total_time_seconds || 0) - Number(b.task_norm_seconds_total || 0)) - (Number(a.total_time_seconds || 0) - Number(a.task_norm_seconds_total || 0)));
  // Taches du pire au meilleur (ecart ↓) — sauf celles depassees « aujourd'hui »
  // (over_since_days === 0) : elles passent en TETE de liste, la plus recente
  // meritant le regard en premier.
  const overagesSorted = [...normsOverages].sort((a, b) =>
    ((a.over_since_days === 0 ? 0 : 1) - (b.over_since_days === 0 ? 0 : 1))
    || (Number(b.gap_seconds) - Number(a.gap_seconds)));
  const fmtMoney = (cents: number | null | undefined) => cents == null ? 'à compléter' : `${(cents / 100).toFixed(2)} DT`;
  const filteredBillingDossiers = billingDossiers
    .filter(d => billingYear === 'all' || Number(d.exercice) === billingYear)
    .filter(d => !billingSearch || `${d.client_name || ''} ${d.comptable_name || ''}`.toLowerCase().includes(billingSearch.toLowerCase()));
  const selectedBilling = filteredBillingDossiers.filter(d => selectedBillingDossierIds.includes(d.id));
  const selectedBillingCost = selectedBilling.every(d => d.time_cost_complete) && selectedBilling.length
    ? selectedBilling.reduce((sum, d) => sum + (Number(d.time_cost_cents) || 0), 0) : null;
  const saveDirectBilling = async () => {
    if (!selectedBilling.length) { alert('Sélectionnez au moins une entreprise/dossier'); return; }
    const money = (s: string) => s.trim() ? Math.round(Number(s.replace(',', '.')) * 100) : null;
    const invoiced_cents = billingForm.invoiced.trim() ? money(billingForm.invoiced) : null;
    if (invoiced_cents !== null && (!Number.isSafeInteger(invoiced_cents) || invoiced_cents < 0)) { alert('Montant facturé invalide'); return; }
    setBillingSaving(true);
    try {
      await Promise.all(selectedBilling.map(d => orgApi.upsertDossierBilling(d.id, { invoiced_cents, note: billingForm.note.trim() || null })));
      const detailed = await orgApi.getAllDossiers(undefined, true);
      setBillingDossiers(detailed as any[]);
      setBillingForm({ amount: '', invoiced: '', collected: '', note: '' });
    } catch (e: any) { alert(e.message || 'Erreur en enregistrant la facturation'); }
    finally { setBillingSaving(false); }
  };
  const saveDirectNorm = async () => {
    if (!selectedBilling.length) { alert('Sélectionnez au moins une entreprise/dossier'); return; }
    const h = Number(taskNormHours || 0), m = Number(taskNormMinutes || 0);
    const norm_seconds = h * 3600 + m * 60;
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 720 || m < 0 || m > 59 || norm_seconds < 60 || norm_seconds > 86400 * 30) { alert('Norme invalide'); return; }
    const label = taskNormLabel.trim();
    if (!label) { alert('Saisissez le libellé de la tâche'); return; }
    setTaskNormSaving(true);
    try {
      await Promise.all(selectedBilling.map(d => orgApi.upsertDossierTaskNorm(d.id, label, norm_seconds)));
      const detailed = await orgApi.getAllDossiers(undefined, true);
      setBillingDossiers(detailed as any[]);
      setHoursDossiers(detailed as any[]); // le tableau « Heures & coûts » lit hoursDossiers
      orgApi.getNormsAudit().then(setNormsAudit).catch(() => {});
      orgApi.getNormsOverages().then(applyOverages).catch(() => {});
      setTaskNormLabel(''); setTaskNormHours(''); setTaskNormMinutes('');
    } catch (e: any) { alert(e.message || 'Erreur en enregistrant les normes'); }
    finally { setTaskNormSaving(false); }
  };

  // Presence comptables : heures pointees aujourd'hui / norme 8h30
  const fmtHm = (sec?: number) => {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  };
  // Mois de la tache (org_tasks.month 1..12 ; null = decembre, cf. monthInScope)
  const MONTH_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  const monthShort = (m?: number | null) => (m && m >= 1 && m <= 12 ? MONTH_SHORT[m - 1] : 'déc.');
  // Nisbet du depassement par rapport a la norme (norme 0 : pas de pourcentage)
  const overPct = (gap: number, norm: number) => (norm > 0 ? `${Math.round((Number(gap) / Number(norm)) * 100)}%` : null);
  const presMap: Record<string, OrgComptable> = Object.fromEntries(comptables.map(c => [c.id, c]));

  // Derniere connexion (last_seen_at = UTC SQLite) : "il y a 2 h", "hier a 14:32", ...
  const parseUtc = (s?: string | null) => (s ? Date.parse(String(s).replace(' ', 'T') + 'Z') : 0);
  const fmtAgo = (s?: string | null) => {
    const t = parseUtc(s);
    if (!t) return 'jamais connecté';
    const diff = Math.floor(Date.now() / 1000) - Math.floor(t / 1000);
    if (diff < 60) return "à l'instant";
    if (diff < 3600) return `il y a ${Math.floor(diff / 60)} min`;
    const local = new Date(t + 3600000); // heure locale TN (UTC+1)
    const hhmm = `${String(local.getUTCHours()).padStart(2, '0')}h${String(local.getUTCMinutes()).padStart(2, '0')}`;
    if (diff < 86400) {
      const h = Math.floor(diff / 3600);
      return h < 3 ? `il y a ${h} h ${Math.floor((diff % 3600) / 60)} min` : `il y a ${h} h`;
    }
    if (diff < 172800) return `hier à ${hhmm}`;
    if (diff < 604800) return `il y a ${Math.floor(diff / 86400)} j`;
    const d = `${String(local.getUTCDate()).padStart(2, '0')}/${String(local.getUTCMonth() + 1).padStart(2, '0')}/${local.getUTCFullYear()}`;
    return `le ${d} à ${hhmm}`;
  };
  const agoFull = (s?: string | null) => {
    const t = parseUtc(s);
    if (!t) return 'Aucune connexion enregistrée';
    const local = new Date(t + 3600000);
    return `Dernière connexion : ${local.getUTCDate()}/${local.getUTCMonth() + 1}/${local.getUTCFullYear()} ${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')} (UTC+1)`;
  };

  if (loading) return (
    <div className="space-y-4">
      <SkeletonKpiGrid count={8} />
      <SkeletonRows rows={6} cols={9} />
    </div>
  );

  return (
    <div className="space-y-4">
      {/* API indisponible : ne PAS afficher une liste vide qui ressemble a des dossiers perdus */}
      {loadError && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-700">
          <span>Chargement impossible : l'API est momentanément indisponible. Aucune donnée n'a été supprimée.</span>
          <button onClick={load} className="shrink-0 px-3 py-1.5 bg-rose-600 text-white rounded-lg hover:bg-rose-700 transition-colors">Réessayer</button>
        </div>
      )}
      {/* Export CSV des heures du cabinet + selecteur d'exercice */}
      <div className="flex items-center justify-end gap-2">
        <button
          onClick={exportHeuresCabinet}
          disabled={exportingCsv}
          data-testid="export-heures-cabinet"
          title="Exporter toutes les heures du cabinet en CSV (Excel : séparateur « ; »)"
          className="px-3 py-1.5 rounded-lg text-xs font-medium shadow-card text-gray-600 hover:text-purple-700 disabled:opacity-50 transition-colors"
        >
          {exportingCsv ? '…' : <> <Download size={12} className="inline -mt-0.5" /> Export heures</>}
        </button>
        <ExerciceSelect value={exercice} options={exercices} onChange={setExercice} allowAll />
      </div>
      {/* KPIs — vue de synthese du cabinet. Les 4 compteurs d'origine sont
          conserves a l'identique (memes couleurs, meme ordre) ; on leur ajoute
          une sous-ligne de detail, puis 4 compteurs supplementaires. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: 'Dossiers actifs', value: activeDossiers, icon: <Folder size={16} />, color: 'blue',
            sub: `${totalDossiers} au total · ${closedDossiers} clôturé${closedDossiers > 1 ? 's' : ''}` },
          { label: 'Avancement moyen', value: `${avgProgress}%`, icon: <BarChart3 size={16} />, color: 'emerald',
            sub: `${sumFait} / ${sumTotal} tâches faites` },
          { label: 'Bloqué client', value: blockedCount, icon: <AlertTriangle size={16} />, color: 'red',
            sub: `${sumBloque} tâche${sumBloque > 1 ? 's' : ''} bloquée${sumBloque > 1 ? 's' : ''}` },
          { label: 'Comptables', value: comptables.length, icon: <Users size={16} />, color: 'purple',
            sub: `${onlineComptables} en ligne` },
          { label: 'Tâches restantes', value: sumTotal - sumFait, icon: <Hourglass size={16} />, color: 'gray',
            sub: `${sumEnCours} en cours · ${sumBloque} bloquée${sumBloque > 1 ? 's' : ''}` },
          { label: 'En retard', value: sumOverdue, icon: <Clock size={16} />, color: sumOverdue > 0 ? 'red' : 'gray',
            sub: sumOverdue > 0 ? 'délais dépassés' : 'aucun retard' },
          { label: 'À vérifier', value: verifyTasks.length, icon: <CheckCircle2 size={16} />, color: 'amber',
            sub: verifyTasks.length > 0 ? 'en attente de validation' : 'rien en attente' },
          { label: "Pointé aujourd'hui", value: fmtHm(workedTodayAll), icon: <Timer size={16} />, color: 'indigo',
            sub: `${pointingToday} comptable${pointingToday > 1 ? 's' : ''} · ${fmtHm(sumTime)} cumulés` },
        ].map((kpi, i) => {
          const bgMap: Record<string, string> = {
            blue: 'bg-blue-50',
            emerald: 'bg-emerald-50',
            red: 'bg-red-50',
            purple: 'bg-purple-50',
            amber: 'bg-amber-50',
            indigo: 'bg-indigo-50',
            gray: 'bg-white',
          };
          const valMap: Record<string, string> = {
            blue: 'text-blue-700',
            emerald: 'text-emerald-700',
            red: 'text-red-700',
            purple: 'text-purple-700',
            amber: 'text-amber-700',
            indigo: 'text-indigo-700',
            gray: 'text-gray-700',
          };
          return (
            <div key={i} className={`${bgMap[kpi.color] || 'bg-white'} shadow-card rounded-xl p-4`}>
              <div className="flex items-center gap-2 mb-1">
                <span className={valMap[kpi.color] || 'text-gray-700'}>{kpi.icon}</span>
                <span className="text-xs" style={{ color: 'var(--label-2)' }}>{kpi.label}</span>
              </div>
              <p className={`text-2xl font-bold tracking-tight ${valMap[kpi.color] || 'text-gray-800'}`}>{kpi.value}</p>
              {kpi.sub && <p className="text-[11px] mt-0.5" style={{ color: 'var(--label-3)' }}>{kpi.sub}</p>}
            </div>
          );
        })}
      </div>

      {/* Nouvelles tâches — dernières tâches ajoutées aux dossiers de l'organisation */}
      <NouvellesTaches exercice={exercice} />
      {/* Tâches en retard — échéances dépassées */}
      <TachesEnRetard exercice={exercice} />
      {/* Collaboration : taches ou je suis tague (visible si tags) */}
      <TagsCollaboration />
      {/* Tags recus (collaboration) : toast temps reel */}
      <TagsRecus />

      {/* Tâches à vérifier — faites par les comptables, en attente de validation */}
      {verifyTasks.length > 0 && (
        <div data-testid="a-verifier">
          <h3 className="text-[13px] font-semibold text-gray-700 flex items-center gap-1.5 mb-1.5">
            <CheckCircle2 size={15} className="text-amber-500" />
            À vérifier
            {!verifyMin && (
              <span className="text-gray-400 font-normal">— tâches terminées par les comptables, en attente de votre validation</span>
            )}
            <span className="ml-auto text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full" data-testid="a-verifier-count">{verifyTasks.length}</span>
            <button
              onClick={exportVerifyCsv}
              title="Exporter la liste en CSV"
              data-testid="a-verifier-export-csv"
              className="px-2 py-1 rounded-lg text-[11px] font-medium text-amber-700 bg-amber-50 hover:bg-amber-100 transition-colors"
            >
              ⬇ CSV
            </button>
            <button
              onClick={toggleVerifyMin}
              title={t(verifyMin ? 'card.expand' : 'card.minimize')}
              data-testid="a-verifier-min"
              className="p-1 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
            >
              {verifyMin ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </button>
          </h3>
          {!verifyMin && (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 max-h-72 overflow-y-auto pr-1">
            {verifyTasks.map(vt => {
              const badge = verifyBadge(vt.verify_left_hours);
              return (
                <div key={vt.id} data-testid="verify-task-card" className="shadow-card rounded-lg px-3 py-2 card-hover">
                  <div className="flex items-start justify-between gap-2 mb-0.5">
                    <h4 className="font-bold text-[13px] leading-tight text-gray-800 truncate" data-testid="verify-task-label">{vt.label}</h4>
                    <span className={`shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${badge.cls}`} data-testid="verify-task-delay">{badge.label}</span>
                  </div>
                  <Link
                    to={`/cabinet/dossier/${vt.dossier_id}?task=${vt.id}`}
                    className="block text-[10px] text-gray-500 truncate hover:text-amber-700"
                    data-testid="verify-task-dossier"
                  >
                    <Folder size={10} className="inline -mt-0.5" /> {vt.client_name} · Exercice {vt.exercice}
                  </Link>
                  <p className="mt-1 text-[10px] text-purple-600 font-medium flex items-center gap-1" data-testid="verify-task-doneby">
                    <User size={10} /> Travaillé par {vt.done_by_name || '—'}
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => verifyOne(vt)}
                      disabled={verifyingId === vt.id}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-amber-100 text-amber-800 hover:bg-amber-200 disabled:opacity-50 transition-all col-span-2"
                      data-testid="verify-task-btn"
                    >
                      {verifyingId === vt.id ? 'Validation…' : '✅ Valider la vérification'}
                    </button>
                    <button
                      onClick={() => openReturnModal(vt)}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-gray-100 text-gray-600 hover:bg-red-50 hover:text-red-700 transition-all col-span-2"
                      data-testid="verify-task-return-btn"
                      title="Renvoyer la tâche en correction au comptable (motif obligatoire)"
                    >
                      ↩ Renvoyer en correction
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          )}
        </div>
      )}

      {/* Modal retour en correction motivé */}
      {returnModal && (
        <div className="modal-overlay" data-testid="return-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">↩ Renvoyer en correction</h3>
            <p className="text-xs text-gray-500 mb-3">
              « {returnModal.label} » — {returnModal.client_name} · Exercice {returnModal.exercice}
              <br />
              La tâche repassera en <strong>En cours</strong> et {returnModal.done_by_name || 'le comptable assigné'} sera notifié.
            </p>
            <textarea
              value={returnReason}
              onChange={e => setReturnReason(e.target.value)}
              rows={3}
              autoFocus
              placeholder="Motif du renvoi (ex : montants à recopier sur le justificatif, pièce manquante…)"
              className="input-field w-full p-2.5 text-sm resize-none"
              data-testid="return-reason"
            />
            <div className="flex gap-2 justify-end mt-4">
              <button
                onClick={() => setReturnModal(null)}
                className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200"
              >
                Annuler
              </button>
              <button
                onClick={submitReturn}
                disabled={returnBusy || returnReason.trim().length < 3}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                data-testid="return-submit"
              >
                {returnBusy ? 'Envoi…' : 'Renvoyer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal validation : note facultative + temps passe par l'expert */}
      {verifyTarget && (
        <div className="modal-overlay" data-testid="verify-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">✅ Valider la vérification</h3>
            <p className="text-xs text-gray-500 mb-3">
              « {verifyTarget.label} » — {verifyTarget.client_name} · Exercice {verifyTarget.exercice}
              <br />
              La tâche passera en <strong>Terminé</strong> avec un pointage du temps de validation.
            </p>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Note de validation <span className="text-gray-400 font-normal">(facultative)</span>
            </label>
            <textarea
              value={verifyNote}
              onChange={e => setVerifyNote(e.target.value)}
              rows={3}
              autoFocus
              maxLength={1000}
              placeholder="Ce qui a été vérifié, remarques…"
              className="input-field w-full p-2.5 text-sm resize-none"
              data-testid="verify-note"
            />
            <label className="block text-xs font-medium text-gray-600 mb-1 mt-3">
              Temps passé à vérifier (minutes)
            </label>
            <input
              type="number"
              min={0}
              max={120}
              step={1}
              value={verifyMins}
              onChange={e => setVerifyMins(e.target.value)}
              className="input-field w-full p-2.5 text-sm"
              data-testid="verify-mins"
            />
            <label className="block text-xs font-medium text-gray-600 mb-1 mt-3">
              Comptable(s) présent(s) à la vérification <span className="text-gray-400 font-normal">(facultatif)</span>
            </label>
            <div className="max-h-32 overflow-y-auto border border-gray-200 rounded-lg p-2 space-y-1" data-testid="verify-comptables">
              {comptables.filter(c => c.role === 'comptable' && c.is_active !== 0).map(c => (
                <label key={c.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer hover:bg-gray-50 rounded px-1">
                  <input
                    type="checkbox"
                    checked={verifyComptables.includes(c.id)}
                    onChange={e => setVerifyComptables(prev => e.target.checked ? [...prev, c.id] : prev.filter(x => x !== c.id))}
                  />
                  {c.full_name}
                </label>
              ))}
              {comptables.filter(c => c.role === 'comptable' && c.is_active !== 0).length === 0 && <span className="text-xs text-gray-400">Aucun comptable actif</span>}
            </div>
            <p className="text-[10px] text-gray-400 mt-1">Le temps saisi sera pointé pour l'expert <strong>et</strong> pour chaque comptable coché (vérification faite ensemble).</p>
            <div className="flex gap-2 justify-end mt-4">
              <button
                onClick={() => setVerifyTarget(null)}
                className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200"
              >
                Annuler
              </button>
              <button
                onClick={submitVerify}
                disabled={verifyingId === verifyTarget.id}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                data-testid="verify-submit"
              >
                {verifyingId === verifyTarget.id ? 'Validation…' : 'Valider'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mes heures (les miennes) — realises vs norme 8h30, solde net de semaine */}
      <MesHeures exercice={exercice} />
      {/* Comparaison des heures entre comptables (periode : mois choisi) */}
      <ComparaisonComptables exercice={exercice} />
      <TempsInterne />

      {/* Échéances fiscales — alertes dates butoirs */}
      <OrgAlerts />

      {/* Tabs + New dossier button */}
      <div className="flex items-center justify-between">
        <div className="flex gap-1 bg-gray-100 rounded-lg p-1 w-fit">
          {([
            { key: 'comptables' as Tab, label: t('dash.by_comptable'), icon: <Users size={14} /> },
            { key: 'global' as Tab, label: t('dash.global_view'), icon: <BarChart3 size={14} /> },
            { key: 'heures' as Tab, label: 'Heures & coûts', icon: <Timer size={14} /> },
          ]).map(t2 => (
            <button
              key={t2.key}
              data-testid={`dash-tab-${t2.key}`}
              onClick={() => setTab(t2.key)}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                tab === t2.key ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {t2.icon} {t2.label}
          </button>
        ))}
        </div>
        <div className="flex items-center gap-2">
          <OrgAccountButton />
          <ClientsImport comptables={comptables} onImported={fetchDashboard} />
          <button
            onClick={() => { setRoResult(null); setShowRollover(true); }}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 transition-all"
            data-testid="btn-rollover"
            title="Dupliquer les checklists vers le nouvel exercice"
          >
            🔄 Exercice
          </button>
          <button
            onClick={() => setShowNewTask(true)}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold btn btn-soft"
            data-testid="btn-new-task-global"
          >
            <Plus size={16} />
            Nouvelle tâche
          </button>
          <button
            onClick={() => setShowNewDossier(true)}
            className="btn btn-accent flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold"
          >
            <Plus size={16} />
            Nouveau dossier
          </button>
        </div>
      </div>

      {/* Renforts en cours : accès temporaires ouverts dans le cabinet — masqués par défaut */}
      <div className="card rounded-2xl p-4" data-testid="renforts-encours">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h3 className="text-sm font-semibold text-gray-800 flex items-center gap-2">
            <Wrench size={15} className="text-amber-600" />
            Renforts en cours
            <span className="bg-amber-50 text-amber-700 px-2 py-0.5 rounded-lg text-[11px] font-semibold">{allGrants.length}</span>
          </h3>
          <div className="flex items-center gap-3">
            {grantNotice && <span className="text-[11px] font-medium text-emerald-600" data-testid="renfort-notice">{grantNotice}</span>}
            <button
              onClick={() => setShowRenforts(v => !v)}
              data-testid="renforts-toggle"
              aria-expanded={showRenforts}
              className="text-[11px] font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 px-2.5 py-1 rounded-lg"
            >
              {showRenforts ? 'Masquer ▴' : 'Afficher ▸'}
            </button>
          </div>
        </div>
        {showRenforts && (allGrants.length === 0 ? (
          <p className="text-xs text-gray-400 mt-2" data-testid="renforts-empty">
            Aucun accès temporaire. Cliquez sur « Renfort » sur la carte d'un comptable pour lui ouvrir un ou plusieurs dossiers.
          </p>
        ) : (
          <div className="mt-3 divide-y divide-gray-100">
            {allGrants.map(g => (
              <div key={g.id} className="flex items-center gap-3 py-2 text-xs" data-testid={`renfort-row-${g.dossier_id}`}>
                <span className="font-semibold text-gray-700 truncate max-w-[220px]" title={g.client_name}>{g.client_name}</span>
                <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-lg font-medium">{g.exercice}</span>
                <span className="text-gray-500 flex items-center gap-1"><User size={12} /> {g.granted_to_name || '—'}</span>
                <span className="text-gray-400 truncate max-w-[200px]" title={g.reason || ''}>{g.reason || 'Sans motif'}</span>
                <span className="text-gray-400 ml-auto whitespace-nowrap flex items-center gap-1">
                  <Clock size={12} /> {g.days === 0 ? 'À vie' : g.expires_at ? new Date(g.expires_at.replace(' ', 'T') + 'Z').toLocaleDateString('fr-FR') : 'Sans limite'}
                </span>
                <button
                  onClick={() => revokeRenfort(g)}
                  data-testid={`renfort-revoke-${g.id}`}
                  className="text-red-600 bg-red-50 hover:bg-red-100 px-2 py-1 rounded-lg font-semibold"
                >
                  Révoquer
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>

      {/* Tab: Comptables */}
      {tab === 'comptables' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {comptables.map(c => (
            <div
              key={c.id}
              onClick={() => navigate(`/cabinet/comptable/${c.id}`)}
              className={`group card card-hover rounded-2xl p-6 cursor-pointer ${c.is_active ? '' : 'opacity-50'}`}
            >
              <div className="flex items-start gap-5">
                <div className="relative">
                  <ProgressDonut
                    fait={c.task_stats.fait}
                    enCours={c.task_stats.en_cours}
                    bloqueClient={c.task_stats.bloque_client}
                    size={128}
                  />
                  {/* Pulse ring on hover */}
                  <div className="absolute inset-0 rounded-full border-2 border-purple-400 opacity-0 group-hover:opacity-30 group-hover:animate-ping" style={{ margin: -8 }} />
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-lg font-bold text-gray-800 group-hover:text-purple-700 transition-colors">{c.full_name}</h3>
                  <p className="text-xs text-gray-400 mt-0.5">{c.email}</p>
                  <div className="flex flex-wrap items-center gap-4 mt-2 text-[11px]">
                    <span className={`flex items-center gap-1.5 font-semibold ${c.online ? 'text-emerald-600' : 'text-gray-400'}`} title={c.online ? 'Présence (activité < 3 min)' : agoFull(c.last_seen_at)}>
                      <span className={`inline-block w-2 h-2 rounded-full ${c.online ? 'bg-emerald-500 animate-pulse' : 'bg-gray-300'}`} />
                      {c.online ? 'Connecté' : <span className="text-gray-400 font-medium">Hors ligne · <span className="text-amber-600 font-semibold">{fmtAgo(c.last_seen_at)}</span></span>}
                    </span>
                    {c.norm_seconds ? (
                      <span className="text-gray-500">Aujourd'hui : <b className="text-gray-700">{fmtHm(c.worked_today_seconds)} / 8h30</b></span>
                    ) : (
                      <span className="text-gray-400 italic">Repos (samedi / dimanche){(c.worked_today_seconds || 0) > 0 ? ` · ${fmtHm(c.worked_today_seconds)} pointées` : ''}</span>
                    )}
                    {c.norm_seconds && (c.worked_today_seconds || 0) === 0 && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded-full" data-testid="no-work-badge">
                        ⚠ Aucun pointage aujourd'hui
                      </span>
                    )}
                    {/* Ce qu'elle fait maintenant : chrono en cours (tâche + durée) ou
                        rien. Affiche en permanence : « connectée » ne veut pas dire
                        « en train de travailler ». */}
                    {c.active_timer ? (
                      <Link to={c.active_timer.dossier_id ? `/cabinet/dossier/${c.active_timer.dossier_id}?task=${c.active_timer.task_id || ''}` : '#'} className="flex items-center gap-1 font-semibold text-purple-600 max-w-[240px] hover:underline" title={`${c.active_timer.task_label} · chrono actif depuis ${elapsedLabel(c.active_timer.started_at)}`}>
                        <span className="shrink-0">▶</span>
                        <span className="truncate">{c.active_timer.task_label}</span>
                        <span className="shrink-0 font-normal text-purple-400">· {elapsedLabel(c.active_timer.started_at)}</span>
                       </Link>
                    ) : (
                      <span className="text-gray-400 italic">⏸ Ne travaille pas actuellement</span>
                    )}
                  </div>
                  {c.norm_seconds ? (
                    <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden mt-1.5">
                      <div
                        className="h-full rounded-full transition-all duration-700"
                        style={{
                          width: `${Math.min(100, Math.round(((c.worked_today_seconds || 0) / (c.norm_seconds || 30600)) * 100))}%`,
                          background: (c.worked_today_seconds || 0) >= (c.norm_seconds || 30600)
                            ? 'linear-gradient(90deg,#10b981,#34d399)'
                            : (c.worked_today_seconds || 0) >= (c.norm_seconds || 30600) / 2
                              ? 'linear-gradient(90deg,#3b82f6,#60a5fa)'
                              : 'linear-gradient(90deg,#f59e0b,#fbbf24)',
                        }}
                      />
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-3 mt-3 text-xs">
                    <button
                      onClick={e => { e.stopPropagation(); navigate(`/cabinet?tab=global&comptable=${c.id}`); }}
                      title="Voir ses dossiers dans la vue globale"
                      data-testid="card-dossiers-link"
                      className="bg-blue-50 text-blue-700 px-2 py-1 rounded-lg font-medium hover:bg-blue-100 transition-colors"
                    >
                      {c.client_count} dossier{c.client_count > 1 ? 's' : ''}
                    </button>
                    <span className="bg-emerald-50 text-emerald-700 px-2 py-1 rounded-lg font-medium">
                      {c.avg_progress}%
                    </span>
                    <span
                      className="bg-gray-100 text-gray-600 px-2 py-1 rounded-lg font-medium"
                      data-testid={`card-tasks-${c.id}`}
                      title={`${c.task_stats.fait} faites · ${c.task_stats.en_cours} en cours · ${c.task_stats.bloque_client} bloquées · ${Math.max(0, c.task_stats.total - c.task_stats.fait - c.task_stats.en_cours - c.task_stats.bloque_client)} à faire`}
                    >
                      📋 {c.task_stats.fait}/{c.task_stats.total}
                    </span>
                    {/* Qualite : toujours affichee, meme sans aucune verification
                        (avant, la puce disparaissait : l'expert ne voyait pas que
                        rien n'avait encore ete valide). */}
                    <span
                      className={`px-2 py-1 rounded-lg font-medium ${
                        c.verify_stats?.score == null ? 'bg-gray-100 text-gray-500'
                        : c.verify_stats.score >= 90 ? 'bg-emerald-50 text-emerald-700'
                        : c.verify_stats.score >= 75 ? 'bg-amber-50 text-amber-700'
                        : 'bg-red-50 text-red-600'
                      }`}
                      title={c.verify_stats?.score == null
                        ? 'Aucune validation ni renvoi en correction pour le moment'
                        : `Validations vérifiées : ${c.verify_stats.verified} · Renvois en correction : ${c.verify_stats.returned}`}
                    >
                      {c.verify_stats?.score == null ? '' : c.verify_stats.score >= 90 ? '✓ ' : c.verify_stats.score >= 75 ? '⚠ ' : '↺ '}Qualité {c.verify_stats?.score == null ? '—' : `${c.verify_stats.score}%`}
                    </span>
                    {/* Taux de verification : part de son travail deja valide */}
                    <VerifyRateBadge counts={c.verify_counts} />
                    {c.task_stats.bloque_client > 0 && (
                      <span className="bg-red-50 text-red-600 px-2 py-1 rounded-lg font-medium animate-pulse">
                        🔴 {c.task_stats.bloque_client} bloqué{c.task_stats.bloque_client > 1 ? 's' : ''} client
                      </span>
                    )}
                    {/* Tâches faites pas encore validées : toujours affichee, meme a 0 */}
                    <VerifyPendingBadge counts={c.verify_counts} fallback={unverifiedByComptable[c.id]} comptableId={c.id} />
                    {(c.task_stats.overdue || 0) > 0 && (
                      <span className="bg-red-50 text-red-600 px-2 py-1 rounded-lg font-medium" data-testid={`overdue-comptable-${c.id}`} title="Tâches en retard sur ses dossiers en cours">
                        ⏰ {c.task_stats.overdue} retard{c.task_stats.overdue! > 1 ? 's' : ''}
                      </span>
                    )}
                    <button
                      onClick={e => { e.stopPropagation(); setNewDossierComp(c.id); setSelectedClient(''); setNewClientName(''); setShowNewDossier(true); }}
                      title={`Ajouter un client à ${c.full_name}`}
                      data-testid={`card-add-client-${c.id}`}
                      className="ml-auto flex items-center gap-1 text-[11px] font-semibold text-purple-600 bg-purple-50 px-2 py-1 rounded-lg hover:bg-purple-100 transition-colors"
                    >
                      <Plus size={12} /> Client
                    </button>
                    <button
                      onClick={e => { e.stopPropagation(); openRenfort(c); }}
                      title={'Ouvrir à ' + c.full_name + ' un accès temporaire à des dossiers (renfort)'}
                      data-testid={`card-renfort-${c.id}`}
                      className="flex items-center gap-1 text-[11px] font-semibold text-amber-700 bg-amber-50 px-2 py-1 rounded-lg hover:bg-amber-100 transition-colors"
                    >
                      <Wrench size={12} /> Renfort
                    </button>
                  </div>
                </div>
              </div>
              <DonutLegend
                fait={c.task_stats.fait}
                enCours={c.task_stats.en_cours}
                bloqueClient={c.task_stats.bloque_client}
                className="mt-4 pt-4 border-t border-gray-100"
              />
            </div>
          ))}
        </div>
      )}

      {/* Tab: Global view */}
      {tab === 'global' && (
        <div className="space-y-3">
          {/* Filters */}
          <div className="flex items-center gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Rechercher un client..."
                className="input-field w-full pl-9 pr-3 py-2 text-sm"
              />
            </div>
            <select
              value={filterComptable}
              onChange={e => setFilterComptable(e.target.value)}
              className="input-sm px-3 py-2 text-sm"
            >
              <option value="all">Tous les comptables</option>
              {comptables.map(c => (
                <option key={c.id} value={c.id}>{c.full_name}</option>
              ))}
            </select>
            <button
              onClick={exportDossiersCsv}
              title="Exporter les dossiers affichés en CSV"
              data-testid="dossiers-export-csv"
              className="px-3 py-2 rounded-lg text-sm font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 transition-colors whitespace-nowrap"
            >
              ⬇ CSV ({filteredGlobalDossiers.length})
            </button>
          </div>

          {/* Dossier list */}
          <div className="card rounded-2xl overflow-hidden shadow-sm">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50/50">
                  <th className="text-left px-5 py-3.5 font-semibold text-gray-600">Client</th>
                  <th className="text-left px-5 py-3.5 font-semibold text-gray-600">Exercice</th>
                  <th className="text-left px-5 py-3.5 font-semibold text-gray-600">Comptable</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">Avancement</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">Tâches</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">Temps passé</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">Statut</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">Bloqué client</th>
                  <th className="text-center px-5 py-3.5 font-semibold text-gray-600">À vérifier</th>
                </tr>
              </thead>
              <tbody>
                {filteredGlobalDossiers.map(d => (
                  <tr key={d.id} data-testid="dossier-row" className="border-b border-gray-50 hover:bg-purple-50/30 transition-all duration-200">
                    <td className="px-5 py-4">
                      <Link to={`/cabinet/dossier/${d.id}`} className="font-semibold text-purple-700 hover:text-purple-900 hover:underline transition-colors">
                        {d.client_name}
                      </Link>
                      {d.export_status && (
                        <span className="ml-2 inline-block align-middle text-[10px] font-semibold text-cyan-700 bg-cyan-50 px-1.5 py-0.5 rounded-full" title="Statut export du client">
                          {EXPORT_LABELS[d.export_status] || d.export_status}
                        </span>
                      )}
                      {d.client_id && (
                        <span className="ml-2 inline-flex align-middle gap-1">
                          <button
                            onClick={() => startEditClient(d.client_id)}
                            title="Modifier le client"
                            className="p-1 rounded-md text-gray-400 hover:text-purple-600 hover:bg-purple-50 transition-colors"
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            onClick={() => deleteClientById(d.client_id, d.client_name)}
                            title="Supprimer le client et ses dossiers"
                            className="p-1 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                          >
                            <Trash2 size={13} />
                          </button>
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-gray-500 font-mono">{d.exercice}</td>
                    <td className="px-5 py-4 text-gray-600">
                      {d.comptable_name || '—'}
                      {d.comptable_id && presMap[d.comptable_id] && (
                        <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-gray-400" title={presMap[d.comptable_id].online ? "Heures pointées aujourd'hui (norme 8h30 du lundi au vendredi)" : agoFull(presMap[d.comptable_id].last_seen_at)}>
                          <span className={`inline-block w-1.5 h-1.5 rounded-full ${presMap[d.comptable_id].online ? 'bg-emerald-500' : 'bg-gray-300'}`} />
                          {presMap[d.comptable_id].norm_seconds
                            ? `${fmtHm(presMap[d.comptable_id].worked_today_seconds)} / 8h30`
                            : ((presMap[d.comptable_id].worked_today_seconds || 0) > 0 ? `${fmtHm(presMap[d.comptable_id].worked_today_seconds)} (repos)` : 'Repos')}
                          {!presMap[d.comptable_id].online && (
                            <span className="text-amber-600 font-medium">· {fmtAgo(presMap[d.comptable_id].last_seen_at)}</span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-4">
                      {d.progress === null ? (
                        <span className="block text-center text-xs font-semibold text-gray-400" data-testid="dossier-progress-none">—</span>
                      ) : (
                        <div className="flex items-center gap-3 justify-center">
                          <div className="w-24 bg-gray-100 rounded-full h-2.5 overflow-hidden">
                            <div
                              className="h-2.5 rounded-full transition-all duration-1000 ease-out"
                              style={{
                                width: `${d.progress || 0}%`,
                                background: d.progress >= 80 ? 'linear-gradient(90deg, #10b981, #34d399)' : d.progress >= 40 ? 'linear-gradient(90deg, #3b82f6, #60a5fa)' : 'linear-gradient(90deg, #f59e0b, #fbbf24)',
                                boxShadow: d.progress >= 80 ? '0 0 8px #10b98140' : d.progress >= 40 ? '0 0 8px #3b82f640' : '0 0 8px #f59e0b40',
                              }}
                            />
                          </div>
                          <span className="text-xs font-bold text-gray-700 w-10 text-right">{d.progress || 0}%</span>
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-4 text-center text-xs whitespace-nowrap">
                      <span className="font-semibold text-gray-800">{d.task_stats?.fait ?? 0}</span>
                      <span className="text-gray-400"> / {d.task_stats?.total ?? 0}</span>
                      {(d.task_stats?.bloque_client || 0) > 0 && (
                        <span className="ml-1 font-semibold text-red-600" title={`${d.task_stats.bloque_client} tâche(s) bloquée(s) par le client`}>
                          ({d.task_stats.bloque_client} ⛔)
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-center text-xs text-gray-600 font-mono whitespace-nowrap">
                      {fmtHm(d.total_time_seconds)}
                    </td>
                    <td className="px-5 py-4 text-center">
                      {d.status === 'cloture' && (
                        <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-emerald-100 text-emerald-700">
                          {t('status.cloture')}
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-center">
                      {d.task_stats?.bloque_client > 0 && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-red-100 text-red-700 text-[11px] font-semibold animate-pulse">
                          <AlertTriangle size={11} />
                          {d.task_stats.bloque_client}
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-center">
                      {(unverifiedByDossier[d.id] || 0) > 0 && (
                        <Link
                          to={`/cabinet/dossier/${d.id}`}
                          data-testid="unverified-dossier"
                          title={`${unverifiedByDossier[d.id]} tâche(s) en attente de vérification`}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-[11px] font-semibold hover:bg-amber-200 transition-colors"
                        >
                          ✅ {unverifiedByDossier[d.id]}
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'heures' && (
        <section className="space-y-4" data-testid="cabinet-hours-dashboard">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="card rounded-xl p-4"><p className="text-xs text-gray-500">Dossiers affichés</p><p className="text-2xl font-bold">{filteredHoursDossiers.length}</p></div>
            <div className="card rounded-xl p-4"><p className="text-xs text-gray-500">Temps imputé — Comptable</p><p className="text-2xl font-bold font-mono">{fmtHm(hoursByPartTotal)}</p></div>
            <div className="card rounded-xl p-4"><p className="text-xs text-gray-500">Coût du temps pointé</p><p className="text-2xl font-bold text-emerald-700">{fmtMoney(costTotalCents)}</p><p className="text-[11px] text-gray-400 mt-1">Calculé à partir du coût horaire défini pour chaque intervenant.</p></div>
          </div>
          <div className="card rounded-xl p-3 flex flex-wrap items-center gap-3">
            <input type="search" value={hoursSearch} onChange={e => setHoursSearch(e.target.value)} placeholder="Chercher dossier ou comptable" className="input-field text-sm min-w-[220px] flex-1" aria-label="Chercher dossier ou comptable" />
            <select value={hoursYearFilter} onChange={e => setHoursYearFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))} className="input-sm px-3 py-2 text-sm" aria-label="Filtrer par exercice">
              <option value="all">Tous exercices chargés</option>
              {[...new Set(hoursDossiers.map(d => Number(d.exercice)))].sort((a, b) => b - a).map(y => <option key={y} value={y}>{y}</option>)}
            </select>
            <select value={hoursComptableFilter} onChange={e => setHoursComptableFilter(e.target.value)} className="input-sm px-3 py-2 text-sm" aria-label="Filtrer par comptable">
              <option value="all">Toute l’équipe</option>
              {comptables.map(c => <option key={c.id} value={c.id}>{c.full_name}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
            <div className="card rounded-xl p-4 space-y-2" data-testid="dashboard-direct-billing">
              <h3 className="text-sm font-semibold">Facturation client — saisie directe</h3>
              <p className="text-[11px] text-gray-500">{selectedBilling.length} dossier(s) sélectionné(s). Choisissez les clients dans la liste ci-dessous et indiquez le montant facturé.</p>
              <div className="grid grid-cols-1 gap-2">
                <input type="number" min="0" step="0.01" value={billingForm.invoiced} onChange={e => setBillingForm({ ...billingForm, invoiced: e.target.value })} className="input-field text-sm" placeholder="Facturé DT" aria-label="Facturé DT dashboard" />
                <input type="text" maxLength={300} value={billingForm.note} onChange={e => setBillingForm({ ...billingForm, note: e.target.value })} className="input-field text-sm" placeholder="Note (optionnelle)" aria-label="Note facturation dashboard" />
              </div>
              <button onClick={saveDirectBilling} disabled={!selectedBilling.length || billingSaving} className="btn btn-accent px-3 py-2 text-xs disabled:opacity-50">{billingSaving ? 'Enregistrement…' : 'Enregistrer sur les dossiers sélectionnés'}</button>
            </div>
            <div className="card rounded-xl p-4 space-y-2" data-testid="dashboard-direct-norm">
              <h3 className="text-sm font-semibold">Norme de tâche par entreprise</h3>
              <p className="text-[11px] text-gray-500">Applique une durée de référence à la tâche nommée pour chaque dossier sélectionné.</p>
              <div className="grid grid-cols-3 gap-2">
                <input type="text" value={taskNormLabel} onChange={e => setTaskNormLabel(e.target.value)} className="input-field text-sm col-span-3" placeholder="Libellé exact de la tâche" aria-label="Libellé tâche norme entreprise" />
                <input type="number" min="0" max="720" value={taskNormHours} onChange={e => setTaskNormHours(e.target.value)} className="input-field text-sm" placeholder="Heures" aria-label="Heures norme entreprise" />
                <input type="number" min="0" max="59" value={taskNormMinutes} onChange={e => setTaskNormMinutes(e.target.value)} className="input-field text-sm" placeholder="Minutes" aria-label="Minutes norme entreprise" />
                <span className="text-[11px] text-gray-500 self-center">temps prévu / tâche</span>
              </div>
              <button onClick={saveDirectNorm} disabled={!selectedBilling.length || taskNormSaving} className="px-3 py-2 text-xs rounded-lg bg-indigo-600 text-white disabled:opacity-50">{taskNormSaving ? 'Enregistrement…' : 'Appliquer la norme aux dossiers sélectionnés'}</button>
              {/* Traçabilité : qui a ajusté quelle norme, quand (org_audit_log) */}
              <div className="border-t pt-2 space-y-1" data-testid="norms-audit-journal">
                <p className="text-[11px] font-semibold text-gray-600">Derniers ajustements de norme <span className="font-normal text-gray-400">(journal d'audit)</span></p>
                {normsAudit.length === 0 ? (
                  <p className="text-[11px] text-gray-400">Aucun ajustement enregistré.</p>
                ) : (
                  <ul className="max-h-40 space-y-1 overflow-y-auto">
                    {normsAudit.map(e => (
                      <li key={e.id} className="text-[11px] text-gray-600 flex flex-wrap gap-x-1.5" data-testid="norm-audit-entry">
                        <span className="text-gray-400">{e.created_at ? new Date(String(e.created_at).replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { timeZone: 'Africa/Tunis' }) : ''}</span>
                        <b>{e.user_name || '—'}</b>
                        <span>· {e.client_name || 'dossier supprimé'} ·</span>
                        <span className="font-medium text-gray-700">{e.task_label || '—'}</span>
                        <span>→ {e.norm_seconds == null ? 'réinitialisé au modèle' : `${Math.floor(e.norm_seconds / 3600)}h${String(Math.floor((e.norm_seconds % 3600) / 60)).padStart(2, '0')}`}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
          {/* Depassements de norme — partie separee : deux onglets (dossiers / taches), texte agrandi */}
          <div className="card rounded-xl p-5 space-y-4" data-testid="norms-overages-card">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h3 className="text-base font-semibold flex items-center gap-2">
                <AlertTriangle size={16} className="text-red-600" />
                Dépassements de norme
                <span className="text-sm font-normal text-gray-500">({overDossiers.length} dossier(s) · {normsOverages.length} tâche(s))</span>
              </h3>
              <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
                <button
                  onClick={() => setOverTab('dossiers')}
                  data-testid="overages-tab-dossiers"
                  aria-pressed={overTab === 'dossiers'}
                  className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${overTab === 'dossiers' ? 'bg-white text-red-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                >
                  Dossiers ({overDossiers.length})
                </button>
                <button
                  onClick={() => setOverTab('taches')}
                  data-testid="overages-tab-taches"
                  aria-pressed={overTab === 'taches'}
                  className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${overTab === 'taches' ? 'bg-white text-red-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                >
                  Tâches ({normsOverages.length})
                </button>
              </div>
            </div>
            {overDossiers.length === 0 && normsOverages.length === 0 ? (
              <p className="text-sm text-emerald-700" data-testid="norms-overages-empty">✓ Aucun dépassement de norme pour l'instant.</p>
            ) : overTab === 'dossiers' ? (
              <div data-testid="norms-overages-dossiers">
                {overDossiers.length === 0 ? (
                  <p className="text-sm text-gray-400">Aucun dossier en dépassement — le total du dossier reste dans les normes (seules certaines tâches dépassent, voir l'onglet Tâches).</p>
                ) : (
                  <ul className="max-h-72 divide-y divide-gray-100 overflow-y-auto">
                    {overDossiers.map(d => (
                      <li key={d.id} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="norms-overage-dossier">
                        <Link to={`/cabinet/dossier/${d.id}`} className="font-semibold text-purple-700 hover:underline">{d.client_name}</Link>
                        <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-lg text-xs font-medium">{d.exercice}</span>
                        <span className="font-mono text-gray-600">{fmtHm(d.total_time_seconds)} / {fmtHm(d.task_norm_seconds_total)}</span>
                        <span className="font-bold text-red-700">⚠ +{fmtHm(Number(d.total_time_seconds || 0) - Number(d.task_norm_seconds_total || 0))}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div data-testid="norms-overages-tasks">
                {normsOverages.length === 0 ? (
                  <p className="text-sm text-gray-400">Aucune tâche en dépassement.</p>
                ) : (
                  <ul className="max-h-72 divide-y divide-gray-100 overflow-y-auto">
                    {overagesSorted.map(t => (
                      <li key={t.task_id} className="py-2.5 text-sm" data-testid="norms-overage-task">
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <Link to={`/cabinet/dossier/${t.dossier_id}`} className="font-semibold text-purple-700 hover:underline">{t.client_name}</Link>
                          <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-lg text-xs font-medium">{t.exercice}</span>
                          <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-lg text-xs font-medium" data-testid="norms-overage-month">{monthShort(t.task_month)}</span>
                          <span className="font-semibold text-gray-800">{t.task_label}</span>
                          {!seenOverages.has(t.task_id) && <span className="bg-red-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded" data-testid="norms-overage-new">NEW</span>}
                          <span className="font-mono text-gray-600">{fmtHm(t.total_time_seconds)} / {fmtHm(t.effective_norm)}</span>
                          <span className="font-bold text-red-700">⚠ +{fmtHm(t.gap_seconds)}</span>
                          {overPct(t.gap_seconds, t.effective_norm) && <span className="font-semibold text-red-600" data-testid="norms-overage-pct">({overPct(t.gap_seconds, t.effective_norm)})</span>}
                          {t.over_since_days !== null && t.over_since_days !== undefined && (
                            <span className="text-gray-500" data-testid="norms-overage-since">📅 {t.over_since_days === 0 ? "aujourd'hui" : `depuis ${t.over_since_days}j`}</span>
                          )}
                        </span>
                        <span className="mt-1 flex flex-wrap gap-x-4 text-xs text-gray-500" data-testid="norms-overage-who">
                          <span>👤 Assigné : {t.assigned_name || t.dossier_comptable_name || '—'}{!t.assigned_name && t.dossier_comptable_name ? ' (dossier)' : ''}</span>
                          <span>⏱ Pointé : {t.workers.length ? t.workers.join(', ') : '—'}</span>
                          <span>✓ Terminé : {t.done_by_name || '—'}</span>
                          {t.late_reason && <span className="text-amber-700 font-medium" data-testid="norms-overage-reason">🕐 {t.late_reason}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
          <div className="card rounded-2xl overflow-x-auto">
            <table className="w-full text-sm min-w-[980px]">
              <thead><tr className="border-b bg-gray-50 text-left text-xs text-gray-600"><th className="px-4 py-3">✓</th><th className="px-4 py-3">Dossier</th><th className="px-4 py-3">Comptable assigné</th><th className="px-4 py-3 text-right">Temps total</th><th className="px-4 py-3 text-right">Norme</th><th className="px-4 py-3 text-right">Écart</th><th className="px-4 py-3 text-right">Coût du temps</th><th className="px-4 py-3 text-right">Facturé</th><th className="px-4 py-3 text-center">Détail</th></tr></thead>
              <tbody>
                {hoursLoading ? <tr><td colSpan={9} className="p-6 text-center text-gray-400">Chargement des heures…</td></tr>
                  : filteredHoursDossiers.length === 0 ? <tr><td colSpan={9} className="p-6 text-center text-gray-400">Aucun dossier pour ce filtre.</td></tr>
                    : filteredHoursDossiers.map(d => (
                      <Fragment key={d.id}>
                      <tr className="border-b last:border-0 hover:bg-purple-50/30" data-testid="hours-dossier-row">
                        <td className="px-4 py-3"><input type="checkbox" aria-label={`Sélectionner ${d.client_name}`} checked={selectedBillingDossierIds.includes(d.id)} onChange={e => setSelectedBillingDossierIds(e.target.checked ? [...new Set([...selectedBillingDossierIds, d.id])] : selectedBillingDossierIds.filter(x => x !== d.id))} /></td>
                        <td className="px-4 py-3"><Link to={`/cabinet/dossier/${d.id}`} className="font-semibold text-purple-700 hover:underline">{d.client_name}</Link><span className="ml-2 text-xs text-gray-400">{d.exercice}</span></td>
                        <td className="px-4 py-3 text-gray-600">{d.comptable_name || '—'}</td>
                        <td className="px-4 py-3 text-right font-mono">{fmtHm(d.total_time_seconds)}</td>
                        <td className="px-4 py-3 text-right font-mono text-indigo-700" data-testid="hours-dossier-norm">{d.task_norm_seconds_total > 0 ? fmtHm(d.task_norm_seconds_total) : '—'}</td>
                        <td className="px-4 py-3 text-right" data-testid="hours-dossier-gap">
                          {d.task_norm_seconds_total > 0 ? (
                            Number(d.total_time_seconds || 0) > d.task_norm_seconds_total
                              ? <span className="font-semibold text-red-700" title="Temps total au-dessus de la norme du dossier">⚠ +{fmtHm(Number(d.total_time_seconds) - d.task_norm_seconds_total)} au-dessus</span>
                              : <span className="text-emerald-700" title="Temps restant avant la norme du dossier">{fmtHm(d.task_norm_seconds_total - Number(d.total_time_seconds || 0))} restants</span>
                          ) : '—'}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-emerald-700">{fmtMoney(d.time_cost_cents)}</td>
                        <td className="px-4 py-3 text-right">{fmtMoney(d.billing?.invoiced_cents)}</td>
                        <td className="px-4 py-3 text-center"><Link to={`/cabinet/dossier/${d.id}`} className="text-xs text-blue-700 hover:underline">Dossier</Link></td>
              </tr>
              {d.time_by_person?.length > 0 && (
                <tr key={`${d.id}-people`} className="border-b bg-gray-50/60" data-testid="hours-person-detail">
                  <td colSpan={9} className="px-6 py-2">
                    <div className="flex flex-wrap gap-x-6 gap-y-1 text-[11px] text-gray-600">
                      {(d.time_by_person as { user_id: string; full_name: string; role: string; seconds: number; cost_cents: number | null }[]).map(p => <span key={p.user_id}><b>{p.full_name}</b> ({p.role}) · {fmtHm(p.seconds)} · {fmtMoney(p.cost_cents)}</span>)}
                    </div>
                  </td>
                </tr>
                    )}
                    </Fragment>
                  ))}
              </tbody>
            </table>
          </div>
          {!costComplete && filteredHoursDossiers.length > 0 && <p className="text-xs text-amber-700">Le total reste incomplet tant qu’un collaborateur ayant pointé du temps n’a pas de coût horaire configuré.</p>}
        </section>
      )}

      {/* Modal: Renfort — ouvrir des dossiers à un comptable */}
      {grantComp && (
        <div className="modal-overlay" onClick={() => { if (!grantBusy) setGrantComp(null); }}>
          <div className="bg-white rounded-2xl shadow-modal animate-rise w-full max-w-lg p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-bold text-gray-800 flex items-center gap-2">
                  <Wrench size={18} className="text-amber-600" />
                  Renfort
                </h3>
                <p className="text-xs text-gray-500 mt-1">Ouvrir des dossiers à <b className="text-gray-700">{grantComp.full_name}</b></p>
              </div>
              <button onClick={() => setGrantComp(null)} disabled={grantBusy} className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors">
                <X size={18} className="text-gray-500" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Client</label>
                <select
                  value={grantClient}
                  onChange={e => pickGrantClient(e.target.value)}
                  className="input-field w-full px-4 py-2.5 text-sm"
                  data-testid="renfort-client"
                >
                  <option value="">— Sélectionner un client —</option>
                  {allClients.slice().sort((a, b) => a.name.localeCompare(b.name)).map(cl => (
                    <option key={cl.id} value={cl.id}>{cl.name}</option>
                  ))}
                </select>
              </div>

              {grantClient && (
                <div>
                  <label className="text-sm font-medium text-gray-700 mb-1 block">
                    Dossiers à ouvrir <span className="font-normal text-gray-400">(changez de client pour en ajouter d'autres)</span>
                  </label>
                  {grantDossiers.length === 0 ? (
                    <p className="text-xs text-gray-400">Aucun dossier pour ce client.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {grantDossiers.map(d => {
                        const opened = allGrants.some(g => g.granted_to === grantComp.id && g.dossier_id === d.id);
                        const on = grantPicked.some(x => x.id === d.id);
                        const label = d.status === 'en_cours' ? 'en cours' : d.status === 'cloture' ? 'clôturé' : d.status;
                        return (
                          <button
                            key={d.id}
                            type="button"
                            disabled={opened}
                            onClick={() => setGrantPicked(prev => on
                              ? prev.filter(x => x.id !== d.id)
                              : [...prev, { id: d.id, client_id: grantClient, client_name: allClients.find(cl => cl.id === grantClient)?.name || '', exercice: d.exercice, status: d.status }])}
                            data-testid={`renfort-dossier-${d.id}`}
                            className={
                              opened ? 'px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-50 text-amber-700 cursor-not-allowed'
                                : on ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500 text-white'
                                  : 'px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-600 hover:bg-gray-200'
                            }
                          >
                            {d.exercice} · {label}{d.id === grantComp.active_timer?.dossier_id ? ' · en cours' : ''}{opened ? ' · déjà ouvert' : ''}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {grantPicked.length > 0 && (
                <div data-testid="renfort-selected">
                  <label className="text-sm font-medium text-gray-700 mb-1 block">Sélection ({grantPicked.length})</label>
                  <div className="flex flex-wrap gap-2">
                    {grantPicked.map(p => (
                      <span key={p.id} className="flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-50 text-amber-800 text-xs font-medium">
                        {p.client_name} · {p.exercice}
                        <button
                          type="button"
                          onClick={() => setGrantPicked(prev => prev.filter(x => x.id !== p.id))}
                          data-testid={`renfort-remove-${p.id}`}
                          className="text-amber-600 hover:text-amber-900"
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-medium text-gray-700 mb-1 block">Durée</label>
                  <select value={grantDays} onChange={e => setGrantDays(Number(e.target.value))} className="input-field w-full px-4 py-2.5 text-sm" data-testid="renfort-days">
                    {[
                      { d: 1, label: '1 jour' },
                      { d: 3, label: '3 jours' },
                      { d: 7, label: '7 jours' },
                      { d: 14, label: '14 jours' },
                      { d: 30, label: '1 mois' },
                      { d: 180, label: '6 mois' },
                      { d: 365, label: '1 an' },
                      { d: 0, label: 'À vie' },
                    ].map(o => <option key={o.d} value={o.d}>{o.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-sm font-medium text-gray-700 mb-1 block">Motif</label>
                  <input
                    value={grantReason}
                    onChange={e => setGrantReason(e.target.value)}
                    placeholder="Ex : absence, surcharge…"
                    className="input-field w-full px-4 py-2.5 text-sm"
                    data-testid="renfort-reason"
                  />
                </div>
              </div>

              {grantError && <p className="text-xs text-red-600" data-testid="renfort-error">{grantError}</p>}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button onClick={() => setGrantComp(null)} disabled={grantBusy} className="btn btn-ghost px-4 py-2 text-sm">Annuler</button>
              <button
                onClick={submitRenfort}
                disabled={grantBusy || grantPicked.length === 0 || !grantReason.trim()}
                className="btn btn-orange flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-40"
                data-testid="renfort-submit"
              >
                <Wrench size={15} />
                {grantBusy ? 'Ouverture…' : `Ouvrir ${grantPicked.length || ''}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Nouveau dossier */}
      {showNewDossier && (
        <div className="modal-overlay">
          <div className="bg-white rounded-2xl shadow-modal animate-rise w-full max-w-md p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-800 flex items-center gap-2">
                <Plus size={20} className="text-purple-600" />
                Nouveau dossier
              </h3>
              <button onClick={() => { setShowNewDossier(false); setSelectedClient(''); setNewClientName(''); setNewClientType(''); setNewDossierComp(''); }} className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors">
                <X size={18} className="text-gray-500" />
              </button>
            </div>

            <div className="space-y-3">
              {/* Client: select existing or type new */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Client</label>
                <div className="space-y-2">
                  <select
                    value={selectedClient === '__new__' ? '__new__' : selectedClient}
                    onChange={e => {
                      if (e.target.value === '__new__') {
                        setSelectedClient('__new__');
                        setNewDossierComp('');
                      } else {
                        setSelectedClient(e.target.value);
                        setNewClientName('');
                        const cl = allClients.find(c => c.id === e.target.value);
                        setNewDossierComp(cl?.assigned_comptable_id || '');
                      }
                    }}
                    className="input-field w-full px-4 py-2.5 text-sm"
                  >
                    <option value="">— Sélectionner un client existant —</option>
                    {allClients.map(c => (
                      <option key={c.id} value={c.id}>{c.name} {c.matricule_fiscal ? `(${c.matricule_fiscal})` : ''}</option>
                    ))}
                    <option value="__new__">✨ Nouveau client...</option>
                  </select>

                  {selectedClient === '__new__' && (
                    <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 space-y-2">
                      <input
                        autoFocus
                        value={newClientName}
                        onChange={e => setNewClientName(e.target.value)}
                        placeholder="Nom du client *"
                        className="w-full border border-purple-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent outline-none bg-white"
                      />
                      <input
                        value={newClientMF}
                        onChange={e => setNewClientMF(e.target.value)}
                        placeholder="Matricule fiscal (optionnel)"
                        className="w-full border border-purple-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent outline-none bg-white"
                      />
                      <select
                        value={newClientType}
                        onChange={e => setNewClientType(e.target.value)}
                        title="Type de client"
                        className="w-full border border-purple-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent outline-none bg-white"
                      >
                        <option value="">— Type de client (optionnel) —</option>
                        <option value="morale">🏢 Personne morale</option>
                        <option value="physique">👤 Personne physique</option>
                      </select>
                      <select
                        value={newClientExport}
                        onChange={e => setNewClientExport(e.target.value)}
                        title="Statut export du client"
                        className="w-full border border-cyan-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-cyan-500 focus:border-transparent outline-none bg-white"
                      >
                        <option value="">🌍 Statut export (optionnel) —</option>
                        <option value="exportatrice">{t('alerts.export_exportatrice')}</option>
                        <option value="semi_exportatrice">{t('alerts.export_semi')}</option>
                        <option value="non_exportatrice">{t('alerts.export_non')}</option>
                      </select>
                    </div>
                  )}
                </div>
              </div>

              {/* Exercice */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">Exercice</label>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setNewExercice(y => y - 1)}
                    className="px-3 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600 font-bold transition-colors"
                  >
                    −
                  </button>
                  <input
                    type="number"
                    value={newExercice}
                    onChange={e => setNewExercice(Number(e.target.value))}
                    className="input-field flex-1 text-center px-4 py-2.5 text-lg font-bold text-gray-800"
                  />
                  <button
                    onClick={() => setNewExercice(y => y + 1)}
                    className="px-3 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600 font-bold transition-colors"
                  >
                    +
                  </button>
                </div>
              </div>

              {/* Comptable assigné (obligatoire) */}
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1 block">
                  Comptable <span className="text-red-500">*</span>
                </label>
                <select
                  value={newDossierComp}
                  onChange={e => setNewDossierComp(e.target.value)}
                  className="input-field w-full px-4 py-2.5 text-sm"
                >
                  <option value="">— Sélectionner un comptable —</option>
                  {comptables.filter(c => c.is_active).map(c => (
                    <option key={c.id} value={c.id}>{c.full_name}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              <button
                onClick={createDossier}
                disabled={(!selectedClient && !newClientName.trim()) || !newDossierComp || creating}
                className="flex-1 py-2.5 rounded-xl text-sm font-semibold btn btn-accent hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
              >
                {creating ? 'Création...' : 'Créer le dossier'}
              </button>
              <button
                onClick={() => { setShowNewDossier(false); setSelectedClient(''); setNewClientName(''); }}
                className="px-5 py-2.5 rounded-xl text-sm font-medium bg-gray-100 text-gray-600 hover:bg-gray-200 transition-all"
              >
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Modifier un client (expert + manager) */}
      {editClient && (
        <div className="modal-overlay">
          <div className="bg-white rounded-2xl shadow-modal animate-rise w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-800 flex items-center gap-2">
                <Pencil size={20} className="text-purple-600" />
                Modifier le client
              </h3>
              <button onClick={() => setEditClient(null)} className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors">
                <X size={18} className="text-gray-500" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Nom du client *</label>
              <input value={ecName} onChange={e => setEcName(e.target.value)} className="input-field text-sm" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Matricule fiscal</label>
              <input value={ecMF} onChange={e => setEcMF(e.target.value)} className="input-field text-sm" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-gray-500 mb-1">Email</label>
                <input type="email" value={ecEmail} onChange={e => setEcEmail(e.target.value)} className="input-field text-sm" />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-500 mb-1">Téléphone</label>
                <input value={ecPhone} onChange={e => setEcPhone(e.target.value)} className="input-field text-sm" />
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              <button
                onClick={saveEditClient}
                disabled={ecSaving || !ecName.trim()}
                className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold btn btn-accent hover:bg-purple-700 disabled:opacity-50 transition-all"
              >
                <Save size={15} />
                {ecSaving ? 'Enregistrement...' : 'Enregistrer'}
              </button>
              <button
                onClick={() => setEditClient(null)}
                className="px-5 py-2.5 rounded-xl text-sm font-medium bg-gray-100 text-gray-600 hover:bg-gray-200 transition-all"
              >
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Nouvelle tâche globale (choix du dossier) */}
      {showNewTask && (
        <div className="modal-overlay">
          <div className="bg-white rounded-2xl shadow-modal animate-rise w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-800 flex items-center gap-2">
                <Plus size={20} className="text-purple-600" />
                Nouvelle tâche
              </h3>
              <button onClick={() => setShowNewTask(false)} className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors">
                <X size={18} className="text-gray-500" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Dossier <span className="text-red-500">*</span></label>
              <select
                value={ntDossier}
                onChange={e => setNtDossier(e.target.value)}
                className="input-field w-full px-4 py-2.5 text-sm"
                data-testid="new-task-dossier"
              >
                <option value="">— Sélectionner un dossier —</option>
                {allDossiers.filter(d => d.status === 'en_cours').map(d => (
                  <option key={d.id} value={d.id}>{d.client_name} · ex. {d.exercice}{d.comptable_name ? ` · ${d.comptable_name}` : ''}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Libellé <span className="text-red-500">*</span></label>
              <input
                value={ntLabel}
                onChange={e => setNtLabel(e.target.value)}
                placeholder="Ex : Rapprochement bancaire septembre"
                className="input-field w-full px-3 py-2 text-sm"
                data-testid="new-task-label"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Mois</label>
              <select
                value={ntMonth === '' ? '' : String(ntMonth)}
                onChange={e => setNtMonth(e.target.value === '' ? '' : Number(e.target.value))}
                className="input-field w-full px-4 py-2.5 text-sm"
              >
                <option value="">— Annuel (hors mois) —</option>
                {['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'].map((m, i) => (
                  <option key={i + 1} value={i + 1}>{m}</option>
                ))}
              </select>
            </div>

            <div className="flex gap-3 pt-2">
              <button
                onClick={createGlobalTask}
                disabled={!ntDossier || !ntLabel.trim() || ntCreating}
                className="flex-1 py-2.5 rounded-xl text-sm font-semibold btn btn-accent hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                data-testid="new-task-submit"
              >
                {ntCreating ? 'Création...' : 'Créer la tâche'}
              </button>
              <button
                onClick={() => setShowNewTask(false)}
                className="px-5 py-2.5 rounded-xl text-sm font-medium bg-gray-100 text-gray-600 hover:bg-gray-200 transition-all"
              >
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Rollover exercice (duplique les checklists vers l'annee cible) */}
      {showRollover && (
        <div className="modal-overlay">
          <div className="bg-white rounded-2xl shadow-modal animate-rise w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-800">🔄 Passage au nouvel exercice</h3>
              <button onClick={() => setShowRollover(false)} className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors">
                <X size={18} className="text-gray-500" />
              </button>
            </div>
            <p className="text-sm text-gray-600">
              Pour chaque client : clôture du dossier encore ouvert, puis ouverture de l'exercice cible avec les tâches générées depuis les modèles du cabinet.
            </p>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Exercice cible</label>
              <select
                value={roYear}
                onChange={e => setRoYear(Number(e.target.value))}
                className="input-field w-full px-4 py-2.5 text-sm"
                data-testid="rollover-year"
              >
                {[1, 2].map(o => {
                  const y = new Date().getFullYear() + o;
                  return <option key={y} value={y}>{y}</option>;
                })}
              </select>
            </div>
            {roResult && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-sm text-emerald-800" data-testid="rollover-result">
                ✓ <b>{roResult.created.length}</b> dossier(s) ouvert(s) sur {roResult.year}
                {roResult.closed.length > 0 && <> · <b>{roResult.closed.length}</b> ancien(s) clôturé(s)</>}
              </div>
            )}
            <div className="flex gap-3 pt-2">
              <button
                onClick={runRollover}
                disabled={roBusy}
                className="flex-1 py-2.5 rounded-xl text-sm font-semibold btn btn-emerald hover:bg-emerald-700 disabled:opacity-50 transition-all"
                data-testid="rollover-submit"
              >
                {roBusy ? 'Exécution...' : 'Lancer le rollover'}
              </button>
              <button
                onClick={() => setShowRollover(false)}
                className="px-5 py-2.5 rounded-xl text-sm font-medium bg-gray-100 text-gray-600 hover:bg-gray-200 transition-all"
              >
                Fermer
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
