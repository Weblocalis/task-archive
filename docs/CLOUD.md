# Déploiement cloud — Mission Radar

## Ce qui est livré dans ce scaffold

- Worker Cloudflare: tableau web responsive, API protégée par session Google personnelle (Firebase Auth) et ingestion OIDC GitHub Actions.
- D1: stockage des missions et historique de collecte.
- Cron toutes les 15 minutes avec garde horaire **Europe/Paris** pour les créneaux 08:00, 09:00, 10:00, 14:00, 16:00 et 18:00.
- La collecte déclenchée par cron passe par un service collecteur externe configuré via `COLLECTOR_URL`; aucun automatisme n'accepte les missions.

## Préparation

1. Créer une base D1 Cloudflare nommée `mission-radar`, puis remplacer `database_id` dans `wrangler.jsonc`.
2. Appliquer le schéma: `npx wrangler d1 migrations apply mission-radar --remote`.
3. Définir les variables dans `wrangler.jsonc`: `ALLOWED_USER_EMAIL` (compte Google autorisé) et `GITHUB_REPOSITORY` (dépôt GitHub OIDC autorisé).
4. (Optionnel) Pour déclencher la collecte GitHub Actions directement depuis l'application mobile (« Lancer une collecte maintenant »), ajouter le secret `GITHUB_PAT` dans Cloudflare Workers → Settings → Variables and Secrets (Fine-grained PAT GitHub limité au dépôt `Weblocalis/task-archive` avec la permission **Actions : Read and write**).
5. Dans Firebase Console → Authentication → Settings → Authorized domains, autoriser le domaine Workers (`task-archive.weblocalis.workers.dev`).
6. Déployer: `npx wrangler deploy`.

## Import des missions depuis un MHT

Le dashboard accepte les fichiers `.mht` / `.mhtml` enregistrés manuellement depuis le portail TaskRabbit. L'extraction HTML/MIME s'effectue dans le navigateur : identifiant TaskRabbit (`taskid`), titre, URL, date, durée, montant, code postal, région et texte brut de la fiche. Les missions extraites remplissent automatiquement le JSON d'aperçu ; l'utilisateur connecté avec son compte Google vérifie puis lance l'import sécurisé `/api/ingest`.

L'import MHT ne télécharge pas automatiquement les pages du portail : il analyse les fichiers MHT que l'utilisateur fournit. Le Worker cron ne collecte pas les données TaskRabbit sans collecteur externe configuré.

Pour calculer la distance et la rentabilité, configurez aussi la variable Worker `HOME_POSTCODE` (code postal de départ à 5 chiffres) dans Cloudflare > Worker > Settings > Variables and Secrets. Le calcul cloud déduit les cotisations URSSAF du chiffre d’affaires (taux configurable dans Paramètres, 21,2 % par défaut), puis les frais de déplacement. Les hypothèses de trajet restent indicatives : distance routière estimée × 1,3 et trajet aller uniquement depuis le code postal configuré. Aucun retour au domicile n’est supposé. Les frais kilométriques, carburant, péages et temps de conduite couvrent ce trajet aller. Pour les missions successives, l’onglet Itinéraire nomade calcule les trajets entre interventions; seul le déplacement réellement ajouté est imputé à une nouvelle mission. Le taux URSSAF réel dépend de la catégorie d’activité et des options fiscales.

Format d'import:

```json
{
  "trigger": "manual",
  "missions": [
    {
      "taskId": "identifiant-unique",
      "title": "Montage de meubles",
      "url": "https://...",
      "scheduledAt": "2026-12-20T10:00:00.000Z",
      "durationHours": 2,
      "amountEUR": 80,
      "postcode": "17000"
    }
  ]
}
```

Chaque mission doit avoir un `taskId`; les autres données nécessaires au calcul sont la durée, le montant et le code postal. Le Worker enrichit ces données avant stockage D1. L'import accepte au maximum 200 missions par requête.

## Collecte automatique

Le Worker possède un cron, mais aucun collecteur cloud TaskRabbit n'est configuré. La politique d'utilisation acceptable de TaskRabbit interdit explicitement les scripts/robots de collecte automatisée: https://support.taskrabbit.com/hc/fr-fr/articles/46260475390107-Politique-d-utilisation-acceptable-de-la-Plateforme-Taskrabbit . Nous ne mettons donc pas en place de scraping non autorisé. Le cron ne récupère pas les missions; l'import manuel est la voie retenue.

## Confidentialité

Ne publier ni archives MHT, ni cookies, ni adresses personnelles de missions dans le dépôt. La base D1 conserve uniquement les données JSON des missions envoyées par le collecteur.
