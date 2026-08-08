#!/usr/bin/env node
// Désigne (ou révoque) les administrateurs.
//
//   npm run admin -- --liste
//   npm run admin -- gilles@sopress.com            → donne le rôle
//   npm run admin -- --retirer gilles@sopress.com  → le reprend
//
// C'est le SEUL moyen de créer un administrateur : cf. inc/auth/admin.js.
import { connect, close } from '../db.js';
import { definirAdmin, listerAdmins } from '../inc/auth/admin.js';

function parseArgs(argv) {
  const emails = [];
  let retirer = false;
  let liste = false;
  for (const a of argv) {
    if (a === '--retirer' || a === '--revoquer' || a === '--remove') retirer = true;
    else if (a === '--liste' || a === '--list') liste = true;
    else if (a.startsWith('--')) throw new Error(`Option inconnue : ${a}`);
    else emails.push(a);
  }
  return { emails, retirer, liste };
}

const AIDE = `Usage :
  npm run admin -- --liste                       liste les administrateurs
  npm run admin -- <email> [<email>…]            donne le rôle
  npm run admin -- --retirer <email> [<email>…]  retire le rôle

Le compte doit déjà exister (inscription par mot de passe ou par Google).`;

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}\n\n${AIDE}`);
    process.exit(2);
  }
  if (!opts.liste && !opts.emails.length) {
    console.log(AIDE);
    process.exit(opts.emails.length ? 0 : 1);
  }

  await connect();
  try {
    let echecs = 0;
    for (const email of opts.emails) {
      const r = await definirAdmin(email, !opts.retirer);
      if (r.erreur) { console.error(`❌ ${r.erreur}`); echecs++; continue; }
      console.log(opts.retirer
        ? `🔓 ${r.user.email} n'est plus administrateur`
        : `🔑 ${r.user.email} est administrateur`);
    }

    const admins = await listerAdmins();
    console.log(`\n${admins.length} administrateur(s) :`);
    for (const a of admins) {
      const nom = a.nom ? ` (${a.nom})` : '';
      console.log(`   • ${a.email}${nom}`);
    }
    if (!admins.length) console.log('   (aucun : /admin n\'est accessible à personne)');
    process.exitCode = echecs ? 1 : 0;
  } finally {
    await close();
  }
}

main().catch((err) => { console.error('❌', err); process.exit(1); });
