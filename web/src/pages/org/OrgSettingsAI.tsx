import { useState, useEffect, useCallback, type ReactNode } from 'react';
import { orgApi } from '../../lib/orgApi';
import { Bot, Play, Power, Save, RefreshCw, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';

/**
 * Parametres > Intelligence Artificielle > Multi-AI
 * (mission Multi-AI du 27/12/2026 — budget 0 DT)
 *
 * Affiche les fournisseurs (nom, type, statut, cout estime), permet
 * d'activer/desactiver, de choisir le defaut/secondaire, le mode
 * auto ou manuel, l'affectation des modeles par tache, et de tester
 * un fournisseur. L'historique technique des erreurs vient du journal
 * KV cote serveur (metadonnees uniquement, jamais de contenu).
 */

type Status = Awaited<ReturnType<typeof orgApi.getAIStatus>>;
type Cfg = Status['config'];
type Provider = Status['providers'][number];
type LogEntry = Status['log'][number];

const KIND_LABEL: Record<string, string> = {
  'local': 'Local',
  'self-hosted': 'Auto-hébergé',
  'api-external': 'API externe',
};
const KIND_BADGE: Record<string, string> = {
  'local': 'bg-emerald-100 text-emerald-700',
  'self-hosted': 'bg-blue-100 text-blue-700',
  'api-external': 'bg-amber-100 text-amber-700',
};
const TASK_LABEL: Record<string, string> = {
  compta: 'Comptabilité', fiscal: 'Fiscalité', audit: 'Audit', general: 'Assistant général',
};

function statusOf(p: Provider): { label: string; cls: string; icon: ReactNode } {
  if (p.quotaBlocked) return { label: 'Quota épuisé', cls: 'bg-red-100 text-red-700', icon: <XCircle size={12} /> };
  if (!p.configured) return { label: 'Non configuré', cls: 'bg-gray-100 text-gray-500', icon: <AlertTriangle size={12} /> };
  if (!p.enabled) return { label: 'Désactivé', cls: 'bg-gray-100 text-gray-600', icon: <Power size={12} /> };
  return { label: 'Disponible', cls: 'bg-green-100 text-green-700', icon: <CheckCircle2 size={12} /> };
}

export default function OrgSettingsAI() {
  const [status, setStatus] = useState<Status | null>(null);
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; ms: number; model?: string; error?: string }>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await orgApi.getAIStatus();
      setStatus(s);
      setCfg(s.config);
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    setNotice(null);
    try {
      await orgApi.saveAIConfig(cfg);
      setNotice('Configuration sauvegardée');
      await load();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setSaving(false);
    }
  };

  const test = async (id: string) => {
    setTesting(id);
    try {
      const r = await orgApi.testAIProvider(id);
      setTestResult(prev => ({ ...prev, [id]: r }));
    } catch (e: any) {
      setTestResult(prev => ({ ...prev, [id]: { ok: false, ms: 0, error: e.message } }));
    } finally {
      setTesting(null);
    }
  };

  const toggleProvider = (id: string) => {
    if (!cfg) return;
    const disabled = cfg.disabled.includes(id)
      ? cfg.disabled.filter(d => d !== id)
      : [...cfg.disabled, id];
    setCfg({ ...cfg, disabled });
  };

  if (loading) return <div className="text-gray-400 text-sm py-6">Chargement…</div>;
  if (!cfg || !status) return <div className="text-red-500 text-sm py-6">{notice || 'Erreur de chargement'}</div>;

  const available = status.providers.filter(p => p.configured);

  return (
    <div className="space-y-4">
      {/* Avertissement quotas epuises */}
      {status.allQuotasExhausted && (
        <div className="card p-4 bg-red-50 border border-red-200 flex items-start gap-2">
          <AlertTriangle size={16} className="text-red-600 mt-0.5 shrink-0" />
          <div className="text-sm text-red-700">
            <strong>Tous les quotas gratuits sont épuisés.</strong> Les réponses IA sont indisponibles jusqu'au
            lendemain (minuit UTC). Aucun fournisseur payant ne sera utilisé.
          </div>
        </div>
      )}

      {/* Mode + actions */}
      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h3 className="font-semibold text-sm text-gray-700">Sélection</h3>
            <p className="text-xs text-gray-500">Auto = selon le type de question. Manuel = defaut puis secondaire uniquement.</p>
          </div>
          <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
            {(['auto', 'manual'] as const).map(m => (
              <button
                key={m}
                onClick={() => setCfg({ ...cfg, mode: m })}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
                  cfg.mode === m ? 'bg-white text-purple-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {m === 'auto' ? 'Automatique' : 'Manuel'}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-xs text-gray-600">
            Modèle par défaut
            <select
              value={cfg.defaultId}
              onChange={e => setCfg({ ...cfg, defaultId: e.target.value })}
              className="mt-1 w-full border rounded-lg px-2 py-1.5 text-sm"
            >
              {available.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <label className="text-xs text-gray-600">
            Modèle secondaire (repli)
            <select
              value={cfg.secondaryId}
              onChange={e => setCfg({ ...cfg, secondaryId: e.target.value })}
              className="mt-1 w-full border rounded-lg px-2 py-1.5 text-sm"
            >
              {available.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
        </div>

        {/* Affectation par tache (mode auto) */}
        {cfg.mode === 'auto' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t">
            {Object.keys(TASK_LABEL).map(task => (
              <label key={task} className="text-xs text-gray-600">
                {TASK_LABEL[task]}
                <select
                  value={cfg.taskModels[task] || ''}
                  onChange={e => setCfg({
                    ...cfg,
                    taskModels: { ...cfg.taskModels, [task]: e.target.value || undefined as any },
                  })}
                  className="mt-1 w-full border rounded-lg px-2 py-1.5 text-sm"
                >
                  <option value="">Automatique (défaut)</option>
                  {available.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select>
              </label>
            ))}
          </div>
        )}

        {/* Confidentialite */}
        <div className="flex flex-wrap gap-4 pt-2 border-t">
          <label className="flex items-center gap-2 text-xs text-gray-600 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.anonymize}
              onChange={e => setCfg({ ...cfg, anonymize: e.target.checked })}
            />
            Anonymiser les données (emails, téléphones) avant envoi aux API externes
          </label>
          <label className="flex items-center gap-2 text-xs text-gray-600 cursor-pointer">
            <input
              type="checkbox"
              checked={!cfg.externalAllowed}
              onChange={e => setCfg({ ...cfg, externalAllowed: !e.target.checked })}
            />
            Désactiver les appels externes (auto-hébergé uniquement)
          </label>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={save}
            disabled={saving}
            className="flex items-center gap-1.5 bg-purple-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-purple-700 disabled:opacity-50"
          >
            <Save size={14} /> {saving ? 'Sauvegarde…' : 'Sauvegarder'}
          </button>
          <button
            onClick={load}
            className="flex items-center gap-1.5 border px-3 py-2 rounded-lg text-sm text-gray-600 hover:bg-gray-50"
          >
            <RefreshCw size={14} /> Actualiser
          </button>
          {notice && <span className="text-xs text-green-700">{notice}</span>}
        </div>
      </div>

      {/* Liste des fournisseurs */}
      <div className="card p-4">
        <h3 className="font-semibold text-sm text-gray-700 mb-3 flex items-center gap-1.5">
          <Bot size={15} /> Fournisseurs ({status.providers.length})
        </h3>
        <div className="space-y-2">
          {status.providers.map(p => {
            const st = statusOf(p);
            const tr = testResult[p.id];
            const isDefault = p.id === cfg.defaultId;
            const isSecondary = p.id === cfg.secondaryId;
            return (
              <div key={p.id} className="flex items-center gap-3 flex-wrap border rounded-lg px-3 py-2.5 bg-gray-50/50">
                <div className="flex-1 min-w-[180px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium text-gray-800">{p.label}</span>
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${KIND_BADGE[p.kind]}`}>
                      {KIND_LABEL[p.kind]}
                    </span>
                    {isDefault && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-700">Défaut</span>}
                    {isSecondary && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700">Secondaire</span>}
                  </div>
                  <div className="text-[11px] text-gray-500 mt-0.5">{p.cost}</div>
                </div>

                <span className={`flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-full ${st.cls}`}>
                  {st.icon} {st.label}
                </span>

                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => test(p.id)}
                    disabled={testing === p.id || !p.configured}
                    title="Tester le modèle"
                    className="flex items-center gap-1 text-xs border px-2 py-1.5 rounded-md text-gray-600 hover:bg-white disabled:opacity-40"
                  >
                    <Play size={12} /> {testing === p.id ? '…' : 'Tester'}
                  </button>
                  <button
                    onClick={() => toggleProvider(p.id)}
                    disabled={!p.configured}
                    title={cfg.disabled.includes(p.id) ? 'Activer' : 'Désactiver'}
                    className={`flex items-center gap-1 text-xs px-2 py-1.5 rounded-md font-medium disabled:opacity-40 ${
                      cfg.disabled.includes(p.id)
                        ? 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                        : 'bg-green-100 text-green-700 hover:bg-green-200'
                    }`}
                  >
                    <Power size={12} /> {cfg.disabled.includes(p.id) ? 'Activer' : 'Désactiver'}
                  </button>
                </div>

                {tr && (
                  <div className={`w-full text-[11px] ${tr.ok ? 'text-green-700' : 'text-red-600'}`}>
                    {tr.ok
                      ? `✓ OK — ${tr.ms} ms — modèle ${tr.model}`
                      : `✗ Échec — ${tr.error}`}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Historique technique */}
      <div className="card p-4">
        <h3 className="font-semibold text-sm text-gray-700 mb-2">Historique technique (50 derniers appels)</h3>
        {status.log.length === 0 ? (
          <p className="text-xs text-gray-400">Aucun appel enregistré pour l'instant.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="py-1 pr-3">Date</th>
                  <th className="py-1 pr-3">Fournisseur</th>
                  <th className="py-1 pr-3">Modèle</th>
                  <th className="py-1 pr-3">Tâche</th>
                  <th className="py-1 pr-3">Durée</th>
                  <th className="py-1 pr-3">Statut</th>
                </tr>
              </thead>
              <tbody>
                {status.log.slice(0, 20).map((l: LogEntry, i: number) => (
                  <tr key={i} className="border-b border-gray-100">
                    <td className="py-1 pr-3 text-gray-500 whitespace-nowrap">{new Date(l.ts).toLocaleString('fr-FR')}</td>
                    <td className="py-1 pr-3">{l.provider}</td>
                    <td className="py-1 pr-3 text-gray-600">{l.model}</td>
                    <td className="py-1 pr-3">{l.task}</td>
                    <td className="py-1 pr-3">{l.ms} ms</td>
                    <td className="py-1 pr-3">
                      {l.ok
                        ? <span className="text-green-700">✓</span>
                        : <span className="text-red-600" title={l.error}>✗ {l.error?.slice(0, 60)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[10px] text-gray-400 mt-2">
          Journal métadonnées uniquement : aucun contenu de conversation, mot de passe ou document n'est enregistré.
        </p>
      </div>
    </div>
  );
}
