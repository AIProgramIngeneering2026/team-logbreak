import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/job-store-runtime.mjs';
import { startServer } from '../src/server.mjs';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';

const parameters = { from: '2026-11-28', to: '2026-11-28', sourceIds: ['website'] };
const editorId = 'editor-a';
const sources = [{
  id: 'website',
  type: 'website',
  url: 'https://example.com/',
  entries: [{
    publishedAt: '2026-11-28T21:00:00Z',
    canonicalUrl: 'https://example.com/collection',
    attributes: { brand: 'Brand' },
  }],
}];

function databasePath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'logbreak-runtime-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'jobs.sqlite');
}

async function waitFor(read, accept) {
  const deadline = Date.now() + 5_000;
  let value;
  do {
    value = await read();
    if (accept(value)) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Condition not reached. Last value: ${JSON.stringify(value)}`);
}

test('worker recovers an interrupted Job and drains the queue after SQLite accepts writes again', async (t) => {
  const filename = databasePath(t);
  const seed = new SqliteJobStore(filename);
  const first = seed.createJob({ ...parameters, editorId, idempotencyKey: 'first', correlationId: 'creation-1' }).job;
  seed.close();
  const db = new DatabaseSync(filename);
  let store;
  try {
    db.exec(`
      CREATE TRIGGER reject_terminal BEFORE UPDATE ON jobs
      WHEN OLD.status = 'processing' AND NEW.status IN ('completed', 'failed')
      BEGIN SELECT RAISE(ABORT, 'temporarily unavailable'); END
    `);
    const errors = [];
    const events = [];
    store = createStore({
      databasePath: filename, sources, onError: (error) => errors.push(error),
      onEvent: (event) => events.push(event),
    });
    const readJob = (job) => store.getJob({ editorId, jobId: job.id });
    await waitFor(() => errors.length, (count) => count > 0);
    assert.equal(readJob(first).status, 'processing');
    const second = store.createJob({ ...parameters, editorId, idempotencyKey: 'second' }).job;
    assert.equal(readJob(second).status, 'queued');

    assert.ok(!events.some((e) => e.event === 'job_finished'));
    db.exec('DROP TRIGGER reject_terminal');
    const interrupted = await waitFor(() => readJob(first), (job) => job.status === 'failed');
    assert.equal(interrupted.result.code, 'job_interrupted');
    const finished = events.filter((e) => e.event === 'job_finished' && e.jobId === first.id);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].correlationId, 'creation-1');
    assert.equal(finished[0].failureCode, 'job_interrupted');
    const completed = await waitFor(() => readJob(second), (job) => job.status === 'completed');
    assert.equal(completed.result.items[0].brand, 'Brand');
  } finally {
    await store?.close();
    db.close();
  }
});

test('HTTP and SQLite worker preserve Job, result and idempotency after restart', async (t) => {
  const filename = databasePath(t);
  let server;
  let origin;
  async function start() {
    const store = createStore({ databasePath: filename, sources, allowedSourceIds: ['website'] });
    server = await startServer({ store, tokens: { token: editorId }, allowedSourceIds: ['website'], port: 0 });
    origin = 'http://127.0.0.1:' + server.address().port;
    return store;
  }
  async function stop(store) {
    if (server) await new Promise((resolve) => server.close(resolve));
    await store?.close();
    server = undefined;
  }
  const headers = { authorization: 'Bearer token' };
  const get = (path) => fetch(origin + path, { headers });
  const submit = (payload = parameters) => fetch(origin + '/jobs', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'restart' },
    body: JSON.stringify(payload),
  });

  let store;
  try {
    store = await start();
    const created = await submit();
    assert.equal(created.status, 202);
    const { id } = await created.json();
    const path = '/jobs/' + id;
    const completed = await waitFor(async () => {
      const response = await get(path);
      assert.equal(response.status, 200);
      return response.json();
    }, (job) => job.status === 'completed');
    const result = await get(completed.resultUrl);
    assert.equal(result.status, 200);
    const report = await result.json();
    assert.equal(report.items[0].brand, 'Brand');

    await stop(store);
    store = await start();
    assert.deepEqual(await (await get(path)).json(), completed);
    assert.deepEqual(await (await get(completed.resultUrl)).json(), report);
    const replay = await submit();
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), completed);
    const conflict = await submit({ ...parameters, to: '2026-11-29' });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'idempotency_conflict');
  } finally {
    await stop(store);
  }
});
