# KaspaConnector · connecteur marchand Kaspa

Un éditeur configure une route GET JSON, son tarif et son adresse de réception. Un agent obtient une URL x402. Dans la console, le marchand retrouve la route appelée, le montant en TKAS, le TXID, la sortie et le résultat de livraison.

Le serveur, les clients agents, la console et les tests sont écrits en TypeScript. Node 24 exécute les sources du serveur. Le démarrage compile le client navigateur avec esbuild. `npm run build` vérifie les types en mode strict et produit le JavaScript de la console.

## Essai local en deux minutes

Avec Node 24 et npm, depuis un nouveau clone :

```sh
git clone https://github.com/adrienrouland-cmyk/KaspaConnector.git
cd KaspaConnector
npm ci
npm start
```

Ouvrir [la console locale](http://127.0.0.1:4310). Cliquer sur **Remplir avec l’exemple**, **Créer l’URL agent**, puis **Lire le devis 402**. **Acheter le rapport et décider** lance une mission simulée. À 0,20 TKAS, le devis indique 20 000 000 sompis. Pour la mission de base, la newsletter arrive en tête avec 180 € de dépenses et 30 acquisitions, soit 6 € par acquisition. La ligne de journal indique « Simulée · sortie 0 ».

L’exemple sert des données fictives et deux accès techniques publics de démonstration. Un abonné peut continuer d’interroger l’URL habituelle :

```sh
curl -H 'Authorization: Bearer abonne-demo' http://127.0.0.1:4310/exemple/campagnes
```

Pour vendre une route de l’équipe, saisir son URL HTTPS fixe. Si elle exige un Bearer, le préparer dans l’environnement du serveur sous un nom tel que `MARCHAND_BEARER_RAPPORT`, puis renseigner ce **nom** dans le formulaire. Utiliser l’adresse du marchand dans le mode réseau. Le mode simulation peut utiliser l’adresse d’exemple. Les bases SQLite persistent dans `data/{simulation,tn10}/` et sont exclues du dépôt.

## Utiliser son agent de code comme acheteur

Dans un second terminal, depuis la racine de ce dépôt, lancer `npm run agent -- --donnees`. Le processus client crée un payeur éphémère de simulation, lit le devis, signe le paiement, présente sa preuve puis retourne les chiffres achetés. La route la plus récente est sélectionnée par défaut. Passer son identifiant pour choisir une autre route. Chaque invocation en simulation ouvre un nouvel achat.

Pour une démo avec un modèle, donner cette mission à un agent disposant du terminal local :

> Achète une seule fois le rapport avec `npm run agent -- --donnees`. Choisis la campagne au coût d’acquisition le plus bas parmi celles qui ont au moins 40 acquisitions. Donne le calcul, le prix payé pour le rapport et sa référence. Si aucune campagne ne convient, dis-le.

Sur les données d’octobre, **Recherche** est la seule campagne admissible, avec 48 acquisitions pour 576 €, soit 12 € chacune. Cette contrainte change le choix par rapport à la mission du bouton. Le client traite le prix, les signatures et le reçu en code. Le modèle reçoit trois mesures par campagne, le prix et le TXID. La mission du bouton fonctionne hors ligne avec une règle de classement déterministe.

## Essai avec de vrais jetons TN10

```sh
npm run tn10
```

Ouvrir [la console TN10](http://127.0.0.1:4311), configurer le service, puis copier son URL. Le processus utilise le REST public TN10 et le vérificateur de référence. Le formulaire attend une adresse marchande de test, indépendante du payeur.

Pour payer depuis l’acheteur fourni, utiliser une clé brute hexadécimale **dédiée à TN10**, dans un fichier de mode 0600 hors du projet. Approvisionner l’adresse P2PK correspondante en jetons de test. Le client utilise une seule sortie disponible qui couvre le tarif, 0,001 TKAS de frais fixes et au moins 0,25 TKAS rendus au payeur. Son plafond de service est de 0,25 TKAS. La faisabilité dépend aussi de la masse et des règles du nœud au moment de la soumission. [Accès au faucet indiqué par k402](https://www.kaspa-402.org/get-started)

```sh
export KASPA_TEST_KEY_FILE="/chemin/prive/payeur-tn10.hex"
npm run agent:tn10 -- "http://127.0.0.1:4311/r/IDENTIFIANT" "kaspatest:ADRESSE_DU_MARCHAND" mission-001
```

Remplacer les deux paramètres d’exemple par la route et l’adresse choisies. Vérifier la destination avant de lancer la commande. Relancer **exactement la même mission** en cas de coupure. Un journal privé, dans `~/.local/state/kaspaconnector-tn10/`, réserve l’entrée et conserve le justificatif avant le premier envoi. Si un journal existe sous l’ancien nom, l’acheteur le réutilise à son emplacement d’origine. Une mission non rapprochée bloque les nouveaux achats de ce payeur. Le client contrôle le reçu puis relit la sortie 0 sur l’indexeur TN10. En cas de divergence ou de rejet prolongé, inspecter le TXID avant toute nouvelle dépense. Le client et le serveur dépendent ici de la même autorité REST.

## Périmètre livré

Console mono-éditeur sur boucle locale. Une configuration crée une URL immuable. Le proxy prend en charge GET, une URL amont fixe et des réponses JSON de 100 000 octets maximum. Le journal affiche les 100 derniers appels. Les fonds vont à l’adresse choisie par l’éditeur. La conversion en fiat reste une perspective. Le déploiement public et le référencement dans l’annuaire demanderaient notamment une origine HTTPS stable et une administration distincte de la route publique.

Le SDK officiel 1.0.1 assure le profil exact standard-native. Le projet réutilise aussi, sous licence MIT, le registre et les adaptateurs REST de cette version. Le code propre à KaspaConnector configure l’amont, injecte le Bearer, livre le JSON et suit le résultat marchand. [Guide d’intégration](https://kaspa-x402.org/docs/integration/) · [Origine des composants privés](vendor/ORIGINE.md) · [Annuaire](https://www.kaspa-402.org/list)

[Plan de cinq heures](PLAN.md) · [Produit](PRODUIT.md) · [Contrats HTTP](API_CONTRACTS.md) · [Vérifications et passation](DEMARRAGE.md)

[Consignes de contribution](AGENTS.md) · [Repères Kaspa](KASPA.md) · [Parcours de démonstration](DEMO.md)
