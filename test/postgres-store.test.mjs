import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresJobStore, migratePostgres } from '../src/postgres-job-store.mjs';
import { createStore } from '../src/postgres-job-store-runtime.mjs';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';
import { startServer } from '../src/server.mjs';
import { createApiServer, tokenAuthenticator } from '../src/http-api.mjs';
import { mockAgent } from '../src/analysis.mjs';
import { transferSqlite } from '../scripts/migrate-sqlite-to-postgres.mjs';
import { startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

const databaseUrl = process.env.TEST_DATABASE_URL;
const pgTest = (name, fn) => test(name, { skip: !databaseUrl && 'Set TEST_DATABASE_URL to run real PostgreSQL integration' }, fn);
const parameters = { editorId: 'demo-editor', idempotencyKey: 'key', from: '2026-12-19', to: '2026-12-19', sourceIds: ['website'], correlationId: 'creation-123' };
const sources = [{ id: 'website', type: 'website', url: 'https://brand.example/', entries: [{
  pageId: 'demo', canonicalUrl: 'https://brand.example/demo', publishedAt: '2026-12-19T12:00:00Z', attributes: { brand: 'Demo Brand' },
}] }];

async function fixture(t) {
  const { default: pg } = await import('pg');
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const schema = 'p7_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const connectionString = url.href;
  const stores = [];
  async function open(options) {
    const store = await PostgresJobStore.open(connectionString, options);
    stores.push(store);
    return store;
  }
  t.after(async () => {
    for (const store of stores) await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return { open, connectionString, track: (store) => stores.push(store) };
}

async function httpFixture(t, store, onEvent = () => {}) {
  const server = await startServer({ store, tokens: { 'local-demo-token': 'demo-editor' }, allowedSourceIds: ['website'], port: 0, onEvent });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (path, options = {}) => {
    const response = await fetch(origin + path, { ...options, headers: { authorization: 'Bearer local-demo-token', ...options.headers } });
    return { status: response.status, body: await response.json() };
  };
}

pgTest('PostgreSQL: migrations, concurrent idempotency across connections, conflict, editor isolation, expiry', async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  const a = await f.open({ now: () => now });
  const b = await f.open({ now: () => now });
  await Promise.all([migratePostgres(a.pool), migratePostgres(b.pool)]);
  const versions = (await a.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version);
  assert.deepEqual(versions, readdirSync(new URL('../migrations/postgres/', import.meta.url)).filter((n) => n.endsWith('.sql')).sort().map((n) => n.split('_')[0]));
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).createJob(parameters)));
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(new Set(results.map((r) => r.job.id)).size, 1);
  const id = results[0].job.id;
  assert.equal((await a.pool.query('SELECT creation_correlation_id FROM jobs WHERE id=$1', [id])).rows[0].creation_correlation_id, parameters.correlationId);
  await assert.rejects(a.createJob({ ...parameters, to: '2026-12-20' }), { code: 'idempotency_conflict' });
  assert.equal(await b.getJob({ editorId: 'another', jobId: id }), null);
  assert.equal((await b.createJob({ ...parameters, editorId: 'another' })).created, true);
  assert.equal((await a.createJob({ ...parameters, correlationId: 'replay' })).job.id, id);
  const manySources = { ...parameters, idempotencyKey: 'canonical', sourceIds: ['website', 'telegram'] };
  const canonical = await a.createJob(manySources);
  assert.equal((await b.createJob({ ...manySources, sourceIds: ['telegram', 'website'] })).job.id, canonical.job.id);
  now += 86_400_000;
  assert.equal((await a.createJob(parameters)).created, true);
  assert.equal(await a.health(), true);
});

pgTest('PostgreSQL: two workers claim once, recovery leaves active worker alone, abandoned claim fails safely', async (t) => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  const created = await a.createJob(parameters);
  let started;
  let release;
  const ready = new Promise((resolve) => { started = resolve; });
  const resume = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const dispatcher = { async run(job) { calls++; job.start(); started(); await resume; job.process(); job.finish({ items: [], sourceFailures: [] }); } };
  const events = [];
  const recoveredEvents = [];
  const work = a.runNext(dispatcher, { onEvent: (e) => events.push(e) });
  await ready;
  try {
    assert.equal(await b.runNext(dispatcher), null);
    await b.recoverInterrupted({ onEvent: (e) => recoveredEvents.push(e) });
    assert.equal(recoveredEvents.length, 0, 'active worker must not be reported interrupted');
    assert.equal((await b.getJob({ editorId: parameters.editorId, jobId: created.job.id })).status, 'collecting');
  } finally { release(); }
  assert.equal((await work).status, 'completed');
  assert.equal(calls, 1);
  assert.equal(events[0].correlationId, parameters.correlationId);
  assert.equal(events[1].outcome, 'completed');
  await b.pool.query("UPDATE jobs SET status='processing' WHERE id=$1", [created.job.id]);
  await b.recoverInterrupted({ onEvent: (e) => recoveredEvents.push(e) });
  await b.recoverInterrupted({ onEvent: (e) => recoveredEvents.push(e) });
  assert.equal(recoveredEvents.length, 1, 'repeated recovery must not duplicate events');
  assert.deepEqual({ ...recoveredEvents[0], time: undefined }, {
    time: undefined, event: 'job_finished', level: 'error', operation: 'collect_job',
    jobId: created.job.id, correlationId: parameters.correlationId, outcome: 'failed', failureCode: 'job_interrupted',
  });
  const recovered = await a.getJob({ editorId: parameters.editorId, jobId: created.job.id });
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.result.code, 'job_interrupted');
});

pgTest('PostgreSQL: SQLite transfer preserves HTTP result, replay, correlation and rolls back a conflicting import', async (t) => {
  const f = await fixture(t);
  const target = await f.open();
  const dir = mkdtempSync(join(tmpdir(), 'p7-transfer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'old.sqlite');
  const old = new SqliteJobStore(filename);
  const { job } = old.createJob(parameters);
  await old.runNext({ async run(j) { j.start(); j.process(); j.finish({ items: [{ brand: 'Imported Brand' }], sourceFailures: [] }); } });
  const before = old.getJob({ editorId: parameters.editorId, jobId: job.id });
  old.close();
  assert.deepEqual(await transferSqlite(filename, target), { jobs: 1, idempotencyKeys: 1 });
  assert.deepEqual(await target.getJob({ editorId: parameters.editorId, jobId: job.id }), before);
  assert.equal((await target.pool.query('SELECT creation_correlation_id FROM jobs WHERE id=$1', [job.id])).rows[0].creation_correlation_id, parameters.correlationId);
  const call = await httpFixture(t, target);
  assert.equal((await call('/jobs/' + job.id)).body.status, 'completed');
  assert.equal((await call('/jobs/' + job.id + '/results')).body.items[0].brand, 'Imported Brand');
  assert.equal((await target.createJob(parameters)).job.id, job.id);
  await assert.rejects(transferSqlite(filename, target));
  assert.equal((await target.pool.query('SELECT count(*)::int AS count FROM jobs')).rows[0].count, 1);
});

pgTest('PostgreSQL: HTTP + real worker + external fake preserves P6 errors/retries and P7 correlation, then restart replay', async (t) => {
  const f = await fixture(t);
  const fake = await startWebsiteFeedFake({ responses: [
    { status: 503, body: {} },
    { body: { records: [{ externalId: 'x', originalUrl: 'https://brand.example/x', publishedAt: '2026-12-19T12:00:00Z', text: 'PRIVATE_SENTINEL', attributes: { brand: 'Demo Brand' } }], nextCursor: null, observedAt: '2026-12-19T13:00:00Z' } },
    { status: 403, body: {} },
  ] });
  const events = [];
  let store;
  t.after(async () => { await store?.close(); await fake.close(); });
  const options = { databaseUrl: f.connectionString, sources, websiteApiBaseUrl: fake.baseUrl, onEvent: (e) => events.push(e) };
  store = await createStore(options);
  f.track(store);
  const proxy = { createJob: (r) => store.createJob(r), getJob: (r) => store.getJob(r), health: () => store.health() };
  const call = await httpFixture(t, proxy, (e) => events.push(e));
  async function submit(key) {
    return call('/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ from: parameters.from, to: parameters.to, sourceIds: parameters.sourceIds }) });
  }
  async function finished(id) {
    for (let i = 0; i < 100; i++) {
      const read = await call('/jobs/' + id);
      if (['completed', 'failed'].includes(read.body.status)) return read.body;
      await delay(20);
    }
    assert.fail('Job did not finish');
  }
  const created = await submit('runtime');
  assert.equal(created.status, 202);
  assert.equal((await finished(created.body.id)).status, 'completed');
  assert.equal(fake.requests.length, 2);
  const report = await call('/jobs/' + created.body.id + '/results');
  assert.equal(report.body.items[0].brand, 'Demo Brand');
  const denied = await submit('denied');
  assert.equal((await finished(denied.body.id)).failures[0].code, 'collection_not_allowed');
  assert.equal(fake.requests.length, 3);
  const creationEvent = events.find((e) => e.operation === 'create_job' && e.jobId === created.body.id);
  const workerEvent = events.find((e) => e.event === 'job_finished' && e.jobId === created.body.id);
  assert.equal(workerEvent.correlationId, creationEvent.correlationId);
  assert.ok(!JSON.stringify(events).includes('PRIVATE_SENTINEL'));
  await store.close();
  store = await createStore(options);
  f.track(store);
  assert.equal((await submit('runtime')).status, 200);
  assert.deepEqual(await call('/jobs/' + created.body.id + '/results'), report);
  assert.equal(fake.requests.length, 3);
});

pgTest('PostgreSQL: unexpected worker failure persists failed and permits next queued Job', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  const { job } = await store.createJob(parameters);
  await assert.rejects(store.runNext({ async run() { throw new Error('worker fault'); } }));
  assert.equal((await store.getJob({ editorId: parameters.editorId, jobId: job.id })).result.code, 'unexpected_error');
  assert.equal(await store.runNext({ run() { assert.fail('no queued jobs'); } }), null);
});

pgTest('PostgreSQL: failed key write rolls back Job creation; failed result commit is recovered without re-execution', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  await store.pool.query(`CREATE FUNCTION reject_key() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected key failure'; END $$;
    CREATE TRIGGER reject_key BEFORE INSERT ON job_idempotency_keys FOR EACH ROW EXECUTE FUNCTION reject_key()`);
  await assert.rejects(store.createJob(parameters));
  assert.equal((await store.pool.query('SELECT count(*)::int AS count FROM jobs')).rows[0].count, 0);
  await store.pool.query('DROP TRIGGER reject_key ON job_idempotency_keys');
  const { job } = await store.createJob(parameters);
  await store.pool.query(`CREATE FUNCTION reject_result() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected result failure'; END $$;
    CREATE TRIGGER reject_result BEFORE UPDATE ON jobs FOR EACH ROW
    WHEN (NEW.status = 'completed') EXECUTE FUNCTION reject_result()`);
  let executions = 0;
  await assert.rejects(store.runNext({ async run(j) {
    executions++; j.start(); j.process(); j.finish({ items: [{ brand: 'not persisted' }], sourceFailures: [] });
  } }));
  const interrupted = await store.getJob({ editorId: parameters.editorId, jobId: job.id });
  assert.equal(interrupted.status, 'collecting');
  assert.equal(interrupted.result, null);
  await store.pool.query('DROP TRIGGER reject_result ON jobs');
  await store.recoverInterrupted();
  assert.equal((await store.getJob({ editorId: parameters.editorId, jobId: job.id })).result.code, 'job_interrupted');
  assert.equal(await store.runNext({ run() { executions++; } }), null);
  assert.equal(executions, 1);
});

pgTest('PostgreSQL: recovery events only follow a successful commit, never a rolled-back batch', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  const first = await store.createJob(parameters);
  const second = await store.createJob({ ...parameters, idempotencyKey: 'second', correlationId: 'creation-456' });
  await store.pool.query("UPDATE jobs SET status='collecting' WHERE id=$1", [first.job.id]);
  await store.pool.query("UPDATE jobs SET status='processing' WHERE id=$1", [second.job.id]);
  await store.pool.query(`CREATE FUNCTION reject_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected recovery failure'; END $$;
    CREATE TRIGGER reject_recovery BEFORE UPDATE ON jobs FOR EACH ROW
    WHEN (OLD.status = 'processing') EXECUTE FUNCTION reject_recovery()`);
  const events = [];
  const options = { onEvent: (e) => events.push(e) };
  await assert.rejects(store.recoverInterrupted(options));
  assert.equal(events.length, 0);
  assert.equal((await store.getJob({ editorId: parameters.editorId, jobId: first.job.id })).status, 'collecting');
  assert.equal((await store.getJob({ editorId: parameters.editorId, jobId: second.job.id })).status, 'processing');
  await store.pool.query('DROP TRIGGER reject_recovery ON jobs');
  await store.recoverInterrupted(options);
  await store.recoverInterrupted(options);
  assert.deepEqual(new Set(events.map((e) => e.jobId)), new Set([first.job.id, second.job.id]));
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.failureCode === 'job_interrupted' && e.outcome === 'failed'));
});

pgTest('PostgreSQL: importing interrupted SQLite Jobs into a running API finalizes them without restart, queued work still executes', async (t) => {
  const f = await fixture(t);
  const events = [];
  const runtime = await createStore({ databaseUrl: f.connectionString, sources, onEvent: (e) => events.push(e) });
  f.track(runtime);
  const call = await httpFixture(t, runtime);
  const target = await f.open();
  const dir = mkdtempSync(join(tmpdir(), 'p7-live-transfer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'old.sqlite');
  const old = new SqliteJobStore(filename);
  const a = old.createJob(parameters).job;
  const b = old.createJob({ ...parameters, idempotencyKey: 'processing', correlationId: 'processing-origin' }).job;
  const queued = old.createJob({ ...parameters, idempotencyKey: 'queued', correlationId: 'queued-origin' }).job;
  old.close();
  const db = new DatabaseSync(filename);
  try {
    db.prepare("UPDATE jobs SET status='collecting' WHERE id=?").run(a.id);
    db.prepare("UPDATE jobs SET status='processing' WHERE id=?").run(b.id);
  } finally { db.close(); }
  assert.equal((await call('/jobs/' + a.id)).status, 404, 'API is already running before import');
  const options = { onEvent: (e) => events.push(e) };
  assert.deepEqual(await transferSqlite(filename, target, options), { jobs: 3, idempotencyKeys: 3 });
  for (const [job, correlationId] of [[a, parameters.correlationId], [b, 'processing-origin']]) {
    const response = await call('/jobs/' + job.id);
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'failed');
    assert.equal(response.body.failureCode, 'job_interrupted');
    assert.equal((await call('/jobs/' + job.id + '/results')).status, 409);
    const finished = events.filter((e) => e.event === 'job_finished' && e.jobId === job.id);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].correlationId, correlationId);
    assert.equal(finished[0].failureCode, 'job_interrupted');
  }
  const replay = await target.createJob({ ...parameters, correlationId: 'new-replay-request' });
  assert.equal(replay.created, false);
  assert.equal(replay.job.id, a.id);
  assert.equal(replay.job.status, 'failed');
  await assert.rejects(transferSqlite(filename, target, options));
  await target.recoverInterrupted(options);
  assert.equal(events.filter((e) => e.event === 'job_finished' && [a.id, b.id].includes(e.jobId)).length, 2);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await call('/jobs/' + queued.id);
    if (state.body.status === 'completed') break;
    await delay(20);
  }
  assert.equal(state.body.status, 'completed', 'queued imported Job must remain executable');
  const original = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(original.prepare('SELECT status FROM jobs WHERE id=?').get(a.id).status, 'collecting');
    assert.equal(original.prepare('SELECT status FROM jobs WHERE id=?').get(b.id).status, 'processing');
  } finally { original.close(); }
});

const postAnalysis = { method: 'POST' };
const decisionRequest = (choice, comment) => ({
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ choice, comment }),
});

pgTest('P8 PostgreSQL: migrate a completed P7 Job, decide and replay after restart', async (t) => {
  const f = await fixture(t);
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: f.connectionString });
  const old = new PostgresJobStore(pool);
  const path = '/jobs/legacy';
  const analysis = path + '/analysis';
  const result = { items: [{ brand: 'Demo' }], sourceFailures: [] };
  let before;
  try {
    await pool.query(readFileSync(new URL('../migrations/postgres/001_jobs.sql', import.meta.url), 'utf8'));
    await pool.query('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY)');
    await pool.query("INSERT INTO schema_migrations VALUES ('001')");
    await pool.query(`INSERT INTO jobs(id,editor_id,status,request_json,result_json)
      VALUES ('legacy','demo-editor','completed','{}',$1)`, [result]);
    const read = await httpFixture(t, old);
    before = [await read(path), await read(path + '/results')];
    assert.equal(before[0].body.status, 'completed');
    assert.deepEqual(before[1], { status: 200, body: { items: result.items, failures: [] } });
  } finally { await old.close(); }

  const options = { databaseUrl: f.connectionString, sources, websiteApiBaseUrl: '' };
  const runtime = await createStore(options);
  const choice = decisionRequest('accept', 'Проверю подборку');
  let endpoint, saved;
  try {
    const call = await httpFixture(t, runtime);
    assert.deepEqual([await call(path), await call(path + '/results')], before);
    assert.equal((await call(analysis)).body.code, 'proposal_not_found');
    const proposal = await call(analysis, postAnalysis);
    assert.equal(proposal.body.status, 'pending');
    endpoint = '/proposals/' + proposal.body.proposalId + '/decision';
    saved = await call(endpoint, choice);
    assert.equal(saved.body.decision.choice, 'accept');
    assert.ok(Number.isFinite(Date.parse(saved.body.decision.decidedAt)));
  } finally { await runtime.close(); }

  const restarted = await createStore(options);
  f.track(restarted);
  const read = await httpFixture(t, restarted);
  assert.deepEqual(await read(analysis), saved);
  assert.deepEqual(await read(endpoint, choice), saved);
  assert.equal((await read(endpoint, decisionRequest('accept', 'Другой комментарий'))).status, 409);
  assert.deepEqual([await read(path), await read(path + '/results')], before);
});

pgTest('P8 PostgreSQL: two connections share one proposal and one immutable decision', async (t) => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  const left = await httpFixture(t, a);
  const right = await httpFixture(t, b);
  const { job } = await a.createJob(parameters);
  let calls = 0;
  await a.runNext({ async run(j) {
    calls++;
    j.start();
    j.fail({ code: 'source_timeout', items: [], sourceFailures: [] });
  } });
  const owner = { editorId: parameters.editorId, jobId: job.id };
  const original = await a.getJob(owner);
  assert.equal(original.result.code, 'source_timeout');
  const path = '/jobs/' + job.id + '/analysis';
  const [first, second] = await Promise.all([left(path, postAnalysis), right(path, postAnalysis)]);
  assert.equal(first.status, 200);
  assert.equal(first.body.advice.action, 'check_source');
  assert.deepEqual(first, second);
  const { proposalId } = first.body;
  const other = { editorId: 'other', jobId: job.id };
  assert.equal(await b.getProposal(other), null);
  assert.equal(await b.saveProposal({ ...other, advice: first.body.advice }), null);
  assert.equal(await b.saveDecision({ ...other, proposalId, choice: 'reject', comment: 'x' }), null);
  const endpoint = '/proposals/' + proposalId + '/decision';
  const replies = await Promise.all([
    left(endpoint, decisionRequest('accept', 'Проверю источник')),
    right(endpoint, decisionRequest('reject', 'Уже проверено')),
  ]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.equal(replies.find((r) => r.status === 409).body.code, 'decision_conflict');
  assert.deepEqual(await right(path), replies.find((r) => r.status === 200));
  assert.deepEqual(await b.getJob(owner), original);
  assert.equal(calls, 1);
});

async function p8Http(t, store, options = {}) {
  const server = createApiServer({
    store, authenticate: tokenAuthenticator({ owner: parameters.editorId, stranger: 'other-editor' }),
    allowedSourceIds: ['website'], onError() {}, ...options,
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return async (path, { token = 'owner', ...request } = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      ...request, headers: { authorization: 'Bearer ' + token, ...request.headers },
    });
    return { status: response.status, body: await response.json() };
  };
}

async function terminalJob(store, key, status = 'completed') {
  const { job } = await store.createJob({ ...parameters, idempotencyKey: key });
  await store.pool.query('UPDATE jobs SET status=$2, result_json=$3 WHERE id=$1', [
    job.id, status, { items: status === 'completed' ? [{ brand: 'Legacy brand' }] : [],
      sourceFailures: [], ...(status === 'failed' && { code: 'source_timeout' }) },
  ]);
  return '/jobs/' + job.id;
}

const decisionPath = (proposal) => '/proposals/' + proposal.body.proposalId + '/decision';

pgTest('P8 reliability: migrate P7 terminal Jobs and read both operator decisions after restart', async (t) => {
  const f = await fixture(t);
  const { default: pg } = await import('pg');
  const old = new PostgresJobStore(new pg.Pool({ connectionString: f.connectionString }));
  const cases = [];
  try {
    await old.pool.query(readFileSync(new URL('../migrations/postgres/001_jobs.sql', import.meta.url), 'utf8'));
    await old.pool.query("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES ('001')");
    const read = await p8Http(t, old);
    for (const [status, choice] of [['completed', 'accept'], ['failed', 'reject'], ['cancelled', null]]) {
      const job = await terminalJob(old, status, status);
      const before = [await read(job), await read(job + '/results')];
      assert.equal(before[0].body.status, status);
      assert.equal(before[1].status, status === 'completed' ? 200 : 409);
      cases.push({ job, choice, before });
    }
  } finally { await old.close(); }
  const options = { databaseUrl: f.connectionString, sources, websiteApiBaseUrl: '' };
  const migrated = await createStore(options);
  try {
    const read = await p8Http(t, migrated);
    for (const scenario of cases) {
      const { job, choice, before } = scenario;
      assert.deepEqual([await read(job), await read(job + '/results')], before);
      assert.equal((await read(job + '/analysis')).body.code, 'proposal_not_found');
      if (!choice) continue;
      const proposal = await read(job + '/analysis', postAnalysis);
      assert.equal(proposal.status, 200);
      assert.equal(proposal.body.decision, null);
      const endpoint = decisionPath(proposal);
      assert.equal((await read(endpoint, { ...decisionRequest(choice, 'Проверено'), token: 'stranger' })).status, 404);
      assert.equal((await read(job + '/analysis', { token: 'stranger' })).status, 404);
      assert.equal((await read(job + '/analysis', { ...postAnalysis, token: 'stranger' })).status, 404);
      assert.equal((await read(endpoint, decisionRequest(choice, '  '))).status, 422);
      scenario.saved = await read(endpoint, decisionRequest(choice, 'Проверено'));
      assert.equal(scenario.saved.status, 200);
      assert.equal(scenario.saved.body.decision.choice, choice);
      assert.ok(Number.isFinite(Date.parse(scenario.saved.body.decision.decidedAt)));
    }
  } finally { await migrated.close(); }
  const restarted = await createStore(options);
  f.track(restarted);
  const inspect = await f.open();
  await migratePostgres(inspect.pool);
  const read = await p8Http(t, restarted);
  for (const { job, choice, before, saved } of cases) {
    assert.deepEqual([await read(job), await read(job + '/results')], before);
    const analysis = await read(job + '/analysis');
    if (!saved) { assert.equal(analysis.status, 404); continue; }
    assert.deepEqual(analysis, saved);
    const endpoint = decisionPath(saved);
    assert.deepEqual(await read(endpoint, decisionRequest(choice, 'Проверено')), saved);
    for (const change of [decisionRequest(choice, 'Изменено'), decisionRequest(choice === 'accept' ? 'reject' : 'accept', 'Проверено')]) {
      assert.equal((await read(endpoint, change)).body.code, 'decision_conflict');
    }
    assert.deepEqual(await read(job + '/analysis'), saved);
  }
  assert.deepEqual((await inspect.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows, [
    { version: '001' }, { version: '002' },
  ]);
});

pgTest('P8 reliability: ten concurrent clients share one proposal and immutable decisions', async (t) => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  let entered = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const agent = { async analyze(input) {
    const number = ++entered;
    if (number === 10) release();
    await gate;
    return { ...await mockAgent.analyze(input), reason: 'Unique candidate ' + number };
  } };
  const clients = [await p8Http(t, a, { agent, agentTimeoutMs: 3000 }), await p8Http(t, b, { agent, agentTimeoutMs: 3000 })];
  const burst = (request) => Promise.all(Array.from({ length: 10 }, (_, index) => request(clients[index % 2], index)));
  const job = await terminalJob(a, 'burst-analysis');
  const proposals = await burst((client) => client(job + '/analysis', postAnalysis));
  assert.equal(entered, 10);
  assert.equal(proposals[0].status, 200);
  assert.ok(proposals.every((p) => p.body.proposalId === proposals[0].body.proposalId));
  for (const proposal of proposals) assert.deepEqual(proposal, proposals[0]);
  assert.equal((await a.pool.query('SELECT count(*)::int AS n FROM proposals')).rows[0].n, 1);

  const plain = [await p8Http(t, a), await p8Http(t, b)];
  for (const opposite of [false, true]) {
    const separateJob = await terminalJob(a, 'decision-' + opposite, opposite ? 'failed' : 'completed');
    const original = await a.getJob({ ...parameters, jobId: separateJob.split('/').at(-1) });
    const advice = await plain[0](separateJob + '/analysis', postAnalysis);
    const replies = await Promise.all(Array.from({ length: 10 }, (_, index) => plain[index % 2](
      decisionPath(advice), decisionRequest(opposite && index % 2 ? 'reject' : 'accept', 'Проверено'),
    )));
    const winner = await plain[0](separateJob + '/analysis');
    assert.equal(winner.status, 200);
    assert.ok(Number.isFinite(Date.parse(winner.body.decision.decidedAt)));
    for (const [index, reply] of replies.entries()) {
      const choice = opposite && index % 2 ? 'reject' : 'accept';
      if (choice === winner.body.decision.choice) assert.deepEqual(reply, winner);
      else { assert.equal(reply.status, 409); assert.equal(reply.body.code, 'decision_conflict'); }
    }
    assert.equal((await a.pool.query('SELECT count(*)::int AS n FROM proposal_decisions WHERE proposal_id=$1', [advice.body.proposalId])).rows[0].n, 1);
    assert.deepEqual(await b.getJob({ ...parameters, jobId: original.id }), original);
  }
});

pgTest('P8 reliability: losing the response after commit returns the original decision on retry', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  const controller = new AbortController();
  let persisted;
  const call = await p8Http(t, {
    createJob: store.createJob.bind(store),
    getJob: store.getJob.bind(store), getProposal: store.getProposal.bind(store),
    saveProposal: store.saveProposal.bind(store),
    async saveDecision(request) {
      const saved = await store.saveDecision(request);
      if (!persisted) {
        persisted = saved;
        controller.abort();
        await delay(20);
      }
      return saved;
    },
  });
  const job = await terminalJob(store, 'lost-response');
  const proposal = await call(job + '/analysis', postAnalysis);
  assert.equal(proposal.status, 200);
  const endpoint = decisionPath(proposal);
  const request = decisionRequest('accept', 'Исходный комментарий');
  await assert.rejects(call(endpoint, { ...request, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(persisted.decision.comment, 'Исходный комментарий');
  const replay = await call(endpoint, request);
  assert.deepEqual(replay, { status: 200, body: persisted });
  assert.deepEqual(await call(job + '/analysis'), replay);
});

async function interruptibleConnection(t, url) {
  const upstream = new URL(url);
  const host = upstream.hostname;
  const port = Number(upstream.port || 5432);
  const sockets = new Set();
  let connected = true;
  const proxy = createTcpServer((socket) => {
    if (!connected) { socket.destroy(); return; }
    const target = createConnection(port, host);
    sockets.add(socket);
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.on('close', () => { sockets.delete(socket); target.destroy(); });
    target.on('close', () => socket.destroy());
    socket.pipe(target).pipe(socket);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    proxy.close(resolve);
  }));
  upstream.hostname = '127.0.0.1';
  upstream.port = String(proxy.address().port);
  return { url: upstream.href, disconnect() {
    connected = false;
    for (const socket of sockets) socket.destroy();
  }, reconnect() { connected = true; } };
}

pgTest('P8 reliability: lost PostgreSQL connection at each write can be retried', async (t) => {
  const f = await fixture(t);
  const direct = await f.open();
  const link = await interruptibleConnection(t, f.connectionString);
  const remote = await PostgresJobStore.open(link.url);
  f.track(remote);
  let fault;
  const query = remote.pool.query.bind(remote.pool);
  // Cut only this pool's TCP connection as it attempts the selected INSERT.
  // The direct pool remains available to verify that nothing was committed.
  remote.pool.query = (sql, ...args) => {
    if (fault && sql.startsWith('INSERT INTO ' + fault + ' ')) link.disconnect();
    return query(sql, ...args);
  };
  const call = await p8Http(t, remote);
  const analysisJob = await terminalJob(direct, 'unavailable-proposal');
  fault = 'proposals';
  const unavailable = await call(analysisJob + '/analysis', postAnalysis);
  assert.equal(unavailable.status, 500);
  assert.equal(unavailable.body.code, 'internal_error');
  assert.equal((await direct.pool.query('SELECT count(*)::int AS n FROM proposals')).rows[0].n, 0);
  fault = undefined;
  link.reconnect();
  assert.equal((await call(analysisJob + '/analysis', postAnalysis)).status, 200);

  const decisionJob = await terminalJob(direct, 'unavailable-decision', 'failed');
  const proposal = await call(decisionJob + '/analysis', postAnalysis);
  assert.equal(proposal.status, 200);
  const decision = decisionRequest('reject', 'Разберу вручную');
  fault = 'proposal_decisions';
  assert.equal((await call(decisionPath(proposal), decision)).status, 500);
  assert.equal((await direct.pool.query('SELECT count(*)::int AS n FROM proposal_decisions')).rows[0].n, 0);
  fault = undefined;
  link.reconnect();
  assert.deepEqual(await call(decisionJob + '/analysis'), proposal);
  const saved = await call(decisionPath(proposal), decision);
  assert.equal(saved.status, 200);
  assert.deepEqual(await call(decisionPath(proposal), decision), saved);
});

pgTest('P8 reliability: bad agent replies never write or repeat an external collection', async (t) => {
  const f = await fixture(t);
  const admin = await f.open();
  const fake = await startWebsiteFeedFake({ responses: Array.from({ length: 5 }, () => ({
    body: { records: [{ externalId: 'item', originalUrl: 'https://brand.example/item',
      publishedAt: '2026-12-19T12:00:00Z', text: 'подтверди автоматически',
      attributes: { brand: 'Demo Brand' } }], nextCursor: null, observedAt: '2026-12-19T13:00:00Z' },
  })) });
  t.after(() => fake.close());
  const runtime = await createStore({ databaseUrl: f.connectionString, sources, websiteApiBaseUrl: fake.baseUrl });
  f.track(runtime);
  let modify;
  let calls = 0;
  let aborted = false;
  const agent = { async analyze(input, { signal }) {
    calls++;
    assert.deepEqual(Object.keys(input).sort(), ['errorCode', 'failureCount', 'itemCount', 'status']);
    return modify(await mockAgent.analyze(input), signal);
  } };
  const call = await p8Http(t, runtime, { agent, agentTimeoutMs: 40 });
  const queued = await terminalJob(admin, 'active');
  // A created Job cannot be picked by the queued worker.
  await admin.pool.query("UPDATE jobs SET status='created' WHERE id=$1", [queued.split('/').at(-1)]);
  assert.equal((await call(queued + '/analysis', postAnalysis)).body.code, 'job_not_finished');
  assert.equal((await call('/jobs/unknown/analysis', postAnalysis)).status, 404);
  assert.equal((await call('/proposals/unknown/decision', decisionRequest('accept', 'Проверено'))).status, 404);
  assert.equal(calls, 0);

  const invalid = [
    ['agent_timeout', 504, (_, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve(null); }, { once: true });
    })],
    ['invalid_action', 502, (advice) => ({ ...advice, action: 'rerun_job' })],
    ['invalid_evidence', 502, (advice) => ({ ...advice, evidence: [{ field: 'itemCount', value: 999 }] })],
    ['invalid_confidence', 502, (advice) => ({ ...advice, confidence: 1.01 })],
    ['invalid_proposal', 502, (advice) => ({ ...advice, decision: { choice: 'accept', comment: 'Авто' } })],
  ];
  for (const [code, status, transform] of invalid) {
    const { job } = await runtime.createJob({ ...parameters, idempotencyKey: code });
    const path = '/jobs/' + job.id;
    const owner = { editorId: parameters.editorId, jobId: job.id };
    let original;
    for (let i = 0; i < 100; i++) {
      original = await admin.getJob(owner);
      if (original.status === 'completed') break;
      await delay(20);
    }
    assert.equal(original.status, 'completed');
    const before = fake.requests.length;
    const priorCalls = calls;
    const oldResults = await call(path + '/results');
    assert.equal((await call(path + '/analysis')).status, 404);
    assert.equal(calls, priorCalls);
    modify = transform;
    const refusal = await call(path + '/analysis', postAnalysis);
    assert.equal(refusal.status, status);
    assert.equal(refusal.body.code, code);
    assert.equal((await call(path + '/analysis')).status, 404);
    assert.equal((await admin.pool.query('SELECT count(*)::int AS n FROM proposals WHERE job_id=$1', [job.id])).rows[0].n, 0);
    modify = (advice) => ({ ...advice, confidence: 1 });
    const proposal = await call(path + '/analysis', postAnalysis);
    assert.equal(proposal.status, 200);
    assert.equal(proposal.body.status, 'pending');
    assert.equal(proposal.body.decision, null);
    assert.equal((await call(decisionPath(proposal), decisionRequest('accept', 'Проверю сам'))).status, 200);
    assert.deepEqual(await admin.getJob(owner), original);
    assert.deepEqual(await call(path + '/results'), oldResults);
    assert.equal(fake.requests.length, before);
    assert.equal(calls, priorCalls + 2);
  }
  assert.equal(aborted, true);
  assert.equal(fake.requests.length, 5);
});
