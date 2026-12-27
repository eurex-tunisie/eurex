# Rapport mission MULTI-AI — 27/12/2026 (budget 0 DT)

Statut : **implémenté, testé, NON déployé** (validation explicite requise avant tout deploy).

---

## 1. Audit (etat avant mission)

| Constat | Detail |
|---|---|
| Moteur | `src/ai.ts` : chaine fixe de 4 fournisseurs (Cloudflare → workers secours → Gemini → OpenRouter), aucune interface d'adaptateur |
| Fournisseurs | Groq absent, Ollama absent, Hugging Face / Mistral exclus (pas gratuits) |
| Routage | Aucun : meme modele pour compta, fiscalite, audit |
| UI | Aucun selection de modele dans Parametres (onglets : templates/comptables/corbeille/heures) |
| Journal | Aucun enregistrement du fournisseur/modelle utilise |
| Rate-limit | Absent sur `/api/ai/chat` |
| Secrets | Cotes serveur uniquement (bonne pratique conservee) |

## 2. Architecture livree

```
web (Euri + Parametres > IA)
   │  /api/mascot/chat, /api/ai/chat, /api/ai/status|config|test
   ▼
index.ts ──► aiGateway.ts (nouveau) ──► registre PROVIDERS (adaptateurs)
                 │  config KV ai/config     ├ cloudflare      (self-hosted, gratuit)
                 │  quota KV ai/quota:*     ├ fallback-workers (self-hosted, gratuit)
                 │  journal KV ai/log       ├ gemini          (externe, free tier)
                 │  rate-limit KV ai:rl:    ├ openrouter :free (externe, free tier)
                 ▼                          ├ groq            (externe, free tier)
              src/ai.ts (intact)            └ ollama          (local, URL configurable)
              (autres 10 endpoints)
```

- **Selection** : mode `auto` (type de question detecte : compta/fiscal/audit/general → modele prefere) ou `manuel` (defaut + secondaire seulement).
- **Fallback informe** : UNIQUEMENT sur erreur technique (timeout, reseau, quota 429/4006, 5xx, auth). Une reponse "incorrecte" ne bascule jamais (etape humaine requise).
- **Boucle interdite** : 1 essai maximum par fournisseur par requete.
- **Quota epuise** : blocage KV jusqu'a minuit UTC (TTL), puis reactivation auto.
- **Kill-switch** : `externalAllowed=false` → seuls local/auto-hebergés tournent.
- **Anonymisation optionnelle** : emails, telephones tunisiens (+216), CNSS masques AVANT envoi aux API externes ; montants et dates preserves (necessaires au calcul).
- **Journal** : fournisseur, modele, tache, duree, statut — **jamais** le contenu des conversations, mots de passe ou documents (50 dernieres entrees).
- **Prompt conserve** : `EXPERTISE_SYSTEM`, `FISCAL_NOTES`, `VERIF_*`, `MASCOT_SYSTEM` inchanges ; les prompts partent toujours du serveur.

## 3. Fichiers

| Fichier | Action |
|---|---|
| `api/src/aiGateway.ts` | **nouveau** — adaptateurs, config KV, quota, journal, rate-limit, anonymisation, routage |
| `api/src/ai.ts` | exports ajoutes (constantes + fonctions reutilisees), logique inchangee |
| `api/src/index.ts` | `/api/ai/chat` + mascotte bascules sur le gateway ; nouveaux `/api/ai/status`, `/api/ai/config`, `/api/ai/test` (role expert/manager) |
| `api/test/ai-gateway.test.ts` | **nouveau** — 10 fallback + 10 securite/confidentialite + generation du rapport |
| `web/src/pages/org/OrgSettingsAI.tsx` | **nouveau** — onglet Parametres > Intelligence artificielle > Multi-AI |
| `web/src/pages/org/OrgSettings.tsx` | onglet `ia` ajoute |
| `web/src/lib/orgApi.ts` | `getAIStatus`, `saveAIConfig`, `testAIProvider` |
| `web/src/lib/api.ts` | contrat `mascotChat` etendu (additif : `source`, `model`, `switched`) |
| `web/src/components/MascotChat.tsx` | badge "modele utilise" sous chaque reponse Euri |

## 4. Fournisseurs connectes (registre — 100% gratuit)

| Id | Type | Cout | Config |
|---|---|---|---|
| cloudflare | auto-heberge | 10 000 neurons/jour | toujours (binding `AI`) |
| fallback-workers | auto-heberge | 2e compte Cloudflare | `AI_FALLBACK_URLS` (deja en place) |
| gemini | API externe | ~300 req/jour | `GEMINI_API_KEY` (deja en place) |
| openrouter | API externe | modeles `:free` ~50 req/jour | `OPENROUTER_API_KEY` (deja en place) |
| groq | API externe | free tier quota journalier | **`GROQ_API_KEY` a creer** |
| ollama | local | machine du cabinet | **`OLLAMA_URL` a creer** (desactive par defaut) |

Exclus de dessein : Hugging Face Inference Providers et Mistral (pay-as-you-go) — aucun fournisseur payant n'existe dans le registre (test S09).

## 5. Resultats des tests

| Suite | Resultat |
|---|---|
| `ai-suite.test.ts` (20 compta + 20 fiscal + 15 audit + 15 anomalies + 11 securite) | **81/81** |
| `ai-gateway.test.ts` (10 fallback + 10 securite/confidentialite) | **21/21** |
| Suite API complete (`npm test` dans `api/`) | **423/423** |
| `ai-chain.test.ts` (ordre de la chaine) | **7/7** (contrat conserve) |
| Suite web (`npm test` dans `web/`) | **784/784** |
| `tsc --noEmit` (api + web, fichiers modifies) | **0 erreur** |
| E2E live 22 questions (`e2e-ai-suite.ts`) | **a relancer apres deploy** (baseline AVANT = 17/22) |

Rapports : `ai-suite-report.md`, `ai-gateway-report.md`, `ai-suite-e2e-report.md`.

## 6. Limites des quotas gratuits

- Cloudflare : 10 000 neurons/jour partages entre tous les endpoints IA.
- Gemini : ~300 requetes/jour. OpenRouter `:free` : ~50/jour. Groq free : quota journalier (verifier sur console.groq.com).
- Tous les quotas epuises → banniere "Tous les quotas gratuits sont epuises" dans l'UI ; aucun basculement payant possible (structurel).
- Le blocage quota est par fournisseur et reinitialise a minuit UTC.

## 7. Procedure de configuration des secrets

```bash
cd api
npx wrangler secret put GROQ_API_KEY     # cle sur console.groq.com/keys (free tier)
npx wrangler secret put OLLAMA_URL       # ex: https://ollama.cabinet.tn (optionnel)
# variables d'environnement optionnelles (wrangler.jsonc / dashboard) :
#   GROQ_MODEL (defaut llama-3.3-70b-versatile), OLLAMA_MODEL (defaut llama3.2)
```
Sans ces secrets, les adaptateurs Groq/Ollama restent "Non configure" — rien ne casse.

## 8. ProcEDURE de rollback

1. **Sans deploy** : rien n'est en production — la branche locale contient tout.
2. **Apres deploy, retour arriere simple** :
   ```bash
   cd api && npx wrangler versions rollback   # ou redeploy du commit precedent (eb5f15ed)
   cd web && git revert <commit-multi-ai> && git push   # le front suit le workflow de deploy
   ```
3. **Reconfiguration sans code** : Parametres > IA > mode Manuel + fournisseur par defaut, ou
   `POST /api/ai/config` avec `{"externalAllowed": false}` pour couper tout appel externe.
4. Les cles `GROQ_API_KEY`/`OLLAMA_URL` peuvent etre retirees : `npx wrangler secret delete <NAME>`.

## 9. Limites honnetes

- La detection de tache est lexicale : elle ne choisit qu'un modele parmi des modeles tous gratuits, sans incidence metier.
- L'anonymisation masque PII + montants conserves : elle ne chiffre pas, elle retire seulement email/tel/CNSS.
- Le journal est en KV (50 entrees) : les ecritures KV sont quota-limitees, d'ou un volume volontairement bas.
- Aucun modele n'a ete declare "expert" : les resultats qualitatifs viennent des suites de tests et de l'e2e live (a relancer apres deploy).
