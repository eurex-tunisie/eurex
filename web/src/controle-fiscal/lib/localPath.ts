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
