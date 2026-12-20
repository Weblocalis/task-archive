# TaskArchive — Mission Radar

Mission Radar aide à **choisir les missions TaskRabbit rentables et proches avant acceptation**. Les missions restent à accepter manuellement : aucun mécanisme d'acceptation automatique n'est présent.

## Fonctionnalités actuelles

- Collecte et extraction à partir des pages de missions accessibles avec une session autorisée.
- Estimation du trajet, des frais, du revenu net et du taux horaire effectif.
- Archivage MHT et rapport JSON en mode local (outil historique).
- **Scaffold Cloudflare**: dashboard web responsive, API d'ingestion protégée, base D1 et cron avec horaires Europe/Paris. Voir [docs/CLOUD.md](docs/CLOUD.md).

## Mode local historique

Node.js 20+ requis. `npm install`, puis `npm run schedule`. Ce mode requiert Chromium, une session manuelle et un appareil actif. Il ne satisfait pas le besoin cloud seul.

## Cloud

Voir [docs/CLOUD.md](docs/CLOUD.md). Le déploiement et le collecteur connecté au portail nécessitent la configuration de la base D1, des secrets et une session TaskRabbit autorisée. Le scaffold cloud n'est pas encore déployé.

## Modèle de rentabilité

Les valeurs du calcul existant sont des hypothèses: 0,35 €/km, distance routière estimée à distance à vol d'oiseau × 1,3, vitesse moyenne 60 km/h, seuil 20 €/h, rayon 100 km. Les résultats restent des approximations.

## Confidentialité

Les archives MHT, cookies et adresses peuvent contenir des données personnelles: ne les publiez pas. La collecte doit respecter les autorisations du portail et ses conditions d'utilisation.
