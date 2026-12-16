import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { orgApi } from '../../lib/orgApi';
import { t } from '../../lib/orgI18n';
import { useOrgAuth } from '../../lib/orgAuth';
import { monthShort } from '../../lib/orgMonths';
import ProgressDonut from '../../components/ProgressDonut';
import MesHeures from '../../components/MesHeures';
import {
  ArrowLeft, Users, FileText, MessageSquare, CheckCircle2,
  Circle, AlertTriangle, BarChart3, Activity, Timer,
} from 'lucide-react';

type Tab = 'overview' | 'dossiers' | 'tasks' | 'notes' | 'time' | 'audit';

export default function OrgComptableDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { state } = useOrgAuth();
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('overview');

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    setError(null);
    orgApi.getComptableDetail(id).then(setData).catch((e: any) => {
      console.error(e);
      setError(e?.message || 'Erreur inconnue');
    }).finally(() => setLoading(false));
  }, [id]);

  if (loading) return <div className="text-center py-12 text-gray-400">Chargement...</div>;
  if (!data) return (
    <div className="text-center py-12 text-gray-500 space-y-1">
      <div className="font-semibold">Comptable non trouvé</div>
      {error && <div className="text-xs text-red-600">Motif : {error}</div>}
      <div className="text-[11px] text-gray-400">id : {id}</div>
    </div>
  );

  const { comptable: c, dossiers, recent_tasks, recent_notes, time_entries, time_by_dossier, total_time_seconds, internal_time_seconds, total_with_internal_seconds, audit_log, active_timer, kpis } = data;
  const hourlyCostCents = c.hourly_cost_cents == null ? null : Number(c.hourly_cost_cents);
  // Heures personnelles = pointages dossiers + temps interne (reunions, informatique...)
  const internalSeconds = Number(internal_time_seconds) || 0;
  const personalSeconds = Number(total_with_internal_seconds ?? total_time_seconds) || 0;
  const personnelCostCents = hourlyCostCents == null ? null : Math.round(hourlyCostCents * personalSeconds / 3600);

  const formatTime = (s: number) => {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}h${String(m).padStart(2, '0')}min`;
    if (m > 0) return `${m}min${sec}s`;
    return `${sec}s`;
  };

  const formatDateTime = (d: string) => {
    const dt = new Date(d + 'Z');
    return dt.toLocaleDateString('fr-TN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  };

  // Presence : derniere connexion (last_seen_at = UTC SQLite, heure locale TN = UTC+1)
  const parseUtc = (s?: string | null) => (s ? Date.parse(String(s).replace(' ', 'T') + 'Z') : 0);
  const seenS = parseUtc(c.last_seen_at);
  const online = seenS > 0 && Math.floor(Date.now() / 1000) - Math.floor(seenS / 1000) < 180;
  const fmtAgo = (s?: string | null) => {
    const t = parseUtc(s);
    if (!t) return 'jamais connecté';
    const diff = Math.floor(Date.now() / 1000) - Math.floor(t / 1000);
    if (diff < 60) return "à l'instant";
    if (diff < 3600) return `il y a ${Math.floor(diff / 60)} min`;
    const loc = new Date(t + 3600000);
    const hhmm = `${String(loc.getUTCHours()).padStart(2, '0')}h${String(loc.getUTCMinutes()).padStart(2, '0')}`;
    if (diff < 86400) {
      const h = Math.floor(diff / 3600);
      return h < 3 ? `il y a ${h} h ${Math.floor((diff % 3600) / 60)} min` : `il y a ${h} h`;
    }
    if (diff < 172800) return `hier à ${hhmm}`;
    if (diff < 604800) return `il y a ${Math.floor(diff / 86400)} j`;
    return `le ${String(loc.getUTCDate()).padStart(2, '0')}/${String(loc.getUTCMonth() + 1).padStart(2, '0')}/${loc.getUTCFullYear()} à ${hhmm}`;
  };
  const agoFull = (s?: string | null) => {
    const t = parseUtc(s);
    if (!t) return 'Aucune connexion enregistrée';
    const loc = new Date(t + 3600000);
    return `Dernière connexion : ${String(loc.getUTCDate()).padStart(2, '0')}/${String(loc.getUTCMonth() + 1).padStart(2, '0')}/${loc.getUTCFullYear()} ${String(loc.getUTCHours()).padStart(2, '0')}:${String(loc.getUTCMinutes()).padStart(2, '0')} (UTC+1)`;
  };

  const STATUS_COLORS: Record<string, string> = {
    fait: 'text-emerald-600 bg-emerald-50',
    en_cours: 'text-gray-500 bg-gray-50',
    a_faire: 'text-gray-500 bg-gray-50',
    bloque_client: 'text-red-600 bg-red-50',
  };
  const STATUS_ICONS: Record<string, any> = {
    fait: CheckCircle2,
    en_cours: Circle,
    a_faire: Circle,
    bloque_client: AlertTriangle,
  };

  const tabs: { key: Tab; label: string; icon: any; count?: number }[] = [
    { key: 'overview', label: t('comp.overview'), icon: BarChart3 },
    { key: 'dossiers', label: t('comp.all_dossiers'), icon: FileText, count: dossiers.length },
    { key: 'tasks', label: t('comp.recent_tasks'), icon: CheckCircle2, count: recent_tasks.length },
    { key: 'notes', label: t('comp.recent_notes'), icon: MessageSquare, count: recent_notes.length },
    { key: 'time', label: t('comp.total_time'), icon: Timer, count: time_entries.length },
    { key: 'audit', label: t('comp.audit_log'), icon: Activity, count: audit_log.length },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <button onClick={() => { if ((window.history.state?.idx ?? 0) > 0) navigate(-1); else navigate('/cabinet'); }} title="Page précédente" className="p-2 hover:bg-gray-100 rounded-lg transition-colors">
          <ArrowLeft size={20} className="text-gray-600" />
        </button>
        <div className="flex-1">
          <h2 className="text-xl font-bold text-gray-800 flex items-center gap-2">
            <Users size={20} className="text-purple-600" />
            {c.full_name}
          </h2>
          <p className="text-sm text-gray-500">{c.email} • Membre depuis {new Date(c.created_at).toLocaleDateString('fr-TN')}</p>
        </div>
        <div className="flex items-center gap-2">
          {/* Presence : en ligne (vu < 3 min) ou derniere connexion relative */}
          <span
            title={agoFull(c.last_seen_at)}
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium ${
              online ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-600'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${online ? 'bg-emerald-500 animate-pulse' : 'bg-gray-400'}`} />
            {online ? 'En ligne' : fmtAgo(c.last_seen_at)}
          </span>
          <span className={`px-3 py-1 rounded-full text-xs font-medium ${c.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-600'}`}>
            {c.is_active ? 'Actif' : 'Inactif'}
          </span>
        </div>
      </div>

      {/* Active timer alert */}
      {active_timer && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 flex items-center gap-3 cursor-pointer hover:bg-red-100 transition-colors"
          onClick={() => { if (active_timer.dossier_id) navigate(`/cabinet/dossier/${active_timer.dossier_id}?task=${active_timer.task_id || ''}`); }}
          title="Ouvrir la tâche chronométrée"
        >
          <Timer size={16} className="text-red-500 animate-pulse" />
          <span className="text-sm text-red-700">
            ⏱ Chrono actif : <strong>{active_timer.task_label}</strong> — en cours depuis {formatTime(Math.floor((Date.now() - new Date(active_timer.started_at + 'Z').getTime()) / 1000))}
          </span>
          <span className="ml-auto text-xs font-semibold text-red-600">Ouvrir →</span>
        </div>
      )}

      {/* KPIs — 2 catégories : fait / bloqué client */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
        {[
          { label: 'Dossiers', value: kpis.total_dossiers, color: 'blue' },
          { label: 'Bloqué client', value: kpis.blocked_tasks, color: 'red' },
          { label: 'Avancement', value: `${kpis.avg_progress}%`, color: 'emerald' },
          { label: 'Tâches faites', value: kpis.tasks_done, color: 'purple' },
          { label: 'Notes', value: kpis.total_notes, color: 'orange' },
          { label: 'Temps total', value: formatTime(personalSeconds), color: 'gray' },
        ].map((kpi, i) => {
          const bgMap: Record<string, string> = { blue: 'bg-blue-50 border-blue-200', red: 'bg-red-50 border-red-200', emerald: 'bg-emerald-50 border-emerald-200', purple: 'bg-purple-50 border-purple-200', orange: 'bg-orange-50 border-orange-200', gray: 'bg-gray-50 border-gray-200' };
          const valMap: Record<string, string> = { blue: 'text-blue-700', red: 'text-red-700', emerald: 'text-emerald-700', purple: 'text-purple-700', orange: 'text-orange-700', gray: 'text-gray-700' };
          return (
            <div key={i} className={`${bgMap[kpi.color]} border rounded-xl p-3 text-center`}>
              <p className="text-[11px] text-gray-500 mb-0.5">{kpi.label}</p>
              <p className={`text-lg font-bold ${valMap[kpi.color]}`}>{kpi.value}</p>
            </div>
          );
        })}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 overflow-x-auto bg-gray-100 rounded-xl p-1">
        {tabs.map(({ key, label, icon: Icon, count }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap ${
              tab === key ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <Icon size={14} />
            {label}
            {count !== undefined && (
              <span className="bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded-full text-[10px]">{count}</span>
            )}
          </button>
        ))}
      </div>

      {/* Tab: Overview */}
      {tab === 'overview' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Dossiers summary */}
          <div className="card p-4 space-y-3">
            <h3 className="text-sm font-semibold text-gray-700">{t('comp.all_dossiers')}</h3>
            {dossiers.length === 0 && <p className="text-xs text-gray-400">Aucun dossier assigné</p>}
            {dossiers.map((d: any) => (
              <div key={d.id} className="flex items-center gap-3 p-2 hover:bg-gray-50 rounded-lg cursor-pointer" onClick={() => navigate(`/cabinet/dossier/${d.id}`)}>
                <ProgressDonut fait={d.task_stats.fait} enCours={d.task_stats.en_cours} bloqueClient={d.task_stats.bloque_client} size={104} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800 truncate">{d.client_name}</p>
                  <p className="text-[11px] text-gray-400">Exercice {d.exercice} • {d.progress == null ? '—' : `${d.progress}%`}</p>
                </div>
                {d.status === 'cloture' && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-gray-100 text-gray-500">
                    Clôturé
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Time summary */}
          <div className="card p-4 space-y-3">
            <h3 className="text-sm font-semibold text-gray-700">{t('comp.time_by_dossier')}</h3>
            <p className="text-xs text-gray-500" data-testid="comptable-hourly-cost">Coût horaire : {hourlyCostCents == null ? 'non renseigné' : `${(hourlyCostCents / 100).toFixed(2)} DT/h`} · Coût temps pointé : {personnelCostCents == null ? '—' : `${(personnelCostCents / 100).toFixed(2)} DT`}</p>
            {time_by_dossier.length === 0 && <p className="text-xs text-gray-400">Aucun temps enregistré</p>}
            {time_by_dossier.map((td: any, i: number) => {
              const sumDossiers = time_by_dossier.reduce((s: number, x: any) => s + (x.seconds || 0), 0);
              const pct = sumDossiers > 0 ? Math.min(100, Math.max(0, Math.round(td.seconds / sumDossiers * 100))) : 0;
              return (
                <div key={i} className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-gray-700">{td.client_name} (ex. {td.exercice})</span>
                    <span className="font-mono text-gray-500">{formatTime(td.seconds)}</span>
                  </div>
                  <div className="w-full bg-gray-100 rounded-full h-2">
                    <div className="bg-purple-500 rounded-full h-2 transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Recent tasks */}
          <div className="card p-4 space-y-2">
            <h3 className="text-sm font-semibold text-gray-700">{t('comp.recent_tasks')} (5 dernières)</h3>
            {recent_tasks.slice(0, 5).map((task: any) => {
              const Icon = STATUS_ICONS[task.status] || Circle;
              return (
                <div key={task.id} className="flex items-center gap-2 p-2 bg-gray-50 rounded-lg">
                  <Icon size={14} className={STATUS_COLORS[task.status]?.split(' ')[0]} />
                  <span className="text-xs text-gray-700 flex-1 truncate">
                    {task.label}
                    {task.month && <span className="ml-1.5 text-[10px] font-semibold text-indigo-500">[{monthShort(task.month)}]</span>}
                  </span>
                  <span className="text-[10px] text-gray-400">{task.client_name}</span>
                </div>
              );
            })}
          </div>

          {/* Recent notes */}
          <div className="card p-4 space-y-2">
            <h3 className="text-sm font-semibold text-gray-700">{t('comp.recent_notes')} (5 dernières)</h3>
            {recent_notes.slice(0, 5).map((note: any) => (
              <div key={note.id} className="p-2 bg-gray-50 rounded-lg">
                <p className="text-xs text-gray-700 line-clamp-2">{note.content}</p>
                <p className="text-[10px] text-gray-400 mt-1">{note.client_name} (ex. {note.exercice}) • {formatDateTime(note.created_at)}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tab: All dossiers */}
      {tab === 'dossiers' && (
        <div className="space-y-2">
          {dossiers.length === 0 && <p className="text-center text-gray-400 py-8">Aucun dossier assigné</p>}
          {dossiers.map((d: any) => (
            <div key={d.id} className="card p-4 flex items-center gap-4 cursor-pointer hover:bg-gray-50 transition-colors" onClick={() => navigate(`/cabinet/dossier/${d.id}`)}>
                <ProgressDonut fait={d.task_stats.fait} enCours={d.task_stats.en_cours} bloqueClient={d.task_stats.bloque_client} size={80} />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-gray-800">{d.client_name}</p>
                <p className="text-xs text-gray-500">Exercice {d.exercice} • Matricule {d.matricule_fiscal || '—'}</p>
                <div className="flex gap-3 mt-1 text-[11px] text-gray-500">
                  <span>✅ {d.task_stats.fait}/{d.task_stats.total}</span>
                  {d.task_stats.bloque_client > 0 && <span className="text-red-500">✕ {d.task_stats.bloque_client} bloqué{d.task_stats.bloque_client > 1 ? 's' : ''} client</span>}
                  {d.total_time_seconds > 0 && <span className="font-mono">⏱ {formatTime(d.total_time_seconds)}</span>}
                </div>
              </div>
              <span className="text-lg font-bold text-gray-700">{d.progress == null ? '—' : `${d.progress}%`}</span>
            </div>
          ))}
        </div>
      )}

      {/* Tab: Recent tasks */}
      {tab === 'tasks' && (
        <div className="space-y-2">
          {recent_tasks.length === 0 && <p className="text-center text-gray-400 py-8">Aucune tâche modifiée</p>}
          {recent_tasks.map((task: any) => {
            const Icon = STATUS_ICONS[task.status] || Circle;
            return (
              <div key={task.id} className="card p-3 flex items-center gap-3 cursor-pointer hover:bg-gray-50" onClick={() => navigate(`/cabinet/dossier/${task.dossier_id}`)}>
                <Icon size={18} className={STATUS_COLORS[task.status]?.split(' ')[0]} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800">
                    {task.label}
                    {task.month && <span className="ml-1.5 text-[11px] font-semibold text-indigo-500">[{monthShort(task.month)}]</span>}
                  </p>
                  <p className="text-[11px] text-gray-400">{task.client_name} (ex. {task.exercice})</p>
                </div>
                {task.total_time_seconds > 0 && (
                  <span className="text-[11px] text-gray-400 font-mono">⏱ {formatTime(task.total_time_seconds)}</span>
                )}
                <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[task.status]}`}>
                  {t(`status.${task.status}`)}
                </span>
                <span className="text-[10px] text-gray-400">{formatDateTime(task.updated_at)}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* Tab: Recent notes */}
      {tab === 'notes' && (
        <div className="space-y-2">
          {recent_notes.length === 0 && <p className="text-center text-gray-400 py-8">Aucune note rédigée</p>}
          {recent_notes.map((note: any) => (
            <div key={note.id} className="card p-3">
              <p className="text-sm text-gray-700">{note.content}</p>
              <div className="flex items-center justify-between mt-2">
                <span className="text-[11px] text-gray-400">{note.client_name} (ex. {note.exercice})</span>
                <span className="text-[11px] text-gray-400">{formatDateTime(note.created_at)}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Tab: Time entries */}
      {tab === 'time' && (
        <div className="space-y-2">
          {/* Heures du comptable : jours / mois / annee (norme 8h30, solde net) */}
          <MesHeures userId={id} title={`Heures de ${c.full_name}`} userRole={state.user?.role} />
          {time_entries.length === 0 && <p className="text-center text-gray-400 py-8">Aucune entrée temps</p>}
          {time_entries.map((te: any) => (
            <div key={te.id} className="card p-3 flex items-center gap-3">
              <Timer size={16} className={te.stopped_at ? 'text-gray-400' : 'text-red-500 animate-pulse'} />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-800">{te.task_label}</p>
                <p className="text-[11px] text-gray-400">{te.client_name} (ex. {te.exercice})</p>
                {te.note && (
                  <p className="text-[11px] text-purple-600 italic truncate" title={te.note}>
                    📝 {te.note}
                  </p>
                )}
              </div>
              <span className="text-sm font-mono font-bold text-gray-700">{formatTime(te.duration_seconds || 0)}</span>
              <span className="text-[10px] text-gray-400">{formatDateTime(te.started_at)}</span>
            </div>
          ))}
          <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 text-center space-y-0.5">
            <div className="text-sm font-semibold text-purple-700">Temps total : {formatTime(personalSeconds)}</div>
            <div className="text-[11px] text-purple-600">
              Pointages dossiers {formatTime(Number(total_time_seconds) || 0)}
              {internalSeconds > 0 && <> · Temps interne {formatTime(internalSeconds)}</>}
            </div>
          </div>
        </div>
      )}

      {/* Tab: Audit log */}
      {tab === 'audit' && (
        <div className="space-y-2">
          {audit_log.length === 0 && <p className="text-center text-gray-400 py-8">Aucune activité</p>}
          {audit_log.map((log: any) => {
            const actionLabels: Record<string, string> = {
              task_status_changed: '📋 Statut tâche modifié',
              task_added: '➕ Tâche ajoutée',
              task_deleted: '🗑️ Tâche supprimée',
              task_renamed: '✏️ Tâche renommée',
              timer_started: '▶️ Chrono démarré',
              timer_stopped: '⏹️ Chrono arrêté',
              note_added: '📝 Note ajoutée',
              dossier_closed: '📁 Dossier clôturé',
              dossier_force_closed: '⚡ Clôture forcée',
              document_received: '📄 Document reçu',
            };
            let details: any;
            try { details = JSON.parse(log.details || '{}'); } catch { details = {}; }
            return (
              <div key={log.id} className="card p-3 flex items-start gap-3">
                <div className="text-lg mt-0.5">{(actionLabels[log.action] || log.action).split(' ')[0]}</div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-gray-700">{(actionLabels[log.action] || log.action).split(' ').slice(1).join(' ')}</p>
                  {details.old_status && details.new_status && (
                    <p className="text-[11px] text-gray-400 mt-0.5">{details.old_status} → {details.new_status}</p>
                  )}
                  {details.label && (
                    <p className="text-[11px] text-gray-400 mt-0.5">{details.label}</p>
                  )}
                  {details.content && (
                    <p className="text-[11px] text-gray-400 mt-0.5 line-clamp-1">{details.content}</p>
                  )}
                </div>
                <span className="text-[10px] text-gray-400 whitespace-nowrap">{formatDateTime(log.created_at)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
