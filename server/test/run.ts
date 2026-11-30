// Runs each test file in its own new, empty schema of a separate test database.
// Nothing is reset or dropped, and development data is never touched.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const url = process.env.TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must point to a database ending in _test');

let failed = false;
for (const file of readdirSync('test').filter((name) => name.endsWith('.test.ts'))) {
  const env = { ...process.env, DATABASE_URL: url, DB_SCHEMA: `run_${Date.now()}`, UPLOAD_DIR: 'uploads-test', MULTI_TENANT: 'no' };
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-timeout=120000', `test/${file}`], { env, stdio: 'inherit' });
  failed ||= result.status !== 0;
}
process.exit(failed ? 1 : 0);
