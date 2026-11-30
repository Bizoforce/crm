// The number of people a company may have signed up to work in it, when the operator has set one.
import { one } from './db.js';
import { HttpError } from './http.js';
import { currentTenant, multiTenant, tenantKey } from './tenant.js';

// One company's additions are made one after another, so that two cannot take the last place
// together. There is one API process.
const queues = new Map<string, Promise<unknown>>();

/** Runs work that adds this many active users, refusing if they would pass the limit. */
export function withSeats<Result>(adding: number, work: () => Promise<Result>): Promise<Result> {
  const most = multiTenant() ? currentTenant()?.maxUsers : null;
  if (!most || adding <= 0) return work();
  const run = (queues.get(tenantKey()) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const { count } = (await one<{ count: number }>('SELECT count(*)::int AS count FROM staff WHERE active'))!;
      if (count + adding > most) {
        throw new HttpError(409, `Your company may have ${most} active users and has ${count}. Deactivate someone or contact us.`);
      }
      return work();
    });
  queues.set(tenantKey(), run);
  return run;
}
