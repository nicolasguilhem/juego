# Guide d'utilisation

## Pour l'enfant

### Inventer un nouveau jeu

Ouvre juego, touche « Inventer un nouveau jeu » et donne un nom à ton jeu. Tu pourras le changer plus tard.

### Station 1 : Mon idée

Le chef d'atelier te pose des questions sur ton jeu, une à la fois. Tu peux écrire ta réponse ou toucher une des propositions. À droite, la fiche de ton jeu se remplit ; une coche ✓ veut dire que vous êtes d'accord sur ce point.

Certaines idées ne sont pas possibles dans juego (jouer sur Internet, des jeux qui vont très vite, des photos, du son). Le chef d'atelier te proposera toujours quelque chose qui ressemble à ton idée. Ce qui n'est pas possible tout de suite est gardé de côté pour plus tard.

Quand toute la fiche est cochée, touche « Vérifier et sauvegarder la fiche du jeu » (ou « Vérifier et sauvegarder le style » pour le style). Le bouton reste grisé tant qu'il manque une case.

### Station 2 : Je valide

Tu vois la carte d'identité de ton jeu. Lis les exemples, essaie de deviner ce qui se passe, puis touche-les pour vérifier. C'est le moment d'appeler un adulte pour regarder avec toi. Si c'est bien ton jeu, touche « Oui, c'est mon jeu ! ». Sinon, touche « Pas tout à fait » et dis ce qui ne va pas : on recommence sur ce point.

### Station 3 : Mon style

Choisis le nom, l'ambiance, la couleur, la forme des boutons, les animations et l'icône de ton jeu. Les pièces du jeu ont toujours une couleur et une forme, pour que tout le monde puisse les reconnaître.

### Station 4 : Je valide

Tu vois les écrans de ton jeu. Le bouton « Clair / sombre » te montre les deux versions. Dis si c'est comme ça que tu l'imagines.

### Station 5 : Fabrication

Touche « Fabriquer mon jeu ». Juego travaille tout seul ; ça peut prendre longtemps (souvent plus d'une demi-heure). Tu peux suivre ce qu'il fait dans le fil du chef d'atelier. S'il bloque, il te demandera d'appeler un adulte.

### Station 6 : Je teste et j'améliore

Touche « Jouer à mon jeu » : ton jeu s'ouvre dans un nouvel onglet. Réponds ensuite au petit sondage. Juego te propose des améliorations : coche celles que tu veux, touche « Améliorer mon jeu », et il se met au travail sous tes yeux. Tu peux recommencer autant de fois que tu veux : ton jeu reste toujours améliorable. Pour jouer sans l'ouvrir, touche « Jouer » sur sa carte dans « Mes jeux ».

### Emporter mon jeu

Touche « Emporter mon jeu », puis appelle un adulte : c'est lui qui prépare le jeu pour un ordinateur, une tablette ou un téléphone. Tu peux ensuite le donner à tes amis.

## Pour l'adulte qui accompagne

- Votre présence est demandée à chaque porte de validation et au choix des améliorations. Elle n'est pas bloquante, mais elle est consignée dans le journal du projet.
- Pour emporter un jeu : activez le mode parental, ouvrez le jeu, choisissez la cible sous « Emporter le jeu » et validez, puis téléchargez l'archive. La préparation prend plusieurs minutes (la première version Android télécharge plusieurs gigaoctets d'outils).
- Quand juego demande « Un adulte est là », tapez le code parent : c'est ce code qui valide votre présence.
- Si juego affiche « Appelle un adulte » pendant la fabrication, ouvrez l'onglet « Mes jeux » (bouton « Je suis un adulte »), déverrouillez l'espace parent et lisez le rapport. Après correction (configuration, clé, budget), touchez « Reprendre la fabrication » puis relancez la fabrication depuis l'onglet « Jouer ». La ligne de commande reste possible : `npm run juego -- reprendre <projet>`.
- L'onglet « Configuration » modifie les fournisseurs et les réglages, teste l'installation (section « Vérification ») et active l'affichage des détails techniques.
- Si juego signale qu'un message de l'enfant évoque une détresse, prenez le temps d'en parler avec lui. Juego n'est pas un interlocuteur pour ces sujets.
- Les projets sont dans `~/Juego/projets/<projet>/` : entrants versionnés, code source du jeu (`source/`, dépôt git avec une étiquette par étape), exécutables (`builds/`), conversations et journal.
- La liste des idées pour plus tard (`entrants/idees-plus-tard.md`) garde tout ce que l'enfant a demandé et que juego ne sait pas encore faire.
- Le budget de tokens par projet se règle dans la configuration (`llm.maxTokensPerProject`).
