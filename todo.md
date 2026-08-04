[x] il ny' a pas d'autocomplete sur le champs de texte de la recherche de lieu. je veux le meme qd ds les champs itineraires
    → Fait. L'autocomplete fonctionnait déjà (Photon + lieux locaux) mais était
      masqué : `#searchPanel { overflow: hidden }` coupait le menu déroulant quand
      il débordait sous le panneau (champ Lieu, seul dans un panneau court).
      overflow retiré + coins hauts du segmented control arrondis explicitement.
      Bonus : code postal Photon dédupliqué (57000 au lieu de 57000;57050;57070).

[x] harmonise toutes les barres/zones/card garde des angles arrondis mais plus
    petit. retire les marges. le design de la barre de zoom, coins un peu plus arrondis
    → Fait. Rail de filtres = barre à boutons collés (comme le zoom) : label
      « FILTRES », marges et espacements supprimés ; coins 8px ; 1er/dernier bouton
      arrondis, séparateurs 1px. Sélection = liseré vert + coche dans le coin
      (à l'intérieur du bouton). Panneau recherche / popover note / résumé : rayon
      10px et ombre unifiée (0 1px 6px), padding réduit.

[x] il faut un bouton x pour retirer l'itinerair en cours et "vider" la map. pareil
    sur la recherche de lieu
    → Fait. Bouton ✕ dans le résumé d'itinéraire (à côté du crayon) : retire le
      tracé, le filtre couloir, le marqueur temporel, vide les champs et la liste,
      nettoie le permalink → toutes les aires réapparaissent. La croix × du champ
      de recherche ferme aussi le popup ouvert (« vide » la carte).

[x] ajoute une card au dessus de la card de recherche, pour presenter le logo et la
    tagline (logo en cours de creation, tagline: propose un truc)
    → Fait. Nouvelle card #brandCard au-dessus du panneau de recherche (colonne
      droite #rightStack). Logo réel intégré : public/logo.svg (line-art icône +
      wordmark « PIQUE NIQUE FINDER »), affiché en hauteur 40px, tagline en dessous.
      Tagline retenue : « Trouvez le spot parfait pour votre pique-nique ».
      Alternatives possibles : « Toutes les aires de pique-nique de France » /
      « Posez la nappe au bon endroit » / « Où pique-niquer en France ? ».

[ ] quand je filtre sur "abris" je ne vois aucun lieu

[ ] il faut que les aires de jeu soit nommés "Aire de jeux de ..." du nom du lieu ou elle sont situées : nom du parc, ou au moins nom de la rue /home/renova/allweb/Pique-Nique-Finder/.tmp/Capture d'écran 2026-08-04 103013.png
[ ] plusieurs table de picnic dans une meme zone ( 100m ) doivent etre fusionnées, avec une pin unique, au pluriel, située sur le centre de gravité de la forme délimitée par les tables /home/renova/allweb/Pique-Nique-Finder/.tmp/Capture d'écran 2026-08-04 103852.png 