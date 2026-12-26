import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ChevronUp, ChevronDown } from 'lucide-react';
import { orgApi, OrgMyTask } from '../lib/orgApi';
import { t } from '../lib/orgI18n';
import { useCardMin } from '../lib/useCardMin';

// Badge de retard : nombre de jours de retard (days_left négatif)
const retardBadge = (daysLeft: number | null) => {
  if (daysLeft === null) return { cls: 'bg-gray-100 text-gray-500', label: 'Sans échéance' };
  const late = -daysLeft;
  if (late >= 7) return { cls: 'bg-red-100 text-red-700', label: `🔴 +${late} j de retard` };
  if (late >= 3) return { cls: 'bg-red-50 text-red-600', label: `+${late} j de retard` };
  return { cls: 'bg-amber-100 text-amber-700', label: `+${late} j de retard` };
};

// Tâches en retard — partagé par le dashboard comptable ET le dashboard expert.
// - badge rouge : nb de tâches avec une échéance dépassée et non terminées
// - liens directs vers la tâche dans la page dossier
// - exercice optionnel : filtre la carte sur l'exercice choisi au dashboard
export default function TachesEnRetard({ exercice }: { exercice?: number | null } = {}) {
  const [tasks, setTasks] = useState<OrgMyTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { min, toggleMin } = useCardMin('eurex_retard_min');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    orgApi.getMyTasks({ overdue: true, exercice: exercice ?? undefined, limit: 50 })
      .then(r => { if (alive) { setTasks(r.tasks || []); setLoading(false); } })
      .catch((e) => { if (alive) { setError(e?.message || 'Chargement impossible'); setLoading(false); } });
    return () => { alive = false; };
  }, [exercice]);

  if (loading) return (
    <div className="card rounded-lg p-4 flex items-center justify-center" data-testid="taches-retard-loading">
      <span className="inline-block w-5 h-5 border-2 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
    </div>
  );
  if (error) return (
    <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-sm text-rose-700" data-testid="taches-retard-error">
      {error}
    </div>
  );
  if (tasks.length === 0) return null;

  return (
    <div data-testid="taches-retard">
      <h3 className="text-[13px] font-semibold text-gray-700 flex items-center gap-2 mb-1.5 flex-wrap">
        <span className="flex items-center gap-1.5">
          ⏰ Tâches en retard
          {!min && <span className="text-gray-400 font-normal">— échéances dépassées, à traiter en priorité</span>}
        </span>
        <span
          data-testid="taches-retard-badge"
          className="text-[10px] font-bold text-white bg-red-600 px-2 py-0.5 rounded-full"
        >
          {tasks.length} en retard
        </span>
        {min && (
          <span data-testid="taches-retard-count" className="ml-auto text-[10px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
            {tasks.length}
          </span>
        )}
        <button
          onClick={toggleMin}
          title={t(min ? 'card.expand' : 'card.minimize')}
          data-testid="taches-retard-min"
          className="p-1 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        >
          {min ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </h3>
      {!min && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 max-h-72 overflow-y-auto pr-1">
          {tasks.map(task => {
            const rest = retardBadge(task.days_left);
            return (
              <Link
                key={task.id}
                to={`/cabinet/dossier/${task.dossier_id}?task=${task.id}`}
                data-testid="retard-task-card"
                className="card rounded-lg px-3 py-2 hover:shadow-md transition-all group border-red-200 hover:border-red-300"
              >
                <div className="flex items-start justify-between gap-2 mb-0.5">
                  <h4 className="font-bold text-[13px] leading-tight text-gray-800 group-hover:text-red-700 truncate" data-testid="retard-task-label">{task.label}</h4>
                  <span className={`shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${rest.cls}`} data-testid="retard-task-rest">{rest.label}</span>
                </div>
                <p className="text-[10px] text-gray-500 truncate" data-testid="retard-task-dossier">
                  📁 {task.client_name} · Exercice {task.exercice}
                  {task.assigned_comptable_name && (
                    <span className="ml-1.5 text-indigo-500">→ {task.assigned_comptable_name}</span>
                  )}
                </p>
                <div className="mt-1 flex items-center justify-between gap-2 text-[10px]">
                  <span className="text-gray-500" data-testid="retard-task-due">
                    📅 Échéance {task.due_date ? task.due_date.split('-').reverse().join('/') : '—'}
                  </span>
                  <span className="text-gray-400">{t(`status.${task.status}`)}</span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
