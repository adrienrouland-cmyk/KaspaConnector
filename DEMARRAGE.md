# Vérifications du 28 novembre 2026

Depuis la racine du dépôt, sur Node 24.14.0 et npm 11.9.0. Les deux modes disposent de bases différentes. Les assertions de paiement automatisées utilisent des données de chaîne synthétiques.

## Lectures publiques effectuées sur TN10

```sh
curl -fsSL --max-time 15 https://api-tn10.kaspa.org/info/blockdag
node --input-type=module -e "import {KaspaRestClient} from './vendor/reference.mjs'; console.log(await new KaspaRestClient('https://api-tn10.kaspa.org').health())"
```

La première lecture a donné `networkName=kaspa-testnet-10` et `virtualDaaScore=635341926`. Une seconde lecture par l’adaptateur livré a donné `ok=true`, le même réseau et `virtualDaaScore=635346366`.

```sh
node --input-type=module <<'JS'
import { KaspaRestClient } from './vendor/reference.mjs';
const api = new KaspaRestClient('https://api-tn10.kaspa.org');
const t = await api.getTransaction('0f295155ea35031c2ea3ac6739401c0b25059dd0c93a1abae529d67aef59b209');
console.log(t.transaction_id,t.is_accepted,t.outputs[0].amount);
JS
```

Résultat : TXID demandé, `true`, `277023400` sompis. Il s’agit d’une récompense de minage publique sur TN10. Le schéma REST public v3.0.0 expose le POST de soumission des transactions signées v0 et v1. La lecture du schéma vérifie le contrat déclaré. [Schéma TN10](https://api-tn10.kaspa.org/openapi.json)

## Parcours local rejoué

```sh
npm test
```

- [x] Depuis un clone propre du commit `8202d63`, sous Node 24.14.0, `npm ci --offline --no-audit --no-fund` puis `npm test` ont validé le typage strict, la compilation de la console et les quatre tests. Le test de compatibilité vérifie que l’acheteur retrouve le journal TN10 après le renommage. Un amont HTTPS injecté a reçu son seul Bearer technique et sa query configurée, puis son JSON a été restitué. Le jeton ne figure pas dans la réponse de suivi.
- [x] Création d’une route, accès abonné direct, devis 402 conforme au décodeur du SDK. Adresse manquante et prix trop précis rejetés.
- [x] Transaction v0 signée, masse contextuelle calculée, signature de requête vérifiée par le SDK et paiement accepté par la **chaîne simulée**. Deux requêtes concurrentes avec une même preuve donnent une seule exécution amont.
- [x] Rejeu sur une autre route refusé. Une fois le serveur arrêté et relancé sur la même origine et les mêmes bases, la preuve initiale restitue la réponse sans deuxième GET.
- [x] Coupure de l’amont après paiement : 502, reçu disponible, une ligne en échec, même 502 au retry. Coupure injectée de la lecture de chaîne : aucun appel amont ni ligne de vente supplémentaire.
- [x] Acheteur du mode TN10 exécuté sur **source de chaîne injectée** : plafond et destinataire contrôlés, blocage des achats en cas de rapprochement incertain, reprise avec le même justificatif et une seule livraison. Aucun fonds sur TN10 n’a servi à cet essai.
- [x] Dans le navigateur : exemple à 0,20 TKAS fictif, devis de 20 000 000 sompis, réponse « Newsletter, 6,00 € », journal « livré · 200 ». TXID **simulé** `5a9028ec1d1823bbe872be0b920aba409a6e3967d7cf192e6967ca3a994bf0c1`, sortie 0.
- [x] Depuis un processus agent distinct, `npm run agent -- --donnees` a acheté le rapport. TXID **simulé** `a517874b3a0b46aa65ae166d17e702029f715ba56c801d54b69952fff740876e`. Avec la contrainte d’au moins 40 acquisitions, la décision devient « Recherche, 576 €/48 = 12 € par acquisition ».
- [ ] Première transaction du connecteur acceptée sur le réseau public TN10. Le faucet indiqué par k402 a renvoyé HTTP 403 à `curl -fsSL --max-time 12 https://faucet-tn10.kaspanet.io/`. Aucun portefeuille de test financé n’a été fourni pour cet essai. Un TXID de simulation ne permet pas de cocher cette case. [Procédure d’approvisionnement](https://www.kaspa-402.org/get-started)

Après redémarrage avec `npm start`, le navigateur affiche **KaspaConnector** dans le titre et l’en-tête. Le bouton **Remplir avec l’exemple** renseigne la route, le tarif de 0,20 TKAS et l’adresse de simulation.

## Passation

Fonctionne : formulaire, passerelle x402, accès abonné, mission d’achat et suivi de livraison en simulation locale.
Reproduire : `npm ci && npm start`, remplir avec l’exemple, créer l’URL et acheter le rapport. `npm test` vérifie aussi les échecs et reprises.
Prochain blocage : rendre disponible une entrée P2PK TN10 financée, lancer l’acheteur TN10 puis rapprocher l’acceptation publique, la sortie marchande et le journal.
