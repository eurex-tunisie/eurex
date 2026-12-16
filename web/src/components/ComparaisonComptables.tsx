import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ChevronUp, ChevronDown } from 'lucide-react';
import { orgApi } from '../lib/orgApi';
import { t } from '../lib/orgI18n';
import { useCardMin } from '../lib/useCardMin';

const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

const fmtH = (sec?: number) => {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return m > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
};

// Comparaison des heures entre comptables (périmètre expert) — barres horizontales
// sur le mois choisi, données agrégées par /org/reports/monthly (hours_by_user).
// Lien vers le rapport mensuel complet pour le détail.
export default function ComparaisonComptables({ exercice }: { exercice?: number | null } = {}) {
  const [month, setMonth] = useState(() => new Date().getMonth() + 1);
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { min, toggleMin } = useCardMin('eurex_compare_min');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    orgApi.getMonthlyReport(exercice ?? new Date().getFullYear(), month)
      .then(r => { if (alive) { setRows(r?.hours_by_user || []); setLoading(false); } })
      .catch((e) => { if (alive) { setError(e?.message || 'Chargement impossible'); setLoading(false); } });
    return () => { alive = false; };
  }, [exercice, month]);

  const shiftMonth = (delta: number) => {
    setMonth(m => {
      const n = m + delta;
      if (n < 1) return 12;
      if (n > 12) return 1;
      return n;
    });
  };

  if (loading) return (
    <div className="card rounded-lg p-4 flex items-center justify-center" data-testid="compare-comptables-loading">
      <span className="inline-block w-5 h-5 border-2 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
    </div>
  );
  if (error) return (
    <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-sm text-rose-700" data-testid="compare-comptables-error">
      {error}
    </div>
  );
  if (rows.length === 0) return null;

  const maxH = Math.max(...rows.map((u: any) => Number(u.total_seconds ?? u.seconds) || 0), 1);

  return (
    <div data-testid="compare-comptables">
      <h3 className="text-[13px] font-semibold text-gray-700 flex items-center gap-2 mb-1.5 flex-wrap">
        <span className="flex items-center gap-1.5">
          ⚖ Comparaison des heures
          {!min && <span className="text-gray-400 font-normal">— {rows.length} comptable{rows.length > 1 ? 's' : ''} · {MONTHS_SHORT[month - 1]}</span>}
        </span>
        {/* Navigation de mois */}
        {!min && (
          <span className="flex items-center gap-1 bg-gray-100 rounded-lg p-0.5">
            <button onClick={() => shiftMonth(-1)} title="Mois précédent" data-testid="compare-prev"
              className="px-1.5 py-0.5 rounded text-xs font-semibold text-gray-500 hover:text-gray-800 hover:bg-white">‹</button>
            <span className="text-[10px] font-bold text-gray-600 px-1" data-testid="compare-month">{MONTHS_SHORT[month - 1]}</span>
            <button onClick={() => shiftMonth(1)} title="Mois suivant" data-testid="compare-next"
              className="px-1.5 py-0.5 rounded text-xs font-semibold text-gray-500 hover:text-gray-800 hover:bg-white">›</button>
          </span>
        )}
        {min && (
          <span data-testid="compare-count" className="ml-auto text-[10px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
            {rows.length}
          </span>
        )}
        <button
          onClick={toggleMin}
          title={t(min ? 'card.expand' : 'card.minimize')}
          data-testid="compare-min"
          className="p-1 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        >
          {min ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </h3>
      {!min && (
        <div className="card p-4" data-testid="compare-bars">
          <div className="space-y-1.5">
            {rows.map((u: any) => {
              const total = Number(u.total_seconds ?? u.seconds) || 0;
              const norm = Number(u.norm_seconds) || 0;
              const pct = Math.min(100, Math.round((total / maxH) * 100));
              const color = norm > 0 && total > norm + 1800 ? '#f43f5e' : norm > 0 && total >= norm ? '#22c55e' : '#f59e0b';
              return (
                <div key={u.user_id} className="flex items-center gap-2 text-xs" data-testid="compare-row">
                  <span className="w-24 truncate text-gray-700 font-medium" title={u.full_name}>{u.full_name}</span>
                  <div className="flex-1 h-3 bg-gray-100 rounded-full overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: color }} />
                  </div>
                  <span className="w-12 text-right font-mono text-gray-600" title={`norme ${fmtH(norm)}`}>{fmtH(total)}</span>
                </div>
              );
            })}
          </div>
          <div className="mt-2 pt-2 border-t border-gray-100 flex items-center justify-between text-[10px] text-gray-400">
            <span>🟢 atteint · 🟠 en-dessous · 🔴 dépasse +30 min</span>
            <Link to="/report" data-testid="compare-report-link" className="font-bold text-indigo-600 hover:text-indigo-800">
              Rapport complet →
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
