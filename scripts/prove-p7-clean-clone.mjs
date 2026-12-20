import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const root = resolve('.');
const temporary = mkdtempSync(join(tmpdir(), 'logbreak-p7-clone-'));
const seed = join(temporary, 'candidate');
const clone = join(temporary, 'clone');
const project = 'p7clean' + randomUUID().slice(0, 8);
const docker = process.env.DOCKER_BIN ?? (existsSync('/Applications/Docker.app/Contents/Resources/bin/docker')
  ? '/Applications/Docker.app/Contents/Resources/bin/docker' : 'docker');
// Ensure Compose uses committed public demo defaults, not the caller's tokens.
const env = { ...process.env, APP_PORT: '0' };
for (const name of ['COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'EDITOR_TOKENS', 'POSTGRES_PASSWORD',
  'WEBSITE_API_BASE_URL', 'WEBSITE_API_ATTEMPT_TIMEOUT_MS', 'ALLOWED_SOURCE_IDS', 'DATABASE_URL']) delete env[name];
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) {
    console.error((result.stdout ?? '').slice(-5_000));
    console.error((result.stderr ?? '').slice(-2_000));
    throw new Error('Clean clone check failed: ' + command + ' ' + args.slice(0, 4).join(' '));
  }
  return result.stdout.trim();
}
const compose = (args) => run(docker, ['compose', '-p', project, ...args], clone);
function probe(path, status) {
  const code = `const r=await fetch('http://127.0.0.1:3000${path}');const body=await r.json();console.log(JSON.stringify({httpStatus:r.status,body}));if(r.status!==${status})process.exit(1)`;
  return JSON.parse(compose(['exec', '-T', 'app', 'node', '--input-type=module', '-e', code]));
}
let started = false;
try {
  // Make a disposable local candidate commit so this works before the user's
  // real commit. The source branch/history/index are never changed.
  const files = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  mkdirSync(seed);
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) {
    if (!existsSync(join(root, file))) continue;
    const data = readFileSync(join(root, file));
    hash.update(file + '\0').update(data);
    mkdirSync(dirname(join(seed, file)), { recursive: true });
    copyFileSync(join(root, file), join(seed, file));
  }
  run('git', ['init', '-q'], seed);
  run('git', ['add', '.'], seed);
  run('git', ['-c', 'user.name=P7 verification', '-c', 'user.email=p7@example.invalid', 'commit', '-qm', 'Local P7 verification candidate'], seed);
  run('git', ['clone', '--no-hardlinks', '-q', seed, clone]);
  assert.equal(existsSync(join(clone, '.env')), false);
  assert.equal(existsSync(join(clone, 'node_modules')), false);
  started = true;
  compose(['up', '--build', '-d', '--wait']);
  const ready = probe('/health/ready', 200);
  const id = compose(['ps', '-q', 'app']);
  const before = JSON.parse(run(docker, ['inspect', '--format', '{{json .State}}', id], clone));
  const coverage = compose(['exec', '-T', '-e', 'TEST_DATABASE_URL=postgres://logbreak:local-demo-password@db:5432/logbreak', 'app', 'npm', 'run', 'test:coverage']);
  const migration = JSON.parse(compose(['exec', '-T', 'app', 'node', 'scripts/prove-p7-migration.mjs']));
  let unavailable;
  let live;
  try {
    compose(['stop', 'db']);
    unavailable = probe('/health/ready', 503);
    live = probe('/health/live', 200);
  } finally { compose(['start', 'db']); }
  compose(['exec', '-T', 'app', 'node', '--input-type=module', '-e',
    "const end=Date.now()+60000;let ok=false;while(Date.now()<end){try{ok=(await fetch('http://127.0.0.1:3000/health/ready')).ok;if(ok)break}catch{}await new Promise(r=>setTimeout(r,500))}if(!ok)process.exit(1)"]);
  const restored = probe('/health/ready', 200);
  const after = JSON.parse(run(docker, ['inspect', '--format', '{{json .State}}', id], clone));
  assert.equal(compose(['ps', '-q', 'app']), id);
  assert.equal(after.StartedAt, before.StartedAt);
  assert.equal(after.Pid, before.Pid);
  compose(['down', '--volumes']);
  assert.equal(compose(['ps', '-q']), '');
  started = false;
  const summary = { verifiedAt: new Date().toISOString(), method: 'git clone of a disposable local candidate snapshot',
    sourceFilesSha256: hash.digest('hex'), noEnvFile: true, noHostNodeModules: true,
    ready, unavailable, live, restored, sameAppContainer: true, sameAppStartedAt: true, sameAppPid: true,
    migration, stoppedAndRemovedOwnDemoVolume: true };
  mkdirSync('.cache/p7', { recursive: true });
  writeFileSync('.cache/p7/clean-clone-proof.json', JSON.stringify(summary, null, 2) + '\n');
  writeFileSync('.cache/p7/clean-clone-coverage.log', coverage + '\n');
  console.log(JSON.stringify(summary, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  if (started) { try { compose(['down', '--volumes']); } catch { /* Do not hide original failure. */ } }
  rmSync(temporary, { recursive: true, force: true });
}
