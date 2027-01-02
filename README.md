# SNCK & Keyrville Space — V 1.1 (30/12/2026)

Portail central (présentation, annonces, liens, compte, paramètres, contact) + Sirius + Connect, avec comptes, annonces et synchronisation gérés par une API Netlify.

## Structure
```
index.html                 Portail (6 rubriques + vue Sirius)
apps/sirius.html           Sirius (connexion centralisée, version d'origine du dépôt)
apps/connect.html          Connect (version d'origine du dépôt)
netlify.toml  package.json Configuration Netlify / dépendances (@netlify/blobs)
netlify/functions/
  _lib/core.mjs            Noyau : stockage, session signée, comptes, droits, anti-force-brute
  auth.mjs                 /api/auth      connexion, session, déconnexion
  signup.mjs               /api/signup    création de compte (code d'autorisation vérifié côté serveur)
  accounts.mjs             /api/accounts  gestion des comptes et mots de passe
  sync.mjs                 /api/sync      code de synchronisation (vérifier / afficher / renouveler)
  content.mjs              /api/content   description + annonces
  db.mjs                   /api/db        base centrale Sirius (session ou code)
  sillons.mjs              /api/sillons   relais lecture seule pour Connect
  apps.mjs                 /api/apps      télécharger / remplacer / restaurer le HTML de Sirius et Connect (Admin)
  app.mjs                  /app/sirius, /app/connect : sert le HTML en ligne (remplacé ou d'origine)
```

## Déploiement sur le nouveau compte Netlify
1. Créer un dépôt GitHub et y envoyer tout le contenu de ce dossier (à la racine).
2. Netlify > Add new site > Import from Git > choisir le dépôt. Aucune commande de build, répertoire de publication : `.`
3. Renseigner les réglages serveur dans `netlify/functions/_lib/config.mjs` (`AUTH_SECRET`, `SIGNUP_CODE` et les mots de passe/clés utilisés par les applications).
4. Deploys > Trigger deploy pour publier la configuration.
5. Vérifier : `https://VOTRE-SITE.netlify.app/api/auth` doit répondre `{"error":"Non connecté."}` (401).

## Première utilisation
1. Espace compte > « Créer un compte » > saisir le code d'autorisation > créer le **premier compte** : il devient administrateur principal.
2. Paramètres > C : « Créer / renouveler le code » pour générer le code de synchronisation.
3. Paramètres > A : créer les comptes ou laisser les personnes s'inscrire (elles n'ont aucun rôle tant qu'un admin ne les attribue pas).
4. Rôles : Admin (tout), Gestion (annonces, description, code de synchro), Horairiste, ADC, GPSK, RR (droits Sirius).

## Fonctionnement
- **Connexion unique** : le cookie de session (HttpOnly, Secure, signé) est reconnu par le portail, Sirius et Connect. Sirius n'a plus de connexion propre.
- **Synchronisation** : un utilisateur connecté utilise automatiquement la base centrale. Un visiteur saisit le code (Paramètres B). Le code est généré et vérifié par le serveur ; le renouveler invalide l'ancien.
- **Sirius / Connect** : le prix Connect est défini sur chaque sillon (5 KR par défaut). La fiche de matériel précise les locomotives et voitures/wagons ; ces nombres et les horaires prévus/réels sont repris dans Connect. TGV, TER et trains spéciaux sont réservables ; FRET, INFRA et TTX restent consultables sans réservation.
- **Régulation Sirius** : les durées d'arrêt n'ont pas de plafond de 240 minutes. Le formulaire de création permet d'afficher, à la demande, un aperçu des horaires, voies et arrêts avant l'enregistrement. Une amplitude optionnelle accepte plusieurs plages calendaires distinctes et crée dès sa validation un sillon indépendant par date, avec les mêmes numéro, gares, horaires, arrêts et matériel. Suppression, retards/avances, arrêts supprimés ou matériel sont gérés sur chaque occurrence seulement ; début et fin de service sont aussi indépendants. Le matériel d'un sillon peut être remplacé même pendant la conduite du service, sous réserve des conflits horaires. Les jours de passage sont affichés dans Sirius et Connect si un trajet déborde sur une autre date. Un matériel peut être partagé entre sillons hors d'une même amplitude si leurs horaires ne se chevauchent pas.
- **Dépôts Sirius** : l'administrateur crée des dépôts avec capacité, lignes desservies (sélection indépendante) et état ouvert/fermé. Le parc permet de choisir le dépôt d'attache et affiche les places restantes ; un dépôt fermé ou complet n'accepte pas de nouveau matériel. Un matériel rattaché à un dépôt ne peut être engagé que sur les lignes autorisées par celui-ci. La « Liste des dépôts » regroupe capacité, lignes et matériels rattachés.
- **Gestion des arrêts** : les arrêts exceptionnels, supprimés et leurs durées sont regroupés sous « Gestion des arrêts » et « Régularité ». Les modifications de retard et de durée recalculent les horaires publiés à Connect ; les boutons de début et fin de service restent dans la cabine.
- **Remplacement du HTML** (Paramètres F, Admin) : le fichier est validé, l'ancienne version sauvegardée (10 conservées), le nouveau fichier est servi par `/app/<nom>`, puis le serveur vérifie qu'il est bien en ligne (sinon retour automatique à l'ancienne version). Aucune donnée ni compte n'est modifié ; l'autre application n'est pas touchée.
- Un HTML importé dans Sirius doit conserver l'intégration au portail (connexion centrale) : partir du fichier téléchargé.

## Sécurité
- Les réglages applicatifs sont centralisés dans `_lib/config.mjs` et doivent être conservés comme des secrets côté serveur ; ne pas publier de vraies clés ou mots de passe dans un dépôt public.
- Mots de passe hachés (PBKDF2 SHA-256, 150 000 itérations, sel aléatoire), jamais renvoyés. Les comptes ne sont pas lisibles via `/api/db`.
- Droits vérifiés côté serveur à chaque requête ; compte désactivé = accès coupé immédiatement.
- Anti-force-brute (connexion, code d'autorisation, code de synchro, changement de mot de passe).
- Les droits fins de Sirius (qui peut modifier un sillon, le parc, etc.) restent appliqués dans l'application, comme avant.

## Tests à faire après déploiement
Sans compte : Présentation, Annonces, Liens, Contact, saisie du code (Paramètres B) ; Sirius affiche « Connectez-vous pour continuer ».
Avec compte : connexion, Sirius s'ouvre sans seconde connexion ; Paramètres A à F selon les droits ; publier une annonce puis la voir dans Annonces ; modifier la description ; renouveler le code ; télécharger puis remplacer puis restaurer le HTML ; affichage mobile et ordinateur.
