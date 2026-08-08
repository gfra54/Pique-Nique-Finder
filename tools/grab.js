// Grab manuel one-shot : `npm run grab`.
// Connecte Mongo, lance runGrab, ferme la connexion.
//
// Usage :
//   npm run grab                       # France + Belgique, incrémental (~20 min)
//   npm run grab -- --pays=BE          # seulement les 10 provinces belges
//   npm run grab -- --lieu=8904        # une seule fiche, RÉÉCRITE même si déjà en base
//   npm run grab -- --lieu=5067 --pays=BE
import { connect, close } from '../db.js';
import { runGrab, grabLieu } from '../inc/grabber/index.js';
import { PAYS_CODES } from '../inc/grabber/departements.js';

/** `--lieu=8904 --pays=BE` → { lieu:'8904', pays:['BE'] }. */
function parseArgs(argv) {
  const o = { lieu: null, pays: null };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'lieu':
        if (!v) { console.error('❌ --lieu attend un identifiant : --lieu=8904'); process.exit(1); }
        o.lieu = String(v);
        break;
      case 'pays': {
        const codes = String(v || '').toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
        const bad = codes.filter((c) => !PAYS_CODES.includes(c));
        if (!codes.length || bad.length) {
          console.error(`❌ --pays attend ${PAYS_CODES.join(' | ')} (reçu : ${v || '-'})`);
          process.exit(1);
        }
        o.pays = codes;
        break;
      }
      default:
        console.error(`❌ option inconnue: --${k}`);
        process.exit(1);
    }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await connect();
  // Le grab normal est incrémental (présence = skip) : pour retraiter une fiche
  // déjà connue, il faut passer par le mode ciblé.
  if (o.lieu) await grabLieu(o.lieu, { verbose: true, pays: o.pays?.[0] });
  else await runGrab({ verbose: true, ...(o.pays ? { pays: o.pays } : {}) });
  await close();
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ grab échoué:', err);
  process.exit(1);
});
