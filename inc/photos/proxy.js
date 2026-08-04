// Proxy des photos : `/photos/street/<fichier>.jpg` sert le contenu du bucket S3.
//
// Pourquoi un proxy plutôt que l'URL S3 en base :
//  - les URL stockées dans `lieux` redeviennent stables et indépendantes de
//    l'hébergeur — changer de bucket, de région ou revenir au disque local ne
//    demande plus de réécrire 42 000 documents ;
//  - le bucket peut rester privé, son nom et son endpoint n'apparaissent nulle
//    part côté navigateur ;
//  - c'est un chemin de notre domaine, donc cacheable par Cloudflare (et `.jpg`
//    fait partie des extensions qu'il met en cache par défaut).
//
// Le contenu est bien RELAYÉ (pas de redirection 302) : le navigateur ne voit
// jamais l'URL du bucket.
import { config } from '../core/config.js';
import { s3Enabled, s3Client, keyFromFile } from './storage.js';

// Un an. Le nom de fichier est stable (`<id>-<fournisseur>.jpg`) et son contenu
// ne change qu'à un re-téléchargement explicite — auquel cas il faut purger le
// cache CDN, c'est le prix de `immutable`.
const MAX_AGE = 31536000;
const CACHE = `public, max-age=${MAX_AGE}, immutable`;

// Un seul nom de fichier, jamais un chemin : bloque autant la traversée de
// répertoire que la lecture d'une clé arbitraire du bucket.
const FILE_RE = /^[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/;
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * Middleware Express monté sur `/photos/street/:file`, AVANT `express.static` —
 * sinon les fichiers encore présents en local masqueraient le bucket.
 * Sans S3 configuré, ou si l'objet n'existe pas, on passe la main (`next()`) et
 * le service statique répond comme avant : les deux modes cohabitent.
 */
export async function photoProxy(req, res, next) {
  const file = req.params.file || '';
  if (!s3Enabled() || !FILE_RE.test(file)) return next();

  try {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await s3Client();
    const out = await client.send(new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: keyFromFile(file),
      // Revalidation conditionnelle : un client qui a déjà l'image ne retélécharge
      // pas les octets, S3 répond 304 et on le relaie tel quel.
      ...(req.headers['if-none-match'] ? { IfNoneMatch: req.headers['if-none-match'] } : {}),
    }));

    res.set('Cache-Control', CACHE);
    // Deux en-têtes que Cloudflare lit en priorité sur Cache-Control, pour que
    // la durée de vie côté CDN ne dépende pas de ce que fait le navigateur.
    res.set('CDN-Cache-Control', CACHE);
    res.set('Cloudflare-CDN-Cache-Control', CACHE);
    res.set('Content-Type', out.ContentType || TYPES[file.split('.').pop().toLowerCase()] || 'image/jpeg');
    if (out.ETag) res.set('ETag', out.ETag);
    if (out.LastModified) res.set('Last-Modified', out.LastModified.toUTCString());
    if (out.ContentLength != null) res.set('Content-Length', String(out.ContentLength));

    out.Body.on('error', () => res.destroy());
    out.Body.pipe(res);
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 304) {
      res.set('Cache-Control', CACHE);
      res.set('CDN-Cache-Control', CACHE);
      res.set('Cloudflare-CDN-Cache-Control', CACHE);
      return res.status(304).end();
    }
    // Objet absent : peut-être encore sur le disque local (migration en cours).
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return next();
    console.warn(`⚠️  proxy photo ${file} : ${err.message}`);
    return next();
  }
}
