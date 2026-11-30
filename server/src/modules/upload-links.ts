// Private upload links. Staff make one for an employee or a candidate and pass it on; whoever
// holds it can add documents to that one record, by category, and see only the names of what was
// added through it. Nothing can be read back or downloaded.
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { companyName } from '../lib/mail.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query, transaction } from '../lib/db.js';
import { SELF_UPLOAD } from '../lib/document-categories.js';
import { HttpError, logActivity } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import type { Actor } from '../lib/permissions.js';
import { webOrigin } from '../lib/tenant.js';
import { removeUpload, saveUpload, uploadDir } from './files.js';

const DAYS = 7;
const MOST_FILES = 30;

type Owner = 'employees' | 'candidates';
const COLUMN = { employees: 'employee_id', candidates: 'candidate_id' } as const;
type Resolve = (request: FastifyRequest) => Promise<{ actor: Actor; recordId: number }>;

/** The staff side, on a record the person may edit. */
export function uploadLinkRoutes(app: FastifyInstance, base: string, owner: Owner, resolve: Resolve) {
  const current = (recordId: number) =>
    one<{ expiresAt: Date }>(
      `SELECT expires_at AS "expiresAt" FROM upload_links
       WHERE ${COLUMN[owner]} = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1`,
      [recordId],
    );
  const revoke = (recordId: number) => query(`UPDATE upload_links SET revoked_at = now() WHERE ${COLUMN[owner]} = $1 AND revoked_at IS NULL`, [recordId]);

  app.get(`${base}/upload-link`, async (request) => ({ expiresAt: (await current((await resolve(request)).recordId))?.expiresAt ?? null }));

  /** A new link. Any earlier one stops working. The address is given once: only its hash is kept. */
  app.post(`${base}/upload-link`, async (request, reply) => {
    const { actor, recordId } = await resolve(request);
    const token = randomToken();
    await revoke(recordId);
    await query(
      `INSERT INTO upload_links (token_hash, ${COLUMN[owner]}, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
      [sha256(token), recordId, actor.id, DAYS],
    );
    await logActivity(actor.id, 'upload_link.created', `${owner} #${recordId}`);
    // After #, so that opening the page does not put the key in any server's log.
    return reply.code(201).send({ url: `${webOrigin()}/upload#${token}`, expiresAt: (await current(recordId))!.expiresAt });
  });

  app.delete(`${base}/upload-link`, async (request) => {
    const { actor, recordId } = await resolve(request);
    await revoke(recordId);
    await logActivity(actor.id, 'upload_link.revoked', `${owner} #${recordId}`);
    return { ok: true };
  });
}

interface Link {
  id: number;
  owner: Owner;
  recordId: number;
  firstName: string;
  createdBy: number | null;
  expiresAt: Date;
}

/** The link whose key came with the request. Never 401: that would send the visitor to sign in. */
async function linkFor(request: FastifyRequest) {
  const key = request.headers['x-upload-key'];
  const found =
    typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(key)
      ? await one<Link>(
          `SELECT l.id, l.created_by AS "createdBy", l.expires_at AS "expiresAt",
             CASE WHEN l.employee_id IS NULL THEN 'candidates' ELSE 'employees' END AS owner,
             COALESCE(l.employee_id, l.candidate_id) AS "recordId",
             COALESCE(s.first_name, split_part(c.name, ' ', 1)) AS "firstName"
           FROM upload_links l LEFT JOIN staff s ON s.id = l.employee_id LEFT JOIN candidates c ON c.id = l.candidate_id
           WHERE l.token_hash = $1 AND l.revoked_at IS NULL AND l.expires_at > now() AND (l.employee_id IS NULL OR s.active)`,
          [sha256(key)],
        )
      : undefined;
  if (!found) throw new HttpError(404, 'This link has expired or been turned off. Ask for a new one.');
  return found;
}

const sent = (linkId: number) =>
  query(
    'SELECT category, name, size, created_at AS "createdAt" FROM attachments WHERE upload_link_id = $1 ORDER BY id',
    [linkId],
  );

// What the first bytes must be, by the ending of the name. Nothing that could run is taken.
const KINDS: Record<string, number[]> = {
  pdf: [0x25, 0x50, 0x44, 0x46],
  jpg: [0xff, 0xd8, 0xff],
  jpeg: [0xff, 0xd8, 0xff],
  png: [0x89, 0x50, 0x4e, 0x47],
  doc: [0xd0, 0xcf, 0x11, 0xe0],
  docx: [0x50, 0x4b, 0x03, 0x04],
};

async function isDocument(storedName: string, name: string) {
  const magic = KINDS[name.split('.').pop()!.toLowerCase()];
  if (!magic) return false;
  const handle = await open(path.join(uploadDir(), storedName));
  try {
    const head = Buffer.alloc(magic.length);
    await handle.read(head, 0, magic.length, 0);
    return head.equals(Buffer.from(magic));
  } finally {
    await handle.close();
  }
}

/** The visitor's side: no sign-in, only the key. */
export async function publicUploadRoutes(app: FastifyInstance) {
  app.get('/', { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const link = await linkFor(request);
    reply.header('Cache-Control', 'no-store');
    return {
      company: await companyName(),
      firstName: link.firstName,
      expiresAt: link.expiresAt,
      categories: SELF_UPLOAD[link.owner],
      files: await sent(link.id),
    };
  });

  app.post('/', { config: { rateLimit: { max: 40, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const link = await linkFor(request);
    const { category } = z.object({ category: z.string().max(40) }).parse(request.query);
    if (!SELF_UPLOAD[link.owner].includes(category)) throw new HttpError(400, 'Choose one of the kinds shown');
    const upload = await saveUpload(request);
    try {
      if (!(await isDocument(upload.storedName, upload.name))) {
        throw new HttpError(400, 'Send a PDF, a Word file, or a JPG or PNG picture');
      }
      await transaction(async (client) => {
        // Counted under a lock, so that files sent together cannot all slip under the limit.
        await client.query('SELECT 1 FROM upload_links WHERE id = $1 FOR UPDATE', [link.id]);
        const { rows } = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM attachments WHERE upload_link_id = $1', [link.id]);
        if (rows[0].count >= MOST_FILES) throw new HttpError(409, `This link has taken ${MOST_FILES} files. Ask for a new one.`);
        await client.query(
          `INSERT INTO attachments (${COLUMN[link.owner]}, name, stored_name, size, category, resume, upload_link_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [link.recordId, upload.name, upload.storedName, upload.size, category, category === 'Resume', link.id],
        );
      });
    } catch (error) {
      await removeUpload(upload.storedName);
      throw error;
    }
    await logActivity(null, 'upload_link.file', `${link.owner} #${link.recordId}`);
    // Whoever made the link hears of it once a day, not once for every file.
    await notify(
      [link.createdBy],
      `${link.firstName} added documents through the upload link`,
      link.owner === 'employees' ? `/employees/${link.recordId}` : `/resources/${link.recordId}`,
      { dedupeKey: `upload-${link.id}-${new Date().toISOString().slice(0, 10)}` },
    );
    return reply.code(201).send(await sent(link.id));
  });
}
