# Lire le paiement d’un appel

Dans le devis de l’exemple, 20 000 000 sompis correspondent à 0,20 TKAS. Le champ `payTo` donne la destination demandée par le marchand. Le client vérifie aussi le prix et le réseau avant de signer.

Le TXID identifie une transaction entière. L’index de sortie désigne la part versée au marchand. Une autre sortie peut rendre sa monnaie au payeur. Dans le journal du connecteur, lire ensemble la route, le montant, le TXID, la sortie et l’état de livraison. Une panne de l’amont après acceptation du paiement apparaît comme un échec de livraison.

En simulation, les TXID renvoient à la chaîne locale. Sur TN10, le journal permet de consulter la transaction sur l’indexeur public. Pour refaire une lecture publique sans clé, utiliser les commandes et la transaction de référence du guide de vérification. [Vérifications](DEMARRAGE.md) · [Contrats HTTP](API_CONTRACTS.md)
