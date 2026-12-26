import { useState, useEffect, useRef } from 'react';
import { ChevronUp, ChevronDown } from 'lucide-react';
import * as XLSX from 'xlsx';
import { orgApi, OrgMyHours, OrgRecentTask } from '../lib/orgApi';
import { t } from '../lib/orgI18n';
import { useCardMin } from '../lib/useCardMin';

const DAY_LABELS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
const MONTH_LABELS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
type View = 'days' | 'month' | 'year' | 'all';

// Mes heures : realise vs norme 8h30 (lun-ven), repos sam-dim, depassement (+XhYY)
// et solde net de semaine (rattrapage : le depassement d'un jour compense le ghyeb d'un autre).
// 3 vues de periode : Jours (7 derniers) / Mois (jour par jour) / Annee (mois par mois).
// Sans props : mes heures (/me/hours). Avec userId : heures d'un comptable (/comptables/{id}/hours).
// exercice optionnel : filtre sur l'exercice choisi au dashboard (l'API force alors la vue annee).
// Auto-suffisant : fetch au montage + rafraichissement 60s (pausé si onglet cache).
export default function MesHeures({ userId, title, exercice, userRole }: { userId?: string; title?: string; exercice?: number | null; userRole?: string } = {}) {
  const [view, setView] = useState<View>('days');
  const [hours, setHours] = useState<OrgMyHours | null>(null);
  const [exporting, setExporting] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [dayDetail, setDayDetail] = useState<any | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  const [daySearch, setDaySearch] = useState('');
  const [daySort, setDaySort] = useState<'default' | 'duration' | 'client'>('default');
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(new Set());
  const { min, toggleMin } = useCardMin('eurex_heures_min');

  // Pointage rapide : mon chrono actif + tâches récentes pour démarrer un chrono
  const [myTimer, setMyTimer] = useState<{ task_id: string; started_at: string; task_label: string; dossier_id: string; client_name: string } | null>(null);
  const [timerTasks, setTimerTasks] = useState<OrgRecentTask[]>([]);
  const [timerBusy, setTimerBusy] = useState(false);
  const [, setTick] = useState(0);
  // Objectif mensuel d'heures (persisté en localStorage, modifiable au clic)
  const [objectifH, setObjectifH] = useState<number | null>(() => {
    try { const v = localStorage.getItem('eurex_heures_objectif'); const n = v ? Number(v) : 0; return n > 0 ? n : null; } catch { return null; }
  });

  // Swipe pour changer de période (mobile)
  const touchStartX = useRef<number | null>(null);
  const viewOrder: View[] = ['days', 'month', 'year', 'all'];

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const diff = touchStartX.current - e.changedTouches[0].clientX;
    touchStartX.current = null;
    if (Math.abs(diff) < 50) return; // Seuil minimum de swipe
    const currentIndex = viewOrder.indexOf(view);
    if (diff > 0 && currentIndex < viewOrder.length - 1) {
      setView(viewOrder[currentIndex + 1]); // Swipe gauche → vue suivante
    } else if (diff < 0 && currentIndex > 0) {
      setView(viewOrder[currentIndex - 1]); // Swipe droite → vue précédente
    }
  };

  // Seuil d'alerte dépassement (en heures)
  const OVERTIME_ALERT_THRESHOLD = 2;

  // Générer les alertes basées sur les heures
  const getAlerts = (): { id: string; type: 'warning' | 'danger' | 'info'; message: string }[] => {
    if (!hours) return [];
    try {
      const alerts: { id: string; type: 'warning' | 'danger' | 'info'; message: string }[] = [];
      const data = view === 'year' ? (hours.months || []) : (hours.days || []);

      // Alerte dépassement
      data.forEach((d: any) => {
        if (!d || d.rest) return;
        const overtimeH = Math.floor((d.overtime_seconds || 0) / 3600);
        if (overtimeH >= OVERTIME_ALERT_THRESHOLD) {
          const label = view === 'year' && d.month ? MONTH_LABELS[(d.month - 1) % 12] : (d.date ? fmtDay(d) : '');
          if (label) {
            alerts.push({
              id: `overtime-${d.date || d.month || Math.random()}`,
              type: overtimeH >= 4 ? 'danger' : 'warning',
              message: `Dépassement de ${fmtHm(d.overtime_seconds)} le ${label}`,
            });
          }
        }
      });

      // Alerte manque important
      const netMissing = hours.totals?.net_missing_seconds || 0;
      const totalMissing = netMissing / 3600;
      if (totalMissing >= 8) {
        alerts.push({
          id: 'net-missing',
          type: 'danger',
          message: `Solde net négatif : ${fmtHm(netMissing)} à rattraper`,
        });
      } else if (totalMissing >= 4) {
        alerts.push({
          id: 'net-missing',
          type: 'warning',
          message: `Solde net : ${fmtHm(netMissing)} de manque`,
        });
      }

      // Alerte aujourd'hui non pointé (jour ouvré, pas de repos, 0h)
      const today = hours.today;
      if (today && !today.rest && (today.norm_seconds || 0) > 0 && (today.worked_seconds || 0) === 0 && today.date) {
        alerts.push({
          id: 'today-not-logged',
          type: 'info',
          message: `Aucune heure pointée aujourd'hui (${fmtDay(today)})`,
        });
      }

      return alerts.filter(a => !dismissedAlerts.has(a.id));
    } catch (e) {
      console.error('Erreur génération alertes :', e);
      return [];
    }
  };

  const dismissAlert = (id: string) => {
    setDismissedAlerts(prev => new Set(prev).add(id));
  };

  // --- Pointage rapide ---
  // On ne pointe que sur SA propre fiche (pas quand un superviseur regarde un comptable)
  const viewingOther = !!userId && userRole !== 'comptable';
  const pullTimers = () => {
    if (viewingOther) return;
    orgApi.getMyTimers().then(r => setMyTimer((r.timers || [])[0] || null)).catch(() => {});
    orgApi.getMyRecentTasks(30, exercice).then(r => setTimerTasks(r.tasks || [])).catch(() => {});
  };
  useEffect(() => {
    if (viewingOther) return;
    pullTimers();
    // Rafraîchissement 30s (pause onglet caché), comme les autres sondeurs de l'app
    const iv = setInterval(() => { if (!document.hidden) pullTimers(); }, 30000);
    const onFocus = () => pullTimers();
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(iv); window.removeEventListener('focus', onFocus); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewingOther, exercice]);
  // Tick 1s uniquement pendant un chrono actif (compteur live)
  useEffect(() => {
    if (!myTimer) return;
    const iv = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(iv);
  }, [myTimer]);

  const fmtElapsed = (startedAt: string) => {
    const ms = Date.now() - Date.parse(String(startedAt).replace(' ', 'T') + 'Z');
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
  };

  const stopMyTimer = async () => {
    if (!myTimer || timerBusy) return;
    setTimerBusy(true);
    try {
      await orgApi.stopTimer(myTimer.dossier_id, myTimer.task_id);
      setMyTimer(null);
      fetchHours(view); // rafraîchir les heures affichées
    } catch (e: any) { alert(e?.message || 'Arrêt du chrono impossible'); }
    setTimerBusy(false);
  };

  const startTimerFrom = async (taskId: string) => {
    if (!taskId || timerBusy) return;
    const task = timerTasks.find(x => x.id === taskId);
    if (!task) return;
    setTimerBusy(true);
    try {
      await orgApi.startTimer(task.dossier_id, task.id);
      pullTimers();
    } catch (e: any) { alert(e?.message || 'Démarrage du chrono impossible'); }
    setTimerBusy(false);
  };

  // Export CSV des heures (même périmètre que la carte : moi, ou ce comptable si userId)
  const doExport = async () => {
    setExporting(true);
    try {
      const csv = await orgApi.exportHoursCsv({ exercice: exercice ?? undefined, user_id: userId });
      orgApi.downloadCsv(csv, `${userId ? 'comptable_' : 'mes-heures_'}${exercice || 'tout'}.csv`);
    } catch (e: any) { alert(e.message); }
    setExporting(false);
  };

  // Export Excel du détail jour : Date, Client, Durée (heures), Type de mission
  const exportDayExcel = () => {
    if (!dayDetail || dayDetail.error) return;
    const rows: any[] = [];
    // Tâches
    (dayDetail.task_entries || []).forEach((e: any) => {
      rows.push({
        Date: selectedDay,
        Client: e.client_name || '',
        'Durée (h)': Math.round((e.duration_seconds || 0) / 3600 * 100) / 100,
        'Type de mission': e.task_label || 'Tâche',
      });
    });
    // Temps interne
    (dayDetail.internal_entries || []).forEach((e: any) => {
      rows.push({
        Date: selectedDay,
        Client: 'Interne',
        'Durée (h)': Math.round((e.duration_seconds || 0) / 3600 * 100) / 100,
        'Type de mission': e.category || 'Interne',
      });
    });
    if (rows.length === 0) { alert('Aucune donnée à exporter.'); return; }
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, `Jour ${selectedDay}`);
    XLSX.writeFile(wb, `detail-jour_${selectedDay}.xlsx`);
  };

  // Export Excel des heures selon la vue active (jours/mois/annee/historique)
  const exportAllHoursExcel = () => {
    if (!hours) return;
    const rows: any[] = [];
    const fmtH = (sec?: number) => Math.round((sec || 0) / 3600 * 100) / 100;

    if (view === 'year') {
      // Vue Année : mois par mois
      (hours.months || []).forEach(m => {
        rows.push({
          Mois: MONTH_LABELS[m.month - 1],
          'Réalisé (h)': fmtH(m.worked_seconds),
          'Norme (h)': fmtH(m.norm_seconds),
          'Écart (h)': fmtH(m.overtime_seconds - m.missing_seconds),
          'Dépassement (h)': fmtH(m.overtime_seconds),
          'Manque (h)': fmtH(m.missing_seconds),
        });
      });
    } else {
      // Vues Jours/Mois/Historique : jour par jour
      const days = view === 'all' ? [...hours.days].reverse() : hours.days;
      (days || []).forEach(d => {
        const ecart = (d.overtime_seconds || 0) - (d.missing_seconds || 0);
        rows.push({
          Date: d.date,
          Jour: fmtDay(d),
          'Réalisé (h)': fmtH(d.worked_seconds),
          'Norme (h)': fmtH(d.norm_seconds),
          'Écart (h)': fmtH(ecart),
          'État': d.rest ? 'Repos' : ecart > 0 ? 'Dépassement' : ecart < 0 ? 'Manque' : 'À jour',
        });
      });
    }

    if (rows.length === 0) { alert('Aucune donnée à exporter.'); return; }
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    const sheetName = view === 'days' ? 'Semaine' : view === 'month' ? 'Mois' : view === 'year' ? 'Année' : 'Historique';
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const fileName = view === 'days' ? 'semaine' : view === 'month' ? 'mois' : view === 'year' ? 'annee' : 'historique';
    XLSX.writeFile(wb, `mes-heures_${fileName}_${exercice || 'tout'}.xlsx`);
  };

  // Filtrer et trier les tâches du détail jour
  const getFilteredTasks = () => {
    let tasks = dayDetail?.task_entries || [];
    // Filtrer par recherche (client ou nom de tâche)
    if (daySearch) {
      const search = daySearch.toLowerCase();
      tasks = tasks.filter((t: any) =>
        (t.client_name || '').toLowerCase().includes(search) ||
        (t.task_label || '').toLowerCase().includes(search)
      );
    }
    // Trier
    if (daySort === 'duration') {
      tasks = [...tasks].sort((a: any, b: any) => (b.duration_seconds || 0) - (a.duration_seconds || 0));
    } else if (daySort === 'client') {
      tasks = [...tasks].sort((a: any, b: any) => (a.client_name || '').localeCompare(b.client_name || ''));
    }
    return tasks;
  };

  const fetchHours = (v: View) => {
    // Avec userId : heures d'un autre utilisateur (fiche comptable) → endpoint superviseur.
    // Sans userId, ou avec role 'comptable' (sa propre fiche) → mes heures.
    const isSupervisorView = !!userId && userRole !== 'comptable';
    return (isSupervisorView ? orgApi.getComptableHours(userId, v, exercice) : orgApi.getMyHours(v, exercice)).then(h => {
      // l'API impose la vue "annee" sur un exercice passe : on aligne les onglets
      if (h && h.view && h.view !== v) setView(h.view as View);
      setHours(h);
    }).catch((e) => {
      console.error('Erreur chargement heures :', e);
      setHours(null);
    });
  };

  useEffect(() => { fetchHours(view); setSelectedDay(null); setDayDetail(null); }, [view, userId, exercice, userRole]);

  const openDay = async (date: string) => {
    if (!userId) return;
    if (selectedDay === date) { setSelectedDay(null); setDayDetail(null); return; }
    setSelectedDay(date);
    setDayLoading(true);
    setDaySearch('');
    setDaySort('default');
    try {
      // Fiche d'un autre (userId présent, role != 'comptable') → endpoint superviseur
      const isSupervisorView = userRole !== 'comptable';
      if (isSupervisorView) {
        const d = await orgApi.getComptableHoursDay(userId, date);
        setDayDetail(d);
      } else {
        // Pour les comptables/manager : utiliser getMyTimesheet pour voir ses propres tâches
        const ts = await orgApi.getMyTimesheet(date);
        const dayData = ts.days.find(d => d.date === date);
        if (dayData) {
          setDayDetail({
            user: { id: userId, full_name: '' },
            date: date,
            task_entries: dayData.tasks.map(t => ({
              id: t.task_id,
              task_label: t.task_label,
              client_name: t.client_name,
              exercice: null,
              duration_seconds: t.seconds,
              note: null
            })),
            internal_entries: dayData.internal.map(i => ({
              id: i.category,
              category: i.category,
              duration_seconds: i.seconds,
              note: null
            }))
          });
        } else {
          setDayDetail({
            user: { id: userId, full_name: '' },
            date: date,
            task_entries: [],
            internal_entries: []
          });
        }
      }
    } catch (e: any) {
      console.error('Erreur chargement détail journée :', e);
      setDayDetail({ error: e.message || 'Impossible de charger le détail.' });
    } finally {
      setDayLoading(false);
    }
  };

  useEffect(() => {
    const tick = () => { if (!document.hidden) fetchHours(view); };
    const iv = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', tick); };
  }, [view, userId, exercice]);

  const fmtHm = (sec?: number) => {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  };

  const totalsLabel = !hours ? ''
    : view === 'days' ? 'Semaine (7 jours)'
    : view === 'month' ? `Mois (au ${hours.today.date.slice(8, 10)}/${hours.today.date.slice(5, 7)})`
    : view === 'all' ? 'Historique complet'
    : `Année ${hours.today.date.slice(0, 4)}`;

  const fmtDay = (d: { date: string; dow: number }) =>
    `${DAY_LABELS[d.dow]} ${d.date.slice(8, 10)}/${d.date.slice(5, 7)}`;

  // Pointage fait hors de l'annee de l'exercice (ex. travail en 2026 sur un
  // dossier 2025) : on l'affiche avec sa date reelle pour ne pas le perdre.
  const fmtExtraDay = (date: string) =>
    `${fmtDay({ date, dow: new Date(`${date}T00:00:00Z`).getUTCDay() })}/${date.slice(0, 4)}`;

  const ecartCell = (overtime: number, rest: boolean, missing: number) =>
    overtime > 0 ? <span className="text-green-600 font-semibold">+{fmtHm(overtime)}</span>
      : rest ? <span className="text-gray-300">—</span>
      : missing > 0 ? <span className="text-rose-500 font-semibold">{fmtHm(missing)}</span>
      : <span className="text-green-600 font-semibold">✓ atteint</span>;

  if (!hours) return (
    <div className="card rounded-2xl p-4 flex items-center justify-center py-8">
      <span className="inline-block w-6 h-6 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
    </div>
  );

  return (
    <div
      className={`card rounded-2xl ${min ? 'px-3 py-1.5' : 'p-4'}`}
      data-testid="mes-heures"
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
    >
      <div className={`flex items-center justify-between flex-wrap gap-2 ${min ? '' : 'mb-3'}`}>
        <h3 className="text-sm font-semibold text-gray-700 flex items-center gap-1.5">
          ⏱ {title || 'Mes heures'}
          {!min && (
            <span className="text-gray-400 font-normal">— norme {fmtHm(hours.today.norm_seconds || 30600)} du lundi au vendredi · repos sam-dim</span>
          )}
        </h3>
        {/* En carte minimale : le resume du jour tient dans l'entete */}
        {min && (
          <span data-testid="heures-today-chip" className="ml-auto text-[10px] font-bold text-gray-600 bg-gray-100 px-2 py-0.5 rounded-full">
            {exercice && hours.view === 'year'
              ? `${totalsLabel} ${fmtHm(hours.totals.worked_seconds)} / ${fmtHm(hours.totals.norm_seconds)}`
              : <>Aujourd'hui {fmtHm(hours.today.worked_seconds)}{hours.today.rest ? ' · repos' : ` / ${fmtHm(hours.today.norm_seconds)}`}</>}
          </span>
        )}
        {/* Onglets de periode : jours / mois / annee */}
        {!min && (
        <div className="ml-auto flex items-center gap-1 bg-gray-100 rounded-lg p-1" role="tablist">
          {([
            { key: 'days' as View, label: 'Jours (7j)' },
            { key: 'month' as View, label: 'Mois' },
            { key: 'year' as View, label: 'Année' },
            { key: 'all' as View, label: 'Historique' },
          ]).map(tab => (
            <button
              key={tab.key}
              role="tab"
              aria-selected={view === tab.key}
              onClick={() => setView(tab.key)}
              className={`px-2.5 py-1.5 sm:py-1 rounded text-xs font-medium transition-all ${
                view === tab.key ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        )}
        {/* Pointage rapide : chrono actif ou demarrage depuis les taches recentes */}
        {!min && !viewingOther && (
          <div className="flex items-center gap-1.5" data-testid="heures-pointage">
            {myTimer ? (
              <button
                onClick={stopMyTimer}
                disabled={timerBusy}
                data-testid="heures-timer-stop"
                title={`Chrono actif sur « ${myTimer.task_label} » (${myTimer.client_name}) — cliquer pour arrêter`}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 disabled:opacity-50"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-red-600 animate-pulse" />
                {myTimer.task_label}
                <span className="font-mono">{fmtElapsed(myTimer.started_at)}</span>
                ⏹
              </button>
            ) : (
              <select
                value=""
                onChange={(e) => startTimerFrom(e.target.value)}
                disabled={timerBusy || timerTasks.length === 0}
                data-testid="heures-timer-start"
                title="Démarrer le chrono sur une tâche récente"
                className="px-2 py-1 rounded-lg text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 cursor-pointer disabled:opacity-50"
              >
                <option value="">{timerTasks.length === 0 ? '▶ Pointer' : '▶ Pointer…'}</option>
                {timerTasks.map(tk => (
                  <option key={tk.id} value={tk.id}>{tk.label} — {tk.client_name}</option>
                ))}
              </select>
            )}
          </div>
        )}
        {/* Export CSV et Excel (meme perimetre que la carte) */}
        {!min && (
          <div className="flex gap-1.5">
            <button
              onClick={doExport}
              disabled={exporting}
              data-testid="heures-export"
              title="Exporter les heures en CSV (séparateur « ; », ouvrable dans Excel)"
              className="btn btn-outline px-2.5 py-1 rounded-lg text-xs font-medium text-gray-500 disabled:opacity-50"
            >
              {exporting ? '…' : '⬇ CSV'}
            </button>
            <button
              onClick={exportAllHoursExcel}
              data-testid="heures-export-excel"
              title="Exporter les heures en Excel (Date, Réalisé, Norme, Écart, État)"
              className="btn btn-outline px-2.5 py-1 rounded-lg text-xs font-medium text-gray-500 hover:text-indigo-600 hover:border-indigo-300"
            >
              ⬇ Excel
            </button>
          </div>
        )}
        <button
          onClick={toggleMin}
          title={t(min ? 'card.expand' : 'card.minimize')}
          data-testid="heures-minimize"
          className="p-1 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        >
          {min ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>

      {!min && (
      <>
      {/* Aujourd'hui */}
      <div className="flex items-center justify-between flex-wrap gap-2 text-sm">
        <span className="text-gray-500">
          Aujourd'hui ({fmtDay(hours.today)}) :{' '}
          <b className="text-gray-800">
            {fmtHm(hours.today.worked_seconds)} / {hours.today.rest ? 'Repos' : fmtHm(hours.today.norm_seconds)}
          </b>
          {hours.today.overtime_seconds > 0 && (
            <span className="text-green-600 font-semibold ml-1">· +{fmtHm(hours.today.overtime_seconds)}</span>
          )}
        </span>
        <span className="text-xs text-gray-500">
          {totalsLabel} : <b className="text-gray-700">{fmtHm(hours.totals.worked_seconds)} / {fmtHm(hours.totals.norm_seconds)}</b>
{(hours.extra_worked_seconds || 0) > 0 && (
  <span className="text-amber-600 font-semibold"> · {fmtHm(hours.extra_worked_seconds)} pointées hors période</span>
)}
          {hours.totals.net_missing_seconds > 0
            ? <span className="text-rose-500 font-semibold"> · manque {fmtHm(hours.totals.net_missing_seconds)} (solde net)</span>
            : hours.totals.surplus_seconds > 0
              ? <span className="text-green-600 font-semibold"> · +{fmtHm(hours.totals.surplus_seconds)} au-delà de la norme</span>
              : <span className="text-green-600 font-semibold"> · à jour</span>}
        </span>
      </div>

      {/* Barre du jour */}
      <div className="h-2 bg-gray-100 rounded-full mt-2 overflow-hidden">
        <div
          className="h-full rounded-full transition-all duration-500"
          style={{
            width: `${hours.today.rest ? 100 : Math.min(100, Math.round((hours.today.worked_seconds / (hours.today.norm_seconds || 1)) * 100))}%`,
            background: hours.today.rest ? '#e5e7eb'
              : hours.today.worked_seconds >= hours.today.norm_seconds ? '#22c55e'
              : hours.today.worked_seconds >= hours.today.norm_seconds / 2 ? '#f59e0b'
              : '#f43f5e',
          }}
        />
      </div>

      {/* Objectif mensuel : progression vs cible (clic = modifier) */}
      {!min && !viewingOther && (() => {
        const cm = (hours.months || []).find((m: any) => m.is_current);
        const worked = cm ? (cm.worked_seconds || 0) : (view === 'month' ? (hours.totals?.worked_seconds || 0) : null);
        if (worked == null) return null; // pas de donnée mensuelle fiable dans cette vue
        const targetSec = (objectifH || 0) * 3600;
        const pct = targetSec > 0 ? Math.min(100, Math.round((worked / targetSec) * 100)) : 0;
        const color = targetSec <= 0 ? '#d1d5db' : pct >= 100 ? '#22c55e' : pct >= 70 ? '#f59e0b' : '#6366f1';
        const editObjectif = () => {
          const v = prompt('Objectif mensuel en heures (ex : 160) — laisser vide pour supprimer', objectifH != null ? String(objectifH) : '');
          if (v === null) return;
          const n = Number(String(v).replace(',', '.'));
          const next = v.trim() === '' || !(n > 0) ? null : n;
          setObjectifH(next);
          try {
            if (next == null) localStorage.removeItem('eurex_heures_objectif');
            else localStorage.setItem('eurex_heures_objectif', String(next));
          } catch { /* ignore */ }
        };
        return (
          <div
            className="mt-2 flex items-center gap-2 text-[11px] cursor-pointer select-none"
            data-testid="heures-objectif"
            onClick={editObjectif}
            title="Cliquer pour modifier l'objectif mensuel"
          >
            <span className="text-gray-500 shrink-0">🎯 Objectif {objectifH != null ? `${objectifH}h` : '(définir)'}</span>
            <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden min-w-[60px]">
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, background: color }} />
            </div>
            <span className="font-mono font-semibold text-gray-600 shrink-0">
              {fmtHm(worked)}{objectifH != null ? ` / ${objectifH}h` : ''}
            </span>
            <span className="text-[9px] text-gray-400">✎</span>
          </div>
        );
      })()}

      {/* Graphique : barres verticales realise vs norme (toutes vues) */}
      {(view === 'year' ? (hours.months || []) : (hours.days || [])).length > 0 && (
        <div className="mt-3 mb-2 overflow-x-auto" data-testid="heures-chart">
          <div className="flex items-end gap-1.5 h-24 min-w-[300px]">
            {(view === 'year' ? (hours.months || []) : (hours.days || [])).map((d: any) => {
              if (!d) return null;
              const norm = d.norm_seconds || 1;
              const pct = Math.min(100, Math.round((d.worked_seconds || 0) / norm * 100));
              const color = d.rest ? '#e5e7eb'
                : (d.worked_seconds || 0) >= norm ? '#22c55e'
                : (d.worked_seconds || 0) >= norm / 2 ? '#f59e0b'
                : '#f43f5e';
              const label = view === 'year' && d.month ? MONTH_LABELS[(d.month - 1) % 12] : (d.date && d.dow !== undefined ? fmtDay(d).slice(0, 3) : '');
              const title = view === 'year' && d.month
                ? `${MONTH_LABELS[(d.month - 1) % 12]} : ${fmtHm(d.worked_seconds)} / ${fmtHm(d.norm_seconds)}`
                : d.date && d.dow !== undefined ? `${fmtDay(d)} : ${fmtHm(d.worked_seconds)} / ${fmtHm(d.norm_seconds)}` : '';
              return (
                <div key={view === 'year' ? `m-${d.month}` : d.date || Math.random()} className="flex-1 flex flex-col items-center gap-0.5 min-w-[32px]" title={title}>
                  <div className="w-full flex items-end justify-center" style={{ height: '72px' }}>
                    <div
                      className="w-3/4 rounded-t transition-all duration-500"
                      style={{ height: `${Math.max(2, pct * 0.72)}px`, background: color }}
                    />
                  </div>
                  <span className="text-[9px] text-gray-500">{label}</span>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-between text-[10px] text-gray-400 mt-1">
            <span>0</span>
            <span>
              {view === 'year'
                ? `Moy. mensuelle : ${fmtHm(Math.round((hours.months || []).reduce((s: number, m: any) => s + (m.worked_seconds || 0), 0) / Math.max(1, (hours.months || []).length || 1)))}`
                : `Moy. ${view === 'days' ? 'hebdo' : 'journalière'} : ${fmtHm(Math.round((hours.days || []).reduce((s: number, d: any) => s + (d.worked_seconds || 0), 0) / Math.max(1, (hours.days || []).filter((d: any) => !d.rest).length || 1)))}`
              }
            </span>
            <span>{fmtHm(Math.max(...(view === 'year' ? (hours.months || []) : (hours.days || [])).map((d: any) => d.norm_seconds || 0)))}</span>
          </div>
        </div>
      )}

      {/* Statistiques avancées */}
      {!min && (() => {
        try {
          const data = view === 'year' ? (hours.months || []) : (hours.days || []);
          if (data.length === 0) return null;
          const worked = data.reduce((s: number, d: any) => s + (d?.worked_seconds || 0), 0);
          const norm = data.reduce((s: number, d: any) => s + (d?.norm_seconds || 0), 0);
          // Inactivité (sans souris/clavier) signalée pendant les chronos : elle
          // sort du temps productif — c'est elle qui fait baisser la productivité.
          const idle = data.reduce((s: number, d: any) => s + (d?.idle_seconds || 0), 0);
          const productive = Math.max(0, worked - idle);
          const productivity = norm > 0 ? Math.round((productive / norm) * 100) : 0;
          const nonRestDays = data.filter((d: any) => d && !d.rest && (d.norm_seconds || 0) > 0);
          const overtimeDays = nonRestDays.filter((d: any) => (d.overtime_seconds || 0) > 0);
          const missingDays = nonRestDays.filter((d: any) => (d.missing_seconds || 0) > 0);
          const bestDay: any = nonRestDays.length > 0 ? nonRestDays.reduce((best: any, d: any) =>
            ((d.worked_seconds || 0) / (d.norm_seconds || 1)) > ((best.worked_seconds || 0) / (best.norm_seconds || 1)) ? d : best
          ) : null;
          const worstDay: any = nonRestDays.length > 0 ? nonRestDays.reduce((worst: any, d: any) =>
            ((d.worked_seconds || 0) / (d.norm_seconds || 1)) < ((worst.worked_seconds || 0) / (worst.norm_seconds || 1)) ? d : worst
          ) : null;

          const fmtDayLabel = (d: any) => {
            if (!d) return '—';
            if (view === 'year' && d.month) return MONTH_LABELS[(d.month - 1) % 12];
            if (d.date && d.dow !== undefined) return fmtDay(d);
            return '—';
          };

        return (
          <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2" data-testid="heures-stats">
            <div className="bg-gray-50 rounded-lg px-3 py-2">
              <div className="text-[10px] text-gray-400 uppercase tracking-wide">Productivité</div>
              <div className={`text-lg font-bold ${productivity >= 100 ? 'text-green-600' : productivity >= 80 ? 'text-amber-600' : 'text-rose-500'}`}>
                {productivity}%
              </div>
              <div className="text-[10px] text-gray-400" data-testid="heures-productivity-detail" title={idle > 0 ? `Dont inactif (sans souris/clavier) : ${fmtHm(idle)}` : undefined}>
                {fmtHm(productive)} / {fmtHm(norm)}{idle > 0 ? ` · ⚠ inactif ${fmtHm(idle)}` : ''}
              </div>
            </div>
            <div className="bg-gray-50 rounded-lg px-3 py-2">
              <div className="text-[10px] text-gray-400 uppercase tracking-wide">Dépassements</div>
              <div className="text-lg font-bold text-amber-600">{overtimeDays.length}</div>
              <div className="text-[10px] text-gray-400">jour{overtimeDays.length > 1 ? 's' : ''} · manque {missingDays.length}</div>
            </div>
            <div className="bg-gray-50 rounded-lg px-3 py-2">
              <div className="text-[10px] text-gray-400 uppercase tracking-wide">Meilleur jour</div>
              <div className="text-sm font-bold text-green-600">
                {fmtDayLabel(bestDay)}
              </div>
              <div className="text-[10px] text-gray-400">
                {bestDay ? `${fmtHm(bestDay.worked_seconds)} / ${fmtHm(bestDay.norm_seconds)}` : ''}
              </div>
            </div>
            <div className="bg-gray-50 rounded-lg px-3 py-2">
              <div className="text-[10px] text-gray-400 uppercase tracking-wide">Pire jour</div>
              <div className="text-sm font-bold text-rose-500">
                {fmtDayLabel(worstDay)}
              </div>
              <div className="text-[10px] text-gray-400">
                {worstDay ? `${fmtHm(worstDay.worked_seconds)} / ${fmtHm(worstDay.norm_seconds)}` : ''}
              </div>
            </div>
          </div>
        );
        } catch (e) {
          console.error('Erreur statistiques :', e);
          return null;
        }
      })()}

      {/* Alertes */}
      {!min && getAlerts().length > 0 && (
        <div className="mt-3 space-y-1.5" data-testid="heures-alerts">
          {getAlerts().map(alert => (
            <div
              key={alert.id}
              className={`flex items-start gap-2 px-3 py-2 rounded-lg text-xs ${
                alert.type === 'danger' ? 'bg-rose-50 text-rose-700 border border-rose-200'
                : alert.type === 'warning' ? 'bg-amber-50 text-amber-700 border border-amber-200'
                : 'bg-blue-50 text-blue-700 border border-blue-200'
              }`}
            >
              <span className="mt-0.5">
                {alert.type === 'danger' ? '🔴' : alert.type === 'warning' ? '🟡' : '🔵'}
              </span>
              <span className="flex-1">{alert.message}</span>
              <button
                onClick={() => dismissAlert(alert.id)}
                className="opacity-50 hover:opacity-100 ml-1"
                title="Masquer cette alerte"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Detail : jours (vues jours/mois) ou mois (vue annee) */}
      <table className="w-full text-xs mt-3" data-testid="heures-table">
        <thead>
          <tr className="text-gray-400 text-left border-b border-gray-100">
            <th className="py-1.5 font-medium">{view === 'year' ? 'Mois' : 'Jour'}</th>
            <th className="py-1.5 font-medium text-right">Réalisé</th>
            <th className="py-1.5 font-medium text-right">Norme</th>
            <th className="py-1.5 font-medium text-right">Écart norme</th>
          </tr>
        </thead>
        <tbody>
          {view === 'year'
            ? (
              <>
                {(hours.months || []).map(m => (
                  <tr key={m.month} className={`border-b border-gray-50 ${m.is_current ? 'bg-purple-50/50 font-semibold' : ''}`}>
                    <td className="py-1.5 text-gray-600">
                      {MONTH_LABELS[m.month - 1]}
                      {m.is_current && <span className="text-purple-500 ml-1">· en cours</span>}
                    </td>
                    <td className="py-1.5 text-right text-gray-700">{fmtHm(m.worked_seconds)}</td>
                    <td className="py-1.5 text-right text-gray-600">{fmtHm(m.norm_seconds)}</td>
                    <td className="py-1.5 text-right">{ecartCell(m.overtime_seconds, false, m.missing_seconds)}</td>
                  </tr>
                ))}
                {(hours.extra_days || []).map(d => (
                  <tr key={`extra-${d.date}`} className="border-b border-gray-50 bg-amber-50/50">
                    <td className="py-1.5 text-amber-700">
                      {fmtExtraDay(d.date)}
                      <span className="ml-1 text-[10px] font-semibold">· hors période</span>
                    </td>
                    <td className="py-1.5 text-right text-amber-700 font-semibold">{fmtHm(d.worked_seconds)}</td>
                    <td className="py-1.5 text-right text-gray-400">—</td>
                    <td className="py-1.5 text-right text-amber-600 font-semibold">+{fmtHm(d.worked_seconds)}</td>
                  </tr>
                ))}
                {!hours.extra_days?.length && (hours.extra_worked_seconds || 0) > 0 && (
                  <tr className="border-b border-gray-50 bg-amber-50/50">
                    <td className="py-1.5 text-amber-700" colSpan={3}>Hors période</td>
                    <td className="py-1.5 text-right text-amber-600 font-semibold">+{fmtHm(hours.extra_worked_seconds)}</td>
                  </tr>
                )}
              </>
            )
            : (view === 'all' ? [...hours.days].reverse() : hours.days).map(d => (
                <tr key={d.date}
                  className={`border-b border-gray-50 ${d.is_today ? 'bg-purple-50/50 font-semibold' : ''} ${userId ? 'cursor-pointer hover:bg-indigo-50/40' : ''} ${selectedDay === d.date ? 'bg-indigo-50' : ''}`}
                  onClick={() => userId && openDay(d.date)}
                  title={userId ? 'Cliquer pour voir le détail des heures' : undefined}>
                  <td className="py-1.5 text-gray-600">
                    {fmtDay(d)}
                    {d.is_today && <span className="text-purple-500 ml-1">· aujourd'hui</span>}
                    {userId && <span className="text-gray-300 ml-1">▸</span>}
                  </td>
                  <td className="py-1.5 text-right text-gray-700">{fmtHm(d.worked_seconds)}</td>
                  <td className="py-1.5 text-right">
                    {d.rest ? <span className="text-gray-400 italic">Repos</span> : <span className="text-gray-600">{fmtHm(d.norm_seconds)}</span>}
                  </td>
                  <td className="py-1.5 text-right">{ecartCell(d.overtime_seconds, d.rest, d.missing_seconds)}</td>
                </tr>
              ))}
        </tbody>
      </table>
      {userId && selectedDay && (
        <div className="mt-3 border-t border-gray-100 pt-3" data-testid="heures-day-detail">
          <div className="text-xs font-semibold text-gray-700 mb-2">Détail du {selectedDay}{dayDetail?.user?.full_name ? ` — ${dayDetail.user.full_name}` : ''}</div>
          {dayLoading && <div className="text-xs text-gray-400">Chargement…</div>}
          {!dayLoading && dayDetail?.error && <div className="text-xs text-red-500">{dayDetail.error}</div>}
          {!dayLoading && dayDetail && !dayDetail.error && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-[11px] font-medium text-gray-500">Tâches / dossiers</div>
                <button
                  onClick={exportDayExcel}
                  data-testid="heures-day-export"
                  title="Exporter le détail du jour en Excel (Date, Client, Durée, Type de mission)"
                  className="btn btn-outline px-2 py-0.5 rounded text-[10px] font-medium text-gray-500 hover:text-indigo-600 hover:border-indigo-300"
                >
                  ⬇ Excel
                </button>
              </div>
              {/* Recherche et tri */}
              {(dayDetail.task_entries || []).length > 0 && (
                <div className="flex gap-2 flex-wrap">
                  <input
                    type="text"
                    value={daySearch}
                    onChange={(e) => setDaySearch(e.target.value)}
                    placeholder="Rechercher client ou tâche..."
                    data-testid="heures-day-search"
                    className="flex-1 min-w-[150px] px-2 py-1 text-xs border border-gray-200 rounded focus:outline-none focus:border-indigo-300"
                  />
                  <select
                    value={daySort}
                    onChange={(e) => setDaySort(e.target.value as any)}
                    data-testid="heures-day-sort"
                    className="px-2 py-1 text-xs border border-gray-200 rounded focus:outline-none focus:border-indigo-300"
                  >
                    <option value="default">Tri par défaut</option>
                    <option value="duration">Par durée ↓</option>
                    <option value="client">Par client A-Z</option>
                  </select>
                </div>
              )}
              <div>
                {getFilteredTasks().length === 0 ? (
                  <div className="text-xs text-gray-400">{daySearch ? 'Aucune tâche trouvée.' : 'Aucune entrée tâche.'}</div>
                ) : (
                  <div className="space-y-1">
                    {getFilteredTasks().map((e: any) => (
                      <div key={e.id} className="text-xs bg-gray-50 rounded px-2 py-1 flex flex-wrap gap-x-2 gap-y-0.5">
                        <span className="font-medium text-gray-700">{e.task_label || 'Tâche'}</span>
                        <span className="text-gray-500">{e.client_name || ''}{e.exercice ? ` (${e.exercice})` : ''}</span>
                        <span className="ml-auto text-gray-600">{fmtHm(e.duration_seconds)}</span>
                        {e.note && <span className="w-full text-gray-400">Note: {e.note}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <div className="text-[11px] font-medium text-gray-500 mb-1">Temps interne</div>
                {(dayDetail.internal_entries || []).length === 0 ? (
                  <div className="text-xs text-gray-400">Aucune entrée interne.</div>
                ) : (
                  <div className="space-y-1">
                    {(dayDetail.internal_entries || []).map((e: any) => (
                      <div key={e.id} className="text-xs bg-amber-50/50 rounded px-2 py-1 flex flex-wrap gap-x-2 gap-y-0.5">
                        <span className="font-medium text-gray-700">{e.category || 'Interne'}</span>
                        <span className="ml-auto text-gray-600">{fmtHm(e.duration_seconds)}</span>
                        {e.note && <span className="w-full text-gray-400">Note: {e.note}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
}
