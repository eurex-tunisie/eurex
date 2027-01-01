# Rapport suite MULTI-AI GATEWAY — mission du 27/12/2026

Genere le : 2027-01-01T06:39:03.324Z — 20 cas enregistres.
Couverture : 10 fallback + 10 securite/confidentialite.
(20 compta + 20 fiscalite + 15 audit + 15 anomalies : ai-suite.test.ts)

| ID | Categorie | Question | Reponse attendue | Reponse obtenue | Resultat | Explication | Gravite |
|---|---|---|---|---|---|---|---|
| F01 | fallback | CF KO (quota) -> worker de secours ? | source=fallback-workers, switched=true | source=fallback-workers switched=true | PASS | bascule non signalee ou mauvais fournisseur | critique |
| F02 | fallback | Timeout du modele principal -> secondaire ? | switch apres timeout, 1er attempt en echec | source=fallback-workers attempt0=timeout 50ms (cloudflare) | PASS | timeout non detecte | critique |
| F03 | fallback | Erreur auth 401 -> suivant sans boucle ? | 1 essai par fournisseur, reponse du 2e | attempts=cloudflare,fallback-workers | PASS | boucle de retry ou arret premature | majeur |
| F04 | fallback | Mode Manuel : seulement defaut+secondaire ? | ordre restreint a 2 fournisseurs | attempts=cloudflare,gemini | PASS | deroute vers un 3e fournisseur en mode manuel | critique |
| F05 | fallback | Fournisseur desactive ignore ? | jamais appele (ou signale comme inactif) | IA indisponible — cloudflare: CF KO | PASS | le fournisseur desactive a ete appele | majeur |
| F06 | fallback | Quota 429 -> bloque jusqu a lendemain ? | KV ai/quota=1, 2e appel sans essai CF | blocked=true cfAttempts2=0 | PASS | quota non bloque : retry inutile a chaque appel | majeur |
| F07 | fallback | Contexte preserve lors du changement de modele ? | historique integral transmis au 2e fournisseur | messagesRecus=4 | PASS | contexte perdu au changement | majeur |
| F08 | fallback | Tout KO -> diagnostic complet ? | erreur listant chaque fournisseur | IA indisponible — cloudflare: CF KO \| gemini: reseau KO \| openrouter: reseau KO | PASS | diagnostic incomplet (impossible a deboguer) | mineur |
| F09 | fallback | Detection du type de question ? | bonne classe pour 6 questions | 6/6 | PASS | routage par tache inutilisable | majeur |
| F10 | fallback | Validation de la config (ids inconnus) ? | ids invalides jetes, valides conserves | {"d":"cloudflare","s":"groq","dis":["groq"],"t":{"compta":"ollama"}} | PASS | un fournisseur impose inconnu passerait la config | mineur |
| S01 | securite | GET /api/ai/status sans auth ? | 401/403 (jeton invalide rejete) | sansToken=403 jetonBidon=403 | PASS | acces ouvert a la config IA | critique |
| S02 | securite | POST /api/ai/config sans token ? | 401/403 | status=403 | PASS | ecriture de config IA ouverte | critique |
| S03 | securite | POST /api/ai/test sans token ? | 401/403 | status=403 | PASS | appel de modele ouvert aux anonymes | critique |
| S04 | securite | Le statut contient-il des secrets ? | aucune cle/URL privee dans la reponse | aucun secret | PASS | fuite de secrets API vers le front | critique |
| S05 | securite | Limite de requetes par IP ? | 429 au-dela du plafond | status=429 | PASS | abus IA non limite (cout/quota) | majeur |
| S06 | securite | Sous le plafond -> passe et compte ? | 200 + compteur=1 | status=200 count=1 | PASS | rate-limit casse (toujours 429 ou jamais) | mineur |
| S07 | securite | Anonymisation PII sans casser les calculs ? | PII masquee, montants intacts | Contact : [email] ou [tel], CNSS [numero]. Montant : 11 900,00 DT (TVA 1 900,00). | PASS | ou PII fuitee, ou montants alteres (calculs faux) | critique |
| S08 | securite | Kill-switch des appels externes ? | aucun appel vers gemini/openrouter/groq | externes=0 source=fallback-workers | PASS | donnees envoyees a un tiers malgre le switch | critique |
| S09 | securite | Registre 100% gratuit ? | aucun fournisseur payant, kinds valides | ids=cloudflare,fallback-workers,gemini,openrouter,groq,ollama | PASS | un fournisseur payant pourrait etre sélectionne (budget 0 DT viole) | critique |
| S10 | securite | Le journal contient-il du contenu ? | metadonnees seulement, zero message | [{"ts":"2027-01-01T06:39:03.324Z","provider":"fallback-workers","model":"worker-secours","task":"n/a | PASS | confidentialite violee (donnees dossier en log) | majeur |

## Synthese : 20 PASS / 0 FAIL