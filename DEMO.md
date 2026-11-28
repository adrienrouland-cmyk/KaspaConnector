# Démontrer le connecteur marchand

1. Démarrer le serveur avec `npm start` et ouvrir [la console locale](http://127.0.0.1:4310). Le bandeau indique **Simulation locale**.
2. Dans **Route marchande**, remplir avec l’exemple, conserver le tarif de 0,20 TKAS et créer l’URL agent.
3. Dans **Accès agent**, lire le devis. Vérifier le statut HTTP 402 et le prix de 20 000 000 sompis.
4. Cliquer sur **Acheter le rapport et décider**. Sur les chiffres d’exemple, la newsletter compte 30 acquisitions pour 180 €, soit 6 € par acquisition.
5. Ouvrir **Journal des appels**. Retrouver la ligne du service, les 0,20 TKAS simulés, la sortie et le TXID. Comparer avec l’accès direct de l’abonné documenté dans le README.

Pour montrer l’effet d’une contrainte donnée à un agent, lui demander une campagne ayant au moins 40 acquisitions. La commande `npm run agent -- --donnees` ouvre un nouvel achat et fournit les mesures brutes. La campagne Recherche est alors admissible avec 48 acquisitions pour 576 €.

Pour reproduire les échecs de livraison et les reprises sur une base temporaire, exécuter `npm test`. Les étapes pour vérifier un paiement financé sur TN10 figurent dans le [guide de lancement](README.md) et l’[état des vérifications](DEMARRAGE.md).
