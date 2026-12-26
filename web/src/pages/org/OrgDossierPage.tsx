import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { orgApi, OrgDossier, OrgTask, OrgDocument, OrgComptable, OrgCollabCandidate, OrgAuditEntry } from '../../lib/orgApi';
import { useOrgAuth } from '../../lib/orgAuth';
import { t } from '../../lib/orgI18n';
import {
  monthLabel, monthShort, currentMonth, groupTasksByMonth, filterTasksByMonth,
  taskStats, MonthFilter, MonthGroup,
} from '../../lib/orgMonths';
import { groupDocsByTask, docOpenKind, docIcon, formatFileSize, DOC_ACCEPT } from '../../lib/orgDocs';
import { alertState, formatDueDate, EXPORT_LABELS } from '../../lib/orgAlerts';
import OrgAlerts from '../../components/OrgAlerts';
import ProgressDonut, { DonutLegend } from '../../components/ProgressDonut';
import Timeline from '../../components/Timeline';
import E7tifel from '../../components/E7tifel';
import { e7tifelDecision } from '../../lib/e7tifel';
import { playSuccess, playAction, playError, playUnblock } from '../../lib/sound';
import { SkeletonDossier } from '../../components/Skeleton';
import {
  ArrowLeft, CheckCircle2, Circle, AlertTriangle, Lock, Unlock,
  Send, MessageSquare, ChevronDown, ChevronUp,
  ExternalLink, Eye, Users, UserRound, CalendarDays, Activity,
  Pencil, Trash2, X, Check, Timer,
} from 'lucide-react';

// Libellés FR des actions d'audit (audit_log.action)
const AUDIT_LABELS: Record<string, string> = {
  dossier_created: 'Dossier créé',
  dossier_closed: 'Dossier clôturé',
  task_added: 'Tâche ajoutée',
  task_deleted: 'Tâche supprimée',
  task_status_changed: 'Statut de tâche modifié',
  task_verified: 'Tâche vérifiée',
  task_unvalidated: 'Validation annulée',
  task_returned: 'Renvoyée en correction',
  task_returned_self: 'Reprise par le comptable',
  task_renamed: 'Tâche renommée',
  task_assigned: 'Tâche assignée',
  task_due_changed: 'Échéance modifiée',
  task_hidden: 'Tâche masquée (reporting)',
  task_restored: 'Tâche restaurée (reporting)',
  document_added: 'Document ajouté',
  document_deleted: 'Document supprimé',
  document_received: 'Document marqué reçu',
  document_unreceived: 'Document marqué non reçu',
  note_added: 'Note ajoutée',
  timer_started: 'Chrono démarré',
  timer_stopped: 'Chrono arrêté',
  time_manual: 'Temps saisi manuellement',
  grant_created: 'Renfort accordé',
  grant_revoked: 'Renfort révoqué',
  task_collab_added: 'Collaborateur ajouté sur la tâche',
  task_collab_removed: 'Collaborateur retiré de la tâche',
  alert_added: 'Alerte ajoutée',
  alert_toggled: 'Alerte cochée / décochée',
  alert_deleted: 'Alerte supprimée',
};

function auditDetailsSummary(details: string | null): string {
  if (!details) return '';
  try {
    const d = JSON.parse(details);
    const parts: string[] = [];
    for (const k of ['reason', 'blocked_reason', 'justification', 'label', 'old_status', 'new_status', 'preview', 'message']) {
      if (d[k] !== undefined && d[k] !== null && d[k] !== '') parts.push(`${k}: ${d[k]}`);
    }
    // Validation : qui etait present (comptables taguees) + note de l'expert
    if (Array.isArray(d.verify_comptables) && d.verify_comptables.length) {
      parts.push(`avec: ${d.verify_comptables.map((c: any) => c.full_name || c.id).join(', ')}`);
    }
    if (d.verify_note) parts.push(`note: ${d.verify_note}`);
    if (parts.length === 0) {
      const kv = Object.entries(d).filter(([, v]) => v !== undefined && v !== null && v !== '').slice(0, 3);
      for (const [k, v] of kv) parts.push(`${k}: ${v}`);
    }
    if (parts.length === 0) return Object.keys(d).length ? 'Détails disponibles' : '';
    return parts.join(' · ');
  } catch {
    return details.slice(0, 120);
  }
}

type Tab = 'checklist' | 'documents' | 'notes' | 'timeline' | 'audit' | 'year' | 'time';

const STATUS_ICONS: Record<string, any> = {
  a_faire: Circle,
  en_cours: Circle,
  a_verifier: Eye,
  fait: CheckCircle2,
  bloque_client: AlertTriangle,
};

const STATUS_COLORS: Record<string, string> = {
  a_faire: 'text-gray-500 bg-gray-50',
  en_cours: 'text-gray-500 bg-gray-50',
  a_verifier: 'text-amber-600 bg-amber-50',
  fait: 'text-emerald-600 bg-emerald-50',
  bloque_client: 'text-red-600 bg-red-50',
};

export default function OrgDossierPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { state } = useOrgAuth();
  const isExpert = state.user?.role === 'expert' || state.user?.role === 'manager';
  const [dossier, setDossier] = useState<OrgDossier | null>(null);
  // (le rappel 15 min est gere globalement par GlobalTimerReminder dans OrgLayout)
  const [costSummary, setCostSummary] = useState<any>(null);
  const [loadError, setLoadError] = useState('');
  const [grantComp, setGrantComp] = useState('');
  const [grantDays, setGrantDays] = useState(7);
  const [grantReason, setGrantReason] = useState('');
  const [grantBusy, setGrantBusy] = useState(false);
  const canEditType = isExpert || (state.user?.role === 'comptable' && !!dossier && dossier.client_comptable_id === state.user.id);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('checklist');
  const [timeline, setTimeline] = useState<any[]>([]);
  const [auditLog, setAuditLog] = useState<OrgAuditEntry[]>([]);
  const [noteText, setNoteText] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteText, setEditNoteText] = useState('');
  // Duplication du dossier vers un autre exercice
  const [showDup, setShowDup] = useState(false);
  const [dupYear, setDupYear] = useState<number>(new Date().getFullYear());
  const [dupBusy, setDupBusy] = useState(false);
  // Transfert du client (et de ses dossiers) vers un autre comptable
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferComp, setTransferComp] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);
  // Vue kanban (checklist en colonnes)
  const [kanban, setKanban] = useState(false);
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const [closeJustification, setCloseJustification] = useState('');
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [showNewDossierModal, setShowNewDossierModal] = useState(false);
  const [newExercice, setNewExercice] = useState(new Date().getFullYear());
  const [newDossierComp, setNewDossierComp] = useState('');
  const [timerNow, setTimerNow] = useState(Date.now());
  const [newTaskLabel, setNewTaskLabel] = useState('');
  const [showAddTask, setShowAddTask] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editTaskLabel, setEditTaskLabel] = useState('');
  // Édition d'une norme depuis le dossier (expert/manager) : tâche en cours d'édition + valeurs h/min
  const [normEditTaskId, setNormEditTaskId] = useState<string | null>(null);
  const [normEditH, setNormEditH] = useState('');
  const [normEditM, setNormEditM] = useState('');
  const [normSaving, setNormSaving] = useState(false);
  const [comptables, setComptables] = useState<OrgComptable[]>([]);
  const [monthFilter, setMonthFilter] = useState<MonthFilter>(currentMonth());
  const [showAddDocFor, setShowAddDocFor] = useState<string | null>(null);
  const [newDocLabel, setNewDocLabel] = useState('');
  const [newDocUrl, setNewDocUrl] = useState('');
  // arrivée depuis un lien direct (?task=<id>) : surligner la tâche
  const [highlightTaskId, setHighlightTaskId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileTargetTask = useRef<string | null>(null);

  const load = () => {
    if (!id) return;
    setLoadError('');
    orgApi.getDossier(id).then(setDossier).catch(e => { setLoadError(e.message || 'Erreur'); console.error(e); }).finally(() => setLoading(false));
    if (isExpert) orgApi.getDossierCost(id).then(setCostSummary).catch(() => setCostSummary(null));
  };

  // Renfort : ouvrir / revoquer un acces temporaire (expert/manager)
  const openGrant = async () => {
    if (!dossier || !grantComp || !grantReason.trim()) return;
    setGrantBusy(true);
    try {
      await orgApi.createGrant(dossier.id, { granted_to: grantComp, days: grantDays, reason: grantReason.trim() });
      setGrantComp(''); setGrantReason('');
      load();
    } catch (err: any) { alert(err.message); }
    finally { setGrantBusy(false); }
  };
  const revokeGrant = async (grantId: string) => {
    if (!dossier) return;
    if (!confirm('Révoquer cet accès ?')) return;
    try { await orgApi.revokeGrant(dossier.id, grantId); load(); } catch (err: any) { alert(err.message); }
  };

  // Tâche optionnelle « Reporting mensuel » : masquer (exclue des compteurs) / restaurer
  const [reportingBusy, setReportingBusy] = useState(false);
  const reportingIsHidden = !dossier?.reporting?.total || (dossier?.reporting?.hidden || 0) > 0;
  const toggleReporting = async () => {
    if (!dossier) return;
    if (reportingIsHidden) {
      if (!confirm('Restaurer la tâche « Reporting mensuel » dans ce dossier ?')) return;
    } else {
      if (!confirm('Masquer la tâche « Reporting mensuel » ? Elle sera exclue des compteurs et de la progression.')) return;
    }
    setReportingBusy(true);
    try {
      if (reportingIsHidden) await orgApi.restoreReporting(dossier.id);
      else await orgApi.hideReporting(dossier.id);
      load();
    } catch (err: any) { alert(err.message); }
    finally { setReportingBusy(false); }
  };

  // Collaboration : taguer un autre comptable sur une tache (acces lecture + pointage tant que le tag existe)
  const [collabCands, setCollabCands] = useState<OrgCollabCandidate[]>([]);
  const [collabTaskId, setCollabTaskId] = useState<string | null>(null);
  const [collabUser, setCollabUser] = useState('');
  const [collabBusy, setCollabBusy] = useState(false);
  const [collabLoading, setCollabLoading] = useState(false);

  const openCollab = async (taskId: string) => {
    if (collabTaskId === taskId) { setCollabTaskId(null); return; }
    setCollabTaskId(taskId);
    setCollabUser('');
    setCollabLoading(true);
    try { setCollabCands(await orgApi.listCollabCandidates(id!)); } catch (err: any) { alert(err.message); setCollabTaskId(null); }
    finally { setCollabLoading(false); }
  };
  const submitCollab = async (taskId: string) => {
    if (!dossier || !collabUser) return;
    setCollabBusy(true);
    try {
      await orgApi.addCollaborator(dossier.id, taskId, collabUser);
      setCollabTaskId(null);
      load();
      try { setCollabCands(await orgApi.listCollabCandidates(dossier.id)); } catch {}
    } catch (err: any) { alert(err.message); }
    finally { setCollabBusy(false); }
  };
  const removeCollab = async (taskId: string, userId: string) => {
    if (!dossier) return;
    try {
      await orgApi.removeCollaborator(dossier.id, taskId, userId);
      load();
      try { setCollabCands(await orgApi.listCollabCandidates(dossier.id)); } catch {}
    } catch (err: any) { alert(err.message); }
  };

  useEffect(() => { load(); }, [id]);
  useEffect(() => {
    if (!id || !isExpert) { setCostSummary(null); return; }
    orgApi.getDossierCost(id).then(setCostSummary).catch(() => setCostSummary(null));
  }, [id, isExpert]);

  // Lien direct vers une tâche : /cabinet/dossier/<id>?task=<taskId>
  // et/ou vers un onglet : ?tab=documents|notes|timeline|year (depuis la recherche globale)
  // (re-exécuté aussi quand les params changent : résultat de recherche cliqué sur le même dossier)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tid = params.get('task');
    if (tid) {
      setHighlightTaskId(tid);
      setExpandedTask(tid);
      setMonthFilter('tous');
      setTab('checklist');
    } else {
      setHighlightTaskId(null);
    }
    const tb = params.get('tab');
    if (tb && ['checklist', 'documents', 'notes', 'timeline', 'year'].includes(tb)) setTab(tb as Tab);
  }, [id, location.search]);

  // Après chargement : scroll vers la tâche ciblée
  useEffect(() => {
    if (loading || !highlightTaskId) return;
    const tries = [0, 300, 800];
    tries.forEach(ms => setTimeout(() => {
      document.getElementById('task-' + highlightTaskId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, ms));
  }, [loading, dossier, highlightTaskId]);

  useEffect(() => {
    if (isExpert) orgApi.getComptables().then(cs => setComptables(cs.filter(c => c.role === 'comptable'))).catch(() => {});
  }, [isExpert]);

  // Raccourcis clavier : N = nouvelle tâche, S = démarrer/arrêter le chrono,
  // Esc = fermer les modales.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (e.key === 'Escape') {
        setLateTaskTarget(null);
        setLateTaskReason('');
        setReturnTaskTarget(null);
        setReturnReason('');
        setShowCloseModal(false);
        return;
      }
      if (inInput) return;
      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        setShowAddTask(true);
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        const myRunning = (dossier?.running_timers || []).find(r => r.user_id === state.user?.id);
        if (myRunning) {
          const t = dossier?.tasks?.find(x => x.id === myRunning.task_id);
          if (t) stopTimer(t.id);
        } else {
          const first = dossier?.tasks?.find(t => t.status !== 'fait' && t.status !== 'bloque_client');
          if (first) startTimer(first.id);
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [dossier, state.user?.id]);

  // Garde-fou chrono : tant qu'un chrono tourne, on recharge pour refleter
  // l'arret serveur (plafond norme + 30 mn ou coupure 18:00).
  useEffect(() => {
    if (!dossier?.running_timers?.length) return;
    const iv = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(iv);
  }, [dossier?.running_timers?.length]);

  // Compteur live : sans ce tick, "Depuis" reste fige a 00:00:00 car timerNow
  // n'etait initialise qu'une seule fois, au montage de la page.
  const myTimerRunning = (dossier?.running_timers || []).some(r => r.user_id === state.user?.id);
  useEffect(() => {
    if (!myTimerRunning) return;
    setTimerNow(Date.now());
    const iv = setInterval(() => setTimerNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [myTimerRunning]);

  const loadTimeline = async () => {
    if (!id) return;
    try {
      const t = await orgApi.getTimeline(id);
      setTimeline(t);
    } catch {}
  };

  const loadAudit = async () => {
    if (!id) return;
    try {
      setAuditLog(await orgApi.getAuditLog(id));
    } catch {}
  };

  useEffect(() => {
    if (tab === 'timeline' && id) loadTimeline();
    if (tab === 'audit' && id) loadAudit();
  }, [tab, id]);

  // Deep-link : ?task=<id> -> etendre + scroller jusqu'a la tache (depuis le dashboard)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tid = params.get('task');
    if (tid && dossier?.tasks?.some(t => t.id === tid)) {
      const t = dossier.tasks.find(x => x.id === tid);
      if (t?.month != null) setMonthFilter(t.month); else setMonthFilter('tous');
      setExpandedTask(tid);
      const go = () => document.getElementById('task-' + tid)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(go, 100);
      setTimeout(go, 300);
    }
  }, [dossier?.id, location.search]);

  const [vdH, setVdH] = useState<Record<string, string>>({});

  // Validation expert : note facultative + temps passe (modal), et annulation possible
  const [verifyTaskTarget, setVerifyTaskTarget] = useState<OrgTask | null>(null);
  const [verifyNote, setVerifyNote] = useState('');
  const [verifyMins, setVerifyMins] = useState('5');
  const [verifyComptables, setVerifyComptables] = useState<string[]>([]);
  const [verifyBusy, setVerifyBusy] = useState(false);

  // Ouverture de la modale de validation : le comptable de la tache est coche par
  // defaut (la verification se fait avec lui — son temps sera pointe aussi)
  const openVerifyModal = (task: OrgTask) => {
    setVerifyTaskTarget(task);
    setVerifyNote('');
    setVerifyMins('5');
    setVerifyComptables([task.done_by || task.assigned_comptable_id || ''].filter(Boolean));
  };

  // Module Cabinet e7tifel : vidéo (fini dans les temps) / motif (après la norme)
  // e7tifelLate : variante vidéo jouée APRÈS enregistrement du motif du retard.
  const [showE7tifel, setShowE7tifel] = useState(false);
  const [e7tifelLate, setE7tifelLate] = useState(false);
  const [lateTaskTarget, setLateTaskTarget] = useState<OrgTask | null>(null);
  const [lateTaskReason, setLateTaskReason] = useState('');
  const [lateTaskBusy, setLateTaskBusy] = useState(false);
  // Edition/suppression d'un pointage (temps pointé)
  const [editTimeEntry, setEditTimeEntry] = useState<any | null>(null);
  const [editTimeMins, setEditTimeMins] = useState('');
  const [editTimeNote, setEditTimeNote] = useState('');
  const [editTimeBusy, setEditTimeBusy] = useState(false);

  const submitVerify = async () => {
    if (!dossier || !verifyTaskTarget) return;
    const mins = Number(verifyMins);
    if (!Number.isFinite(mins) || mins < 0 || mins > 120) { alert('Temps invalide (0 à 120 minutes)'); return; }
    setVerifyBusy(true);
    try {
      await orgApi.verifyTask(dossier.id, verifyTaskTarget.id, { note: verifyNote, minutes: mins, comptables: verifyComptables });
      setVerifyTaskTarget(null);
      setVerifyNote('');
      setVerifyMins('5');
      load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setVerifyBusy(false);
    }
  };

  const unverifyTask = async (task: OrgTask) => {
    if (!dossier) return;
    if (!confirm(`Annuler la validation de « ${task.label} » ? La tâche repasse en vérification (le pointage et la note de validation seront retirés).`)) return;
    try {
      await orgApi.unverifyTask(dossier.id, task.id);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  // Le comptable "proprietaire" d'une tache : assignee a lui ou qu'il a lui-meme rendu
  const isTaskOwner = (task: OrgTask) =>
    !!state.user && (task.assigned_comptable_id === state.user.id || task.done_by === state.user.id);

  // Retour en correction par le comptable : a_verifier -> en_cours (motif requis)
  const [returnTaskTarget, setReturnTaskTarget] = useState<OrgTask | null>(null);
  const [returnReason, setReturnReason] = useState('');
  const [returnBusy, setReturnBusy] = useState(false);

  const openReturnModal = (task: OrgTask) => {
    setReturnTaskTarget(task);
    setReturnReason('');
  };

  const submitReturn = async () => {
    if (!dossier || !returnTaskTarget) return;
    const reason = returnReason.trim();
    if (reason.length < 3) { alert('Motif requis (3 caractères minimum)'); return; }
    setReturnBusy(true);
    try {
      await orgApi.returnTask(dossier.id, returnTaskTarget.id, reason);
      setReturnTaskTarget(null);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur lors du retour en correction');
    } finally {
      setReturnBusy(false);
    }
  };

  // Temps passé d'une tâche : total enregistré + chronos encore ouverts (vivants)
  const liveTaskSeconds = (task: OrgTask) => {
    let secs = task.total_time_seconds || 0;
    for (const r of dossier?.running_timers || []) {
      if (r.task_id === task.id) secs += getLiveElapsed(r.started_at);
    }
    return secs;
  };

  const updateTaskStatus = async (taskId: string, newStatus: string, reason?: string) => {
    if (!dossier) return;
    // Module Cabinet e7tifel : une tâche passée en « fait » est comparée à la
    // norme — dans les temps : vidéo de célébration au hasard ; après la norme :
    // boîte obligatoire « motif du retard » AVANT d'envoyer la validation.
    if (newStatus === 'fait') {
      const task = dossier.tasks?.find(t => t.id === taskId);
      const decision = task
        ? e7tifelDecision(task.effective_norm_seconds ?? task.norm_seconds ?? null, liveTaskSeconds(task))
        : null;
    if (decision === 'motif' && task) {
        setLateTaskTarget(task);
        setLateTaskReason('');
        return;
      }
      try {
        await orgApi.updateTask(dossier.id, taskId, newStatus, reason);
        if (decision === 'video') { setE7tifelLate(false); setShowE7tifel(true); playSuccess(); }
        load();
      } catch (err: any) {
        playError();
        alert(err.message);
      }
      return;
    }
    try {
      await orgApi.updateTask(dossier.id, taskId, newStatus, reason);
      playAction();
      load();
    } catch (err: any) {
      playError();
      alert(err.message);
    }
  };

  // Confirmation de la boîte « motif du retard » : la tâche part en vérification
  // (ou en « fait » pour l'expert) avec le motif enregistré dedans.
  // Déblocage d'une tâche « Bloqué client » : repasse en « En cours » et
  // efface la raison de blocage.
  const unblockTask = async (task: OrgTask) => {
    if (!dossier) return;
    try {
      await orgApi.updateTask(dossier.id, task.id, 'en_cours', '');
      playUnblock();
      load();
    } catch (err: any) {
      playError();
      alert(err.message);
    }
  };

  const confirmLate = async () => {
    if (!dossier || !lateTaskTarget) return;
    const reason = lateTaskReason.trim();
    if (!reason) return;
    setLateTaskBusy(true);
    try {
      await orgApi.updateTask(dossier.id, lateTaskTarget.id, 'fait', undefined, reason);
      setLateTaskTarget(null);
      setLateTaskReason('');
      // Motif enregistré : la vidéo DÉDIÉE « après la norme » se joue
      setE7tifelLate(true);
      setShowE7tifel(true);
      playSuccess();
      load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setLateTaskBusy(false);
    }
  };

  const openEditTime = (entry: any) => {
    setEditTimeEntry(entry);
    setEditTimeMins(String(Math.round((Number(entry.duration_seconds) || 0) / 60)));
    setEditTimeNote(entry.note || '');
  };
  const submitEditTime = async () => {
    if (!dossier || !editTimeEntry) return;
    const mins = Number(editTimeMins);
    if (!Number.isFinite(mins) || mins < 0) { alert('Durée invalide'); return; }
    setEditTimeBusy(true);
    try {
      await orgApi.updateTimeEntry(dossier.id, editTimeEntry.id, { duration_seconds: Math.round(mins * 60), note: editTimeNote.trim() || null });
      setEditTimeEntry(null);
      load();
    } catch (err: any) { alert(err.message); }
    finally { setEditTimeBusy(false); }
  };
  const deleteTimeEntry = async (entry: any) => {
    if (!dossier) return;
    if (!confirm(`Supprimer ce pointage (${formatTime(Number(entry.duration_seconds) || 0)}) ? Le total de la tâche sera recalculé.`)) return;
    try {
      await orgApi.deleteTimeEntry(dossier.id, entry.id);
      load();
    } catch (err: any) { alert(err.message); }
  };

  // Delai de validation : compte a rebours (verify_due_at stocke en UTC)
  const verifyLeftSec = (due?: string | null) =>
    due ? Math.floor((Date.parse(String(due).replace(' ', 'T') + 'Z') - Date.now()) / 1000) : 0;
  const verifyLabel = (due?: string | null) => {
    if (!due) return 'Aucun délai';
    const left = verifyLeftSec(due);
    if (left < 0) {
      const m = Math.floor(-left / 60);
      return m >= 60 ? `Délai dépassé de ${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `Délai dépassé de ${m} min`;
    }
    const m = Math.floor(left / 60);
    return `Reste ${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  };
  const setVerifyDue = async (taskId: string) => {
    if (!dossier) return;
    const h = Number(vdH[taskId]);
    if (!h || !isFinite(h) || h < 1 || h > 720) { alert('Délai invalide (1 à 720 heures)'); return; }
    try {
      await orgApi.setTaskVerifyDue(dossier.id, taskId, h);
      setVdH(prev => { const n = { ...prev }; delete n[taskId]; return n; });
      load();
    } catch (err: any) { alert(err.message); }
  };

  const toggleDocument = async (docId: string, received: boolean, note?: string) => {
    if (!dossier) return;
    try {
      await orgApi.updateDocument(dossier.id, docId, received, note);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const addDocument = async (taskId: string | null) => {
    if (!dossier || !newDocLabel.trim()) return;
    try {
      await orgApi.addDocument(dossier.id, {
        task_id: taskId,
        label: newDocLabel.trim(),
        url: newDocUrl.trim() || null,
      });
      setNewDocLabel('');
      setNewDocUrl('');
      setShowAddDocFor(null);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const deleteDocument = async (docId: string) => {
    if (!dossier) return;
    if (!window.confirm(t('dossier.delete_doc') + ' ?')) return;
    try {
      await orgApi.deleteDocument(dossier.id, docId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const editDocUrl = async (doc: OrgDocument) => {
    if (!dossier) return;
    const url = window.prompt(t('dossier.doc_url'), doc.url || '');
    if (url === null) return;
    const trimmed = url.trim();
    if (trimmed && !/^https?:\/\//i.test(trimmed)) {
      alert('URL invalide — commencez par http:// ou https://');
      return;
    }
    try {
      await orgApi.setDocumentUrl(dossier.id, doc.id, trimmed || null);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const pickFile = (taskId: string) => {
    fileTargetTask.current = taskId;
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const taskId = fileTargetTask.current;
    e.target.value = '';
    if (!files.length || !dossier) return;
    try {
      await orgApi.uploadDocument(dossier.id, taskId, files);
    } catch (err: any) {
      alert(err.message);
    }
    load();
  };

  const openDoc = async (doc: OrgDocument) => {
    if (!dossier) return;
    const kind = docOpenKind(doc);
    if (kind === 'link' && doc.url) {
      window.open(doc.url, '_blank', 'noopener');
      return;
    }
    if (kind === 'file') {
      try {
        const blob = await orgApi.fetchDocumentBlob(dossier.id, doc.id);
        const objectUrl = URL.createObjectURL(blob);
        window.open(objectUrl, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      } catch (err: any) {
        alert(err.message);
      }
    }
  };

  const addNote = async () => {
    if (!dossier || !noteText.trim()) return;
    try {
      await orgApi.addNote(dossier.id, noteText.trim());
      setNoteText('');
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const saveNote = async (noteId: string) => {
    if (!dossier || !editNoteText.trim()) return;
    try {
      await orgApi.updateNote(dossier.id, noteId, editNoteText.trim());
      setEditingNoteId(null);
      setEditNoteText('');
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const removeNote = async (noteId: string) => {
    if (!dossier) return;
    if (!confirm('Supprimer cette note ?')) return;
    try {
      await orgApi.deleteNote(dossier.id, noteId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  // Duplication : copie la checklist vers l'exercice choisi (statuts remis a zero)
  const runDuplicate = async () => {
    if (!dossier) return;
    setDupBusy(true);
    try {
      const res = await orgApi.duplicateDossier(dossier.id, { exercice: dupYear });
      setShowDup(false);
      navigate(`/cabinet/dossier/${res.id}`);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setDupBusy(false);
    }
  };

  // Transfert : passe ce dossier seul a un autre comptable (les autres
  // dossiers du client restent chez leur comptable)
  const runTransfer = async () => {
    if (!dossier) return;
    setTransferBusy(true);
    try {
      await orgApi.reassignDossier(dossier.id, transferComp || null);
      setShowTransfer(false);
      load();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setTransferBusy(false);
    }
  };

  const closeDossier = async (force = false) => {
    if (!dossier) return;
    try {
      await orgApi.closeDossier(dossier.id, force, force ? closeJustification : undefined);
      setShowCloseModal(false);
      setCloseJustification('');
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  // Retour a la page precedente (recherche, planning, dashboard...) — sinon dashboard
  const goBack = () => {
    if ((window.history.state?.idx ?? 0) > 0) navigate(-1);
    else navigate('/cabinet');
  };

  const openNextExercice = async () => {
    if (!dossier) return;
    if (!newDossierComp) { alert('Comptable requis : sélectionnez le comptable du dossier'); return; }
    try {
      await orgApi.createDossier(dossier.client_id, newExercice, newDossierComp);
      setShowNewDossierModal(false);
      navigate('/cabinet');
    } catch (err: any) {
      alert(err.message);
    }
  };

  const startTimer = async (taskId: string) => {
    if (!dossier) return;
    try {
      await orgApi.startTimer(dossier.id, taskId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const stopTimer = async (taskId: string) => {
    if (!dossier) return;
    try {
      await orgApi.stopTimer(dossier.id, taskId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const [timeTaskId, setTimeTaskId] = useState<string | null>(null);
  const [timeH, setTimeH] = useState('');
  const [timeM, setTimeM] = useState('');
  const [timeNote, setTimeNote] = useState('');

  const addManualTime = async (taskId: string) => {
    if (!dossier) return;
    const h = parseInt(timeH || '0', 10) || 0;
    const m = parseInt(timeM || '0', 10) || 0;
    const seconds = h * 3600 + m * 60;
    if (seconds <= 0) { alert('Indiquez une durée : heures et/ou minutes'); return; }
    if (seconds > 86400) { alert('Durée maximale : 24 h par saisie'); return; }
    try {
      await orgApi.addTaskTime(dossier.id, taskId, seconds, timeNote.trim() || undefined);
      setTimeTaskId(null);
      setTimeH('');
      setTimeM('');
      setTimeNote('');
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const formatTime = (seconds: number) => {
    if (!seconds || seconds <= 0) return '00:00:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const getLiveElapsed = (startedAt: string) => {
    const start = new Date(startedAt + 'Z').getTime();
    return Math.floor((timerNow - start) / 1000);
  };

  // Garde-fou chrono : mon compteur ne s'affiche jamais au-dela du reste du
  // jour (norme + 30 mn, et coupure 18:00 cote serveur).
  const myTimerRemaining = dossier?.time_guard?.remaining_seconds ?? null;
  const getMyLiveElapsed = (startedAt: string) => {
    const raw = getLiveElapsed(startedAt);
    return myTimerRemaining != null ? Math.min(raw, myTimerRemaining) : raw;
  };
  const myTimerAtLimit = (startedAt: string) => myTimerRemaining != null && getLiveElapsed(startedAt) >= myTimerRemaining;

  const addTask = async () => {
    if (!dossier || !newTaskLabel.trim()) return;
    const month = typeof monthFilter === 'number' ? monthFilter : null;
    try {
      await orgApi.addTask(dossier.id, newTaskLabel.trim(), null, month);
      setNewTaskLabel('');
      setShowAddTask(false);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const renameTask = async (taskId: string) => {
    if (!dossier || !editTaskLabel.trim()) return;
    try {
      await orgApi.renameTask(dossier.id, taskId, editTaskLabel.trim());
      setEditingTaskId(null);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  // Norme par tâche depuis le dossier (expert/manager) : upsert + rechargement.
  // L'API écrit elle-même l'entrée d'audit (dossier_task_norm_updated).
  const saveTaskNorm = async (task: any) => {
    if (!dossier) return;
    const h = Number(normEditH || 0), m = Number(normEditM || 0);
    const seconds = h * 3600 + m * 60;
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 720 || m < 0 || m > 59 || seconds < 60 || seconds > 86400 * 30) {
      alert('Norme invalide (1 minute à 30 jours)');
      return;
    }
    setNormSaving(true);
    try {
      await orgApi.upsertDossierTaskNorm(dossier.id, task.label, seconds);
      setNormEditTaskId(null);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur en enregistrant la norme');
    } finally {
      setNormSaving(false);
    }
  };

  // Retour au modèle : supprime la norme dossier (repli sur norm_seconds du template)
  const resetTaskNorm = async (task: any) => {
    if (!dossier) return;
    setNormSaving(true);
    try {
      await orgApi.upsertDossierTaskNorm(dossier.id, task.label, null);
      setNormEditTaskId(null);
      load();
    } catch (err: any) {
      alert(err.message || 'Erreur en réinitialisant la norme');
    } finally {
      setNormSaving(false);
    }
  };

  const setTaskDueValue = async (taskId: string, value: string) => {
    if (!dossier) return;
    try {
      await orgApi.setTaskDue(dossier.id, taskId, value || null);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const assignTask = async (taskId: string, comptableId: string | null) => {
    if (!dossier) return;
    try {
      await orgApi.assignTask(dossier.id, taskId, comptableId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const deleteTask = async (taskId: string, label: string) => {
    if (!dossier) return;
    if (!confirm(`Supprimer la tâche "${label}" ? Cette action est irréversible.`)) return;
    try {
      await orgApi.deleteTask(dossier.id, taskId);
      load();
    } catch (err: any) {
      alert(err.message);
    }
  };

  if (loading) return <SkeletonDossier />;

  if (!dossier) return loadError === 'Accès refusé' ? (
    <div className="text-center py-16">
      <div className="text-4xl mb-3">🔒</div>
      <h2 className="text-lg font-bold text-gray-800 mb-1">Accès refusé</h2>
      <p className="text-sm text-gray-500 max-w-md mx-auto">
        Ce dossier n'est pas assigné à votre compte. Demandez un renfort à l'expert/manager pour y accéder temporairement.
      </p>
      <button onClick={() => navigate('/cabinet')} className="mt-4 px-4 py-2 btn btn-accent rounded-lg text-sm font-medium hover:bg-purple-700 transition-colors">
        Retour au tableau de bord
      </button>
    </div>
  ) : (
    <div className="text-center py-12 text-gray-400">Dossier non trouvé</div>
  );

  const allTasks = dossier.tasks || [];
  const docsMap = groupDocsByTask(dossier.documents || []);
  const monthChips: { key: MonthFilter; label: string; count: number }[] = [
    { key: 'tous', label: t('dossier.filter_all'), count: allTasks.length },
    { key: 'annuel', label: t('dossier.filter_annual'), count: filterTasksByMonth(allTasks, 'annuel').length },
    ...Array.from({ length: 12 }, (_, i) => ({
      key: (i + 1) as MonthFilter,
      label: monthShort(i + 1),
      count: filterTasksByMonth(allTasks, i + 1).length,
    })),
  ];
  const visibleTasks = filterTasksByMonth(allTasks, monthFilter);
  const scopeStats = taskStats(visibleTasks);
  const scopePct = scopeStats.total > 0 ? Math.round((scopeStats.fait / scopeStats.total) * 100) : 0;
  const scopeLabel = typeof monthFilter === 'number'
    ? monthLabel(monthFilter)
    : monthFilter === 'tous'
      ? t('dossier.filter_all')
      : t('dossier.filter_annual');
  const visibleGroups: MonthGroup[] = monthFilter === 'tous'
    ? groupTasksByMonth(allTasks).filter(g => g.tasks.length > 0)
    : [{ month: typeof monthFilter === 'number' ? monthFilter : null, tasks: visibleTasks, stats: taskStats(visibleTasks) }];

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={DOC_ACCEPT}
        className="hidden"
        onChange={handleFileChange}
      />
      {/* Header */}
      <div className="flex items-center gap-3">
        <button onClick={goBack} title="Page précédente" className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
          <ArrowLeft size={20} className="text-gray-600" />
        </button>
        <div className="flex-1">
          <h2 className="text-xl font-bold text-gray-800">
            {dossier.client_name}
            {dossier.is_granted && (
              <span className="ml-2 align-middle text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700" title="Accès temporaire (renfort) ouvert par l'expert">
                🔧 Renfort
              </span>
            )}
          </h2>
          <div className="flex items-center gap-2 flex-wrap mt-0.5">
            <p className="text-sm text-gray-500">
              Exercice {dossier.exercice} — Matricule fiscal : {dossier.matricule_fiscal || '—'}
            </p>
            {dossier.comptable_name && (
              <span
                className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-purple-50 text-purple-700"
                title={dossier.dossier_comptable_id ? 'Comptable affecté à ce dossier (transfert)' : 'Comptable du client'}
              >
                👤 {dossier.comptable_name}{dossier.dossier_comptable_id ? ' (transféré)' : ''}
              </span>
            )}
            {canEditType ? (
              <select
                value={dossier.person_type || ''}
                onChange={async e => {
                  const personType = e.target.value || null;
                  try {
                    await orgApi.updateClient(dossier.client_id, { person_type: personType });
                    setDossier({ ...dossier, person_type: personType });
                  } catch (err: any) { alert(err.message); }
                }}
                title={t('alerts.client_type')}
                className="input-sm text-xs px-2 py-0.5"
              >
                <option value="">— {t('alerts.cat_none')}</option>
                <option value="morale">🏢 {t('alerts.cat_morale')}</option>
                <option value="physique">👤 {t('alerts.cat_physique')}</option>
              </select>
            ) : dossier.person_type ? (
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${dossier.person_type === 'morale' ? 'text-blue-600 bg-blue-50' : 'text-pink-600 bg-pink-50'}`}>
                {dossier.person_type === 'morale' ? '🏢' : '👤'} {t(`alerts.cat_${dossier.person_type}`)}
              </span>
            ) : null}
            {canEditType ? (
              <select
                value={dossier.export_status || ''}
                onChange={async e => {
                  const exportStatus = e.target.value || null;
                  try {
                    await orgApi.updateClient(dossier.client_id, { export_status: exportStatus });
                    setDossier({ ...dossier, export_status: exportStatus });
                    load();
                  } catch (err: any) { alert(err.message); }
                }}
                title={t('alerts.client_export')}
                className="text-xs border border-cyan-200 rounded-lg px-2 py-0.5 focus:ring-2 focus:ring-cyan-500 outline-none bg-white"
              >
                <option value="">🌍 {t('alerts.export_none')}</option>
                <option value="exportatrice">{t('alerts.export_exportatrice')}</option>
                <option value="semi_exportatrice">{t('alerts.export_semi')}</option>
                <option value="non_exportatrice">{t('alerts.export_non')}</option>
              </select>
            ) : dossier.export_status ? (
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full text-cyan-700 bg-cyan-50" title={t('alerts.client_export')}>
                {EXPORT_LABELS[dossier.export_status] || dossier.export_status}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-4 card rounded-2xl px-4 py-3 shadow-sm">
          <ProgressDonut
            key={String(monthFilter)}
            fait={scopeStats.fait}
            enCours={scopeStats.enCours}
            bloqueClient={scopeStats.bloque}
            size={128}
          />
          <div className="text-right">
            <span className="text-3xl font-extrabold text-gray-900 tracking-tight">{scopePct}%</span>
            <p className="text-xs text-gray-500 font-medium">avancement</p>
            <p className="text-[11px] text-purple-600 font-semibold mt-0.5">📅 {scopeLabel}</p>
            <p className="text-[11px] text-gray-400 mt-1">
              ⏱ {formatTime(dossier.tasks?.reduce((s: number, t: any) => s + (t.total_time_seconds || 0), 0) || 0)}
            </p>
            {isExpert && (
              <div className="mt-1 text-[11px]" data-testid="dossier-time-cost">
                <p className="font-semibold text-emerald-700">
                  Coût temps : {costSummary?.time_cost_complete && costSummary.total_time_cost_cents != null ? `${(costSummary.total_time_cost_cents / 100).toFixed(2)} DT` : 'à compléter (taux horaire manquant)'}
                </p>
                <p className="text-gray-400">La norme par tâche est indicative; le coût inclut le temps comptable et la vérification pointée.</p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Renfort : ouverture d'acces temporaire (expert/manager) */}
      {isExpert && dossier.status === 'en_cours' && (
        <div className="bg-white border border-amber-200 rounded-xl p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-semibold text-sm text-gray-700">🔧 Renfort — accès temporaire à ce dossier</h3>
            <span className="text-[11px] text-gray-400">{(dossier.grants || []).length} accès actif{(dossier.grants || []).length > 1 ? 's' : ''}</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2 mb-3">
            <select
              value={grantComp}
              onChange={e => setGrantComp(e.target.value)}
              className="input-field px-3 py-2 text-sm"
              title="Comptable bénéficiaire"
            >
              <option value="">Comptable : —</option>
              {comptables.filter(c => c.is_active && c.id !== dossier.client_comptable_id).map(c => (
                <option key={c.id} value={c.id}>{c.full_name}</option>
              ))}
            </select>
            <select
              value={grantDays}
              onChange={e => setGrantDays(Number(e.target.value))}
              className="input-field px-3 py-2 text-sm"
              title="Durée du renfort"
            >
              <option value={1}>1 jour</option>
              <option value={7}>7 jours</option>
              <option value={30}>30 jours</option>
              <option value={180}>6 mois</option>
              <option value={365}>1 an</option>
              <option value={0}>À vie</option>
            </select>
            <input
              type="text"
              value={grantReason}
              onChange={e => setGrantReason(e.target.value)}
              placeholder="Motif du renfort"
              className="input-field px-3 py-2 text-sm"
              onKeyDown={e => e.key === 'Enter' && openGrant()}
            />
            <button
              onClick={openGrant}
              disabled={!grantComp || !grantReason.trim() || grantBusy}
              className="btn btn-orange px-4 py-2 rounded-lg text-sm font-medium"
            >
              Ouvrir l'accès
            </button>
          </div>
          {(dossier.grants || []).length > 0 && (
            <div className="space-y-1.5">
              {dossier.grants!.map(g => (
                <div key={g.id} className="flex items-center gap-3 text-xs bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                  <span className="font-semibold text-gray-800">{g.granted_to_name || g.granted_to}</span>
                  <span className="text-gray-500 whitespace-nowrap">
                    {g.days === 0 ? 'Accès à vie' : `${g.days === 180 ? '6 mois' : g.days === 365 ? '1 an' : `J-${g.days}`} · expire le ${String(g.expires_at).slice(0, 16)}`}
                  </span>
                  {g.reason && <span className="text-gray-500 italic flex-1 truncate">« {g.reason} »</span>}
                  <button
                    onClick={() => revokeGrant(g.id)}
                    className="ml-auto text-red-500 hover:text-red-700 font-medium whitespace-nowrap"
                  >
                    Révoquer
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Action buttons */}
      <div className="flex items-center gap-2">
        {dossier.status === 'en_cours' && (
          <>
            <button
              onClick={() => setShowCloseModal(true)}
              disabled={!dossier.can_close && !dossier.can_force_close}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                dossier.can_close
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'bg-gray-100 text-gray-400 cursor-not-allowed'
              }`}
            >
              <Lock size={14} />
              {t('dossier.close')}
            </button>
            {!dossier.can_close && dossier.can_force_close && (
              <button
                onClick={() => setShowCloseModal(true)}
                className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-orange-100 text-orange-700 hover:bg-orange-200 transition-all"
              >
                <Unlock size={14} />
                Clôture forcée
              </button>
            )}
          </>
        )}
        {isExpert && dossier.status === 'cloture' && (
          <button
            onClick={() => { setNewDossierComp(dossier?.client_comptable_id || ''); setShowNewDossierModal(true); }}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium btn btn-accent hover:bg-purple-700 transition-all"
          >
            {t('dossier.open_next')}
          </button>
        )}

        {/* Link to EUREX invoicing */}
        {dossier.status === 'en_cours' && (
          <a
            href={`/eurex/achats`}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-orange-50 text-orange-700 hover:bg-orange-100 transition-all"
          >
            <ExternalLink size={14} />
            Générer les écritures
          </a>
        )}

        {/* Duplication de la checklist vers un autre exercice : expert partout,
            comptable vers un exercice passe (retour arriere sur ses dossiers) */}
        <button
          onClick={() => { setDupYear(isExpert ? dossier.exercice + 1 : dossier.exercice - 1); setShowDup(true); }}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-gray-100 text-gray-700 hover:bg-gray-200 transition-all"
          title={isExpert ? 'Copier la checklist vers un autre exercice' : 'Dupliquer vers un exercice passé'}
          data-testid="btn-duplicate-dossier"
        >
          📋 Dupliquer
        </button>
        {isExpert && (
          <>
            {/* Transfert du client vers un autre comptable */}
            <button
              onClick={() => { setTransferComp(''); setShowTransfer(true); }}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-amber-50 text-amber-700 hover:bg-amber-100 transition-all"
              title="Transférer ce client (et ses dossiers) à un autre comptable"
              data-testid="btn-transfer-dossier"
            >
              🔀 Transférer
            </button>
          </>
        )}
      </div>

      {/* Expert: Time by user + details */}
      {isExpert && (
        <div className="bg-white border border-purple-100 rounded-xl p-4 space-y-3">
          <h3 className="text-sm font-semibold text-gray-700 flex items-center gap-2">
            <Users size={14} className="text-purple-600" />
            Vue expert — Détails par comptable
          </h3>
          {/* Time breakdown */}
          {dossier.time_by_user && dossier.time_by_user.length > 0 && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {dossier.time_by_user.map((u: any, i: number) => (
                <div key={i} className="bg-gray-50 rounded-lg p-2.5">
                  <p className="text-[11px] text-gray-500">{u.user_name}</p>
                  <p className="text-sm font-bold font-mono text-gray-800">{formatTime(u.seconds)}</p>
                </div>
              ))}
            </div>
          )}
          {dossier.time_by_user?.length === 0 && (
            <p className="text-xs text-gray-400">Aucun temps enregistré</p>
          )}
        </div>
      )}

      {/* Échéances fiscales du dossier (alertes dates butoirs) */}
          <OrgAlerts dossierId={dossier.id} personType={dossier.person_type} exportStatus={dossier.export_status} />

      {/* Legend */}
      <DonutLegend fait={scopeStats.fait} enCours={scopeStats.enCours} bloqueClient={scopeStats.bloque} />

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
        {([
          { key: 'checklist' as Tab, label: t('dossier.checklist'), count: scopeStats.total },
          { key: 'year' as Tab, label: t('dossier.year'), icon: <CalendarDays size={14} /> },
          { key: 'documents' as Tab, label: t('dossier.documents'), count: dossier.documents.length },
          { key: 'notes' as Tab, label: t('dossier.notes'), count: dossier.notes.length },
          { key: 'timeline' as Tab, label: t('dossier.timeline') },
          ...(isExpert ? [{ key: 'audit' as Tab, label: 'Audit', icon: <Activity size={14} /> }] : []),
          { key: 'time' as Tab, label: 'Heures', icon: <Timer size={14} /> },
        ]).map(t2 => (
          <button
            key={t2.key}
            data-testid={`tab-${t2.key}`}
            onClick={() => setTab(t2.key)}
            className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              tab === t2.key ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {t2.icon} {t2.label}
            {t2.count !== undefined && (
              <span className="ml-1 px-1.5 py-0.5 rounded-full bg-gray-200 text-[10px] text-gray-600">{t2.count}</span>
            )}
          </button>
        ))}
      </div>

      {tab === 'time' && (
        <div className="space-y-3" data-testid="time-details-tab">
          <div className="card p-4">
            <h3 className="font-semibold text-sm text-gray-800">Détail des heures — {dossier.client_name}, exercice {dossier.exercice}</h3>
            <p className="text-xs text-gray-500 mt-1">Temps pointé par tâche et intervenant, y compris la vérification. Le coût salarial reste confidentiel et réservé aux superviseurs.</p>
          </div>
          {(dossier.time_entries || []).length === 0 ? (
            <div className="card p-8 text-center text-sm text-gray-400">Aucune heure enregistrée pour ce dossier.</div>
          ) : (
            <div className="card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs font-semibold uppercase table-header">
                    <th className="px-3 py-2">Tâche</th><th className="px-3 py-2">Partie</th><th className="px-3 py-2">Intervenant</th><th className="px-3 py-2">Date</th><th className="px-3 py-2 text-right">Temps pointé</th><th className="px-3 py-2">Note</th><th className="px-3 py-2 text-right">Actions</th>
                  </tr></thead>
                  <tbody className="divide-y divide-gray-100">
                    {(dossier.time_entries || []).map((entry: any) => (
                      <tr key={entry.id} data-testid="dashboard-time-entry">
                        <td className="px-3 py-2">{entry.task_label}</td>
                        <td className="px-3 py-2 text-xs">
                          <span className={`px-1.5 py-0.5 rounded-full font-medium ${entry.task_part === 'entreprise' ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-700'}`}>
                            {entry.task_part === 'entreprise' ? 'Entreprise' : 'Comptable'}
                          </span>
                        </td>
                        <td className="px-3 py-2">{entry.user_name} <span className="text-xs text-gray-400">({entry.user_role_label || entry.user_role || ''})</span></td>
                        <td className="px-3 py-2 text-xs text-gray-500">{new Date(String(entry.started_at).replace(' ', 'T') + 'Z').toLocaleString('fr-FR')}</td>
                        <td className="px-3 py-2 text-right font-mono">{formatTime(Number(entry.duration_seconds) || 0)}</td>
                        <td className="px-3 py-2 text-xs text-gray-500">{entry.note || '-'}</td>
                      <td className="px-3 py-2 text-right">
                        {(entry.user_id === state.user?.id || isExpert) && (
                          <div className="flex gap-1 justify-end">
                            <button onClick={() => openEditTime(entry)} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-600 hover:bg-blue-100" title="Modifier">✎</button>
                            <button onClick={() => deleteTimeEntry(entry)} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 text-red-600 hover:bg-red-100" title="Supprimer">🗑</button>
                          </div>
                        )}
                      </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="border-t px-3 py-2 text-right font-semibold text-sm">
                Total dossier : {formatTime((dossier.time_entries || []).reduce((sum: number, entry: any) => sum + (Number(entry.duration_seconds) || 0), 0))}
                {' · '}
                <span className="text-blue-700">Comptable {formatTime((dossier.time_by_part?.entreprise || 0) + (dossier.time_by_part?.comptable || 0))}</span>
              </div>
            </div>
          )}
          {isExpert && costSummary?.time_cost_by_user?.length > 0 && (
            <div className="card overflow-hidden" data-testid="dossier-cost-by-user">
              <div className="px-3 py-2 bg-gray-50 border-b text-sm font-semibold text-gray-700">Coût du temps par intervenant (confidentiel)</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs font-semibold uppercase table-header">
                    <th className="px-3 py-2">Intervenant</th><th className="px-3 py-2">Rôle</th><th className="px-3 py-2 text-right">Temps</th><th className="px-3 py-2 text-right">Taux horaire</th><th className="px-3 py-2 text-right">Coût</th>
                  </tr></thead>
                  <tbody className="divide-y divide-gray-100">
                    {costSummary.time_cost_by_user.map((r: any) => (
                      <tr key={r.user_id}>
                        <td className="px-3 py-2">{r.full_name}</td>
                        <td className="px-3 py-2 text-xs text-gray-500">{r.role_label || r.role}</td>
                        <td className="px-3 py-2 text-right font-mono">{formatTime(Number(r.seconds) || 0)}</td>
                        <td className="px-3 py-2 text-right text-xs text-gray-500">{r.hourly_cost_cents == null ? '—' : `${(r.hourly_cost_cents / 100).toFixed(2)} DT/h`}</td>
                        <td className="px-3 py-2 text-right font-semibold text-emerald-700">{r.cost_cents == null ? 'à compléter' : `${(r.cost_cents / 100).toFixed(2)} DT`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="border-t px-3 py-2 text-right font-semibold text-sm">
                Total : {costSummary.time_cost_complete && costSummary.total_time_cost_cents != null ? `${(costSummary.total_time_cost_cents / 100).toFixed(2)} DT` : 'à compléter (taux horaire manquant)'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab: Checklist */}
      {tab === 'checklist' && (
        <div className="space-y-2">
          {/* Tâche optionnelle : Reporting mensuel (masquer / restaurer par dossier) + vue kanban */}
          <div className="flex justify-end gap-2">
            <button
              data-testid="kanban-toggle"
              onClick={() => setKanban(k => !k)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${
                kanban ? 'bg-purple-600 border-purple-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-purple-300 hover:text-purple-700'
              }`}
            >
              {kanban ? '☰ Liste' : '▦ Kanban'}
            </button>
            <button
              data-testid="reporting-toggle"
              onClick={toggleReporting}
              disabled={reportingBusy}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all disabled:opacity-50 ${
                reportingIsHidden
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:border-emerald-300'
                  : 'bg-white border-gray-200 text-gray-600 hover:border-purple-300 hover:text-purple-700'
              }`}
            >
              {reportingIsHidden ? '↩️ Restaurer « Reporting mensuel »' : '🙈 Masquer « Reporting mensuel »'}
            </button>
          </div>
          {/* Filtre par mois */}
          <div className="flex flex-wrap gap-1.5">
            {monthChips.map(chip => (
              <button
                key={String(chip.key)}
                data-testid={`month-chip-${String(chip.key)}`}
                onClick={() => setMonthFilter(chip.key)}
                className={`px-2.5 py-1 rounded-full text-xs font-medium transition-all ${
                  monthFilter === chip.key
                    ? 'bg-purple-600 text-white shadow-sm'
                    : 'bg-white border border-gray-200 text-gray-600 hover:border-purple-300'
                }`}
              >
                {chip.label}
                <span className={`ml-1 text-[10px] ${monthFilter === chip.key ? 'text-purple-200' : 'text-gray-400'}`}>
                  {chip.count}
                </span>
              </button>
            ))}
          </div>

          {/* Vue kanban : la checklist en colonnes de statut (boutons de transition) */}
          {kanban && (
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-2" data-testid="kanban-board">
              {([
                { key: 'a_faire', title: 'À faire', cls: 'border-gray-200', dot: 'bg-gray-400' },
                { key: 'en_cours', title: 'En cours', cls: 'border-blue-200', dot: 'bg-blue-500' },
                { key: 'a_verifier', title: 'À vérifier', cls: 'border-amber-200', dot: 'bg-amber-500' },
                { key: 'fait', title: 'Fait', cls: 'border-emerald-200', dot: 'bg-emerald-500' },
                { key: 'bloque_client', title: 'Bloqué', cls: 'border-red-200', dot: 'bg-red-500' },
              ] as const).map(col => {
                const list = filterTasksByMonth(dossier.tasks, monthFilter).filter(t => t.status === col.key);
                return (
                  <div key={col.key} className={`card p-2.5 ${col.cls}`} data-testid={`kanban-col-${col.key}`}>
                    <h4 className="text-[11px] font-bold text-gray-600 uppercase tracking-wide flex items-center gap-1.5 mb-2">
                      <span className={`inline-block w-2 h-2 rounded-full ${col.dot}`} />
                      {col.title}
                      <span className="ml-auto text-gray-400 font-mono">{list.length}</span>
                    </h4>
                    <div className="space-y-1.5 max-h-96 overflow-y-auto pr-0.5">
                      {list.map(task => (
                        <div key={task.id} className="bg-gray-50 border border-gray-100 rounded-lg p-2" data-testid="kanban-card">
                          <p className="text-xs font-medium text-gray-700 leading-snug">{task.label}</p>
                           {(task.effective_norm_seconds ?? task.norm_seconds) != null && (
                             <p className="text-[10px] mt-0.5">
                               <span className="text-indigo-600">⏱ Norme {formatTime(task.effective_norm_seconds ?? task.norm_seconds ?? 0)}</span>
                               {Number(task.total_time_seconds || 0) > (task.effective_norm_seconds ?? task.norm_seconds ?? 0) && (
                                 <span className="ml-1 font-bold text-red-700" data-testid="kanban-over-norm" title={`Temps total ${formatTime(task.total_time_seconds)}`}>
                                   ⚠ +{formatTime(Number(task.total_time_seconds) - (task.effective_norm_seconds ?? task.norm_seconds ?? 0))} au-dessus
                                 </span>
                               )}
                             </p>
                           )}
                          {task.month && (
                            <p className="text-[10px] text-gray-400 mt-0.5">{monthLabel(task.month)}</p>
                          )}
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {task.status === 'a_faire' && (
                              <>
                                <button onClick={() => updateTaskStatus(task.id, 'en_cours')} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-600 hover:bg-blue-100">▶</button>
                                <button onClick={() => updateTaskStatus(task.id, 'fait')} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-600 hover:bg-emerald-100">✓</button>
                              </>
                            )}
                            {task.status === 'en_cours' && (
                              <>
                                <button onClick={() => updateTaskStatus(task.id, 'fait')} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-600 hover:bg-emerald-100">✓ Terminer</button>
                                <button onClick={() => updateTaskStatus(task.id, 'bloque_client', prompt('Raison du blocage client ?') || undefined)} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 text-red-600 hover:bg-red-100">⏸</button>
                              </>
                            )}
                            {task.status === 'a_verifier' && (
                              <>
                                <button onClick={() => { if (isExpert) openVerifyModal(task); else updateTaskStatus(task.id, 'fait'); }} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-600 hover:bg-emerald-100">✓ Valider</button>
                                {(isExpert || isTaskOwner(task)) && (
                                  <button onClick={() => openReturnModal(task)} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-600 hover:bg-amber-100" title="Renvoyer en correction" data-testid="task-return-btn">↩</button>
                                )}
                              </>
                            )}
                            {task.status === 'fait' && (
                              <button onClick={() => updateTaskStatus(task.id, 'en_cours')} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-gray-100 text-gray-600 hover:bg-gray-200">↩ Rouvrir</button>
                            )}
                            {task.status === 'bloque_client' && (
                              <button onClick={() => unblockTask(task)} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-600 hover:bg-blue-100" data-testid="task-unblock-btn">▶ Débloquer</button>
                            )}
                             {task.status !== 'fait' && (dossier?.running_timers || []).some(r => r.task_id === task.id && r.user_id === state.user?.id) ? (
                               <button onClick={(e) => { e.stopPropagation(); stopTimer(task.id); }} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 text-red-600 hover:bg-red-100">⏹</button>
                             ) : task.status !== 'fait' ? (
                               <button onClick={(e) => { e.stopPropagation(); startTimer(task.id); }} className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-600 hover:bg-emerald-100">▶</button>
                             ) : null}
                          </div>
                        </div>
                      ))}
                      {list.length === 0 && (
                        <p className="text-[10px] text-gray-300 italic text-center py-2">—</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {!kanban && visibleGroups.map(group => (
          <div key={String(group.month)} className="space-y-2">
            {monthFilter === 'tous' && (
              <div className="flex items-center gap-2 pt-2">
                <h4 className="text-xs font-bold text-gray-500 uppercase tracking-wide">
                  {group.month ? monthLabel(group.month) : t('dossier.filter_annual')}
                </h4>
                <span className="text-[10px] text-gray-400 font-mono">{group.stats.fait}/{group.stats.total}</span>
                <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 rounded-full transition-all"
                    style={{ width: `${group.stats.total ? Math.round((group.stats.fait / group.stats.total) * 100) : 0}%` }}
                  />
                </div>
                {group.stats.bloque > 0 && (
                  <span className="text-[10px] text-red-600 bg-red-50 px-1.5 py-0.5 rounded-full font-medium">
                    🔴 {group.stats.bloque}
                  </span>
                )}
              </div>
            )}
            {group.tasks.length === 0 ? (
              <p className="text-xs text-gray-400 text-center py-4 bg-white border border-dashed border-gray-200 rounded-xl">
                {t('dossier.empty_month')}
              </p>
            ) : group.tasks.map(task => {
            const Icon = STATUS_ICONS[task.status] || Circle;
            const isExpanded = expandedTask === task.id;
            const isBlocked = task.status === 'bloque_client';
            const taskDocs = docsMap[task.id] || [];

            return (
              <div
                key={task.id}
                id={`task-${task.id}`}
                data-testid="task-row"
                className={`card overflow-hidden transition-all ${
                  isBlocked ? 'border-red-200' : 'border-gray-200'
                } ${highlightTaskId === task.id ? 'border-red-500 ring-2 ring-red-400 shadow-lg shadow-red-100' : ''}`}
              >
                <div
                  className="flex items-center gap-3 p-3 cursor-pointer hover:bg-gray-50 transition-colors group/task"
                  onClick={() => setExpandedTask(isExpanded ? null : task.id)}
                >
                  <Icon size={18} className={STATUS_COLORS[task.status]?.split(' ')[0] || 'text-gray-400'} />
                  {/* Etat de verification : fait NON verifie vs fait verifie */}
                  {task.status === 'a_verifier' && (
                    <span
                      className="text-[10px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap bg-amber-100 text-amber-700"
                      title="Travaillée, mais pas encore vérifiée par l'expert/manager"
                      data-testid="tag-a-verifier"
                    >
                      ⏳ À vérifier
                    </span>
                  )}
                  {task.status === 'fait' && (
                    <span
                      className="text-[10px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap bg-teal-50 text-teal-700"
                      title={task.verified_by_name ? 'Vérifiée par un expert/manager' : 'Fait — pas encore vérifié par un expert/manager'}
                      data-testid="tag-fait"
                    >
                      {task.verified_by_name ? '✅ Vérifié' : '✅ Fait'}
                    </span>
                  )}
                  {monthFilter === 'tous' && task.month && (
                    <span className="text-[10px] font-semibold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded-full">
                      {monthShort(task.month)}
                    </span>
                  )}
                  {editingTaskId === task.id ? (
                    <input
                      autoFocus
                      value={editTaskLabel}
                      onChange={e => setEditTaskLabel(e.target.value)}
                      onBlur={() => renameTask(task.id)}
                      onKeyDown={e => { if (e.key === 'Enter') renameTask(task.id); if (e.key === 'Escape') setEditingTaskId(null); }}
                      onClick={e => e.stopPropagation()}
                      className="flex-1 text-sm font-medium border border-purple-300 rounded px-2 py-0.5 outline-none focus:ring-2 focus:ring-purple-500"
                    />
                  ) : (
                    <span className={`flex-1 text-sm font-medium ${task.status === 'fait' ? 'text-gray-400 line-through' : 'text-gray-800'}`}>
                      {task.label}
                    </span>
                  )}
                  {task.due_date && editingTaskId !== task.id && (
                    <span
                      title={`${t('alerts.due_date')} : ${formatDueDate(task.due_date)}`}
                      className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                        alertState(task.due_date, 7) === 'overdue'
                          ? 'bg-red-100 text-red-700'
                          : alertState(task.due_date, 7) === 'soon'
                            ? 'bg-orange-100 text-orange-700'
                            : 'bg-gray-100 text-gray-500'
                      }`}
                    >
                      📅 {formatDueDate(task.due_date)}
                    </span>
                  )}
                  {(() => {
                     const norm = task.effective_norm_seconds ?? task.norm_seconds ?? null;
                     const over = norm != null && Number(task.total_time_seconds || 0) > norm;
                     // Expert/manager : clic sur le badge pour éditer la norme depuis le dossier
                     if (isExpert && normEditTaskId === task.id) {
                       return (
                         <span className="inline-flex items-center gap-1 text-[10px] text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded-full whitespace-nowrap" onClick={e => e.stopPropagation()} data-testid="task-norm-editor">
                           <span className="font-semibold">⏱ Norme</span>
                           <input type="number" min="0" max="720" value={normEditH} onChange={e => setNormEditH(e.target.value)} className="w-9 px-1 py-0.5 text-[10px] text-gray-800 border border-indigo-200 rounded" placeholder="h" aria-label="Heures norme tâche" autoFocus />
                           <span>h</span>
                           <input type="number" min="0" max="59" value={normEditM} onChange={e => setNormEditM(e.target.value)} className="w-9 px-1 py-0.5 text-[10px] text-gray-800 border border-indigo-200 rounded" placeholder="min" aria-label="Minutes norme tâche" />
                           <span>min</span>
                           <button onClick={e => { e.stopPropagation(); saveTaskNorm(task); }} disabled={normSaving} className="font-bold text-emerald-700 hover:text-emerald-900 disabled:opacity-50" title="Enregistrer la norme">{normSaving ? '…' : '✓'}</button>
                           <button onClick={e => { e.stopPropagation(); resetTaskNorm(task); }} disabled={normSaving} className="font-bold text-gray-500 hover:text-gray-700 disabled:opacity-50" title="Réinitialiser au modèle">↩</button>
                           <button onClick={e => { e.stopPropagation(); setNormEditTaskId(null); }} className="font-bold text-red-500 hover:text-red-700" title="Annuler">✕</button>
                         </span>
                       );
                     }
                     return (
                       <>
                         <span
                           className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${isExpert ? 'cursor-pointer hover:bg-indigo-100' : ''} ${over ? 'text-red-700 bg-red-50' : 'text-indigo-700 bg-indigo-50'}`}
                           title={isExpert
                             ? `Norme de temps pour cette tâche${task.dossier_norm_seconds != null ? ' (norme entreprise)' : ''} — cliquer pour modifier`
                             : `Norme de temps pour cette tâche${task.dossier_norm_seconds != null ? ' (norme entreprise)' : ''}`}
                           data-testid="task-norm"
                           onClick={e => {
                             if (!isExpert) return;
                             e.stopPropagation();
                             setNormEditTaskId(task.id);
                             setNormEditH(norm == null ? '' : String(Math.floor(norm / 3600)));
                             setNormEditM(norm == null ? '' : String(Math.floor((norm % 3600) / 60)));
                           }}
                         >
                           ⏱ Norme {norm != null ? formatTime(norm) : '— à définir'}
                         </span>
                         {over && (
                           <span
                             className="text-[10px] font-bold text-red-700 bg-red-100 px-1.5 py-0.5 rounded-full whitespace-nowrap"
                             title={`Temps total ${formatTime(task.total_time_seconds)} — norme ${formatTime(norm)}`}
                             data-testid="task-over-norm"
                           >
                             ⚠ +{formatTime(Number(task.total_time_seconds) - norm)} au-dessus
                           </span>
                         )}
                       </>
                     );
                   })()}
                   {(() => {
                     const myRunning = (dossier?.running_timers || []).find(r => r.task_id === task.id && r.user_id === state.user?.id);
                     if (task.status === 'fait') return null;
                     if (myRunning) {
                       return (
                         <button
                           data-testid="timer-stop-inline"
                           onClick={(e) => { e.stopPropagation(); stopTimer(task.id); }}
                           className="text-[10px] font-semibold text-red-700 bg-red-50 px-2 py-0.5 rounded-full whitespace-nowrap hover:bg-red-100"
                           title="Arrêter votre chrono sur cette tâche"
                         >
                           ⏹ Arrêter {formatTime(getMyLiveElapsed(myRunning.started_at))}
                         </button>
                       );
                     }
                     return (
                       <button
                         data-testid="timer-start-inline"
                         onClick={(e) => { e.stopPropagation(); startTimer(task.id); }}
                         className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full whitespace-nowrap hover:bg-emerald-100"
                         title="Démarrer le chrono sur cette tâche"
                       >
                         ▶ Commencer
                       </button>
                     );
                   })()}
                   {task.status === 'bloque_client' && (
                    <button
                      data-testid="task-unblock-btn-inline"
                      onClick={(e) => { e.stopPropagation(); unblockTask(task); }}
                      className="text-[10px] font-semibold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full whitespace-nowrap hover:bg-blue-100"
                    >
                      ▶ Débloquer
                    </button>
                  )}
                  {task.status === 'a_verifier' && task.verify_due_at && editingTaskId !== task.id && (
                    <span
                      title="Délai de validation (fixé par l'expert/manager)"
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                        verifyLeftSec(task.verify_due_at) < 0
                          ? 'bg-red-100 text-red-700 animate-pulse'
                          : verifyLeftSec(task.verify_due_at) < 3600
                            ? 'bg-orange-100 text-orange-700'
                            : 'bg-amber-100 text-amber-700'
                      }`}
                    >
                      ⏳ {verifyLabel(task.verify_due_at)}
                    </span>
                  )}
                  {task.total_time_seconds > 0 && (
                    <span className="text-[11px] text-gray-400 font-mono">
                      {formatTime(task.total_time_seconds)}
                    </span>
                  )}
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-700">Comptable</span>
                  {task.assigned_comptable_name && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded-full font-medium">
                      <UserRound size={10} />
                      {task.assigned_comptable_name}
                    </span>
                  )}
                  {task.done_by_name && (
                    <span
                      className="inline-flex items-center gap-1 text-[10px] text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded-full font-medium"
                      title="Qui a travaillé cette tâche"
                      data-testid="tag-done-by"
                    >
                      <UserRound size={10} />
                      Travaillé par {task.done_by_name}
                    </span>
                  )}
                  {(() => {
                    const mine = (task.collaborators || []).find(c => c.user_id === state.user?.id);
                    if (!mine) return null;
                    return (
                      <span
                        className="inline-flex items-center gap-1 text-[10px] text-indigo-700 bg-indigo-100 px-1.5 py-0.5 rounded-full font-medium"
                        title={mine.added_by_name ? `Vous avez été tagué par ${mine.added_by_name}` : 'Vous êtes tagué sur cette tâche'}
                        data-testid="task-tagged-me"
                      >
                        👥 Vous êtes tagué{mine.added_by_name ? ` par ${mine.added_by_name}` : ''}
                      </span>
                    );
                  })()}
                  {task.status === 'fait' && task.verified_by_name && (
                    <span
                      className="text-[10px] text-teal-700 bg-teal-50 px-1.5 py-0.5 rounded-full font-medium"
                      title="Qui a fait la vérification"
                      data-testid="tag-verified-by"
                    >
                      ✓ Vérifié par {task.verified_by_name} ({task.verified_by_role || 'expert'})
                    </span>
                  )}
                  {task.late_reason && (
                    <span
                      className="inline-flex items-center gap-1 text-[10px] text-orange-700 bg-orange-50 px-1.5 py-0.5 rounded-full font-medium"
                      title="Motif de retard : tâche terminée après la norme"
                      data-testid="tag-late-reason"
                    >
                      🕐 Terminé après la norme — {task.late_reason}
                    </span>
                  )}
                  {isBlocked && (
                    <span className="text-xs text-red-600 bg-red-50 px-2 py-0.5 rounded-full font-medium">
                      {task.blocked_reason || t('status.bloque_client')}
                    </span>
                  )}
                  {taskDocs.length > 0 && (
                    <span
                      title={t('dossier.documents')}
                      className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                        taskDocs.some(d => d.received) ? 'bg-emerald-50 text-emerald-700' : 'bg-blue-50 text-blue-700'
                      }`}
                    >
                      📎 {taskDocs.length}
                    </span>
                  )}
                  {isExpanded ? <ChevronUp size={16} className="text-gray-400" /> : <ChevronDown size={16} className="text-gray-400" />}
                </div>

                {isExpanded && (
                  <div className="px-3 pb-3 pt-1 border-t border-gray-100">
                    {/* Timer section : le temps du cabinet est comptabilisé côté Comptable. */}
                    <div className="flex items-center gap-3 mb-3 p-2 bg-gray-50 rounded-lg">
                      {(() => {
                        const running = (dossier?.running_timers || []).filter(r => r.task_id === task.id);
                        const mine = running.find(r => r.user_id === state.user?.id);
                        const others = running.filter(r => r.user_id !== state.user?.id);
                        const othersNames = others.map(o => o.user_name).join(', ');
                        if (mine) {
                          return (
                            <>
                              <div className="flex items-center gap-2">
                                <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                                <span className="text-xs text-gray-500">Depuis</span>
                                <span className="text-sm font-mono font-bold text-red-600" data-testid="my-timer-elapsed">
                                  {formatTime(getMyLiveElapsed(mine.started_at))}
                                </span>
                                {myTimerAtLimit(mine.started_at) && (
                                  <span className="text-[10px] font-semibold text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded-full" data-testid="my-timer-limit">
                                    plafond atteint
                                  </span>
                                )}
                              </div>
                              {others.length > 0 && (
                                <span className="text-[11px] text-orange-600 font-medium" data-testid="other-timers">
                                  + {othersNames} chronomètre aussi
                                </span>
                              )}
                              <button
                                data-testid="timer-stop"
                                onClick={() => stopTimer(task.id)}
                                className="ml-auto px-3 py-1.5 rounded-lg text-xs font-medium bg-red-600 text-white hover:bg-red-700 transition-all"
                              >
                                ⏹ Arrêter
                              </button>
                            </>
                          );
                        }
                        return (
                          <>
                            <span className="text-xs text-gray-400">
                              {task.total_time_seconds > 0 ? (
                                <>⏱ Temps total: <strong className="text-gray-600">{formatTime(task.total_time_seconds)}</strong></>
                              ) : (
                                '⏱ Pas encore chronométré'
                              )}
                            </span>
                            {(() => {
                              const norm = task.effective_norm_seconds ?? task.norm_seconds ?? null;
                              if (norm == null) return null;
                              const over = task.total_time_seconds > norm;
                              return <span className={`text-[11px] rounded px-2 py-1 ${over ? 'text-red-700 bg-red-50 font-semibold' : 'text-indigo-700 bg-indigo-50'}`} data-testid="task-norm-detail">
                                {over && '⚠ '}{norm != null && `Norme ${formatTime(norm)} · ${over ? `+${formatTime(task.total_time_seconds - norm)} au-dessus` : `${formatTime(norm - task.total_time_seconds)} restantes`}`}
                              </span>;
                            })()}
                            {isExpert && task.dossier_norm_seconds != null && <span className="text-[10px] text-violet-600">(norme entreprise)</span>}
                            {isExpert && task.time_cost_cents != null && (
                              <span className="text-[11px] text-emerald-700 bg-emerald-50 rounded px-2 py-1" data-testid="task-time-cost">Coût { (task.time_cost_cents / 100).toFixed(2) } DT</span>
                            )}
                            {others.length > 0 && (
                              <span className="text-[11px] text-orange-600 font-medium" data-testid="other-timers">
                                ⏱ {othersNames} chronomètre
                              </span>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); setTimeTaskId(timeTaskId === task.id ? null : task.id); setTimeH(''); setTimeM(''); setTimeNote(''); }}
                              disabled={task.status === 'fait'}
                              title="Ajouter du temps passé manuellement"
                              className="ml-auto px-3 py-1.5 rounded-lg text-xs font-medium bg-purple-100 text-purple-700 hover:bg-purple-200 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                            >
                              ➕ Temps
                            </button>
                            <button
                              data-testid="timer-start"
                              onClick={() => startTimer(task.id)}
                              disabled={task.status === 'fait'}
                              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                            >
                              ▶ Commencer
                            </button>
                          </>
                        );
                      })()}
                    </div>

                    {/* Collaboration : taguer un autre comptable sur cette tache */}
                    <div className="flex flex-wrap items-center gap-2 mb-3 p-2 bg-indigo-50/60 border border-indigo-100 rounded-lg" onClick={e => e.stopPropagation()}>
                      <span className="text-xs font-semibold text-indigo-700">👥 Collaboration</span>
                      {(task.collaborators || []).map(c => (
                        <span
                          key={c.user_id}
                          data-testid="task-collab"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[11px] font-medium"
                          title={c.added_by_name ? `Tagué par ${c.added_by_name}` : undefined}
                        >
                          {c.full_name}{c.user_id === state.user?.id ? ' (vous)' : ''}
                          <button
                            onClick={() => removeCollab(task.id, c.user_id)}
                            title="Retirer le collaborateur"
                            data-testid="task-collab-remove"
                            className="text-indigo-400 hover:text-indigo-700 font-bold leading-none"
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                      {collabTaskId !== task.id && (
                        <button
                          onClick={() => openCollab(task.id)}
                          data-testid="task-collab-add"
                          className="px-2.5 py-1 rounded-lg text-[11px] font-medium btn btn-indigo hover:bg-indigo-700 transition-all"
                        >
                          + Taguer un comptable
                        </button>
                      )}
                      {collabTaskId === task.id && (
                        <div className="flex flex-wrap items-center gap-1.5 w-full">
                          {collabLoading ? (
                            <span className="inline-flex items-center gap-2 text-xs text-indigo-600 px-2 py-1" data-testid="task-collab-loading">
                              <span className="inline-block w-3.5 h-3.5 border-2 border-indigo-300 border-t-indigo-600 rounded-full animate-spin" />
                              Chargement des comptables…
                            </span>
                          ) : (
                            <select
                              value={collabUser}
                              onChange={e => setCollabUser(e.target.value)}
                              data-testid="task-collab-select"
                              className="border border-indigo-200 rounded-lg px-2 py-1 text-xs bg-white focus:ring-2 focus:ring-indigo-500 outline-none max-w-[190px]"
                            >
                              <option value="">Choisir un comptable…</option>
                              {collabCands.map(c => (
                                <option key={c.id} value={c.id}>{c.full_name}{c.has_access ? ' (accès)' : ''}</option>
                              ))}
                            </select>
                          )}
                          <button
                            onClick={() => submitCollab(task.id)}
                            disabled={!collabUser || collabBusy}
                            data-testid="task-collab-confirm"
                            className="px-2.5 py-1 rounded-lg text-xs font-medium btn btn-indigo hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                          >
                            {collabBusy ? '…' : '✓ Taguer'}
                          </button>
                          <button
                            onClick={() => setCollabTaskId(null)}
                            className="px-2 py-1 rounded-lg text-xs text-gray-500 hover:text-gray-700 hover:bg-indigo-100 transition-all"
                          >
                            ✕
                          </button>
                          <span className="text-[10px] text-indigo-500 w-full">
                            Le comptable peut pointer son temps sur cette tâche tant que le tag existe (pas d'accès renfort).
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Validation : delai + fixation par l'expert/manager */}
                    {task.status === 'a_verifier' && (
                      <div className="flex items-center gap-2 mb-3 p-2 bg-amber-50 border border-amber-200 rounded-lg" onClick={e => e.stopPropagation()}>
                        <span className="text-xs font-semibold text-amber-800">Validation :</span>
                        <span className={`text-xs font-bold ${verifyLeftSec(task.verify_due_at) < 0 ? 'text-red-600' : verifyLeftSec(task.verify_due_at) < 3600 ? 'text-orange-600' : 'text-amber-700'}`}>
                          {verifyLabel(task.verify_due_at)}
                        </span>
                        {isExpert && (
                          <>
                            <input
                              type="number"
                              min={1}
                              max={720}
                              placeholder="h"
                              value={vdH[task.id] || ''}
                              onChange={e => setVdH(prev => ({ ...prev, [task.id]: e.target.value }))}
                              className="w-16 px-2 py-1 text-xs border border-amber-300 rounded outline-none focus:ring-2 focus:ring-amber-400"
                            />
                            <button
                              onClick={() => setVerifyDue(task.id)}
                              className="px-2.5 py-1 rounded-lg text-xs font-medium bg-amber-500 text-white hover:bg-amber-600 transition-all"
                            >
                              Fixer le délai
                            </button>
                          </>
                        )}
                      </div>
                    )}

                    {timeTaskId === task.id && (
                      <div
                        className="flex items-center gap-2 mb-3 p-2 bg-purple-50 border border-purple-200 rounded-lg"
                        onClick={e => e.stopPropagation()}
                      >
                        <span className="text-xs font-medium text-purple-700">Temps passé :</span>
                        <input
                          value={timeH}
                          onChange={e => setTimeH(e.target.value.replace(/[^0-9]/g, ''))}
                          placeholder="hh"
                          maxLength={2}
                          autoFocus
                          className="w-12 text-center border border-purple-200 rounded-lg px-2 py-1 text-sm font-mono focus:ring-2 focus:ring-purple-500 outline-none bg-white"
                        />
                        <span className="text-xs text-purple-600 font-semibold">h</span>
                        <input
                          value={timeM}
                          onChange={e => setTimeM(e.target.value.replace(/[^0-9]/g, ''))}
                          placeholder="mm"
                          maxLength={2}
                          className="w-12 text-center border border-purple-200 rounded-lg px-2 py-1 text-sm font-mono focus:ring-2 focus:ring-purple-500 outline-none bg-white"
                        />
                        <span className="text-xs text-purple-600 font-semibold">m</span>
                        <input
                          value={timeNote}
                          onChange={e => setTimeNote(e.target.value)}
                          placeholder="Note : sur quoi porte ce temps ?"
                          maxLength={200}
                          className="flex-1 min-w-[140px] border border-purple-200 rounded-lg px-2 py-1 text-xs focus:ring-2 focus:ring-purple-500 outline-none bg-white"
                        />
                        <button
                          onClick={() => addManualTime(task.id)}
                          className="ml-auto px-3 py-1.5 rounded-lg text-xs font-medium btn btn-accent hover:bg-purple-700 transition-all"
                        >
                          ✓ Ajouter
                        </button>
                        <button
                          onClick={() => setTimeTaskId(null)}
                          className="px-2 py-1.5 rounded-lg text-xs text-gray-500 hover:text-gray-700 hover:bg-purple-100 transition-all"
                        >
                          ✕
                        </button>
                      </div>
                    )}

                    {/* Saisies temps de CETTE tâche : chaque ajout (avec sa note) s'inscrit ici */}
                    {(() => {
                      const entries = (dossier.time_entries || []).filter((e: any) => e.task_id === task.id);
                      if (!entries.length) return null;
                      return (
                        <div className="mt-1 mb-3 space-y-1" onClick={e => e.stopPropagation()}>
                          <span className="text-[11px] font-semibold text-gray-500" data-testid="task-time-entries">
                            ⏱ Saisies ({entries.length})
                          </span>
                          {entries.map((e: any) => (
                            <div
                              key={e.id}
                              data-testid="task-time-entry"
                              className="flex flex-wrap items-center gap-2 text-[11px] bg-purple-50/50 border border-purple-100 rounded-lg px-2 py-1"
                            >
                              <span className="font-mono font-bold text-purple-700">{formatTime(e.duration_seconds || 0)}</span>
                              <span className="text-gray-500">{e.user_name}</span>
                              <span className="text-gray-400">
                                {new Date(String(e.started_at).replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                              </span>
                              {e.note && <span className="text-purple-600 italic flex-1 min-w-[120px]">📝 {e.note}</span>}
                              {(e.user_id === state.user?.id || isExpert) && (
                                <span className="flex gap-1 ml-auto">
                                  <button
                                    data-testid="task-time-entry-edit"
                                    onClick={() => openEditTime(e)}
                                    title="Modifier ce pointage"
                                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-600 hover:bg-blue-100"
                                  >✎</button>
                                  <button
                                    data-testid="task-time-entry-delete"
                                    onClick={() => deleteTimeEntry(e)}
                                    title="Supprimer ce pointage"
                                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 text-red-600 hover:bg-red-100"
                                  >🗑</button>
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      );
                    })()}

                    <div className="flex flex-wrap gap-2">
                      {/* Edit label button */}
                      <button
                        onClick={(e) => { e.stopPropagation(); setEditingTaskId(task.id); setEditTaskLabel(task.label); }}
                        className="px-3 py-1.5 rounded-lg text-xs bg-purple-100 text-purple-700 hover:bg-purple-200"
                      >
                        ✏️ Renommer
                      </button>
                      {/* Date butoir */}
                      <label
                        className="flex items-center gap-1.5 text-xs text-gray-600 bg-amber-50 px-2.5 py-1.5 rounded-lg hover:bg-amber-100 cursor-pointer"
                        onClick={e => e.stopPropagation()}
                      >
                        📅 {t('alerts.due_date')}
                        <input
                          type="date"
                          value={task.due_date || ''}
                          onChange={e => setTaskDueValue(task.id, e.target.value)}
                          className="border border-amber-200 rounded px-1.5 py-0.5 text-xs bg-white focus:ring-2 focus:ring-amber-500 outline-none"
                        />
                      </label>
                      {isExpert && (
                        <label className="flex items-center gap-1.5 text-xs text-gray-600" onClick={e => e.stopPropagation()}>
                          <UserRound size={12} className="text-emerald-600" />
                          <select
                            value={task.assigned_comptable_id || ''}
                            onChange={e => assignTask(task.id, e.target.value || null)}
                            className="input-sm px-2 py-1 text-xs max-w-[150px]"
                          >
                            <option value="">Aucun comptable</option>
                            {comptables.filter(c => c.is_active).map(c => (
                              <option key={c.id} value={c.id}>{c.full_name}</option>
                            ))}
                          </select>
                        </label>
                      )}
                      {/* Delete button */}
                      <button
                        onClick={(e) => { e.stopPropagation(); deleteTask(task.id, task.label); }}
                        disabled={!!task.timer_started_at}
                        className="px-3 py-1.5 rounded-lg text-xs bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-40 disabled:cursor-not-allowed ml-auto"
                      >
                        🗑️ Supprimer
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2 mt-2">
                      {task.status !== 'a_faire' && task.status !== 'fait' && (
                        <button onClick={() => updateTaskStatus(task.id, 'a_faire')} className="px-3 py-1.5 rounded-lg text-xs bg-gray-100 text-gray-600 hover:bg-gray-200">
                          {t('status.a_faire')}
                        </button>
                      )}
                      {task.status !== 'fait' && task.status !== 'a_verifier' && (
                        <button onClick={() => updateTaskStatus(task.id, 'fait')} className="px-3 py-1.5 rounded-lg text-xs bg-emerald-100 text-emerald-700 hover:bg-emerald-200">
                          {t('status.fait')}
                        </button>
                      )}
                      {task.status === 'bloque_client' && (
                        <button onClick={() => unblockTask(task)} className="px-3 py-1.5 rounded-lg text-xs bg-blue-50 text-blue-600 hover:bg-blue-100 font-semibold" data-testid="task-unblock-btn-detail">
                          ▶ Débloquer
                        </button>
                      )}
                      {task.status === 'a_verifier' && isExpert && (
                        <button onClick={() => openVerifyModal(task)} className="px-3 py-1.5 rounded-lg text-xs bg-amber-100 text-amber-800 hover:bg-amber-200 font-semibold" data-testid="task-verify-btn">
                          ✅ {t('status.a_verifier_ok')}
                        </button>
                      )}
                      {task.status === 'fait' && isExpert && !!task.verified_by_name && (
                        <button onClick={() => unverifyTask(task)} className="px-3 py-1.5 rounded-lg text-xs bg-gray-100 text-gray-600 hover:bg-gray-200" data-testid="task-unverify-btn">
                          ↩ Annuler la validation
                        </button>
                      )}
                      {task.status === 'a_verifier' && !isExpert && (
                        <span className="px-3 py-1.5 rounded-lg text-xs bg-amber-50 text-amber-700 border border-amber-200 font-medium">
                          ⏳ {t('status.a_verifier_pending')}
                        </span>
                      )}
                      {task.status === 'a_verifier' && !isExpert && isTaskOwner(task) && (
                        <button onClick={() => openReturnModal(task)} className="px-3 py-1.5 rounded-lg text-xs bg-amber-100 text-amber-800 hover:bg-amber-200 font-semibold" data-testid="task-return-btn-detail">
                          ↩ Reprendre
                        </button>
                      )}
                      {task.status !== 'bloque_client' && task.status !== 'fait' && (
                        <button
                          onClick={() => {
                            const reason = prompt('Raison du blocage :');
                            if (reason) updateTaskStatus(task.id, 'bloque_client', reason);
                          }}
                          className="px-3 py-1.5 rounded-lg text-xs bg-red-100 text-red-700 hover:bg-red-200"
                        >
                          {t('status.bloque_client')}
                        </button>
                      )}
                    </div>

                    {/* Documents de la tâche */}
                    <div className="mt-3 border-t border-gray-100 pt-2.5">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">
                          📎 {t('dossier.documents')}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            if (showAddDocFor === task.id) { setShowAddDocFor(null); } else { setShowAddDocFor(task.id); setNewDocLabel(''); setNewDocUrl(''); }
                          }}
                          className={`px-2 py-1 rounded-lg text-[11px] font-medium transition-all ${
                            showAddDocFor === task.id
                              ? 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                              : 'bg-blue-50 text-blue-700 hover:bg-blue-100'
                          }`}
                        >
                          {showAddDocFor === task.id ? '✕' : `+ ${t('dossier.add_document')}`}
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); pickFile(task.id); }}
                          className="px-2 py-1 rounded-lg text-[11px] font-medium bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-all"
                          title="PDF, images, Word, Excel, CSV, TXT, ZIP — 10 Mo max par fichier — plusieurs fichiers possibles"
                        >
                          📤 {t('dossier.attach_file')}
                        </button>
                      </div>

                      {showAddDocFor === task.id && (
                        <div className="flex flex-col gap-2 mb-2 p-2.5 bg-blue-50/60 rounded-lg border border-blue-100" onClick={e => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={newDocLabel}
                            onChange={e => setNewDocLabel(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter' && newDocLabel.trim()) addDocument(task.id);
                              if (e.key === 'Escape') setShowAddDocFor(null);
                            }}
                            placeholder={t('dossier.doc_label')}
                            className="input-field w-full px-2.5 py-1.5 text-xs"
                          />
                          <div className="flex gap-2">
                            <input
                              value={newDocUrl}
                              onChange={e => setNewDocUrl(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' && newDocLabel.trim()) addDocument(task.id);
                                if (e.key === 'Escape') setShowAddDocFor(null);
                              }}
                              placeholder={t('dossier.doc_url')}
                              className="input-field flex-1 min-w-0 px-2.5 py-1.5 text-xs"
                            />
                            <button
                              onClick={() => addDocument(task.id)}
                              disabled={!newDocLabel.trim()}
                              className="px-3 py-1.5 rounded-lg text-xs font-medium btn btn-blue hover:bg-blue-700 disabled:opacity-50 transition-all whitespace-nowrap"
                            >
                              {t('dossier.save')}
                            </button>
                          </div>
                        </div>
                      )}

                      {taskDocs.length === 0 && showAddDocFor !== task.id && (
                        <p className="text-[11px] text-gray-400 italic py-1">{t('dossier.no_task_docs')}</p>
                      )}
                      {taskDocs.map(doc => {
                        const kind = docOpenKind(doc);
                        return (
                          <div key={doc.id} className="flex items-center gap-2 py-1.5 text-xs border-b border-gray-50 last:border-0">
                            <span title={doc.received ? 'Reçu' : 'Attendu'}>
                              {doc.received ? '✅' : docIcon(doc)}
                            </span>
                            <span className={`flex-1 min-w-0 truncate ${doc.received ? 'text-gray-400 line-through' : 'text-gray-700'}`} title={doc.label}>
                              {doc.label}
                              {doc.file_size != null && (
                                <span className="text-gray-400 ml-1.5">({formatFileSize(doc.file_size)})</span>
                              )}
                            </span>
                            {kind && (
                              <button
                                onClick={(e) => { e.stopPropagation(); openDoc(doc); }}
                                title={kind === 'file' ? t('dossier.open_file') : doc.url || ''}
                                className="inline-flex items-center gap-0.5 text-blue-600 hover:underline font-medium whitespace-nowrap"
                              >
                                {kind === 'file' ? t('dossier.open_file') : t('dossier.open_link')} <ExternalLink size={10} />
                              </button>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); editDocUrl(doc); }}
                              title={t('dossier.edit_link')}
                              className="text-gray-400 hover:text-blue-600 transition-colors"
                            >
                              🔗
                            </button>
                            {!doc.received && (
                              <button
                                onClick={(e) => { e.stopPropagation(); toggleDocument(doc.id, true); }}
                                title={t('dossier.mark_received')}
                                className="text-gray-400 hover:text-emerald-600 transition-colors"
                              >
                                ✓
                              </button>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); deleteDocument(doc.id); }}
                              title={t('dossier.delete_doc')}
                              className="text-gray-400 hover:text-red-600 transition-colors"
                            >
                              🗑
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          </div>
          ))}
          {/* Add task form */}
          {dossier.status === 'en_cours' && (
            <div className="mt-2">
              {showAddTask ? (
                <div className="bg-white border border-purple-200 rounded-xl p-3 flex items-center gap-2">
                  <input
                    autoFocus
                    value={newTaskLabel}
                    onChange={e => setNewTaskLabel(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && newTaskLabel.trim()) addTask(); if (e.key === 'Escape') { setShowAddTask(false); setNewTaskLabel(''); } }}
                    placeholder="Libellé de la nouvelle tâche..."
                    className="input-field flex-1 px-3 py-2 text-sm"
                  />
                  <span className="text-[11px] text-gray-500 whitespace-nowrap bg-gray-50 px-2 py-1.5 rounded-lg">
                    {typeof monthFilter === 'number' ? `📅 ${monthLabel(monthFilter)}` : `📆 ${t('dossier.filter_annual')}`}
                  </span>
                  <button
                    onClick={addTask}
                    disabled={!newTaskLabel.trim()}
                    className="px-4 py-2 rounded-lg text-sm font-medium btn btn-accent hover:bg-purple-700 disabled:opacity-50 transition-all"
                  >
                    Ajouter
                  </button>
                  <button
                    onClick={() => { setShowAddTask(false); setNewTaskLabel(''); }}
                    className="px-3 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200"
                  >
                    Annuler
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setShowAddTask(true)}
                  className="w-full py-2.5 border-2 border-dashed border-gray-300 rounded-xl text-sm text-gray-500 hover:border-purple-400 hover:text-purple-600 transition-all"
                >
                  + Ajouter une tâche
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab: Year overview */}
      {tab === 'year' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <CalendarDays size={16} className="text-purple-600" />
            <h3 className="text-sm font-semibold text-gray-700">{t('dossier.year_overview')} {dossier.exercice}</h3>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            {groupTasksByMonth(allTasks).map(group => {
              const pct = group.stats.total ? Math.round((group.stats.fait / group.stats.total) * 100) : 0;
              return (
                <button
                  key={String(group.month)}
                  onClick={() => { setMonthFilter(group.month ?? 'annuel'); setTab('checklist'); }}
                  className={`card p-3 text-left transition-all ${
                    group.stats.total === 0
                      ? 'border-dashed border-gray-200 opacity-50'
                      : 'border-gray-200 hover:border-purple-300 hover:shadow-sm'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <span className={`text-sm font-semibold ${group.month === currentMonth() ? 'text-purple-700' : 'text-gray-800'}`}>
                      {group.month ? monthLabel(group.month) : t('dossier.filter_annual')}
                    </span>
                    <span className="text-xs font-bold text-gray-600">{pct}%</span>
                  </div>
                  <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden mb-1.5">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{ width: `${pct}%`, backgroundColor: pct === 100 ? '#10b981' : group.stats.bloque > 0 ? '#ef4444' : '#8b5cf6' }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-gray-400">
                    <span>{group.stats.fait}/{group.stats.total} {t('dossier.month_tasks')}</span>
                    {group.stats.bloque > 0 && <span className="text-red-500 font-medium">🔴 {group.stats.bloque}</span>}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Tab: Documents */}
      {tab === 'documents' && (
        <div className="space-y-2">
          {dossier.documents.length === 0 && (
            <p className="text-sm text-gray-400 text-center py-8">Aucun document attendu</p>
          )}
          {dossier.documents.map(doc => {
            const kind = docOpenKind(doc);
            return (
            <div key={doc.id} className={`card p-3 flex items-center gap-3 ${
              doc.received ? 'border-emerald-200 bg-emerald-50/30' : 'border-gray-200'
            }`}>
              <span className="text-lg leading-none">{docIcon(doc)}</span>
              <div className="flex-1 min-w-0">
                <p className={`text-sm font-medium ${doc.received ? 'text-gray-500' : 'text-gray-800'}`}>
                  {doc.label}
                  {doc.file_size != null && (
                    <span className="text-gray-400 font-normal ml-1.5">({formatFileSize(doc.file_size)})</span>
                  )}
                </p>
                {kind && (
                  <button
                    onClick={() => openDoc(doc)}
                    className="inline-flex items-center gap-1 text-[11px] text-blue-600 hover:underline mt-0.5"
                    title={kind === 'file' ? t('dossier.open_file') : doc.url || ''}
                  >
                    {kind === 'file' ? t('dossier.open_file') : t('dossier.open_link')} <ExternalLink size={10} />
                  </button>
                )}
                {doc.received_at && (
                  <p className="text-[11px] text-gray-400">
                    Reçu le {new Date(doc.received_at).toLocaleDateString('fr-FR')}
                    {doc.received_note && ` — ${doc.received_note}`}
                  </p>
                )}
              </div>
              {doc.received ? (
                <button
                  onClick={() => toggleDocument(doc.id, false)}
                  className="px-3 py-1.5 rounded-lg text-xs bg-gray-100 text-gray-500 hover:bg-gray-200"
                >
                  Annuler
                </button>
              ) : (
                <div className="flex gap-1">
                  <button
                    onClick={() => toggleDocument(doc.id, true)}
                    className="px-3 py-1.5 rounded-lg text-xs bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
                  >
                    {t('dossier.mark_received')}
                  </button>
                  <button
                    onClick={() => {
                      const note = prompt(t('dossier.manual_received'));
                      if (note !== null) toggleDocument(doc.id, true, note || undefined);
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs bg-blue-100 text-blue-700 hover:bg-blue-200"
                    title="Reçu par WhatsApp/email"
                  >
                    📱
                  </button>
                </div>
              )}
              <div className="flex items-center gap-1">
                <button
                  onClick={() => editDocUrl(doc)}
                  title={t('dossier.edit_link')}
                  className="p-1.5 rounded-lg text-gray-400 hover:text-blue-600 hover:bg-blue-50 transition-all"
                >
                  🔗
                </button>
                <button
                  onClick={() => deleteDocument(doc.id)}
                  title={t('dossier.delete_doc')}
                  className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 transition-all"
                >
                  🗑
                </button>
              </div>
            </div>
            );
          })}
        </div>
      )}

      {/* Tab: Notes */}
      {tab === 'notes' && (
        <div className="space-y-3">
          {/* Add note */}
          <div className="card p-3">
            <textarea
              value={noteText}
              onChange={e => setNoteText(e.target.value)}
              placeholder={`${t('dossier.add_note')} — tapez @nom pour mentionner un collègue`}
              rows={2}
              className="input-field w-full p-2.5 text-sm resize-none"
            />
            <div className="flex justify-end mt-2">
              <button
                onClick={addNote}
                disabled={!noteText.trim()}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium btn btn-accent hover:bg-purple-700 disabled:opacity-50 transition-all"
              >
                <Send size={12} />
                Envoyer
              </button>
            </div>
          </div>

          {/* Notes list */}
          {dossier.notes.map(note => {
            const canModify = note.user_id === state.user?.id || isExpert;
            const editing = editingNoteId === note.id;
            return (
              <div key={note.id} className="card p-3">
                <div className="flex items-center gap-2 mb-1">
                  <MessageSquare size={14} className="text-purple-500" />
                  <span className="text-xs font-semibold text-gray-700">{note.user_name}</span>
                  <span className="text-[11px] text-gray-400">
                    {new Date(note.created_at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                  </span>
                  {canModify && !editing && (
                    <span className="ml-auto flex items-center gap-1">
                      <button
                        onClick={() => { setEditingNoteId(note.id); setEditNoteText(note.content); }}
                        className="p-1 rounded text-gray-400 hover:text-purple-600 hover:bg-purple-50 transition-colors"
                        title="Modifier la note"
                        data-testid="note-edit-btn"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        onClick={() => removeNote(note.id)}
                        className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                        title="Supprimer la note"
                        data-testid="note-delete-btn"
                      >
                        <Trash2 size={13} />
                      </button>
                    </span>
                  )}
                </div>
                {editing ? (
                  <div>
                    <textarea
                      value={editNoteText}
                      onChange={e => setEditNoteText(e.target.value)}
                      rows={3}
                      className="input-field w-full p-2 text-sm resize-none"
                      data-testid="note-edit-textarea"
                    />
                    <div className="flex justify-end gap-1 mt-1">
                      <button
                        onClick={() => saveNote(note.id)}
                        disabled={!editNoteText.trim()}
                        className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 disabled:opacity-50 transition-colors"
                        title="Enregistrer"
                        data-testid="note-save-btn"
                      >
                        <Check size={15} />
                      </button>
                      <button
                        onClick={() => { setEditingNoteId(null); setEditNoteText(''); }}
                        className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 transition-colors"
                        title="Annuler"
                      >
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-gray-700 whitespace-pre-wrap">{note.content}</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Tab: Timeline */}
      {tab === 'timeline' && (
        <Timeline events={timeline} />
      )}

      {/* Tab: Audit (expert/manager) — journal brut complet du dossier */}
      {tab === 'audit' && (
        <div>
          {auditLog.length === 0 ? (
            <div className="card p-8 text-center text-sm text-gray-400">
              Aucune entrée d'audit pour ce dossier.
            </div>
          ) : (
            <div className="card divide-y divide-gray-100 overflow-hidden" data-testid="audit-list">
              {auditLog.map(a => {
                const summary = auditDetailsSummary(a.details);
                return (
                  <div key={a.id} className="px-4 py-2.5 flex items-start gap-3">
                    <div className="text-[11px] text-gray-400 shrink-0 w-28 pt-0.5">
                      {a.created_at ? String(a.created_at).replace('T', ' ').slice(0, 16) : ''}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-gray-800 font-medium">
                        {AUDIT_LABELS[a.action] || a.action}
                      </div>
                      {summary && <div className="text-xs text-gray-500 truncate">{summary}</div>}
                    </div>
                    <div className="text-xs text-gray-500 shrink-0 pt-0.5">{a.user_name || 'Système'}</div>
                  </div>
                );
              })}
            </div>
          )}
          <p className="text-xs text-gray-400 mt-2">{auditLog.length} entrée(s) — dernières 200 actions du dossier (tâches, documents, notes, renforts, clôture)</p>
        </div>
      )}

      {/* Modal validation : note facultative + temps passe par l'expert */}
      {verifyTaskTarget && (
        <div className="modal-overlay" data-testid="task-verify-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">✅ Valider la vérification</h3>
            <p className="text-xs text-gray-500 mb-3">
              « {verifyTaskTarget.label} »
              <br />
              La tâche passera en <strong>Terminé</strong>. Le temps de vérification sera pointé et imputé à ce dossier.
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
              data-testid="task-verify-note"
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
              data-testid="task-verify-mins"
            />
            <label className="block text-xs font-medium text-gray-600 mb-1 mt-3">
              Comptable(s) présent(s) à la vérification <span className="text-gray-400 font-normal">(facultatif)</span>
            </label>
            <div className="max-h-32 overflow-y-auto border border-gray-200 rounded-lg p-2 space-y-1" data-testid="task-verify-comptables">
              {comptables.filter(c => c.is_active).map(c => (
                <label key={c.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer hover:bg-gray-50 rounded px-1">
                  <input
                    type="checkbox"
                    checked={verifyComptables.includes(c.id)}
                    onChange={e => setVerifyComptables(prev => e.target.checked ? [...prev, c.id] : prev.filter(x => x !== c.id))}
                  />
                  {c.full_name}
                </label>
              ))}
              {comptables.filter(c => c.is_active).length === 0 && <span className="text-xs text-gray-400">Aucun comptable actif</span>}
            </div>
            <p className="text-[10px] text-gray-400 mt-1">Le temps saisi sera pointé pour l'expert <strong>et</strong> pour chaque comptable coché (vérification faite ensemble).</p>
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setVerifyTaskTarget(null)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200">
                Annuler
              </button>
              <button
                onClick={submitVerify}
                disabled={verifyBusy}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                data-testid="task-verify-submit"
              >
                {verifyBusy ? 'Validation…' : 'Valider'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Retour en correction (expert OU comptable proprietaire) : motif obligatoire */}
      {returnTaskTarget && (
        <div className="modal-overlay" data-testid="task-return-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">↩ Reprendre en correction</h3>
            <p className="text-xs text-gray-500 mb-3">
              « {returnTaskTarget.label} »
              <br />
              La tâche repasse en <strong>En cours</strong>. Indiquez ce qui doit être corrigé.
            </p>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Motif <span className="text-red-500">*</span> <span className="text-gray-400 font-normal">(3 caractères minimum)</span>
            </label>
            <textarea
              value={returnReason}
              onChange={e => setReturnReason(e.target.value)}
              rows={3}
              autoFocus
              maxLength={1000}
              placeholder="Ce qui doit être corrigé…"
              className="input-field w-full p-2.5 text-sm resize-none"
              data-testid="task-return-reason"
            />
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setReturnTaskTarget(null)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200">
                Annuler
              </button>
              <button
                onClick={submitReturn}
                disabled={returnBusy}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
                data-testid="task-return-submit"
              >
                {returnBusy ? 'Envoi…' : 'Renvoyer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* e7tifel : vidéo de célébration — tâche terminée dans les temps (ou vidéo du retard après motif) */}
      {showE7tifel && <E7tifel late={e7tifelLate} onClose={() => setShowE7tifel(false)} />}

      {/* Motif du retard : tâche terminée APRÈS la norme (obligatoire) */}
      {lateTaskTarget && (
        <div className="modal-overlay" data-testid="task-late-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">🕐 Terminé après la norme</h3>
            <p className="text-xs text-gray-500 mb-3">
              « {lateTaskTarget.label} » — temps normé
              {lateTaskTarget.effective_norm_seconds ? ` : ${formatTime(lateTaskTarget.effective_norm_seconds)}` : ''}
              , temps passé : {formatTime(liveTaskSeconds(lateTaskTarget))}.
              <br />
              Indiquez le <strong>motif du retard</strong> avant de terminer.
            </p>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Motif du retard <span className="text-red-500">*</span>
            </label>
            <textarea
              value={lateTaskReason}
              onChange={e => setLateTaskReason(e.target.value)}
              rows={3}
              autoFocus
              maxLength={500}
              placeholder="Ex. : pièces reçues en retard du client, interruption, cas exceptionnel…"
              className="input-field w-full p-2.5 text-sm"
              data-testid="task-late-reason"
            />
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => { setLateTaskTarget(null); setLateTaskReason(''); }} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200">
                Annuler
              </button>
              <button
                onClick={confirmLate}
                disabled={lateTaskBusy || !lateTaskReason.trim()}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                data-testid="task-late-submit"
              >
                {lateTaskBusy ? 'Envoi…' : 'Terminer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edition d'un pointage (temps pointé) */}
      {editTimeEntry && (
        <div className="modal-overlay" data-testid="time-entry-edit-modal">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-1">Modifier le pointage</h3>
            <p className="text-xs text-gray-500 mb-3">{editTimeEntry.task_label || 'Tâche'} — {editTimeEntry.user_name}</p>
            <label className="block text-xs font-medium text-gray-600 mb-1">Durée (minutes)</label>
            <input type="number" min={0} value={editTimeMins} onChange={e => setEditTimeMins(e.target.value)} className="input-field w-full p-2.5 text-sm mb-3" data-testid="time-entry-mins" />
            <label className="block text-xs font-medium text-gray-600 mb-1">Note</label>
            <textarea value={editTimeNote} onChange={e => setEditTimeNote(e.target.value)} rows={2} maxLength={500} className="input-field w-full p-2.5 text-sm" data-testid="time-entry-note" />
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setEditTimeEntry(null)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200">Annuler</button>
              <button onClick={submitEditTime} disabled={editTimeBusy} className="px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50" data-testid="time-entry-submit">
                {editTimeBusy ? 'Envoi…' : 'Enregistrer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Chrono actif : barre flottante pour revenir a la tache chronometree */}
      {(() => {
        const myRunning = (dossier?.running_timers || []).find(r => r.user_id === state.user?.id);
        if (!myRunning) return null;
        const task = dossier?.tasks?.find(t => t.id === myRunning.task_id);
        if (!task) return null;
        return (
          <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-4 py-2.5 bg-emerald-600 text-white rounded-full shadow-lg" data-testid="floating-timer">
            <span className="text-xs font-semibold">⏱ {task.label}</span>
            <span className="text-xs font-mono font-bold">{formatTime(getMyLiveElapsed(myRunning.started_at))}</span>
            {myTimerAtLimit(myRunning.started_at) && (
              <span className="text-[10px] font-semibold bg-rose-500 px-2 py-0.5 rounded-full" data-testid="floating-timer-limit">plafond atteint</span>
            )}
            <button
              onClick={() => {
                if (task.month != null) setMonthFilter(task.month); else setMonthFilter('tous');
                setExpandedTask(task.id);
                const go = () => { const el = document.getElementById('task-' + task.id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); };
                setTimeout(go, 50);
                setTimeout(go, 250);
              }}
              className="text-xs font-semibold bg-white/20 hover:bg-white/30 px-2.5 py-1 rounded-full"
              data-testid="floating-timer-goto"
            >
              → Voir la tâche
            </button>
            <button
              onClick={() => stopTimer(task.id)}
              className="text-xs font-semibold bg-white/20 hover:bg-white/30 px-2.5 py-1 rounded-full"
              data-testid="floating-timer-stop"
            >
              ⏹ Arrêter
            </button>
          </div>
        );
      })()}

      {/* Close Modal */}
      {showCloseModal && (
        <div className="modal-overlay">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-md">
            <h3 className="font-bold text-gray-800 mb-3">
              {dossier.can_close ? t('dossier.close') : 'Clôture forcée'}
            </h3>
            {!dossier.can_close && (
              <div className="mb-4 p-3 bg-orange-50 border border-orange-200 rounded-lg">
                <p className="text-sm text-orange-700 font-medium mb-1">Tâches non terminées :</p>
                <ul className="text-xs text-orange-600 space-y-0.5">
                  {dossier.block_reasons.map((r, i) => <li key={i}>• {r}</li>)}
                </ul>
              </div>
            )}
            {(!dossier.can_close || dossier.can_force_close) && (
              <div className="mb-4">
                <label className="block text-xs font-semibold text-gray-700 mb-1">Justification (obligatoire pour clôture forcée)</label>
                <textarea
                  value={closeJustification}
                  onChange={e => setCloseJustification(e.target.value)}
                  rows={3}
                  className="input-field w-full p-2.5 text-sm resize-none"
                  placeholder="Expliquez la raison de la clôture..."
                />
              </div>
            )}
            <div className="flex gap-2 justify-end">
              <button onClick={() => { setShowCloseModal(false); setCloseJustification(''); }} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600 hover:bg-gray-200">
                Annuler
              </button>
              <button
                onClick={() => closeDossier(!dossier.can_close)}
                disabled={!dossier.can_close && !closeJustification.trim()}
                className="px-4 py-2 rounded-lg text-sm font-medium btn btn-emerald hover:bg-emerald-700 disabled:opacity-50"
              >
                Confirmer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Dossier Modal */}
      {showNewDossierModal && (
        <div className="modal-overlay">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-800 mb-3">{t('dossier.open_next')}</h3>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Exercice</label>
            <input
              type="number"
              value={newExercice}
              onChange={e => setNewExercice(parseInt(e.target.value) || new Date().getFullYear())}
              className="input-field w-full p-2.5 text-sm"
            />
            <label className="block text-xs font-semibold text-gray-700 mb-1 mt-3">
              Comptable <span className="text-red-500">*</span>
            </label>
            <select
              value={newDossierComp}
              onChange={e => setNewDossierComp(e.target.value)}
              className="input-field w-full p-2.5 text-sm"
            >
              <option value="">— Sélectionner un comptable —</option>
              {comptables.filter(c => c.is_active).map(c => (
                <option key={c.id} value={c.id}>{c.full_name}</option>
              ))}
            </select>
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setShowNewDossierModal(false)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600">
                Annuler
              </button>
              <button onClick={openNextExercice} className="px-4 py-2 rounded-lg text-sm font-medium btn btn-accent hover:bg-purple-700">
                Créer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Dupliquer la checklist vers un autre exercice */}
      {showDup && (
        <div className="modal-overlay">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-800 mb-1">📋 Dupliquer la checklist</h3>
            <p className="text-xs text-gray-500 mb-3">
              Copie toutes les tâches (statuts remis à zéro) et les pièces attendues (non reçues) vers l'exercice choisi pour ce client.
            </p>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Exercice cible</label>
            <input
              type="number"
              value={dupYear}
              onChange={e => setDupYear(parseInt(e.target.value) || dossier.exercice + 1)}
              className="input-field w-full p-2.5 text-sm"
              data-testid="dup-year"
            />
            {!isExpert && (
              <p className="text-[10px] text-amber-600 font-medium mt-1" data-testid="dup-hint-past">
                Comptable : vers un exercice passé uniquement (ex. {dossier.exercice - 1}).
              </p>
            )}
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setShowDup(false)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600">
                Annuler
              </button>
              <button
                onClick={runDuplicate}
                disabled={dupBusy || dupYear === dossier.exercice || (!isExpert && dupYear >= new Date().getFullYear())}
                className="px-4 py-2 rounded-lg text-sm font-medium btn btn-accent hover:bg-purple-700 disabled:opacity-50"
                data-testid="dup-submit"
              >
                {dupBusy ? 'Copie...' : 'Dupliquer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Transférer le client a un autre comptable */}
      {showTransfer && (
        <div className="modal-overlay">
          <div className="bg-white rounded-xl shadow-modal animate-rise p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-800 mb-1">🔀 Transférer le dossier</h3>
            <p className="text-xs text-gray-500 mb-3">
              <strong>{dossier.client_name} ({dossier.exercice})</strong> passe au comptable choisi. Les autres dossiers du client restent inchangés.
            </p>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Nouveau comptable</label>
            <select
              value={transferComp}
              onChange={e => setTransferComp(e.target.value)}
              className="input-field w-full p-2.5 text-sm"
              data-testid="transfer-comp"
            >
              <option value="">— Suivre le comptable du client ({dossier.client_comptable_id ? comptables.find(c => c.id === dossier.client_comptable_id)?.full_name || 'client' : 'aucun'}) —</option>
              {comptables.filter(c => c.is_active && c.id !== dossier.comptable_id).map(c => (
                <option key={c.id} value={c.id}>{c.full_name}</option>
              ))}
            </select>
            <div className="flex gap-2 justify-end mt-4">
              <button onClick={() => setShowTransfer(false)} className="px-4 py-2 rounded-lg text-sm bg-gray-100 text-gray-600">
                Annuler
              </button>
              <button
                onClick={runTransfer}
                disabled={transferBusy || transferComp === dossier.comptable_id}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
                data-testid="transfer-submit"
              >
                {transferBusy ? 'Transfert...' : 'Transférer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
