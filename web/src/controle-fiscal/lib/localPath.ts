// "Partie locale" : les documents existent d'abord sur le reseau local du cabinet.
// Le champ demarre sur le lecteur reseau (Z:\) ; un chemin UNC est aussi accepte.
export const NETWORK_ROOT = 'Z:\\';

// Nettoie un chemin colle depuis l'Explorateur Windows :
// - retire les guillemets de « Copier en tant que chemin » ;
// - evite le doublon de prefixe (Z:\ + Z:\... => Z:\...) ;
// - prefixe Z:\ seulement pour un chemin relatif.
export function normalizeLocalPath(raw: string): string {
  let value = String(raw || '').trim();
  if (!value) return '';
  value = value.replace(/["'`]/g, '').trim();
  if (!value) return '';

  // UNC colle derriere le prefixe par defaut : Z:\ + \\serveur\partage => \\serveur\partage
  const uncInDrive = value.match(/^[A-Za-z]:\\{2,}(.+)$/);
  if (uncInDrive) value = '\\\\' + uncInDrive[1];

  // Si plusieurs chemins absolus sont presents, garder le dernier.
  const drives = [...value.matchAll(/[A-Za-z]:[\\/]/g)];
  if (drives.length > 1) {
    value = value.slice(drives[drives.length - 1].index ?? 0);
  } else if (drives.length === 1 && (drives[0].index ?? 0) > 0) {
    value = value.slice(drives[0].index ?? 0);
  }

  if (value.startsWith('\\\\')) return value;
  if (/^[A-Za-z]:[\\/]/.test(value)) return value;
  return NETWORK_ROOT + value.replace(/^\\+/, '');
}

// Agent local (tools/local-pdf-agent) : ecoute sur 127.0.0.1 uniquement.
// C'est lui qui peut ouvrir Z:\ — le navigateur, lui, est bloque par securite.
export const LOCAL_AGENT_URL = 'http://127.0.0.1:17890';

export interface OpenResult {
  ok: boolean;
  /** true = ouvert par l'agent, false = il fallut replier sur le copier-coller */
  openedByAgent: boolean;
  message: string;
}

// Ouvre le chemin dans l'Explorateur Windows via l'agent local.
// Si l'agent n'est pas lance (ou refuse le chemin), on le signale proprement
// pour que l'appelant puisse retomber sur la copie du chemin.
export async function openLocalPath(raw: string): Promise<OpenResult> {
  const value = normalizeLocalPath(raw);
  if (!value) return { ok: false, openedByAgent: false, message: 'Chemin vide.' };

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(`${LOCAL_AGENT_URL}/open?path=${encodeURIComponent(value)}`, {
      signal: ctrl.signal,
    });
    clearTimeout(timer);

    if (res.ok) {
      return { ok: true, openedByAgent: true, message: `Ouvert dans l'Explorateur ✅ ${value}` };
    }
    const detail = await res.text().catch(() => '');
    return {
      ok: false,
      openedByAgent: false,
      message: detail || `Agent local : refus (${res.status}).`,
    };
  } catch {
    // Agent non lance, bloque par le navigateur, ou timeout.
    return {
      ok: false,
      openedByAgent: false,
      message: 'Agent local indisponible.',
    };
  }
}
