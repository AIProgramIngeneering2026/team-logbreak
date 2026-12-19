import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const docker = process.env.DOCKER_BIN ?? (existsSync('/Applications/Docker.app/Contents/Resources/bin/docker')
  ? '/Applications/Docker.app/Contents/Resources/bin/docker' : 'docker');
function run(args, quiet = false) {
  const result = spawnSync(docker, args, { encoding: 'utf8', timeout: 180_000 });
  if (result.status !== 0) throw new Error('docker command failed: ' + args.slice(0, 4).join(' '));
  if (!quiet && result.stdout.trim()) console.log(result.stdout.trim());
  return result.stdout.trim();
}
const compose = (args, quiet = false) => run(['compose', ...args], quiet);
const origin = process.env.PROOF_API_URL ?? 'http://127.0.0.1:3000';
const checks = [];
async function probe(path, expected) {
  const end = Date.now() + 60_000;
  do {
    try {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(5_000) });
      const body = await response.json();
      if (response.status === expected) {
        const check = { path, httpStatus: response.status, body };
        checks.push(check); console.log(JSON.stringify(check)); return;
      }
    } catch { /* Wait for PostgreSQL and the application's fresh pool connection. */ }
    await delay(500);
  } while (Date.now() < end);
  throw new Error('Expected health state did not appear: ' + path + ' ' + expected);
}
function identity(id) {
  return JSON.parse(run(['inspect', '--format', '{{json .State}}', id], true));
}
try {
  const id = compose(['ps', '-q', 'app'], true);
  assert.ok(id, 'Start the demo stack first');
  const before = identity(id);
  await probe('/health/ready', 200);
  compose(['exec', '-T', 'app', 'node', 'scripts/prove-p7-migration.mjs']);
  try {
    compose(['stop', 'db']);
    await probe('/health/ready', 503);
    await probe('/health/live', 200);
  } finally { compose(['start', 'db']); }
  await probe('/health/ready', 200);
  assert.equal(compose(['ps', '-q', 'app'], true), id);
  const after = identity(id);
  assert.equal(after.StartedAt, before.StartedAt);
  assert.equal(after.Pid, before.Pid);
  const summary = { verifiedAt: new Date().toISOString(), checks,
    sameAppContainer: true, sameAppStartedAt: true, sameAppPid: true };
  mkdirSync('.cache/p7', { recursive: true });
  writeFileSync('.cache/p7/stack-proof.json', JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ sameAppContainer: true, sameAppStartedAt: true, sameAppPid: true,
    evidence: '.cache/p7/stack-proof.json' }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
