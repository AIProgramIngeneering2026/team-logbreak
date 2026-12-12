import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { CollectionJob } from '../src/job.mjs';
import { Registry } from '../src/registry.mjs';
import { Dispatcher } from '../src/dispatcher.mjs';
import { websiteTool } from '../src/website-tool.mjs';
import { createWebsiteHttpReader } from '../src/http-source-adapter.mjs';

const from = '2026-11-01T00:00:00Z';
const to = '2026-11-30T23:59:59Z';
const source = { id: 'website', type: 'website', url: 'https://example.org', enabled: true, allowed: true };
const page = { pageId: 'p-1', canonicalUrl: 'https://example.org/item', publishedAt: '2026-11-20T12:00:00Z', summary: 'Коллекция', attributes: { brand: 'Studio' } };

/** Fake внешнего сервиса: `script` — очередь ответов по порядку запросов, последний повторяется. */
async function withFake(script, body) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const step = script[Math.min(requests.length, script.length) - 1];
    if (step.hang) return; // ответ не придёт: имитация зависшей зависимости
    res.writeHead(step.status, { 'content-type': 'application/json', ...step.headers });
    res.end(JSON.stringify(step.json ?? {}));
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    await body({ baseUrl: `http://127.0.0.1:${server.address().port}`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

async function collect(baseUrl, { attemptTimeoutMs = 1_000, timeoutMs = 5_000 } = {}) {
  const registry = new Registry([websiteTool(createWebsiteHttpReader({ baseUrl, attemptTimeoutMs }))]);
  const dispatcher = new Dispatcher(registry, { findSource: () => source, onUnexpectedError: () => {} });
  const job = new CollectionJob('job-1');
  job.enqueue();
  const started = Date.now();
  await dispatcher.run(job, { sourceIds: ['website'], from, to, timeoutMs });
  return { job, elapsed: Date.now() - started };
}

const ok = { status: 200, json: { pages: [page] } };

test('test_адаптер_6.1_при_успешном_ответе_сохраняет_карточку_с_происхождением', async () => {
  await withFake([ok], async ({ baseUrl, requests }) => {
    const { job } = await collect(baseUrl);
    assert.equal(job.status, 'completed');
    assert.equal(job.result.items.length, 1);
    assert.equal(job.result.items[0].originalUrl, 'https://example.org/item');
    assert.deepEqual(job.result.sourceFailures, []);
    assert.deepEqual(requests, ['/pages?source=website']);
  });
});

test('test_адаптер_6.1_при_неверном_baseUrl_не_создаётся', () => {
  assert.throws(() => createWebsiteHttpReader({ baseUrl: 'not a url' }), TypeError);
  assert.throws(() => createWebsiteHttpReader({ baseUrl: 'http://x', attemptTimeoutMs: 0 }), TypeError);
});

test('test_адаптер_6.4_зависшая_попытка_прерывается_по_таймауту_попытки', async () => {
  await withFake([{ hang: true }], async ({ baseUrl, requests }) => {
    const { job, elapsed } = await collect(baseUrl, { attemptTimeoutMs: 50 });
    assert.equal(job.status, 'failed');
    assert.deepEqual(job.result.sourceFailures, [{ sourceId: 'website', code: 'source_timeout' }]);
    assert.equal(requests.length, 3, 'не больше трёх попыток');
    assert.ok(elapsed < 1_500, `ожидание ограничено, прошло ${elapsed} мс`);
  });
});

test('test_адаптер_6.4_общий_предел_операции_обрывает_ожидание_раньше_таймаута_попытки', async () => {
  await withFake([{ hang: true }], async ({ baseUrl, requests }) => {
    const { job, elapsed } = await collect(baseUrl, { attemptTimeoutMs: 10_000, timeoutMs: 150 });
    assert.equal(job.status, 'failed');
    assert.deepEqual(job.result.sourceFailures, [{ sourceId: 'website', code: 'source_timeout' }]);
    assert.equal(requests.length, 1);
    assert.ok(elapsed < 1_000, `общий предел 150 мс, прошло ${elapsed} мс`);
  });
});

test('test_адаптер_6.5_временный_сбой_5xx_повторяется_и_завершается_успехом', async () => {
  await withFake([{ status: 503 }, ok], async ({ baseUrl, requests }) => {
    const { job } = await collect(baseUrl);
    assert.equal(job.status, 'completed');
    assert.equal(job.result.items.length, 1);
    assert.equal(requests.length, 2);
  });
});

test('test_адаптер_6.5_429_с_retry_after_повторяется_один_раз', async () => {
  await withFake([{ status: 429, headers: { 'retry-after': '0' } }, ok], async ({ baseUrl, requests }) => {
    const { job } = await collect(baseUrl);
    assert.equal(job.status, 'completed');
    assert.equal(requests.length, 2);
  });
});

test('test_адаптер_6.5_постоянный_сбой_ограничен_тремя_попытками', async () => {
  await withFake([{ status: 503 }], async ({ baseUrl, requests }) => {
    const { job } = await collect(baseUrl);
    assert.equal(job.status, 'failed');
    assert.deepEqual(job.result.sourceFailures, [{ sourceId: 'website', code: 'source_unavailable' }]);
    assert.equal(requests.length, 3);
  });
});

for (const [name, response, code] of [
  ['403_запрет_сбора', { status: 403 }, 'collection_not_allowed'],
  ['400_ошибка_клиента', { status: 400 }, 'invalid_source_response'],
  ['200_без_списка_pages', { status: 200, json: { pages: 'x' } }, 'invalid_source_response'],
]) {
  test(`test_адаптер_6.5_${name}_не_повторяется`, async () => {
    await withFake([response, ok], async ({ baseUrl, requests }) => {
      const { job } = await collect(baseUrl);
      assert.equal(job.status, 'failed');
      assert.deepEqual(job.result.sourceFailures, [{ sourceId: 'website', code }]);
      assert.equal(requests.length, 1, 'повтора быть не должно');
    });
  });
}
