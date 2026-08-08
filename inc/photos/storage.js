// Stockage des photos : objet S3-compatible, ou disque local en repli.
//
// Un seul point d'écriture pour tout le projet (chaîne street-level, vue
// aérienne, script de migration). Les deux modes exposent la même chose :
// `putPhoto()` renvoie l'URL à écrire en base : de sorte que le reste du code
// n'a pas à savoir où l'image atterrit.
//
// **S3 n'est pas obligatoire.** Tant que les quatre variables indispensables
// (endpoint, bucket, clé, secret) ne sont pas toutes renseignées, on écrit dans
// `public/photos/street` comme avant : l'application doit rester fonctionnelle
// sur une machine sans stockage objet, et les URL déjà en base (`/photos/...`)
// continuent d'être servies par Express dans les deux cas.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../core/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_DIR = path.join(__dirname, '..', '..', 'public', 'photos', 'street');
export const LOCAL_PREFIX = '/photos/street';

const s3conf = config.s3;

/** Le stockage objet est-il configuré ? (les 4 champs indispensables) */
export const s3Enabled = () =>
  !!(s3conf.endpoint && s3conf.bucket && s3conf.accessKeyId && s3conf.secretAccessKey);

export const storageMode = () => (s3Enabled() ? 's3' : 'local');

/** `osm:n123` → `osm-n123` : utilisable tel quel dans un nom de fichier ou une clé. */
export const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '-');

/** Nom de fichier d'une vue : identique dans les deux modes, d'où la migration triviale. */
export const fileFor = (id, provider) => `${safeName(id)}-${provider}.jpg`;

/** Clé S3 d'un nom de fichier : `<prefix>/<fichier>`. */
export const keyFromFile = (file) => `${s3conf.prefix ? `${s3conf.prefix}/` : ''}${file}`;

/** Clé S3 d'une vue : `<prefix>/<id>-<fournisseur>.jpg`. */
export const keyFor = (id, provider) => keyFromFile(fileFor(id, provider));

/**
 * URL écrite en base et servie au navigateur : TOUJOURS le chemin local
 * `/photos/street/<fichier>`, quel que soit le mode de stockage. Quand S3 est
 * actif, ce chemin est relayé vers le bucket par `inc/photos/proxy.js`.
 * Conséquence voulue : la base ne mentionne aucun hébergeur, et changer de
 * stockage ne demande pas de réécrire les documents.
 */
export const proxyUrl = (file) => `${LOCAL_PREFIX}/${file}`;

/* --------------------------------- S3 ----------------------------------- */
// Le client est créé à la première écriture : sans configuration S3, le SDK
// n'est jamais chargé.
let clientPromise = null;

export async function s3Client() {
  return await getClient();
}

async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      return new S3Client({
        endpoint: s3conf.endpoint,
        region: s3conf.region,
        forcePathStyle: s3conf.forcePathStyle,
        credentials: {
          accessKeyId: s3conf.accessKeyId,
          secretAccessKey: s3conf.secretAccessKey,
        },
      });
    })();
  }
  return clientPromise;
}

/**
 * URL publique d'une clé. `S3_PUBLIC_BASE_URL` a toujours le dernier mot (c'est
 * là qu'on met un CDN ou un domaine perso) ; sinon on la déduit de l'endpoint,
 * en style « path » ou « virtual-host » selon la configuration.
 */
export function publicUrl(key) {
  if (s3conf.publicBaseUrl) return `${s3conf.publicBaseUrl}/${key}`;
  const endpoint = s3conf.endpoint.replace(/\/+$/, '');
  if (s3conf.forcePathStyle) return `${endpoint}/${s3conf.bucket}/${key}`;
  try {
    const u = new URL(endpoint);
    return `${u.protocol}//${s3conf.bucket}.${u.host}/${key}`;
  } catch {
    return `${endpoint}/${s3conf.bucket}/${key}`;
  }
}

/**
 * Écrit une vue et renvoie de quoi la référencer en base.
 * @param {string} id id du lieu
 * @param {string} provider 'panoramax' | 'mapillary' | 'aerien' …
 * @param {Buffer} buffer JPEG
 * @returns {Promise<{url:string, storage:'s3'|'local'}>} l'URL est le chemin
 *   proxy dans les deux cas ; `storage` dit où sont réellement les octets.
 */
export async function putPhoto(id, provider, buffer) {
  const file = fileFor(id, provider);
  if (!s3Enabled()) {
    await fs.mkdir(LOCAL_DIR, { recursive: true });
    await fs.writeFile(path.join(LOCAL_DIR, file), buffer);
    return { url: proxyUrl(file), storage: 'local' };
  }
  await putObject(keyFromFile(file), buffer);
  return { url: proxyUrl(file), storage: 's3' };
}

/** Écrit un objet à une clé donnée (utilisé aussi par la migration). */
export async function putObject(key, buffer, contentType = 'image/jpeg') {
  const [{ PutObjectCommand }, client] = await Promise.all([
    import('@aws-sdk/client-s3'),
    getClient(),
  ]);
  await client.send(new PutObjectCommand({
    Bucket: s3conf.bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    CacheControl: s3conf.cacheControl,
    ...(s3conf.acl ? { ACL: s3conf.acl } : {}),
  }));
  return publicUrl(key);
}

/**
 * Efface une vue, désignée par l'URL écrite en base (`/photos/street/<fichier>`).
 *
 * N'est appelé que pour les photos **téléversées depuis le tableau de bord** :
 * celles-là n'existent nulle part ailleurs, les supprimer de la fiche sans
 * supprimer les octets ne laisserait qu'un objet que plus rien ne référence.
 * Le nom de fichier est validé comme dans le proxy : un nom, jamais un chemin.
 * @returns {Promise<boolean>} false si l'URL n'est pas une URL de photo d'ici
 */
export async function supprimerPhoto(url) {
  const m = /^\/photos\/street\/([A-Za-z0-9._-]+)$/.exec(String(url || ''));
  if (!m) return false;
  const file = m[1];
  if (!s3Enabled()) {
    await fs.rm(path.join(LOCAL_DIR, file), { force: true });
    return true;
  }
  const [{ DeleteObjectCommand }, client] = await Promise.all([
    import('@aws-sdk/client-s3'),
    getClient(),
  ]);
  await client.send(new DeleteObjectCommand({ Bucket: s3conf.bucket, Key: keyFromFile(file) }));
  return true;
}

/** L'objet existe-t-il déjà ? (reprise d'une migration interrompue) */
export async function objectExists(key) {
  const [{ HeadObjectCommand }, client] = await Promise.all([
    import('@aws-sdk/client-s3'),
    getClient(),
  ]);
  try {
    await client.send(new HeadObjectCommand({ Bucket: s3conf.bucket, Key: key }));
    return true;
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') return false;
    throw err;
  }
}

/**
 * Vérifie la configuration : écrit un petit objet de test, le relit par HTTP
 * public, puis le supprime. Dit précisément ce qui cloche : l'erreur la plus
 * fréquente n'est pas l'authentification mais un bucket privé, où l'écriture
 * réussit et l'affichage échoue.
 * @returns {Promise<{ok:boolean, etapes:string[]}>}
 */
export async function checkStorage() {
  const etapes = [];
  if (!s3Enabled()) {
    etapes.push('⚪ S3 non configuré : les photos vont sur le disque local (public/photos/street)');
    return { ok: false, etapes };
  }
  const key = `${s3conf.prefix ? `${s3conf.prefix}/` : ''}.verification-picnic.txt`;
  const url = publicUrl(key);
  try {
    await putObject(key, Buffer.from(`picnic ${new Date().toISOString()}\n`), 'text/plain');
    etapes.push(`🟢 écriture OK : bucket « ${s3conf.bucket} » sur ${s3conf.endpoint}`);
  } catch (err) {
    etapes.push(`🔴 écriture REFUSÉE : ${err.name || 'erreur'}: ${err.message}`);
    if (/ACL|AccessControlList/i.test(err.message)) {
      etapes.push('   → cet hébergeur refuse les ACL : mettre S3_ACL= (vide) dans .env');
    }
    return { ok: false, etapes };
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (res.ok) etapes.push(`🟢 lecture publique OK : ${url}`);
    else {
      etapes.push(`🔴 lecture publique HTTP ${res.status} : ${url}`);
      etapes.push('   → le bucket n\'est pas public : les photos ne s\'afficheront pas.');
      etapes.push('   → rendre le bucket public, ou servir via un CDN et renseigner S3_PUBLIC_BASE_URL.');
    }
  } catch (err) {
    etapes.push(`🔴 lecture publique impossible : ${err.message} (${url})`);
  }
  try {
    const [{ DeleteObjectCommand }, client] = await Promise.all([
      import('@aws-sdk/client-s3'),
      getClient(),
    ]);
    await client.send(new DeleteObjectCommand({ Bucket: s3conf.bucket, Key: key }));
    etapes.push('🟢 suppression OK (objet de test retiré)');
  } catch (err) {
    etapes.push(`🟡 suppression du test impossible : ${err.message} (sans gravité)`);
  }
  return { ok: etapes.every((e) => !e.startsWith('🔴')), etapes };
}
