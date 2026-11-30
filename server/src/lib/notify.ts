import { query } from './db.js';
import { queueEmail } from './mail.js';
import { webOrigin } from './tenant.js';

/**
 * Adds an in-app notification for active staff. With a dedupeKey each person is told once.
 * With `email`, those who asked for it on their profile are also emailed.
 * A failure here is logged and swallowed: it must not undo the action being reported.
 */
export async function notify(
  staffIds: (number | null | undefined)[],
  text: string,
  href: string,
  options: { except?: number; dedupeKey?: string; email?: boolean } = {},
) {
  const ids = [...new Set(staffIds.filter((value): value is number => !!value && value !== options.except))];
  if (ids.length === 0) return;
  try {
    const told = await query<{ id: number }>(
      `INSERT INTO notifications (staff_id, text, href, dedupe_key)
       SELECT s.id, $2, $3, $4 FROM staff s WHERE s.id = ANY($1) AND s.active
       ON CONFLICT (staff_id, dedupe_key) DO NOTHING RETURNING staff_id AS id`,
      [ids, text.slice(0, 300), href, options.dedupeKey ?? null],
    );
    if (!options.email || told.length === 0) return;
    const wanting = await query<{ email: string; name: string }>(
      'SELECT email, first_name AS name FROM staff WHERE id = ANY($1) AND email_notifications',
      [told.map((row) => row.id)],
    );
    for (const person of wanting) {
      await queueEmail('staff_notification', person.email, { name: person.name, text: text.slice(0, 300), url: `${webOrigin()}${href}` });
    }
  } catch (error) {
    console.error('Could not add a notification', error);
  }
}
