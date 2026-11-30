// The company logo and the authorised signature. Only real PNG or JPEG pictures are accepted
// (never SVG, which can run code).
import { createReadStream } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { one, query } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { removeUpload, saveUpload, uploadDir } from './files.js';
import { pngWithin } from '../lib/guard.js';

const MAX_BYTES = 1024 * 1024;
const TYPES = [
  { type: 'image/png', magic: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { type: 'image/jpeg', magic: Buffer.from([0xff, 0xd8, 0xff]) },
];

/** Decides the type from the file's first bytes, not from its name or what the browser says. */
async function imageType(storedName: string) {
  const handle = await open(path.join(uploadDir(), storedName));
  try {
    const head = Buffer.alloc(8);
    await handle.read(head, 0, 8, 0);
    return TYPES.find((item) => head.subarray(0, item.magic.length).equals(item.magic))?.type;
  } finally {
    await handle.close();
  }
}

const current = async () => (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'logoFile'"))?.value;
const setting = (key: string, value: string) =>
  query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, value]);

/**
 * The authorised signature as a data URL, for printed documents. It is never served by an
 * address of its own: only someone who can already see a document gets it, as part of it.
 */
export async function authorisedSignature() {
  const rows = await query<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key IN ('signatureFile', 'signatureType')");
  const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  if (!stored.signatureFile) return null;
  const bytes = await readFile(path.join(uploadDir(), stored.signatureFile)).catch(() => null);
  return bytes ? `data:${stored.signatureType ?? 'image/png'};base64,${bytes.toString('base64')}` : null;
}

export async function logoRoutes(app: FastifyInstance) {
  const guard = { preHandler: allow('settings', 'edit') };

  app.get('/signature', guard, async () => ({ image: await authorisedSignature() }));

  app.post('/signature', guard, async (request) => {
    const previous = (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'signatureFile'"))?.value;
    const upload = await saveUpload(request);
    let type = upload.size <= MAX_BYTES ? await imageType(upload.storedName) : undefined;
    // A PNG's stated size is checked, as the PDF library reserves memory from it.
    if (type === 'image/png' && !pngWithin(await readFile(path.join(uploadDir(), upload.storedName)), 4000, 4000)) type = undefined;
    if (!type) {
      await removeUpload(upload.storedName);
      throw new HttpError(400, 'Choose a PNG or JPEG picture of at most 1 MB');
    }
    await setting('signatureFile', upload.storedName);
    await setting('signatureType', type);
    if (previous) await removeUpload(previous);
    await logActivity(requireActor(request).id, 'settings.signature_changed');
    return { ok: true };
  });

  app.delete('/signature', guard, async (request) => {
    const previous = (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'signatureFile'"))?.value;
    await query("DELETE FROM settings WHERE key IN ('signatureFile', 'signatureType')");
    if (previous) await removeUpload(previous);
    await logActivity(requireActor(request).id, 'settings.signature_removed');
    return { ok: true };
  });

  app.post('/logo', guard, async (request) => {
    const previous = await current();
    const upload = await saveUpload(request);
    const type = upload.size <= MAX_BYTES ? await imageType(upload.storedName) : undefined;
    if (!type) {
      await removeUpload(upload.storedName);
      throw new HttpError(400, 'Choose a PNG or JPEG picture of at most 1 MB');
    }
    await setting('logoFile', upload.storedName);
    await setting('logoType', type);
    if (previous) await removeUpload(previous);
    await logActivity(requireActor(request).id, 'settings.logo_changed');
    return { ok: true };
  });

  app.delete('/logo', guard, async (request) => {
    const previous = await current();
    await query("DELETE FROM settings WHERE key IN ('logoFile', 'logoType')");
    if (previous) await removeUpload(previous);
    await logActivity(requireActor(request).id, 'settings.logo_removed');
    return { ok: true };
  });
}

/** Public on purpose: documents opened through a private link show the logo too. */
export async function publicLogoRoutes(app: FastifyInstance) {
  app.get('/logo', async (_request, reply) => {
    const storedName = await current();
    if (!storedName) throw new HttpError(404, 'No logo');
    const type = (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'logoType'"))?.value ?? 'image/png';
    reply.header('Content-Type', type).header('Cache-Control', 'public, max-age=86400');
    return reply.send(createReadStream(path.join(uploadDir(), storedName)));
  });
}
