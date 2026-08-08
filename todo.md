
[x] l'epignle que tu dois mettre pour identifier un groupe de tables de picnic ne dois pas contenir le nombre, garde le fichier /home/renova/allweb/Pique-Nique-Finder/public/icons/marker-picnic.png
    → `table-de-pique-nique` entre dans `KIND_ICONS` avec `marker-picnic.png`
      (table isolée comme meneur de groupe). La goutte numérotée disparaît ; le
      nombre reste dans le titre de la popup et dans l'infobulle du meneur.

[x] qd je deplace la carte la card lieu/itineraie doit se reduire meme en destkop (a l'heure actuelle ca ne le fait qu'en mobile). ajoute un petit bouton icone avec titile en bas a droite de cette card pour activer cette réduciton a la demande
    → `setPanelCollapsed()` n'est plus bridé au mobile (le `dragstart` Leaflet
      porte le déplacement à la souris), + chevron `#btnCollapsePanel` en bas à
      droite du panneau. Seul l'état d'amorce reste lié à la largeur : réduit
      sous 640 px, ouvert au-dessus.

[x] ajoute un indicateur de chargement quelque part (je sais pas ou, propose 3 idées)  si un chargement de lieux est en cours.
    → témoin qui tourne en bas du rail de filtres (`#loadIndicator`), allumé
      tant qu'une requête de lieux est en vol (compteur, pas booléen), après
      200 ms pour ne pas clignoter sur une réponse déjà en cache.

[x] deux appels à /api/lieux/clusters à l'ouverture d'une URL avec ?lat/lon/z
    (le premier sur la vue par défaut, France au zoom 6), et empilement des
    appels au zoom/dézoom rapide.
    → `refreshView()` est le point d'entrée unique du boot et du `moveend` ;
      agrégats et bbox diffèrent leur requête de 300 ms (`syncClusters` /
      `scheduleOsmForView`) : le `setView` animé ne publiant son zoom qu'à la
      frame suivante, l'appel d'amorce et le `moveend` de l'animation se
      rattrapent en une seule requête. Ce qui passe quand même est annulé par
      `AbortController` (`aggAbort`, `osmAbort`) : le serveur cesse de calculer
      une vue périmée au lieu de la calculer pour rien.

[x] par defaut le filtre table de picnic doit etre sélectionné
    → `EQ_DEFAUT = 'Table & banc'`, appliqué quand l'URL ne porte aucun `eq`
      (et pas de `?lieu=`, sinon le lieu partagé pourrait être masqué).



[x] ajouter un bouton "compte" (icone) dans la card du logo, a droite. si je clic dessus, en n'etant pas connecté, une modale de connexion s'affiche. je peux me connecter avec google, ou un compte email local. si j'ai pas de compte, je peux en créer un (avec gmail ou compte local, dans ce cas on demande juste l'email et le mot de passe). Une fois connecté le bouton compte ouvre un petit menu similaire a celui qui s'ouvre quand on veut filtrer les lieux sur leur note, et dedans je veux voir "Mon compte" et "Mes itineraires". les deux s'ouvrent en mdoale. La page mes iti va lister les itineraires sur lequels j'ai interagi en mode edition
    → `inc/auth/` (comptes, sessions, Google) + `routes/auth.js` + le menu et
      les trois modales dans `public/app.js`. Aucune dépendance ajoutée : hachage
      `scrypt` de node, sessions = jetons aléatoires en base (révocables, à la
      différence d'un JWT), cookie httpOnly dont la base ne garde que le SHA-256.
      L'ADRESSE identifie le compte : s'inscrire par mot de passe puis revenir
      par Google retrouve le même compte, et l'inverse aussi.
      « Mes itinéraires » = ceux dont `editeurs` contient mon id, c'est-à-dire
      ceux que j'ai créés ou modifiés CONNECTÉ ; la liste rend le jeton
      d'écriture, donc rouvrir un des siens redonne le droit de le modifier.
      Google reste optionnel (`GOOGLE_CLIENT_ID` absent = bouton non proposé).

[x] binder ctrl++ et ctrl+- au zoom + et zoom - de la caret (bypasse le zoom du navigateur)
    → `keydown` global : Ctrl/⌘ + « + » / « = » / « − » / « _ » zooment la carte
      d'un cran entier et annulent le zoom du navigateur. Neutralisé dans les
      champs de saisie, où ces touches servent à écrire. Ctrl+molette n'est pas
      concerné (geste système, non interceptable) : la carte y répond déjà.

[x] si je clic sur un cluster, je dois le retrouver sur une vue ou tous les lieux du cluster sont dans la vue
    → l'agrégat serveur renvoie désormais l'EMPRISE de sa cellule
      (`$min`/`$max` dans le `$group` déjà en place, coût nul) et le clic s'y
      recadre (`zoomerAgregat` → `fitBounds`). Avant : zoom fixe de +3 crans sur
      le barycentre, au milieu de rien dès que la cellule contenait deux paquets
      éloignés, d'où les vues vides. Clé de cache Redis versionnée (`v2`), sans
      quoi les entrées déjà en place auraient répondu sans emprise.
      
[ ] qd je zoom, debounce les appels de clusters et lieux car peut etre que je vais zoomer vite