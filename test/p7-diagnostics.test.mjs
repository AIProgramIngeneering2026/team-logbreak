import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/job-store-runtime.mjs';
import { startServer } from '../src/server.mjs';
import { feedPage, startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

test('P7: HTTP and worker events link successful and failed Jobs without leaking secrets', async (t) => {
  const secret = 'PRIVATE_DOCUMENT_SENTINEL_73';
  const directory = mkdtempSync(join(tmpdir(), 'logbreak-p7-'));
  const page = feedPage({
    records: [{
      externalId: 'item-1', publishedAt: '2026-11-28T12:00:00Z',
      originalUrl: 'https://brand.example/items/1', text: secret,
      attributes: { brand: 'Fake Brand' },
    }],
  });
  const fake = await startWebsiteFeedFake({ responses: [{ body: page }, { status: 403, body: {} }] });
  const events = [];
  const onEvent = (event) => events.push(event);
  const store = createStore({
    databasePath: join(directory, 'jobs.sqlite'),
    sources: [{ id: 'website', type: 'website', url: 'https://brand.example/' }],
    allowedSourceIds: ['website'], websiteApiBaseUrl: fake.baseUrl, onEvent,
  });
  const server = await startServer({
    store, tokens: { 'SECRET_API_TOKEN_81': 'editor' }, allowedSourceIds: ['website'],
    port: 0, onEvent,
  });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await store.close();
    await fake.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const requestBody = { from: '2026-11-28', to: '2026-11-28', sourceIds: ['website'] };
  const headers = { authorization: 'Bearer SECRET_API_TOKEN_81' };
  async function create(key) {
    const response = await fetch(base + '/jobs', {
      method: 'POST', headers: {
        ...headers, 'content-type': 'application/json', 'idempotency-key': key,
      }, body: JSON.stringify(requestBody),
    });
    assert.equal(response.status, 202);
    return { correlationId: response.headers.get('x-correlation-id'), job: await response.json() };
  }
  async function untilFinished(jobId) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const response = await fetch(base + `/jobs/${jobId}`, { headers });
      const job = await response.json();
      if (['completed', 'failed'].includes(job.status)) {
        return { correlationId: response.headers.get('x-correlation-id'), job };
      }
      await delay(20);
    }
    assert.fail('Job did not finish');
  }

  const successful = await create('first');
  const db = new DatabaseSync(join(directory, 'jobs.sqlite'));
  try {
    const row = db.prepare('SELECT creation_correlation_id FROM jobs WHERE id = ?')
      .get(successful.job.id);
    assert.equal(row.creation_correlation_id, successful.correlationId);
  } finally {
    db.close();
  }
  const completed = await untilFinished(successful.job.id);
  assert.equal(completed.job.status, 'completed');
  const denied = await create('second');
  const failed = await untilFinished(denied.job.id);
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.failures[0].code, 'collection_not_allowed');

  for (const [created, finished] of [[successful, completed], [denied, failed]]) {
    assert.notEqual(created.correlationId, finished.correlationId);
    const creationEvent = events.find((event) => event.event === 'http_request'
      && event.correlationId === created.correlationId && event.jobId === created.job.id);
    const statusEvent = events.find((event) => event.event === 'http_request'
      && event.correlationId === finished.correlationId && event.jobId === created.job.id);
    const started = events.find((event) => event.event === 'job_started' && event.jobId === created.job.id);
    const ended = events.find((event) => event.event === 'job_finished' && event.jobId === created.job.id);
    assert.equal(creationEvent.operation, 'create_job');
    assert.equal(statusEvent.operation, 'get_job');
    assert.equal(started.correlationId, created.correlationId);
    assert.equal(ended.correlationId, created.correlationId);
    assert.equal(ended.operation, 'collect_job');
    assert.equal(ended.outcome, finished.job.status);
    assert.ok(events.every((event) => Number.isFinite(Date.parse(event.time)) && event.level));
  }
  const failure = events.find((event) => event.event === 'job_finished' && event.jobId === denied.job.id);
  assert.equal(failure.failureCode, 'collection_not_allowed');
  const logged = JSON.stringify(events);
  assert.ok(!logged.includes(secret));
  assert.ok(!logged.includes('SECRET_API_TOKEN_81'));
  assert.ok(!logged.includes('first') && !logged.includes('second'));
});
