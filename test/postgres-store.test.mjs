import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresJobStore, migratePostgres } from '../src/postgres-job-store.mjs';
import { createStore } from '../src/postgres-job-store-runtime.mjs';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';
import { startServer } from '../src/server.mjs';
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
