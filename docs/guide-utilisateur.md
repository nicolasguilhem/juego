# Guide d'utilisation

## Pour l'enfant

### Inventer un nouveau jeu

Ouvre l'usine, touche « Inventer un nouveau jeu » et donne un nom à ton jeu. Tu pourras le changer plus tard.

### Station 1 : Mon idée

Le chef d'atelier te pose des questions sur ton jeu, une à la fois. Tu peux écrire ta réponse ou toucher une des propositions. À droite, la fiche de ton jeu se remplit ; une coche ✓ veut dire que vous êtes d'accord sur ce point.

Certaines idées ne sont pas possibles dans l'usine (jouer sur Internet, des jeux qui vont très vite, des photos, du son). Le chef d'atelier te proposera toujours quelque chose qui ressemble à ton idée. Ce qui n'est pas possible tout de suite est rangé dans ta boîte à idées pour plus tard.

Quand toute la fiche est cochée, touche « J'ai fini, montre-moi ! ».

### Station 2 : Je valide

Tu vois la carte d'identité de ton jeu. Lis les exemples, essaie de deviner ce qui se passe, puis touche-les pour vérifier. C'est le moment d'appeler un adulte pour regarder avec toi. Si c'est bien ton jeu, touche « Oui, c'est mon jeu ! ». Sinon, touche « Pas tout à fait » et dis ce qui ne va pas : on recommence sur ce point.

### Station 3 : Mon style

Choisis le nom, l'ambiance, la couleur, la forme des boutons, les animations et l'icône de ton jeu. Les pièces du jeu ont toujours une couleur et une forme, pour que tout le monde puisse les reconnaître.

### Station 4 : Je valide

Tu vois les écrans de ton jeu. Le bouton « Clair / sombre » te montre les deux versions. Dis si c'est comme ça que tu l'imagines.

### Station 5 : Fabrication

Touche « Fabriquer mon jeu ». L'usine travaille toute seule ; ça peut prendre longtemps (souvent plus d'une demi-heure). Tu peux suivre ce qu'elle fait dans le fil du chef d'atelier. Si elle bloque, elle te demandera d'appeler un adulte.

### Station 6 : Je teste et j'améliore

Touche « Jouer à mon jeu ». Quand tu as fini, ferme le jeu et réponds au petit sondage. L'usine te propose des améliorations : coche celles que tu veux, et elle refabrique ton jeu. Quand tu es content, touche « Mon jeu est fini ! ».

## Pour l'adulte qui accompagne

- Votre présence est demandée à chaque porte de validation et au choix des améliorations. Elle n'est pas bloquante, mais elle est consignée dans le journal du projet.
- Si l'usine affiche « Appelle un adulte » pendant la fabrication, consultez le rapport (« Voir les détails techniques » dans l'interface, ou `journal/evenements.jsonl` du projet). Après correction (configuration, clé, budget), lancez `npm run usine -- reprendre <projet>` puis relancez la fabrication.
- Si l'usine signale qu'un message de l'enfant évoque une détresse, prenez le temps d'en parler avec lui. L'usine n'est pas un interlocuteur pour ces sujets.
- Les projets sont dans `~/UsineAJeux/projets/<projet>/` : entrants versionnés, code source du jeu (`source/`, dépôt git avec une étiquette par étape), exécutables (`builds/`), conversations et journal.
- La boîte à idées (`entrants/idees-plus-tard.md`) garde tout ce que l'enfant a demandé et que l'usine ne sait pas encore faire.
- Le budget de tokens par projet se règle dans la configuration (`llm.maxTokensPerProject`).
