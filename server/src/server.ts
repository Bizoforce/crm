import { buildApp } from './app.js';
import { configProblems } from './lib/config.js';
import { migrate, pool, query } from './lib/db.js';
import { ensureAccess } from './lib/dbaccess.js';
import { forEachTenant, isBroken, markBroken, migratePlatform } from './lib/platform.js';
import { currentTenant, multiTenant } from './lib/tenant.js';
import { deliverQueued, mailConnected } from './lib/mail.js';
import { connectMail } from './lib/smtp.js';
import { runJobs } from './modules/jobs.js';

const problems = configProblems(process.env);
if (problems.length > 0) {
  console.error(`Not starting. Fix these settings:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

const report = (message: string) => app.log.error(message);
let app: Awaited<ReturnType<typeof buildApp>>;

/** What each company needs when the server starts. */
async function start() {
  await migrate();
  await query('DELETE FROM sessions WHERE expires_at < now()');
  // A message caught mid-send by a restart may or may not have gone, so a person decides.
  await query("UPDATE email_queue SET status = 'failed', error = 'Interrupted by a restart: check before sending again' WHERE status = 'sending'");
  await connectMail().catch((error) => app.log.error(error, 'Mail is not connected'));
}

/** Runs work for the one company, or for each of many. */
const everywhere = (work: () => Promise<unknown>, options?: Parameters<typeof forEachTenant>[2]) =>
  multiTenant() ? forEachTenant(work, report, options) : work().then(() => {});

/** A company whose database cannot be brought up to date is refused until it can be. */
async function bringUp() {
  const tenant = currentTenant();
  try {
    // Puts the company's database user and what it owns in order, also after a restore.
    if (tenant) await ensureAccess(tenant.database);
    await start();
    if (tenant) markBroken(tenant.slug, false);
  } catch (error) {
    if (tenant) markBroken(tenant.slug, true);
    throw error;
  }
}

app = await buildApp({ logger: true });
if (multiTenant()) await migratePlatform();
await everywhere(bringUp, { kind: 'starting', limit: 10 * 60_000 });
// Only this computer can connect unless HOST says otherwise. HTTPS comes from a proxy in front.
await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT ?? 4101) });

const timers = [
  setInterval(() => everywhere(() => deliverQueued(), { kind: 'sending mail', limit: 2 * 60_000 }).catch((error) => app.log.error(error)), 30 * 1000),
];

// Scheduled work runs inside the API. Each job is safe to run again.
const tick = async () => {
  if (multiTenant()) {
    // Companies that failed to update are tried again.
    await forEachTenant(async (tenant) => (isBroken(tenant.slug) ? bringUp() : undefined), report, { kind: 'retrying', includeBroken: true });
  }
  await everywhere(
    async () => {
      // A company made since the server started has no mail connection yet.
      if (multiTenant() && !mailConnected()) await connectMail().catch((error) => app.log.error(error, 'Mail is not connected'));
      (await runJobs()).forEach(report);
    },
    { kind: 'scheduled work' },
  );
};
const runTick = () => tick().catch((error) => app.log.error(error));
timers.push(setInterval(runTick, 15 * 60 * 1000));

// Finish requests in progress when the host asks the server to stop.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    timers.forEach(clearInterval);
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

// Not waited for: a slow mail server must not hold up the timer or the stop signals above.
void runTick();
