# TaskArchive — Mission Radar

**Mission Radar** transforme TaskArchive en assistant local de sélection des missions : il récupère les pages MHT du portail à intervalles définis, extrait les informations visibles et classe les missions selon leur distance estimée et leur rentabilité avant acceptation.

L'outil n'accepte ni ne demande aucune mission à votre place. Il ne contourne pas l'authentification.

## Fonctions

- Connexion manuelle au portail dans Chromium et conservation locale de la session.
- Collecte automatique par défaut à **08:00, 09:00, 10:00**, puis **14:00, 16:00 et 18:00** (heure locale de l'appareil).
- Archivage MHT des pages de détails de chaque mission ; un passage suivant actualise les archives.
- Extraction de la date/heure, durée, montant affiché et code postal de la mission.
- Classement avec estimation du trajet aller-retour, coût kilométrique, revenu net estimé et taux horaire effectif.
- Rapport JSON horodaté conservé localement dans `reports/`, avec un aperçu des meilleures missions dans le terminal.
- Réglages modifiables dans `task-archive.config.json`.

## Installation

Node.js 20+ et npm sont requis.

```bash
git clone https://github.com/Weblocalis/task-archive.git
cd task-archive
npm install
npx playwright install chromium
```

## Première configuration et lancement planifié

```bash
npm run schedule
```

Au premier lancement :
1. Indiquez l'URL de la liste des missions du portail.
2. Saisissez votre code postal de départ.
3. Une fenêtre Chromium s'ouvre : connectez-vous manuellement, puis affichez la liste des missions.
4. Appuyez sur Entrée dans le terminal.

La configuration et le profil d'authentification sont conservés localement. Le collecteur fait une première capture immédiatement, puis attend les horaires prévus.

**Le processus doit rester lancé et l'appareil doit être allumé, connecté à Internet et non en veille** aux horaires de collecte. Le lancement automatique après redémarrage de l'appareil n'est pas encore configuré.

## Modèle de rentabilité

Les valeurs initiales du fichier de configuration sont des hypothèses modifiables, pas des coûts réels garantis :

- coût de déplacement : 0,35 €/km ;
- distance routière estimée : distance géographique × 1,3 ;
- vitesse moyenne de trajet : 60 km/h ;
- seuil de taux horaire : 20 €/h ;
- distance maximale : 100 km (distance à vol d'oiseau).

Le calcul retranche un coût estimé de l'aller-retour et inclut le temps de trajet dans le taux horaire effectif. La géolocalisation de départ et celle des missions sont approximées à partir des codes postaux via la Base Adresse Nationale. Cela ne remplace pas un calcul d'itinéraire routier ni une estimation exacte du coût réel. Les missions dont les informations sont manquantes sont marquées « Données insuffisantes ».

## Confidentialité

- Les archives MHT peuvent contenir des adresses et données personnelles : elles ne doivent pas être publiées.
- Les archives, rapports et configuration locale sont ignorés par Git.
- Le profil Chromium contient cookies et données de session : ne le partagez pas.
- Utilisez uniquement un compte et des pages auxquels vous êtes autorisé à accéder et respectez les conditions du portail.

## Mode d'archivage manuel historique

```bash
npm start
```

Cette commande conserve l'ancien flux interactif de capture manuelle.

## Limites

L'extraction dépend des éléments HTML visibles sur le portail et de sa structure actuelle. Une modification du portail peut nécessiter une adaptation du parseur. Le classement est une aide à la décision, non une garantie de rentabilité.

## Licence

MIT. Voir [LICENSE](LICENSE).
