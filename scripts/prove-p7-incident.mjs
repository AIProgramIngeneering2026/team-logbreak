import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/job-store-runtime.mjs';
import { startServer } from '../src/server.mjs';
import { startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

const directory = mkdtempSync(join(tmpdir(), 'logbreak-p7-incident-'));
const fake = await startWebsiteFeedFake({
  responses: [{ status: 503, body: { diagnostic: 'PRIVATE_FAKE_RESPONSE' } }],
});
const events = [];
const store = createStore({
  databasePath: join(directory, 'jobs.sqlite'),
  sources: [{ id: 'website', type: 'website', url: 'https://brand.example/' }],
  allowedSourceIds: ['website'], websiteApiBaseUrl: fake.baseUrl,
  onEvent: (event) => events.push(event),
});
let server;
try {
  server = await startServer({
    store, tokens: { PRIVATE_DEMO_TOKEN: 'editor' }, allowedSourceIds: ['website'],
    port: 0, onEvent: (event) => events.push(event),
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer PRIVATE_DEMO_TOKEN' };
  const created = await fetch(base + '/jobs', {
    method: 'POST', headers: {
      ...headers, 'content-type': 'application/json', 'idempotency-key': 'p7-incident',
    },
    body: JSON.stringify({ from: '2026-11-28', to: '2026-11-28', sourceIds: ['website'] }),
  });
  assert.equal(created.status, 202);
  const creationCorrelationId = created.headers.get('x-correlation-id');
  const { id: jobId } = await created.json();
  const deadline = Date.now() + 5_000;
  let job;
  let statusCorrelationId;
  while (Date.now() < deadline) {
    const status = await fetch(base + `/jobs/${jobId}`, { headers });
    statusCorrelationId = status.headers.get('x-correlation-id');
    job = await status.json();
    if (job.status === 'failed') break;
    await delay(20);
  }
  assert.equal(job.status, 'failed');
  assert.equal(job.failures[0].code, 'source_unavailable');
  assert.equal(fake.requests.length, 3);
  for (const event of events.filter((event) => event.jobId === jobId
    && (event.correlationId === creationCorrelationId || event.correlationId === statusCorrelationId))) {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  }
  process.stdout.write(`${JSON.stringify({
    fakeRequests: fake.requests.length, jobStatus: job.status,
    failureCode: job.failures[0].code,
  })}\n`);
} finally {
  if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  await store.close();
  await fake.close();
  rmSync(directory, { recursive: true, force: true });
}
