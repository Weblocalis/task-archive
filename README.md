# TaskArchive

**TaskArchive** est un outil open source local qui permet d'archiver des pages web au format **MHTML** (`.mht` / `.mhtml`) à l'aide de Chromium et Playwright.

Le projet vise notamment les portails web authentifiés dont les pages de tasks doivent pouvoir être consultées hors ligne.

## Fonctionnalités

- Ouvre un navigateur Chromium visible.
- Permet de se connecter manuellement au portail dans le navigateur.
- Conserve le profil local du navigateur entre les lancements.
- Navigue vers les pages de tasks fournies par l'utilisateur.
- Enregistre une capture MHTML de la page courante.
- Garde les profils et les archives sur la machine locale, jamais dans le dépôt Git.

## Prérequis

- Node.js 20 ou plus récent
- npm

## Installation

```bash
git clone https://github.com/Weblocalis/task-archive.git
cd task-archive
npm install
npx playwright install chromium
```

## Utilisation

Lancez l'outil :

```bash
npm start
```

1. Collez l'URL de départ du portail (page de connexion ou plateforme).
2. Une fenêtre Chromium s'ouvre. Connectez-vous manuellement si nécessaire.
3. Revenez au terminal et confirmez que la page est prête.
4. Collez l'URL d'une page de task à archiver.
5. Le fichier MHTML est enregistré dans le dossier local `archives/`.
6. Répétez pour les autres tasks. Une entrée vide à l'invite URL termine la session.

Le profil de session est conservé dans `.task-archive-profile/`. Pour effacer la session locale, fermez le navigateur puis supprimez ce dossier.

## Confidentialité et sécurité

- Les archives peuvent contenir des informations personnelles, adresses, détails de missions et données de compte. Elles sont ignorées par Git.
- Le profil Chromium contient des données de session et cookies : ne le partagez pas.
- Ne publiez pas d'archives de portails privés dans un dépôt public.
- TaskArchive ne contourne pas l'authentification ni les contrôles d'accès. Utilisez-le uniquement avec un compte et des pages auxquels vous êtes autorisé à accéder.
- Respectez les conditions d'utilisation du portail et les règles applicables aux données personnelles.

## Limites

MHTML conserve généralement le contenu HTML et les ressources capturées, mais certains contenus dynamiques, actions interactives ou ressources protégées peuvent ne pas être disponibles hors ligne. Le résultat dépend de la page et du navigateur.

## Licence

MIT. Voir [LICENSE](LICENSE).
