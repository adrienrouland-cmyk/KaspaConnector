# Parcours HTTP de la première version

Node 24, SQLite local, deux modes isolés, interface HTML avec client TypeScript compilé pour le navigateur. Le service écoute sur la boucle locale. L’API amont de démonstration exige un Bearer. Pour une route externe, le serveur lit le Bearer depuis une variable dédiée de l’environnement. Le navigateur reçoit uniquement son nom. GET vise une URL fixe, paramètres amont compris.

| Appel | Effet |
|---|---|
| GET / | Console française |
| GET /api/state | Mode, routes immuables et journal des livraisons |
| POST /api/routes | JSON avec name, upstream, price (TKAS décimaux), payTo, et éventuellement credential (nom de variable). Retour 201 et url |
| GET /r/{id} | Sans justificatif, 402 et PAYMENT-REQUIRED du SDK avec exact, standard-native, kaspa:testnet-10, KAS, amount en sompis, payTo |
| GET /r/{id} avec PAYMENT-SIGNATURE | Le SDK vérifie la signature, le lien avec la requête, le script de destination et le prix. Il exige le règlement accepté avant le GET amont |
| Réponse à l’achat | Statut, JSON et PAYMENT-RESPONSE du SDK. L’agent garde le même justificatif pour une reprise |
| GET /exemple/campagnes | Accès existant du client, authentification Bearer, rapport JSON |
| POST /api/mission | Uniquement dans la simulation. Exécute le client de démonstration sur la route sélectionnée |

Les appels payants sont publics côté agents. Le serveur ne transmet ni le justificatif ni les en-têtes du client à l’amont. Un TXID seul ne constitue pas une autorisation. Le registre SQLite du SDK lie le TXID et l’identifiant de paiement à l’opération. Une retransmission identique retrouve le résultat. Une réutilisation sur une autre route est refusée. Après un arrêt en cours d’exécution, une livraison ambiguë exige une réconciliation. Ne jamais demander un second paiement pour récupérer une réponse perdue.

Un amont indisponible, non JSON, trop volumineux ou en erreur produit un résultat d’échec enregistré avec le règlement. Un retry de la même preuve récupère cet échec, puis le marchand traite la livraison ou le remboursement manuellement. Une indisponibilité du vérificateur empêche l’appel amont. Le mode réseau ne bascule jamais vers le simulateur.

## Acceptation

1. Configurer l’exemple et obtenir le tarif exact en sompis dans un vrai en-tête x402 v2.
2. Utiliser le Bearer historique et obtenir directement les mêmes données.
3. Acheter une fois, retrouver le TXID, la somme, la route et l’état dans le journal. Deux requêtes identiques ne produisent qu’une livraison, y compris après redémarrage.
4. Présenter une preuve sur une autre route, un tarif invalide ou une adresse d’un autre réseau et observer un refus.
5. Couper l’amont après paiement et distinguer l’encaissement de la livraison. Couper la source de preuves et vérifier qu’aucun travail protégé ne démarre.
6. Faire prendre à l’agent une décision calculée avec la réponse achetée. Tout paiement simulé porte sa provenance à l’écran et dans le reçu marchand.

## Exemples sur l’instance simulée

Pour créer une configuration de démonstration depuis un terminal ouvert à la racine de ce dépôt :

```sh
node --input-type=module <<'JS'
const base = 'http://127.0.0.1:4310';
const {example,exampleAddress} = await (await fetch(base+'/api/state')).json();
const r = await fetch(base+'/api/routes',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({name:'Rapport acquisition',price:'0.20',upstream:example,payTo:exampleAddress})});
console.log(r.status,await r.json());
JS
```

La réponse 201 contient `id`, `url`, `name`, `upstream`, `payTo`, `credential` et `amount: "20000000"`. Sur cette URL exacte, le 402 encode notamment `x402Version: 2`, `scheme: "exact"`, `network: "kaspa:testnet-10"`, `asset: "KAS"`, le prix et l’adresse. Les objets complets sont sérialisés par les fonctions `encodePaymentSignatureHeader` et `decodePaymentResponseHeader` du SDK. Les montants passent comme chaînes d’entiers. Une signature x402 lie aussi le payeur, la méthode et la ressource à l’achat. Les variantes de chemin, méthode et query ne sont pas revendues. La route amont peut avoir une query fixe configurée par le marchand.

Le mode de provenance est aussi dans l’en-tête `X-Connecteur-Mode` (`simulation` ou `tn10`), renvoyé même en cas d’erreur. Dans le simulateur, `POST /api/simulation/credit` accepte `{"address":"kaspatest:…"}` et retourne 201 avec une entrée fictive utilisable par le client local. L’endpoint de crédit et celui de mission répondent 404 sur le serveur TN10.

| Issue | Comportement de reprise |
|---|---|
| 400 / 415 à la configuration | Corriger champ ou Content-Type. Aucune route créée |
| 401 sur l’exemple | Fournir le Bearer habituel du client |
| 402 sans paiement | Décoder PAYMENT-REQUIRED puis vérifier réseau, ressource, prix et destinataire avant signature |
| Justificatif rejeté ou preuve réseau indisponible | Pas de livraison. Conserver la même preuve. Une erreur de vérification du SDK peut aussi être renvoyée en 402 avec un code machine |
| 429 quota atteint | Attendre puis représenter le même justificatif |
| 200 payé | Conserver TXID et index. Le marchand voit « livré » |
| 502 avec PAYMENT-RESPONSE | Règlement accepté, amont en erreur. Le JSON contient `error: "livraison_amont_impossible"`, `txid`, `upstreamStatus` (null en cas de coupure) et la marche à suivre |
| Coupure ou règlement incertain | Reprendre la même mission. La retransmission d’un justificatif déjà livré retrouve son résultat dans la fenêtre de rétention du SDK. Sa politique par défaut conserve les résultats terminaux pendant 24 h |
| Crash à cheval sur l’appel amont | Le journal marchand réserve le TXID avant le GET et sauvegarde le résultat ensuite. Une ligne « à vérifier » appelle un rapprochement manuel avec les logs de l’éditeur. L’exécution externe et l’écriture SQLite ne forment pas une transaction atomique |

En simulation, le client autonome est un processus distinct du marchand. En TN10, le fichier de clé reste dans le processus acheteur. Les justificatifs signés restent dans les bases privées du protocole et du client. L’API de suivi rend uniquement les métadonnées de la vente. Les réponses des abonnés directs n’entrent pas dans le journal x402.
