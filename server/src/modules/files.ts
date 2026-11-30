import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomToken } from '../lib/crypto.js';
import { one, query } from '../lib/db.js';
import { allow, HttpError, idParam, logActivity, requireActor } from '../lib/http.js';
import { can } from '../lib/permissions.js';
import { currentTenant, multiTenant } from '../lib/tenant.js';

export function uploadDir() {
  const base = path.resolve(process.env.UPLOAD_DIR ?? 'uploads');
  if (!multiTenant()) return base;
  const tenant = currentTenant();
  if (!tenant) throw new Error('No company is selected for this file');
  return tenant.uploadDir ? path.join(base, 'tenants', tenant.uploadDir) : base;
}

/** Bytes in the company's folder. The folder holds files only, apart from other companies' under "tenants". */
export async function storedBytes() {
  const folder = uploadDir();
  const names = await readdir(folder).catch(() => [] as string[]);
  const sizes = await Promise.all(names.map((name) => stat(path.join(folder, name)).then((found) => (found.isFile() ? found.size : 0), () => 0)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** What a company gets when the operator has not set its own figure. */
export const defaultStorageMb = () => Number(process.env.TENANT_STORAGE_MB || 2048);

export async function assertStorageRoom() {
  if (!multiTenant()) return;
  const allowed = (currentTenant()?.storageMb || defaultStorageMb()) * 1024 * 1024;
  if ((await storedBytes()) >= allowed) throw new HttpError(413, 'Your company has used all its file storage. Delete some files or contact us.');
}

/** Writes an upload under a random name. The user's file name is only ever a label. */
export async function saveUpload(request: FastifyRequest) {
  await assertStorageRoom();
  const upload = await request.file();
  if (!upload) throw new HttpError(400, 'Choose a file');
  const storedName = randomToken();
  const target = path.join(uploadDir(), storedName);
  await mkdir(uploadDir(), { recursive: true });
  try {
    await pipeline(upload.file, createWriteStream(target));
    if (upload.file.truncated) throw new HttpError(413, 'The file is larger than 10 MB');
    // Counted again with the file in place, so that uploads sent together cannot all slip under.
    await assertStorageRoom();
  } catch (error) {
    await removeUpload(storedName);
    throw error;
  }
  return { storedName, name: path.basename(upload.filename).slice(0, 255), mimeType: upload.mimetype, size: (await stat(target)).size };
}

/** Deletes one stored upload. Stored names are generated here, never taken from a request. */
export const removeUpload = (storedName: string) => rm(path.join(uploadDir(), storedName), { force: true });

/** Always download, never render: an uploaded HTML file must not run on our origin. */
export function sendUpload(reply: FastifyReply, storedName: string, name: string) {
  reply.header('Content-Type', 'application/octet-stream');
  reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  return reply.send(createReadStream(path.join(uploadDir(), storedName)));
}

interface StoredFile {
  id: number;
  name: string;
  storedName: string;
  uploadedBy: number;
}

/** Staff with only "view own" see their own uploads; others are reported as missing. */
async function findVisible(request: FastifyRequest) {
  const actor = requireActor(request);
  const file = await one<StoredFile>(
    'SELECT id, name, stored_name AS "storedName", uploaded_by AS "uploadedBy" FROM files WHERE id = $1',
    [idParam(request)],
  );
  if (!file || (!can(actor, 'files', 'view') && !(can(actor, 'files', 'view_own') && file.uploadedBy === actor.id))) {
    throw new HttpError(404, 'File not found');
  }
  return file;
}

export async function fileRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    const actor = requireActor(request);
    const all = can(actor, 'files', 'view');
    if (!all && !can(actor, 'files', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
    return query(
      `SELECT f.id, f.name, f.size, f.created_at AS "createdAt",
         json_build_object('firstName', s.first_name, 'lastName', s.last_name) AS uploader
       FROM files f JOIN staff s ON s.id = f.uploaded_by
       WHERE $1::boolean OR f.uploaded_by = $2 ORDER BY f.id DESC`,
      [all, actor.id],
    );
  });

  app.post('/', { preHandler: allow('files', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const upload = await saveUpload(request);
    try {
      const file = await one(
        'INSERT INTO files (name, stored_name, mime_type, size, uploaded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, size',
        [upload.name, upload.storedName, upload.mimeType, upload.size, actor.id],
      );
      await logActivity(actor.id, 'file.uploaded', upload.name);
      return reply.code(201).send(file);
    } catch (error) {
      await removeUpload(upload.storedName);
      throw error;
    }
  });

  app.get('/:id/download', async (request, reply) => {
    const file = await findVisible(request);
    return sendUpload(reply, file.storedName, file.name);
  });

  app.delete('/:id', { preHandler: allow('files', 'delete') }, async (request) => {
    const file = await findVisible(request);
    await query('DELETE FROM files WHERE id = $1', [file.id]);
    await removeUpload(file.storedName);
    await logActivity(requireActor(request).id, 'file.deleted', file.name);
    return { ok: true };
  });
}
