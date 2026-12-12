import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const updateEvidence = process.argv.includes('--update-evidence');
const output = join(root, updateEvidence ? 'artifacts/p6-regression' : '.cache/p6-regression');
const temporary = mkdtempSync(join(tmpdir(), 'logbreak-p6-proof-'));
const relative = 'src/website-feed-response.mjs';
const guard = /^[ \t]*if \(!withinWindow\) return invalidResponse\(\);[ \t]*$/gm;
const original = readFileSync(join(root, relative), 'utf8');
assert.equal([...original.matchAll(guard)].length, 1, 'Expected exactly one period guard');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
mkdirSync(output, { recursive: true });
try {
  for (const directory of ['src', 'support', 'migrations']) cpSync(join(root, directory), join(temporary, directory), { recursive: true });
  mkdirSync(join(temporary, 'test'));
  cpSync(join(root, 'test/website-feed.test.mjs'), join(temporary, 'test/website-feed.test.mjs'));
  const command = ['--test', '--test-reporter=spec',
    '--test-name-pattern=outside_period', 'test/website-feed.test.mjs'];
  const run = (logname) => {
    const result = spawnSync(process.execPath, command, { cwd: temporary, encoding: 'utf8', timeout: 15_000 });
    if (result.error) throw result.error;
    writeFileSync(join(output, logname), result.stdout + result.stderr);
    return result;
  };
  const mutated = original.replace(guard, '    // Regression probe: period validation disabled in this temporary copy.');
  writeFileSync(join(temporary, relative), mutated);
  const before = run('without-check.log');
  assert.equal(before.status, 1, 'Regression must fail when only the period guard is removed');
  assert.match(before.stdout + before.stderr, /AssertionError/);
  assert.match(before.stdout + before.stderr, /completed/);
  assert.match(before.stdout + before.stderr, /failed/);
  writeFileSync(join(temporary, relative), original);
  const after = run('with-check.log');
  assert.equal(after.status, 0, 'Identical regression test must pass with the period guard restored');
  writeFileSync(join(output, 'summary.json'), JSON.stringify({
    node: process.version,
    generatedAt: new Date().toISOString(),
    command: ['node', ...command].join(' '),
    scenario: 'HTTP 200 application/json contains a publication outside requested period',
    mutation: 'Remove only if (!withinWindow) return invalidResponse(); from a disposable copy',
    source: relative,
    withCheckSha256: sha256(original),
    withoutCheckSha256: sha256(mutated),
    withoutCheck: { exitCode: before.status, log: 'without-check.log' },
    withCheck: { exitCode: after.status, log: 'with-check.log' },
  }, null, 2) + '\n');
  console.log('Regression reproduced: without period guard = FAIL (1), with guard = PASS (0).');
  console.log(`Evidence directory: ${output}`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
