# Collecte programmée via GitHub Actions

Le workflow `.github/workflows/mission-radar-collector.yml` exécute `npm run collect:once` avec Node.js 22 et Chromium (Playwright) dans un contexte **éphémère** (aucun cookie ni profil Chromium n'est enregistré dans le dépôt ou les artefacts).

## Configuration des secrets et variables GitHub

Dans le dépôt `Weblocalis/task-archive` : **Settings → Secrets and variables → Actions**.

### Secrets obligatoires (onglet Secrets)

| Nom | Description |
| --- | --- |
| `PORTAL_EMAIL` | Adresse e-mail utilisée pour la connexion au portail sans mot de passe. |

L'envoi des missions vers Cloudflare (`/api/ingest`) s'authentifie automatiquement via **GitHub Actions OIDC** (`permissions: id-token: write`), vérifié côté Worker pour le dépôt `Weblocalis/task-archive` sans aucun jeton manuel.

### Variables optionnelles (onglet Variables)

| Nom | Valeur par défaut | Description |
| --- | --- | --- |
| `INGEST_URL` | `https://task-archive.weblocalis.workers.dev/api/ingest` | Endpoint d'ingestion du Worker Cloudflare. |
| `PORTAL_URL` | `https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/board` | Page du tableau des missions. |
| `PORTAL_WELCOME_URL` | `https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/welcome` | Page d'accueil / connexion du portail. |
| `HOME_POSTCODE` | `17000` | Code postal de départ pour le rapport local JSON. |
| `COLLECTION_SLOTS` | `08:00,...,12:00` (15 min) + `13:00,...,18:00` (1 h) | 23 créneaux horaires Europe/Paris (à supprimer ou mettre à jour si déjà définie). |
| `SAVE_BOARD_MHT` | `true` | Capture le `.mht` de la page du tableau des missions. |
| `SAVE_TASK_MHT` | `true` | Capture aussi le `.mht` de chaque fiche mission. |

## Déclenchement et artefacts

- **Manuel depuis l'application** : onglet **Importer / Collectes → Lancer une collecte maintenant** (nécessite le secret `GITHUB_PAT` configuré côté Worker Cloudflare avec la permission **Actions : Read and write** sur `Weblocalis/task-archive`).
- **Manuel depuis GitHub** : onglet **Actions → Mission Radar Collector → Run workflow**.
- **Automatique** : planificateur unique dans GitHub Actions (cron Cloudflare désactivé dans `wrangler.jsonc` pour éviter tout doublon) :
  - `*/15 6-10 * * *` (UTC) + `0 11-17 * * *` (UTC), filtrés en heure `Europe/Paris` par tranche de 15 min :
  - **08:00 à 12:00 inclus** : toutes les 15 min (17 créneaux).
  - **13:00 à 18:00 inclus** : toutes les heures (6 créneaux).
  - **Après 18:00 jusqu'à 08:00** : aucune collecte.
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
