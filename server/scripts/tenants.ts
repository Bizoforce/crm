// Managing the companies of a multi-company installation from the server's command line.
//   npm run tenants -- list
//   npm run tenants -- suspend <slug>
//   npm run tenants -- activate <slug>
//   npm run tenants -- adopt <slug> <database> "<company name>"
//   npm run tenants -- delete <slug> --confirm <slug>      removes a switched-off company for good
//   npm run tenants -- legal set terms < terms.md          your terms of use (plain text)
//   npm run tenants -- legal set privacy < privacy.md      your privacy notice (plain text)
//   npm run tenants -- legal show
//   npm run tenants -- admin add <email>      prints a link to set up a super admin (or start one over)
//   npm run tenants -- admin remove <email>
//   npm run tenants -- admin list
import { text } from 'node:stream/consumers';
import { closePools } from '../src/lib/db.js';
import { inviteAdmin, listAdmins, removeAdmin, SETUP_HOURS } from '../src/lib/platform-admin.js';
import { adoptDatabase, deleteTenant, legalDocuments, listTenants, migratePlatform, setLegalDocument, setStatus } from '../src/lib/platform.js';
import { multiTenant, originFor } from '../src/lib/tenant.js';

if (!multiTenant()) throw new Error('Set MULTI_TENANT=yes first');
await migratePlatform();

const [command, ...rest] = process.argv.slice(2);
const [slug, database, name] = rest;
const usage = 'Usage: list | suspend <slug> | activate <slug> | adopt <slug> <database> "<name>" | delete <slug> --confirm <slug> | legal set terms|privacy < file | legal show | admin add|remove <email> | admin list';

try {
  if (command === 'list') {
    for (const tenant of await listTenants()) {
      console.log(`${tenant.slug.padEnd(24)} ${tenant.status.padEnd(10)} ${originFor(tenant.slug)}  ${tenant.name}  ${tenant.ownerEmail}`);
    }
  } else if (command === 'suspend' && slug) {
    await setStatus(slug, 'suspended');
    console.log(`${slug} is switched off. A running server notices within 10 seconds.`);
  } else if (command === 'activate' && slug) {
    await setStatus(slug, 'active');
    console.log(`${slug} is switched on.`);
  } else if (command === 'adopt' && slug && database && name) {
    await adoptDatabase(slug, database, name);
    console.log(`${slug} now uses the database ${database}: ${originFor(slug)}`);
  } else if (command === 'delete' && slug) {
    // The address typed twice: this cannot be undone.
    if (database !== '--confirm' || name !== slug) {
      throw new Error(`This removes ${slug}'s database and files for good. To go ahead: delete ${slug} --confirm ${slug}`);
    }
    await deleteTenant(slug);
    console.log(`${slug} has been removed. Backups already made still contain it until they expire.`);
  } else if (command === 'legal' && slug === 'set' && (database === 'terms' || database === 'privacy')) {
    if (process.stdin.isTTY) throw new Error(`Give the text as input: legal set ${database} < ${database}.md`);
    await setLegalDocument(database, await text(process.stdin));
    console.log(`The ${database} text is saved. Sign-up ${(await legalDocuments()) ? 'can now be used' : 'opens once both texts are set'}.`);
  } else if (command === 'legal' && slug === 'show') {
    const legal = await legalDocuments();
    console.log(legal ? `Version ${legal.version}\n\n--- Terms of use ---\n${legal.terms}\n\n--- Privacy notice ---\n${legal.privacy}` : 'Not both set yet, so sign-up is closed.');
  } else if (command === 'admin' && slug === 'add' && database) {
    const link = await inviteAdmin(database);
    console.log(`Open this within ${SETUP_HOURS} hours to choose a password and set up two-factor. Anyone with it can take the account:
${link}`);
  } else if (command === 'admin' && slug === 'remove' && database) {
    await removeAdmin(database);
    console.log(`${database} can no longer sign in.`);
  } else if (command === 'admin' && slug === 'list') {
    for (const admin of await listAdmins()) {
      console.log(`${admin.email.padEnd(32)} ${admin.ready ? 'ready' : 'link not used yet'}  ${admin.lastLoginAt?.toISOString() ?? 'never signed in'}`);
    }
  } else {
    console.log(usage);
    process.exitCode = 1;
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
await closePools();
