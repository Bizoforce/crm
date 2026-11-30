// Saves the database and uploaded files into backups/<time>/. With --check it also restores
// the dump into a new, separate database and counts rows, to prove the backup is usable.
// Nothing existing is ever overwritten or dropped.
import { spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const folder = path.join(root, 'backups', stamp);
mkdirSync(folder, { recursive: true });
const dump = path.join(folder, 'crm.dump');

function docker(args: string[], stdio: [number | 'ignore', number | 'pipe', 'inherit']) {
  const result = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', ...args], { cwd: root, stdio, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Failed: ${args[0]}`);
  return result.stdout ?? '';
}

const out = openSync(dump, 'w');
docker(['pg_dump', '-U', 'crm', '-Fc', 'crm'], ['ignore', out, 'inherit']);
closeSync(out);
if (statSync(dump).size === 0) throw new Error('The database dump is empty');

const uploads = path.resolve(import.meta.dirname, '..', process.env.UPLOAD_DIR ?? 'uploads');
if (existsSync(uploads)) cpSync(uploads, path.join(folder, 'uploads'), { recursive: true });
console.log(`Backup written to ${folder} (${statSync(dump).size} bytes)`);

if (process.argv.includes('--check')) {
  const name = `crm_restore_check_${Date.now()}`;
  docker(['createdb', '-U', 'crm', name], ['ignore', 'pipe', 'inherit']);
  const input = openSync(dump, 'r');
  docker(['pg_restore', '-U', 'crm', '-d', name, '--exit-on-error'], [input, 'pipe', 'inherit']);
  closeSync(input);
  const sql = "SELECT (SELECT count(*) FROM staff), (SELECT count(*) FROM customers), (SELECT count(*) FROM documents), (SELECT count(*) FROM schema_migrations)";
  const count = (database: string) => docker(['psql', '-U', 'crm', '-d', database, '-tAc', sql], ['ignore', 'pipe', 'inherit']).trim();
  const live = count('crm');
  const restored = count(name);
  console.log(`Restored into ${name}. staff|customers|documents|migrations: live ${live}, restored ${restored}`);
  if (live !== restored) throw new Error('The restored counts do not match');
  console.log(`Restore check passed. Remove the check database when you no longer want it: docker compose exec postgres dropdb -U crm ${name}`);
}
