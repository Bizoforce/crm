// Files, and staff comments, on a record. Whoever can see the record can read and add them;
// only the person who added one, or an administrator, removes it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { categoriesFor } from '../lib/document-categories.js';
import { HttpError, logActivity } from '../lib/http.js';
import type { Actor } from '../lib/permissions.js';
import { paramId, requireRecord, staffName, text, type Kind } from '../lib/records.js';
import { removeUpload, saveUpload, sendUpload } from './files.js';

// Column names are constants; nothing from a request reaches the SQL text.
const COLUMN = {
  customers: 'customer_id',
  leads: 'lead_id',
  projects: 'project_id',
  tasks: 'task_id',
  documents: 'document_id',
  contracts: 'contract_id',
  posts: 'post_id',
  employees: 'employee_id',
  candidates: 'candidate_id',
  vendors: 'vendor_id',
  purchase_orders: 'po_id',
} as const;
type Owner = keyof typeof COLUMN;

const category = z.string().max(40);

/** Only employees and candidates have kinds of document, each their own. */
function checkCategory(owner: Owner, value: string) {
  const allowed = categoriesFor(owner);
  if (!allowed.length) throw new HttpError(400, 'Only employees and candidates have document categories');
  if (!allowed.includes(value)) throw new HttpError(400, 'Choose one of the categories');
}

/** Checks that the signed-in person may see the record in the address, and says which it is. */
type Resolve = (request: FastifyRequest) => Promise<{ actor: Actor; recordId: number }>;

const list = (owner: Owner, recordId: number) =>
  query(
    // A file the customer sent through their portal names the contact instead.
    `SELECT a.id, a.name, a.size, a.created_at AS "createdAt", a.uploaded_by AS "uploadedBy", a.shared, a.resume, a.category,
       a.upload_link_id IS NOT NULL AS "byOwner",
       CASE WHEN a.upload_link_id IS NOT NULL THEN 'Sent by them on the upload link'
         ELSE COALESCE(${staffName('s')}, concat_ws(' ', k.first_name, k.last_name) || ' (customer)') END AS uploader
     FROM attachments a LEFT JOIN staff s ON s.id = a.uploaded_by LEFT JOIN contacts k ON k.id = a.uploaded_by_contact
     WHERE a.${COLUMN[owner]} = $1 ORDER BY a.id DESC`,
    [recordId],
  );

/** The activity log is read more widely than these records, so it does not name their files. */
const logName = (owner: Owner, name: string) => (owner === 'employees' || owner === 'candidates' ? 'a document' : name);

/** A file of this record only: another record's file id is reported as missing. */
async function find(owner: Owner, recordId: number, fileId: number) {
  const file = await one<{ id: number; name: string; storedName: string; uploadedBy: number | null; byOwner: boolean }>(
    `SELECT id, name, stored_name AS "storedName", uploaded_by AS "uploadedBy", upload_link_id IS NOT NULL AS "byOwner" FROM attachments WHERE id = $1 AND ${COLUMN[owner]} = $2`,
    [fileId, recordId],
  );
  if (!file) throw new HttpError(404, 'File not found');
  return file;
}

/**
 * Deletes a record, then its stored files. The rows go by cascade, so their names are read first;
 * nothing on disk is touched if the delete is refused.
 */
export async function deleteWithFiles<T>(owner: Owner, recordId: number, remove: () => Promise<T>) {
  const tasks = owner === 'projects' ? 'OR task_id IN (SELECT id FROM tasks WHERE project_id = $1)' : '';
  const files = await query<{ storedName: string }>(
    `SELECT stored_name AS "storedName" FROM attachments WHERE ${COLUMN[owner]} = $1 ${tasks}`,
    [recordId],
  );
  const result = await remove();
  await Promise.all(files.map((file) => removeUpload(file.storedName)));
  return result;
}

export function fileRoutesFor(app: FastifyInstance, base: string, owner: Owner, resolve: Resolve) {
  app.get(`${base}/attachments`, async (request) => list(owner, (await resolve(request)).recordId));

  app.post(`${base}/attachments`, async (request, reply) => {
    const { actor, recordId } = await resolve(request);
    // ?resume=1 marks the upload as the candidate's resume.
    const asked = z.object({ resume: z.literal('1').optional(), category: category.optional() }).parse(request.query);
    const resume = asked.resume === '1';
    if (asked.category) checkCategory(owner, asked.category);
    if (resume && owner !== 'candidates') throw new HttpError(400, 'Only a candidate has a resume');
    const upload = await saveUpload(request);
    try {
      await query(
        `INSERT INTO attachments (${COLUMN[owner]}, name, stored_name, size, uploaded_by, resume, category) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [recordId, upload.name, upload.storedName, upload.size, actor.id, resume, asked.category ?? ''],
      );
    } catch (error) {
      await removeUpload(upload.storedName);
      throw error;
    }
    await logActivity(actor.id, 'attachment.added', `${logName(owner, upload.name)} (${owner} #${recordId})`);
    return reply.code(201).send(await list(owner, recordId));
  });

  app.get(`${base}/attachments/:fileId`, async (request, reply) => {
    const { recordId } = await resolve(request);
    const file = await find(owner, recordId, paramId(request, 'fileId'));
    return sendUpload(reply, file.storedName, file.name);
  });

  /** Shows a file to the customer in their portal or hides it, or says whether it is a resume. */
  app.patch(`${base}/attachments/:fileId`, async (request) => {
    const { actor, recordId } = await resolve(request);
    const file = await find(owner, recordId, paramId(request, 'fileId'));
    const change = z
      .union([z.strictObject({ shared: z.boolean() }), z.strictObject({ resume: z.boolean() }), z.strictObject({ category })])
      .parse(request.body);
    if ('category' in change) {
      checkCategory(owner, change.category);
      await query('UPDATE attachments SET category = $2 WHERE id = $1', [file.id, change.category]);
      await logActivity(actor.id, 'attachment.category', `a document (${owner} #${recordId})`);
      return list(owner, recordId);
    }
    if ('resume' in change) {
      // Anyone who may change the candidate may say which file the resume is.
      if (owner !== 'candidates') throw new HttpError(400, 'Only a candidate has a resume');
      await query('UPDATE attachments SET resume = $2 WHERE id = $1', [file.id, change.resume]);
      await logActivity(actor.id, 'attachment.resume', `a document (${owner} #${recordId})`);
      return list(owner, recordId);
    }
    const { shared } = change;
    if (!actor.isAdmin && file.uploadedBy !== actor.id) throw new HttpError(403, 'Only the person who added a file can share it');
    if (!['customers', 'projects', 'documents', 'contracts'].includes(owner)) throw new HttpError(400, 'Customers never see these files');
    await query('UPDATE attachments SET shared = $2 WHERE id = $1', [file.id, shared]);
    await logActivity(actor.id, shared ? 'attachment.shared' : 'attachment.unshared', `${file.name} (${owner} #${recordId})`);
    return list(owner, recordId);
  });

  app.delete(`${base}/attachments/:fileId`, async (request) => {
    const { actor, recordId } = await resolve(request);
    const file = await find(owner, recordId, paramId(request, 'fileId'));
    // What the person sent in themselves may be removed by anyone who can edit their record.
    if (!actor.isAdmin && file.uploadedBy !== actor.id && !file.byOwner) throw new HttpError(403, 'Only the person who added a file can delete it');
    await query('DELETE FROM attachments WHERE id = $1', [file.id]);
    await removeUpload(file.storedName);
    await logActivity(actor.id, 'attachment.deleted', `${logName(owner, file.name)} (${owner} #${recordId})`);
    return list(owner, recordId);
  });
}

export const attachmentRoutes = (app: FastifyInstance, kind: Kind) =>
  fileRoutesFor(app, '/:id', kind, (request) => requireRecord(request, kind, 'read'));

export function commentRoutesFor(app: FastifyInstance, base: string, owner: 'documents' | 'contracts', resolve: Resolve) {
  const comments = (recordId: number) =>
    query(
      `SELECT c.id, c.body, c.created_at AS "createdAt", c.created_by AS "createdBy", ${staffName('s')} AS author
       FROM record_comments c LEFT JOIN staff s ON s.id = c.created_by WHERE c.${COLUMN[owner]} = $1 ORDER BY c.id DESC`,
      [recordId],
    );

  app.get(`${base}/comments`, async (request) => comments((await resolve(request)).recordId));

  app.post(`${base}/comments`, async (request) => {
    const { actor, recordId } = await resolve(request);
    const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
    await query(`INSERT INTO record_comments (${COLUMN[owner]}, body, created_by) VALUES ($1, $2, $3)`, [recordId, body, actor.id]);
    return comments(recordId);
  });

  app.delete(`${base}/comments/:commentId`, async (request) => {
    const { actor, recordId } = await resolve(request);
    const removed = await one(
      `DELETE FROM record_comments WHERE id = $1 AND ${COLUMN[owner]} = $2 AND ($3 OR created_by = $4) RETURNING id`,
      [paramId(request, 'commentId'), recordId, actor.isAdmin, actor.id],
    );
    if (!removed) throw new HttpError(404, 'Comment not found');
    return comments(recordId);
  });
}
