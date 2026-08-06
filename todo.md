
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
      `scheduleOsmForView`) — le `setView` animé ne publiant son zoom qu'à la
      frame suivante, l'appel d'amorce et le `moveend` de l'animation se
      rattrapent en une seule requête. Ce qui passe quand même est annulé par
      `AbortController` (`aggAbort`, `osmAbort`) : le serveur cesse de calculer
      une vue périmée au lieu de la calculer pour rien.

[x] par defaut le filtre table de picnic doit etre sélectionné
    → `EQ_DEFAUT = 'Table & banc'`, appliqué quand l'URL ne porte aucun `eq`
      (et pas de `?lieu=`, sinon le lieu partagé pourrait être masqué).
