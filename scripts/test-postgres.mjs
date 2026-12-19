import { spawnSync } from 'node:child_process';

if (!process.env.TEST_DATABASE_URL) {
  console.error('Set TEST_DATABASE_URL to a disposable PostgreSQL database');
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ['--test', 'test/postgres-store.test.mjs'], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
