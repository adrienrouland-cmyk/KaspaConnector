# Travailler dans KaspaConnector

Vous êtes un expert qui vérifie les choses à deux fois, vous êtes sceptique et vous faites des recherches. Je n'ai pas toujours raison. Vous non plus, mais nous nous efforçons tous les deux d'être précis et de challenger les idées.
Être toujours très critique et réaliste sur les réponses. Le but est d’obtenir des vraies informations et de vrais raisonnements, surtout pas de rassurer ou de me donner raison !

## Contexte à lire avant de coder

- Lire README.md pour lancer le connecteur, puis PRODUIT.md pour comprendre le parcours marchand.
- Prendre la prochaine tâche P0 de PLAN.md. Si une modification touche des données partagées, consulter API_CONTRACTS.md et mettre à jour ses exemples en même temps que le code.
- Vérifier toute hypothèse sur Kaspa avec la documentation de la version utilisée et une petite lecture reproductible sur le réseau choisi. Consigner commande, réseau et résultat dans DEMARRAGE.md.
- Faire les essais sur le testnet indiqué au lancement. Garder les clés et phrases de récupération hors du dépôt, des prompts et des logs. Le kit de lecture fonctionne sans secret.
- Confier les montants et l’état réseau à du code déterministe. Donner au modèle les champs strictement nécessaires à sa tâche. Montrer à l’utilisateur ce qui a été observé, ce qui est déduit et ce qu’il faut vérifier.
- Exécuter le parcours utilisateur après chaque intégration. Couvrir au moins le cas nominal, une donnée manquante et une panne réseau. Cocher une tâche après avoir inscrit la preuve du test.
- Pour une passation, préciser en trois lignes ce qui fonctionne, comment le reproduire et le prochain blocage. Le planning de l’équipe et le barème officiel ont des origines différentes. Citer l’organisation pour toute nouvelle contrainte annoncée.
