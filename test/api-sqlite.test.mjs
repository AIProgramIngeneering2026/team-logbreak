import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';
import { createStore } from '../src/job-store-runtime.mjs';
import { startServer } from '../src/server.mjs';

const spec = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const ajv = new Ajv({ strict: false });
addFormats(ajv);
const validators = new Map();
const input = { from: '2026-11-28', to: '2026-11-28', sourceIds: ['website', 'telegram'] };
const catalog = [
  { id: 'website', type: 'website', url: 'https://example.com/', entries: [{
    publishedAt: '2026-11-28T12:00:00Z', canonicalUrl: 'https://example.com/item',
    attributes: { brand: 'Website Brand' },
  }] },
  { id: 'telegram', type: 'telegram', url: 'https://t.me/example', entries: [{
    messageId: '1', date: '2026-11-28T13:00:00Z', publicUrl: 'https://t.me/example/1',
    attributes: { brand: 'Telegram Brand' },
  }] },
];

function checkContract(path, method, status, payload) {
  const key = `${path}:${method}:${status}`;
  if (!validators.has(key)) {
    let response = spec.paths[path][method].responses[status];
    assert.ok(response, `Undocumented response ${key}`);
    if (response.$ref) response = response.$ref.slice(2).split('/').reduce((value, part) => value[part], spec);
    validators.set(key, ajv.compile({
      ...response.content['application/json'].schema, components: spec.components,
    }));
  }
  const validate = validators.get(key);
  assert.ok(validate(payload), JSON.stringify(validate.errors));
}

function readDatabase(filename, inspect) {
  const db = new DatabaseSync(filename);
  try { return inspect(db); } finally { db.close(); }
}

async function fixture(t, sources = catalog) {
  const directory = mkdtempSync(join(tmpdir(), 'logbreak-api-sqlite-'));
  const filename = join(directory, 'jobs.sqlite');
  const errors = [];
  let server;
  let store;
  let origin;
  async function stop() {
    const activeServer = server;
    const activeStore = store;
    server = undefined;
    store = undefined;
    try {
      if (activeServer) await new Promise((resolve) => {
        activeServer.close(resolve);
        activeServer.closeAllConnections();
      });
    } finally { await activeStore?.close(); }
  }
  t.after(async () => {
    try { await stop(); } finally { rmSync(directory, { recursive: true, force: true }); }
    assert.deepEqual(errors, [], 'Unexpected runtime/HTTP errors');
  });
  async function start() {
    store = createStore({ databasePath: filename, sources: structuredClone(sources),
      allowedSourceIds: ['website', 'telegram'], onError: (error) => errors.push(error) });
    server = await startServer({ store, tokens: { 'token-a': 'editor-a', 'token-b': 'editor-b' },
      allowedSourceIds: ['website', 'telegram'], port: 0, onError: (error) => errors.push(error) });
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  await start();
  async function call(path, { method = 'GET', token = 'token-a', key = 'key', body, raw } = {}) {
    const response = await fetch(origin + path, { method, headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(method === 'POST' && { 'content-type': 'application/json', 'idempotency-key': key }),
    }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const value = await response.json();
    assert.match(response.headers.get('content-type'), /^application\/json/);
    const template = path === '/jobs' ? path
      : path.endsWith('/results') ? '/jobs/{jobId}/results' : '/jobs/{jobId}';
    checkContract(template, method.toLowerCase(), response.status, value);
    return { status: response.status, value };
  }
  async function completed(id, expected = 'completed') {
    const deadline = Date.now() + 5000;
    let last;
    do {
      last = await call(`/jobs/${id}`);
      assert.equal(last.status, 200);
      if (last.value.status === expected) return last.value;
      assert.ok(!['failed', 'cancelled', 'completed', 'partial'].includes(last.value.status),
        `Unexpected terminal state: ${JSON.stringify(last.value)}`);
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(`Job did not reach ${expected}: ${JSON.stringify(last)}`);
  }
  return { filename, call, completed, restart: async () => { await stop(); await start(); } };
}

test('test_api_на_пустой_sqlite_создаёт_job_и_сохраняет_результат_после_перезапуска', async (t) => {
  // Arrange: production HTTP, SQLite migrations, worker, Dispatcher and both Tools.
  const app = await fixture(t);
  const expectedVersions = readdirSync(new URL('../migrations/', import.meta.url))
    .filter((name) => /^\d+.+\.sql$/.test(name))
    .map((name) => name.split('_', 1)[0])
    .sort();
  assert.ok(expectedVersions.length > 0, 'Expected versioned SQL migrations');
  readDatabase(app.filename, (db) => {
    const appliedVersions = db.prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all().map(({ version }) => version);
    assert.deepEqual(appliedVersions, expectedVersions);
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0);
  });

  // Act: exercise the public API, then reopen the same database with new instances.
  const created = await app.call('/jobs', { method: 'POST', body: input });
  assert.equal(created.status, 202);
  const job = await app.completed(created.value.id);
  const report = await app.call(job.resultUrl);
  await app.restart();
  const restored = await app.call(`/jobs/${job.id}`);
  const restoredReport = await app.call(job.resultUrl);
  const replay = await app.call('/jobs', { method: 'POST',
    body: { sourceIds: ['telegram', 'website'], to: input.to, from: input.from } });

  // Assert: persisted data and semantic replay survive a service restart.
  assert.equal(report.status, 200);
  assert.deepEqual(report.value.items.map((item) => item.brand).sort(), ['Telegram Brand', 'Website Brand']);
  assert.deepEqual(report.value.failures, []);
  assert.deepEqual(restored.value, job);
  assert.deepEqual(restoredReport.value, report.value);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.value, job);
  const conflict = await app.call('/jobs', { method: 'POST', body: { ...input, to: '2026-11-29' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.code, 'idempotency_conflict');
  readDatabase(app.filename, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM job_idempotency_keys').get().n, 1);
  });
});

test('test_api_при_одновременном_повторе_ключа_создаёт_один_job_в_sqlite', async (t) => {
  // Arrange
  const app = await fixture(t);
  // Act
  const responses = await Promise.all(Array.from({ length: 8 }, () =>
    app.call('/jobs', { method: 'POST', key: 'parallel', body: input })));
  // Assert: one creation, seven replays, one persisted Job and key.
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200, 200, 200, 200, 200, 200, 202]);
  const ids = new Set(responses.map((response) => response.value.id));
  assert.equal(ids.size, 1);
  await app.completed([...ids][0]);
  readDatabase(app.filename, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM job_idempotency_keys').get().n, 1);
  });
});

test('test_api_при_неверном_запросе_возвращает_ошибку_без_записи_в_sqlite', async (t) => {
  // Arrange: each case gets a fresh database and a real service.
  for (const [name, options, status, code, field] of [
    ['без токена', { token: null, body: input }, 401, 'authentication_required', null],
    ['неверный JSON', { raw: '{' }, 400, 'invalid_json', null],
    ['невозможная дата', { body: { ...input, from: '2026-02-30' } }, 422, 'validation_error', 'from'],
    ['повтор источника', { body: { ...input, sourceIds: ['website', 'website'] } }, 422, 'validation_error', 'sourceIds'],
    ['источник вне списка', { body: { ...input, sourceIds: ['private'] } }, 403, 'collection_not_allowed', 'sourceIds'],
  ]) {
    await t.test(name, async (t) => {
      const app = await fixture(t);
      // Act
      const response = await app.call('/jobs', { method: 'POST', ...options });
      // Assert
      assert.equal(response.status, status);
      assert.deepEqual(Object.keys(response.value).sort(), ['code', 'field', 'message']);
      assert.equal(response.value.code, code);
      assert.equal(response.value.field, field);
      readDatabase(app.filename, (db) => {
        assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM job_idempotency_keys').get().n, 0);
      });
    });
  }
});

test('test_api_при_одинаковом_ключе_разных_редакторов_изолирует_job_в_sqlite', async (t) => {
  // Arrange
  const app = await fixture(t);
  // Act
  const first = await app.call('/jobs', { method: 'POST', body: input });
  const second = await app.call('/jobs', { method: 'POST', token: 'token-b', body: input });
  const foreign = await app.call(`/jobs/${first.value.id}`, { token: 'token-b' });
  const missing = await app.call('/jobs/unknown', { token: 'token-b' });
  // Assert
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.notEqual(first.value.id, second.value.id);
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign, missing);
  readDatabase(app.filename, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM job_idempotency_keys').get().n, 2);
  });
});

test('test_api_при_повреждении_одного_источника_сохраняет_partial_и_ошибку', async (t) => {
  // Arrange: malformed source data, real Tool validation (no mocked error result).
  const sources = structuredClone(catalog);
  sources[1].entries = [{ messageId: 'broken' }];
  const app = await fixture(t, sources);
  // Act
  const created = await app.call('/jobs', { method: 'POST', body: input });
  assert.equal(created.status, 202);
  const job = await app.completed(created.value.id, 'partial');
  const result = await app.call(job.resultUrl);
  await app.restart();
  // Assert
  assert.equal(result.status, 200);
  assert.equal(result.value.items.length, 1);
  assert.equal(result.value.items[0].brand, 'Website Brand');
  assert.equal(result.value.failures.length, 1);
  assert.equal(result.value.failures[0].sourceId, 'telegram');
  assert.equal(result.value.failures[0].code, 'invalid_source_response');
  assert.deepEqual((await app.call(job.resultUrl)).value, result.value);
});
