import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CollectionJob } from '../src/job.mjs';
import { Dispatcher } from '../src/dispatcher.mjs';
import { Registry } from '../src/registry.mjs';
import { createStore } from '../src/job-store-runtime.mjs';
import { startServer } from '../src/server.mjs';
import { websiteHttpTool } from '../src/website-http-tool.mjs';
import { feedPage, startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

const input = { from: '2026-11-28', to: '2026-11-28', sourceIds: ['website'] };
const source = { id: 'website', type: 'website', url: 'https://example.com/' };
const page = feedPage({
  records: [{
    externalId: 'item-1', publishedAt: '2026-11-28T12:00:00Z', originalUrl: 'https://brand.example/items/1',
    text: 'Public collection', attributes: { brand: 'Fake Brand', price: 1500 },
  }],
});
const ok = { body: page };

/** Поднимает проект целиком: fake по HTTP, runtime с WEBSITE_API_BASE_URL, SQLite, worker и HTTP API. */
async function project(t, responses, { attemptTimeoutMs = 1_000 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'logbreak-http-tool-'));
  const fake = await startWebsiteFeedFake({ responses });
  const store = createStore({
    databasePath: join(directory, 'jobs.sqlite'),
    sources: [source],
    allowedSourceIds: ['website'],
    websiteApiBaseUrl: fake.baseUrl,
    websiteAttemptTimeoutMs: attemptTimeoutMs,
    onError: () => {},
  });
  const server = await startServer({
    store, tokens: { token: 'editor' }, allowedSourceIds: ['website'], port: 0,
  });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await store.close();
    await fake.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, options = {}) => {
    const response = await fetch(origin + path, {
      ...options, headers: { authorization: 'Bearer token', ...options.headers },
    });
    return { status: response.status, value: await response.json() };
  };
  async function run() {
    const created = await call('/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'k' },
      body: JSON.stringify(input),
    });
    assert.equal(created.status, 202);
    const started = Date.now();
    let state;
    do {
      state = await call(`/jobs/${created.value.id}`);
      if (['completed', 'failed'].includes(state.value.status)) break;
      await delay(20);
    } while (Date.now() - started < 5_000);
    return {
      state: state.value,
      result: await call(`/jobs/${created.value.id}/results`),
      elapsed: Date.now() - started,
    };
  }
  return { fake, run };
}

test('test_runtime_6.1_job_через_api_вызывает_fake_по_настроенному_адресу_и_сохраняет_результат', async (t) => {
  const app = await project(t, [ok]);
  const { state, result } = await app.run();
  assert.equal(state.status, 'completed');
  assert.equal(result.status, 200);
  assert.equal(result.value.items[0].brand, 'Fake Brand');
  assert.deepEqual(result.value.failures, []);
  assert.equal(app.fake.requests.length, 1);
  assert.equal(app.fake.requests[0].path, '/publications');
  assert.equal(app.fake.requests[0].query.sourceId, 'website');
  assert.equal(app.fake.requests[0].query.from, '2026-11-28T00:00:00.000Z');
});

test('test_runtime_6.2_неверный_content_type_при_валидном_json_даёт_отказ_без_повтора', async (t) => {
  const app = await project(t, [{ headers: { 'content-type': 'text/html' }, body: page }]);
  const { state, result } = await app.run();
  assert.equal(state.status, 'failed');
  assert.equal(state.failures[0].code, 'invalid_source_response');
  assert.equal(result.status, 409);
  assert.equal(app.fake.requests.length, 1);
});

test('test_runtime_6.4_зависший_ответ_прерывается_по_таймауту_попытки', async (t) => {
  const app = await project(t, [{ hang: true }], { attemptTimeoutMs: 50 });
  const { state, result, elapsed } = await app.run();
  assert.equal(state.status, 'failed');
  assert.equal(state.failures[0].code, 'source_timeout');
  assert.equal(result.status, 409);
  assert.equal(app.fake.requests.length, 3, 'не больше трёх попыток');
  assert.ok(elapsed < 2_000, `ожидание ограничено, прошло ${elapsed} мс`);
});

test('test_runtime_6.4_медленное_тело_после_заголовков_прерывается_по_таймауту_попытки', async (t) => {
  const app = await project(t, [{ body: page, delayMs: 2_000, headersFirst: true }], { attemptTimeoutMs: 50 });
  const { state, elapsed } = await app.run();
  assert.equal(state.status, 'failed');
  assert.equal(state.failures[0].code, 'source_timeout');
  assert.ok(elapsed < 2_000, `ожидание ограничено, прошло ${elapsed} мс`);
});

test('test_tool_6.4_общий_предел_операции_обрывает_ожидание_раньше_таймаута_попытки', async (t) => {
  const fake = await startWebsiteFeedFake({ responses: [{ hang: true }] });
  t.after(() => fake.close());
  const registry = new Registry([websiteHttpTool({ baseUrl: fake.baseUrl, attemptTimeoutMs: 10_000 })]);
  const dispatcher = new Dispatcher(registry, {
    findSource: () => ({ ...source, enabled: true, allowed: true }), onUnexpectedError: () => {},
  });
  const job = new CollectionJob('job-1');
  job.enqueue();
  const started = Date.now();
  await dispatcher.run(job, { sourceIds: ['website'], from: '2026-11-28T00:00:00Z', to: '2026-11-28T23:59:59Z', timeoutMs: 150 });
  const elapsed = Date.now() - started;
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.result.sourceFailures, [{ sourceId: 'website', code: 'source_timeout' }]);
  assert.equal(fake.requests.length, 1);
  assert.ok(elapsed < 1_000, `общий предел 150 мс, прошло ${elapsed} мс`);
});

test('test_runtime_6.5_временный_сбой_5xx_повторяется_и_завершается_успехом', async (t) => {
  const app = await project(t, [{ status: 503, body: {} }, ok]);
  const { state } = await app.run();
  assert.equal(state.status, 'completed');
  assert.equal(app.fake.requests.length, 2);
});

test('test_runtime_6.5_429_с_retry_after_повторяется_и_завершается_успехом', async (t) => {
  const app = await project(t, [{ status: 429, headers: { 'retry-after': '0' }, body: {} }, ok]);
  const { state } = await app.run();
  assert.equal(state.status, 'completed');
  assert.equal(app.fake.requests.length, 2);
});

test('test_runtime_6.5_постоянный_сбой_ограничен_тремя_попытками', async (t) => {
  const app = await project(t, [{ status: 503, body: {} }]);
  const { state } = await app.run();
  assert.equal(state.status, 'failed');
  assert.equal(state.failures[0].code, 'source_unavailable');
  assert.equal(app.fake.requests.length, 3);
});

test('test_runtime_6.5_запрет_сбора_не_повторяется', async (t) => {
  const app = await project(t, [{ status: 403, body: {} }, ok]);
  const { state } = await app.run();
  assert.equal(state.status, 'failed');
  assert.equal(state.failures[0].code, 'collection_not_allowed');
  assert.equal(app.fake.requests.length, 1, 'повтора быть не должно');
});

test('test_tool_неверные_параметры_отклоняются_без_сетевого_вызова', async () => {
  const tool = websiteHttpTool({ baseUrl: 'http://127.0.0.1:1', fetchImpl: () => assert.fail('no network') });
  const context = { cancellationToken: new AbortController().signal, deadline: new Date(Date.now() + 1_000).toISOString() };
  const base = { source, from: '2026-11-28T00:00:00Z', to: '2026-11-28T23:59:59Z', pageSize: 10, cursor: null };
  assert.equal((await tool.collect({ ...base, source: { ...source, type: 'telegram' } }, context)).code, 'invalid_tool_request');
  assert.equal((await tool.collect({ ...base, cursor: 5 }, context)).code, 'invalid_tool_request');
  assert.equal((await tool.collect({ ...base, from: 'x' }, context)).code, 'invalid_tool_request');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await tool.collect(base, { ...context, cancellationToken: aborted.signal })).code, 'cancelled');
  assert.equal((await tool.collect(base, { ...context, deadline: new Date(0).toISOString() })).code, 'source_timeout');
});

test('test_tool_неверный_baseUrl_и_таймаут_отклоняются_при_создании', () => {
  assert.throws(() => websiteHttpTool({ baseUrl: 'not a url' }), TypeError);
  assert.throws(() => websiteHttpTool({ baseUrl: 'http://x', attemptTimeoutMs: 0 }), TypeError);
});
