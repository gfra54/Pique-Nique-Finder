// Grab manuel one-shot : `npm run grab`.
// Connecte Mongo, lance runGrab, ferme la connexion.
//
// Usage :
//   npm run grab                  # les 2 phases, incrémental (~20 min)
//   npm run grab -- --lieu=8904   # une seule fiche, RÉÉCRITE même si déjà en base
import { connect, close } from '../db.js';
import { runGrab, grabLieu } from '../inc/grabber/index.js';

/** `--lieu=8904` → '8904' (null si absent). */
function lieuArg(argv) {
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    if (k === 'lieu') {
      if (!v) {
        console.error('❌ --lieu attend un identifiant : --lieu=8904');
        process.exit(1);
      }
      return String(v);
    }
    console.error(`❌ option inconnue: --${k}`);
    process.exit(1);
  }
  return null;
}

async function main() {
  const lieu = lieuArg(process.argv.slice(2));
  await connect();
  // Le grab normal est incrémental (présence = skip) : pour retraiter une fiche
  // déjà connue, il faut passer par le mode ciblé.
  if (lieu) await grabLieu(lieu, { verbose: true });
  else await runGrab({ verbose: true });
  await close();
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ grab échoué:', err);
  process.exit(1);
});
