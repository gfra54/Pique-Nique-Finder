// Nomme les lieux OSM déjà en base : `npm run nommer`.
//
// Les imports fabriquent désormais le nom au write time (cf. `nommerElement`),
// mais la base contient des centaines de milliers d'objets importés avant, tous
// nommés du libellé générique de leur thématique — « Table de pique-nique »
// répété 140 000 fois. Ce script rejoue la dérivation sur l'existant, sans
// ré-importer quoi que ce soit.
//
// Prérequis : la collection `toponymes` doit être remplie (`npm run toponymes`).
// Le traitement se fait PAYS PAR PAYS, parce que l'index de toponymes est chargé
// en mémoire et que l'Europe entière n'y tiendrait pas.
//
// Idempotent : un lieu déjà nommé par OSM n'est jamais réécrit, un nom dérivé est
// recalculé à l'identique. Comme partout, l'écriture passe par `normalizeLieu`.
//
// Usage :
//   npm run nommer -- --dry-run              # compte et montre, n'écrit rien
//   npm run nommer -- --pays=FR
//   npm run nommer -- --bbox=5.01,47.29,5.03,47.31 --dry-run
//   npm run nommer -- --kind=table-de-pique-nique
import { connect, close, lieuxCol, toponymesCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { nomDerive } from '../inc/lieux/nommage.js';
import { chargerIndex } from '../inc/geo/toponymes.js';
import { KINDS } from '../inc/grabber/overpass.js';

const LOT = 1000;

function parseArgs(argv) {
  const o = { pays: null, bbox: null, kinds: null, dryRun: false, exemples: 10 };
  for (const arg of argv) {
    const [c, v] = arg.replace(/^--/, '').split('=');
    switch (c) {
      case 'pays':
        o.pays = String(v || '').toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case 'bbox': {
        const n = String(v || '').split(',').map(Number);
        if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) {
          console.error('❌ --bbox attend w,s,e,n en degrés'); process.exit(1);
        }
        o.bbox = n; break;
      }
      case 'kind':
        o.kinds = String(v || '').split(',').map((s) => s.trim()).filter((k) => {
          if (KINDS[k]) return true;
          console.error(`❌ thématique inconnue : ${k}`); process.exit(1);
        });
        break;
      case 'dry-run': o.dryRun = true; break;
      case 'exemples': o.exemples = Number(v) || 0; break;
      default: console.error(`❌ option inconnue : --${c}`); process.exit(1);
    }
  }
  return o;
}

/**
 * Reconstruit une fiche brute depuis le document stocké : seul le nom change,
 * tout le reste doit ressortir identique de `normalizeLieu`.
 */
const rawDepuisDoc = (doc, nom, nomSource) => ({
  id: doc._id,
  nom,
  nomSource,
  description: doc.description,
  latitude: doc.latitude,
  longitude: doc.longitude,
  photos: doc.photos,
  equipements: doc.equipements,
  pays: doc.pays,
  scrapedAt: doc.scrapedAt,
});

async function traiterPays(code, o, stats) {
  const index = await chargerIndex({ pays: code, bbox: o.bbox || undefined });
  if (!index.taille) {
    console.log(`   ${code} · aucun toponyme indexé (lancez « npm run toponymes -- --pays=${code} »)`);
    return;
  }

  const q = { source: 'openstreetmap', pays: code, valid: { $ne: false } };
  if (o.kinds) q.kind = { $in: o.kinds };
  if (o.bbox) {
    const [w, s, e, n] = o.bbox;
    q.location = { $geoWithin: { $box: [[w, s], [e, n]] } };
  }
  // Un lieu déjà nommé par OSM est définitif : on ne le repasse jamais.
  q.nomSource = { $ne: 'osm' };

  const lot = [];
  let vus = 0, derives = 0, osm = 0, sansToponyme = 0;
  const cur = lieuxCol().find(q);
  for await (const doc of cur) {
    vus++;
    const libelle = KINDS[doc.kind]?.defautNom;
    if (!libelle) continue;                       // thématique inconnue : on ne touche pas

    let nom, nomSource;
    if (doc.nom && doc.nom !== libelle && !doc.nomSource) {
      // Import antérieur au champ : ce nom vient du tag `name` d'OSM, on se
      // contente de l'étiqueter (et il ne sera plus jamais recalculé).
      nom = doc.nom; nomSource = 'osm'; osm++;
    } else {
      const topo = index.chercher(doc.latitude, doc.longitude);
      if (!topo) { sansToponyme++; continue; }
      nom = nomDerive(libelle, topo.nom); nomSource = 'toponyme';
      if (nom === doc.nom) continue;              // déjà à jour
      derives++;
      if (stats.exemples.length < o.exemples) {
        stats.exemples.push(`${doc._id} « ${doc.nom} » → « ${nom} » (${topo.classe})`);
      }
    }

    if (o.dryRun) continue;
    lot.push({
      updateOne: {
        filter: { _id: doc._id },
        update: {
          $set: {
            ...normalizeLieu(rawDepuisDoc(doc, nom, nomSource)),
            source: doc.source,
            ...(doc.kind ? { kind: doc.kind } : {}),
          },
        },
      },
    });
    if (lot.length >= LOT) { await lieuxCol().bulkWrite(lot, { ordered: false }); lot.length = 0; }
  }
  if (lot.length && !o.dryRun) await lieuxCol().bulkWrite(lot, { ordered: false });

  console.log(
    `   ${code} · ${index.taille} toponymes · ${vus} lieux examinés → ` +
    `${derives} nommés, ${osm} étiquetés « osm », ${sansToponyme} sans toponyme à portée`,
  );
  stats.vus += vus; stats.derives += derives; stats.osm += osm; stats.sansToponyme += sansToponyme;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await connect();

  const pays = o.pays || (await toponymesCol().distinct('pays')).filter(Boolean).sort();
  if (!pays.length) {
    console.log('ℹ️  Collection `toponymes` vide — lancez d\'abord « npm run toponymes -- --pays=FR ».');
    await close(); process.exit(0);
  }

  console.log(`🏷️  Nommage — pays : ${pays.join(', ')}${o.dryRun ? ' · DRY-RUN (aucune écriture)' : ''}`);
  const stats = { vus: 0, derives: 0, osm: 0, sansToponyme: 0, exemples: [] };
  const t0 = Date.now();
  for (const code of pays) await traiterPays(code, o, stats);

  if (stats.exemples.length) console.log(`\nExemples :\n   ${stats.exemples.join('\n   ')}`);
  console.log(
    `\n✅ ${stats.derives} lieu(x) nommé(s) par toponyme, ${stats.osm} étiqueté(s) « osm », ` +
    `${stats.sansToponyme} hors de portée d'un toponyme — sur ${stats.vus} examinés ` +
    `en ${Math.round((Date.now() - t0) / 1000)}s${o.dryRun ? ' (rien écrit)' : ''}`,
  );
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ nommage échoué :', err);
  await close().catch(() => {});
  process.exit(1);
});
