#!/usr/bin/env node
/**
 * Génère le jeu de favicons du site à partir d'un dessin vectoriel de table de
 * pique-nique.
 *
 * Pourquoi un dessin refait et non un redimensionnement de
 * public/icons/table-banc.png : la source ne fait que 64×64 px et son rendu
 * isométrique (planches fines, ombre, deux teintes) devient illisible sous
 * 32 px et impossible à agrandir proprement pour l'icône iOS de 180 px. Le
 * pictogramme retenu est la table vue de face (plateau + banc + pieds évasés),
 * la seule silhouette qui survive à 16 px, dans le vert de public/logo.svg avec
 * l'ambre de l'image d'origine.
 *
 *   node tools/build-favicon.js
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(RACINE, 'public');

const VERT = '#15803d'; // le vert de logo.svg
const AMBRE = '#ffb230'; // la teinte dominante de icons/table-banc.png
const AMBRE_SOMBRE = '#e08a1e'; // pieds/banc, comme les faces d'ombre de la source

/**
 * Le pictogramme dans un carré de 64 unités.
 * `rayon` = arrondi du fond (0 = plein bord, pour les icônes que l'OS masque
 * lui-même : iOS et les icônes « maskable » d'Android).
 * `echelle` rétrécit le dessin sans toucher au fond, ce qui ménage la zone de
 * sécurité d'une icône maskable (le dessin doit tenir dans les 80 % centraux).
 */
function svgFavicon({ rayon = 12, echelle = 1 } = {}) {
  const d = (64 * (1 - echelle)) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${rayon}" fill="${VERT}"/>
  <g transform="translate(${d} ${d}) scale(${echelle})">
    <path d="M19 24h6.5L20 47h-6.5zM45 24h-6.5l6 23h6.5z" fill="${AMBRE_SOMBRE}"/>
    <rect x="10" y="32.5" width="44" height="6.5" rx="2.2" fill="${AMBRE_SOMBRE}"/>
    <rect x="8" y="17" width="48" height="8" rx="2.6" fill="${AMBRE}"/>
  </g>
</svg>`;
}

/** Conteneur ICO (en-tête + entrées) enrobant des PNG : supporté depuis Vista. */
function buildIco(images) {
  const tete = Buffer.alloc(6);
  tete.writeUInt16LE(0, 0);
  tete.writeUInt16LE(1, 2); // type 1 = icône
  tete.writeUInt16LE(images.length, 4);

  let offset = 6 + images.length * 16;
  const entrees = images.map(({ taille, buffer }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(taille >= 256 ? 0 : taille, 0);
    e.writeUInt8(taille >= 256 ? 0 : taille, 1);
    e.writeUInt8(0, 2); // palette
    e.writeUInt8(0, 3); // réservé
    e.writeUInt16LE(1, 4); // plans
    e.writeUInt16LE(32, 6); // bits par pixel
    e.writeUInt32LE(buffer.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += buffer.length;
    return e;
  });

  return Buffer.concat([tete, ...entrees, ...images.map((i) => i.buffer)]);
}

const png = (svg, taille) =>
  sharp(Buffer.from(svg)).resize(taille, taille).png({ compressionLevel: 9 }).toBuffer();

async function main() {
  const arrondi = svgFavicon({ rayon: 12 });
  // Plein bord : iOS applique son propre masque (et ignore la transparence),
  // Android masque les icônes « maskable ».
  const pleinBord = svgFavicon({ rayon: 0, echelle: 0.82 });

  const ecrire = async (rel, buf) => {
    await writeFile(path.join(PUBLIC, rel), buf);
    console.log(`  ${rel}  ${(buf.length / 1024).toFixed(1)} ko`);
  };

  await ecrire('favicon.svg', Buffer.from(arrondi));
  await ecrire('icons/favicon-32.png', await png(arrondi, 32));
  await ecrire('icons/favicon-16.png', await png(arrondi, 16));
  await ecrire('apple-touch-icon.png', await png(pleinBord, 180));
  await ecrire('icons/icon-192.png', await png(pleinBord, 192));
  await ecrire('icons/icon-512.png', await png(pleinBord, 512));

  // /favicon.ico reste demandé d'office par les navigateurs (et par les
  // agrégateurs de flux) : sans lui, une 404 à chaque visite.
  const ico = buildIco(
    await Promise.all(
      [16, 32, 48].map(async (taille) => ({ taille, buffer: await png(arrondi, taille) }))
    )
  );
  await ecrire('favicon.ico', ico);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
