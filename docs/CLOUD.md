# Déploiement cloud — Mission Radar

## Ce qui est livré dans ce scaffold

- Worker Cloudflare: tableau web responsive, API de consultation, endpoint d'ingestion sécurisé par Bearer token.
- D1: stockage des missions et historique de collecte.
- Cron toutes les 15 minutes avec garde horaire **Europe/Paris** pour les créneaux 08:00, 09:00, 10:00, 14:00, 16:00 et 18:00.
- La collecte déclenchée par cron passe par un service collecteur externe configuré via `COLLECTOR_URL`; aucun automatisme n'accepte les missions.

## Préparation

1. Créer une base D1 Cloudflare nommée `mission-radar`, puis remplacer `database_id` dans `wrangler.jsonc`.
2. Appliquer le schéma: `npx wrangler d1 migrations apply mission-radar --remote`.
3. Définir les secrets: `npx wrangler secret put INGEST_TOKEN` et (si collecteur activé) `npx wrangler secret put COLLECTOR_URL`.
4. Déployer: `npx wrangler deploy`.

## Ingestion

Le Worker appelle `COLLECTOR_URL` par POST avec `Authorization: Bearer <INGEST_TOKEN>` et un JSON `{ "trigger": "scheduled 08:00", "scheduledAt": "..." }`. Le collecteur externe doit répondre avec un JSON `{ "trigger": "collecte", "missions": [...] }`; le Worker le valide puis l'enregistre dans D1. Les champs mission reconnus sont ceux du modèle d'extraction/scoring du dépôt. Le token n'est jamais embarqué dans l'interface. L'endpoint `/api/ingest` reste disponible pour l'ingestion directe sécurisée.

## Point bloquant à lever avant une collecte pleinement autonome

Le portail TaskRabbit est derrière authentification et anti-bot. Le scaffold Worker ne contient **pas** de cookie/session utilisateur. La connexion Cloudflare via le navigateur TinyFish a échoué au contrôle de vérification; il n'est donc pas possible de provisionner la base ni de déployer depuis cette session. Il faut configurer un collecteur disposant d'une session portail autorisée, sans contourner l'anti-bot. La tâche cron et le dashboard sont en place côté code mais ne seront actifs qu'après déploiement et configuration du collecteur.

## Confidentialité

Ne publier ni archives MHT, ni cookies, ni adresses personnelles de missions dans le dépôt. La base D1 conserve uniquement les données JSON des missions envoyées par le collecteur.
