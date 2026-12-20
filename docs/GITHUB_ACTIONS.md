# Collecte programmée via GitHub Actions

Le workflow `.github/workflows/mission-radar-collector.yml` exécute `npm run collect:once` avec Node.js 22 et Chromium (Playwright) dans un contexte **éphémère** (aucun cookie ni profil Chromium n'est enregistré dans le dépôt ou les artefacts).

## Configuration des secrets et variables GitHub

Dans le dépôt `Weblocalis/task-archive` : **Settings → Secrets and variables → Actions**.

### Secrets obligatoires (onglet Secrets)

| Nom | Description |
| --- | --- |
| `PORTAL_EMAIL` | Adresse e-mail utilisée pour la connexion au portail sans mot de passe. |
| `INGEST_TOKEN` | Jeton Bearer identique au secret `INGEST_TOKEN` du Worker Cloudflare. |

### Variables optionnelles (onglet Variables)

| Nom | Valeur par défaut | Description |
| --- | --- | --- |
| `INGEST_URL` | `https://task-archive.compte-1.workers.dev/api/ingest` | Endpoint d'ingestion du Worker Cloudflare. |
| `PORTAL_URL` | `https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board` | Page du tableau des missions. |
| `PORTAL_WELCOME_URL` | `https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome` | Page d'accueil / connexion du portail. |
| `HOME_POSTCODE` | `45000` | Code postal de départ pour le rapport local JSON. |
| `COLLECTION_SLOTS` | `08:00,09:00,10:00,14:00,16:00,18:00` | Créneaux horaires Europe/Paris. |
| `SAVE_BOARD_MHT` | `true` | Capture le `.mht` de la page du tableau des missions. |
| `SAVE_TASK_MHT` | `true` | Capture aussi le `.mht` de chaque fiche mission. |

## Déclenchement et artefacts

- **Manuel** : onglet **Actions → Mission Radar Collector → Run workflow**.
- **Automatique** : le cron UTC couvre les heures `08:00, 09:00, 10:00, 14:00, 16:00, 18:00` en heure `Europe/Paris` (été comme hiver grâce au filtre de créneau).
- **Artefacts** : `archives/*.mht` et `reports/*.json` sont conservés **7 jours**, même en cas d'échec pour faciliter le diagnostic.

## Lecture des logs

- `[Portail]` : accès HTTP à la page du portail.
- `[Auth]` : connexion non requise, réussie (e-mail seul) ou échouée.
- `[Collecte]` : capture `.mht` et nombre de missions extraites.
- `[Ingestion]` : transmission vers le Worker Cloudflare et nombre accepté.

## Garanties de sécurité

- Aucune action de candidature, acceptation ou soumission n'est effectuée sur les fiches mission.
- Le remplissage e-mail est bloqué sur toute page contenant `task_page`, `taskid=` ou un champ `password`.
- En mode `--once`, tout échec de portail, d'authentification, de collecte ou d'ingestion termine le job en erreur (code de sortie non nul).
