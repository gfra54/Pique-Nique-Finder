// Applique les surcharges de coordonnées à la base : `npm run overrides`.
//
// Lit data/coords-overrides.json et met à jour, pour chaque id renseigné, les
// coordonnées du lieu déjà en base (le grab étant incrémental, il ne re-scrape
// pas un lieu existant : c'est ce script qui applique la correction tout de
// suite). Idempotent. Réutilise `normalizeLieu` pour recalculer proprement
// lat/lon, `location` GeoJSON, `valid` et `coordsOverride`.
import { connect, close, lieuxCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { loadCoordsOverrides } from '../inc/lieux/overrides.js';

async function main() {
  const overrides = loadCoordsOverrides();
  if (!overrides.size) {
    console.log('ℹ️  Aucune surcharge renseignée dans data/coords-overrides.json (rien à faire).');
    console.log('   Renseignez latitude/longitude d\'un id puis relancez.');
    return;
  }

  await connect();
  console.log(`📍 ${overrides.size} surcharge(s) à appliquer…`);
  let applied = 0, missing = 0;

  for (const [id, coords] of overrides) {
    const doc = await lieuxCol().findOne({ _id: id });
    if (!doc) {
      missing++;
      console.log(`   ✗ #${id} introuvable en base (ignoré)`);
      continue;
    }
    // Reconstruit une fiche brute depuis le doc puis applique l'override : seule
    // la coordonnée change, le reste (nom, équipements, photos…) est préservé.
    const raw = {
      id,
      nom: doc.nom,
      description: doc.description,
      latitude: doc.latitude,
      longitude: doc.longitude,
      photos: doc.photos,
      equipements: doc.equipements,
      scrapedAt: doc.scrapedAt,
    };
    const updated = {
      ...normalizeLieu(raw, coords),
      source: doc.source,           // ne pas réécraser la provenance (OSM inclus)
      ...(doc.kind ? { kind: doc.kind } : {}),
    };
    await lieuxCol().updateOne({ _id: id }, { $set: updated });
    applied++;
    console.log(
      `   ✚ #${id} « ${doc.nom} » → ${coords.latitude},${coords.longitude}` +
        `${updated.valid ? '' : ' ⚠ coords hors limites'}`,
    );
  }

  console.log(`✅ ${applied} surcharge(s) appliquée(s), ${missing} id(s) introuvable(s).`);
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ application des surcharges échouée:', err);
  await close().catch(() => {});
  process.exit(1);
});
