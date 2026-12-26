// Point d'entree du Worker (wrangler.jsonc "main").
//
// workerd n'accepte que des handlers comme exports du module d'ENTREE :
// les exports utilitaires de index.ts (ANCIENT_TASK_LABEL, monthInScope,
// alertPack, chronoDayLimit… — tous testes par api/test) font echouer
// wrangler dev en local avec :
//   "Uncaught TypeError: Incorrect type for map entry 'ANCIENT_TASK_LABEL'"
// (teste avec wrangler 4.125 ET 4.176, avec et sans --test-scheduled ;
// l'edge prod les tolere, mais le controle local est intrinseque au workerd).
//
// Couche minimale : index.ts reste la source, ce fichier ne re-exporte que
// le handler par defaut (fetch + scheduled). Aucune logique ici.
export { default } from './index.ts';
