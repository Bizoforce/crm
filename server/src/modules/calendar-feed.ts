// A private calendar address each person can add to Google Calendar, Outlook or a phone.
// It carries their events, task due dates and reminders, and nothing else.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';

const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
const day = (date: string) => date.replaceAll('-', '');
const stamp = (moment: Date) => moment.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const nextDay = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);

const event = (uid: string, summary: string, when: string[]) => [
  'BEGIN:VEVENT',
  `UID:${uid}@crm`,
  `DTSTAMP:${stamp(new Date())}`,
  ...when,
  `SUMMARY:${escape(summary)}`,
  'END:VEVENT',
];

async function calendarFor(staffId: number) {
  const events = await query<{ id: number; title: string; from: string; to: string; startTime: string | null; endTime: string | null }>(
    `SELECT id, title, starts_on AS "from", ends_on AS "to", to_char(start_time, 'HH24MI') AS "startTime", to_char(end_time, 'HH24MI') AS "endTime" FROM events WHERE (is_public OR created_by = $1) AND ends_on > current_date - 90 LIMIT 500`,
    [staffId],
  );
  const tasks = await query<{ id: number; title: string; due: string }>(
    `SELECT t.id, t.title, t.due_date AS due FROM tasks t JOIN task_assignees a ON a.task_id = t.id
     WHERE a.staff_id = $1 AND t.status <> 'complete' AND t.due_date IS NOT NULL LIMIT 500`,
    [staffId],
  );
  const reminders = await query<{ id: number; text: string; at: Date }>(
    'SELECT id, text, remind_at AS at FROM reminders WHERE staff_id = $1 AND dismissed_at IS NULL LIMIT 500',
    [staffId],
  );
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CRM//Calendar//EN',
    'X-WR-CALNAME:CRM',
    // A time without a zone is read as local time by the calendar showing it.
    ...events.flatMap((item) =>
      event(
        `event-${item.id}`,
        item.title,
        item.startTime
          ? [`DTSTART:${day(item.from)}T${item.startTime}00`, `DTEND:${day(item.to)}T${item.endTime ?? item.startTime}00`]
          : [`DTSTART;VALUE=DATE:${day(item.from)}`, `DTEND;VALUE=DATE:${day(nextDay(item.to))}`],
      ),
    ),
    ...tasks.flatMap((item) => event(`task-${item.id}`, `Task due: ${item.title}`, [`DTSTART;VALUE=DATE:${day(item.due)}`])),
    ...reminders.flatMap((item) => event(`reminder-${item.id}`, `Reminder: ${item.text}`, [`DTSTART:${stamp(new Date(item.at))}`])),
    'END:VCALENDAR',
  ];
  return lines.join('\r\n');
}

export function calendarLinkRoutes(app: FastifyInstance) {
  app.post('/calendar-link', { preHandler: signedIn }, async (request) => {
    const actor = requireActor(request);
    const token = randomToken();
    await query('UPDATE staff SET calendar_token_hash = $2 WHERE id = $1', [actor.id, sha256(token)]);
    await logActivity(actor.id, 'calendar.link_created');
    return { path: `/api/public/calendar/${token}.ics` };
  });

  app.delete('/calendar-link', { preHandler: signedIn }, async (request) => {
    await query('UPDATE staff SET calendar_token_hash = NULL WHERE id = $1', [requireActor(request).id]);
    return { ok: true };
  });
}

export async function publicCalendarRoutes(app: FastifyInstance) {
  app.get('/:file', { config: { rateLimit: { max: 120, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const file = z.string().regex(/^[A-Za-z0-9_-]{43}\.ics$/).safeParse((request.params as { file: string }).file);
    const owner = file.success
      ? await one<{ id: number }>('SELECT id FROM staff WHERE calendar_token_hash = $1 AND active', [sha256(file.data.slice(0, -4))])
      : undefined;
    if (!owner) throw new HttpError(404, 'This calendar address is not valid');
    reply.header('Content-Type', 'text/calendar; charset=utf-8');
    return calendarFor(owner.id);
  });
}
