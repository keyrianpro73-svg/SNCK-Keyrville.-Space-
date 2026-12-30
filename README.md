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
3. Site configuration > Environment variables, créer :
   - `AUTH_SECRET` : chaîne aléatoire de 32 caractères minimum (ex. `openssl rand -hex 32`). Signe les sessions.
   - `SIGNUP_CODE` : code d'autorisation demandé par « Créer un compte ».
4. Deploys > Trigger deploy (les variables ne s'appliquent qu'après un nouveau déploiement).
5. Vérifier : `https://VOTRE-SITE.netlify.app/api/auth` doit répondre `{"error":"Non connecté."}` (401).

## Première utilisation
1. Espace compte > « Créer un compte » > saisir le code d'autorisation > créer le **premier compte** : il devient administrateur principal.
2. Paramètres > C : « Créer / renouveler le code » pour générer le code de synchronisation.
3. Paramètres > A : créer les comptes ou laisser les personnes s'inscrire (elles n'ont aucun rôle tant qu'un admin ne les attribue pas).
4. Rôles : Admin (tout), Gestion (annonces, description, code de synchro), Horairiste, ADC, GPSK, RR (droits Sirius).

## Fonctionnement
- **Connexion unique** : le cookie de session (HttpOnly, Secure, signé) est reconnu par le portail, Sirius et Connect. Sirius n'a plus de connexion propre.
- **Synchronisation** : un utilisateur connecté utilise automatiquement la base centrale. Un visiteur saisit le code (Paramètres B). Le code est généré et vérifié par le serveur ; le renouveler invalide l'ancien.
- **Remplacement du HTML** (Paramètres F, Admin) : le fichier est validé, l'ancienne version sauvegardée (10 conservées), le nouveau fichier est servi par `/app/<nom>`, puis le serveur vérifie qu'il est bien en ligne (sinon retour automatique à l'ancienne version). Aucune donnée ni compte n'est modifié ; l'autre application n'est pas touchée.
- Un HTML importé dans Sirius doit conserver l'intégration au portail (connexion centrale) : partir du fichier téléchargé.

## Sécurité
- Aucune clé ni code dans le dépôt : tout est dans les variables Netlify.
- Mots de passe hachés (PBKDF2 SHA-256, 150 000 itérations, sel aléatoire), jamais renvoyés. Les comptes ne sont pas lisibles via `/api/db`.
- Droits vérifiés côté serveur à chaque requête ; compte désactivé = accès coupé immédiatement.
- Anti-force-brute (connexion, code d'autorisation, code de synchro, changement de mot de passe).
- Les droits fins de Sirius (qui peut modifier un sillon, le parc, etc.) restent appliqués dans l'application, comme avant.

## Tests à faire après déploiement
Sans compte : Présentation, Annonces, Liens, Contact, saisie du code (Paramètres B) ; Sirius affiche « Connectez-vous pour continuer ».
Avec compte : connexion, Sirius s'ouvre sans seconde connexion ; Paramètres A à F selon les droits ; publier une annonce puis la voir dans Annonces ; modifier la description ; renouveler le code ; télécharger puis remplacer puis restaurer le HTML ; affichage mobile et ordinateur.
