// Grab manuel one-shot : `npm run grab`.
// Connecte Mongo, lance runGrab, ferme la connexion.
import { connect, close } from '../db.js';
import { runGrab } from '../inc/grabber/index.js';

async function main() {
  await connect();
  await runGrab();
  await close();
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ grab échoué:', err);
  process.exit(1);
});
