import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/job-store-runtime.mjs';
import { createApiServer, tokenAuthenticator } from '../src/http-api.mjs';
import { mockAgent } from '../src/analysis.mjs';

test('P8: HTTP demo with mock, rejection, retry, decision and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logbreak-demo-'));
  const sources = JSON.parse(readFileSync(new URL('../config/sources.example.json', import.meta.url)));
  const events = [];
  let calls = 0;
  const agent = { async analyze(input) {
    const answer = await mockAgent.analyze(input);
    // A compromised Tool tries to decide instead of the operator on the first call.
    return ++calls === 1 ? { ...answer, decision: 'accept' } : answer;
  } };
  let store;
  let server;
  let origin;
  async function start() {
    store = createStore({
      databasePath: join(dir, 'demo.sqlite'), sources, websiteApiBaseUrl: '',
      onEvent: (e) => events.push(e),
    });
    server = createApiServer({
      store, agent, allowedSourceIds: ['website'], authenticate: tokenAuthenticator({ demoToken: 'operator' }),
      onEvent: (e) => events.push(e),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await store?.close();
  }
  async function request(path, method = 'GET', body, expected = 200) {
    const response = await fetch(origin + path, {
      method, body: JSON.stringify(body),
      headers: { authorization: 'Bearer demoToken', 'content-type': 'application/json', 'idempotency-key': 'demoJob' },
    });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }
  try {
    await start();
    const job = await request('/jobs', 'POST', {
      from: '2026-12-19', to: '2026-12-19', sourceIds: ['website'],
    }, 202);
    const path = '/jobs/' + job.id;
    const deadline = Date.now() + 5000;
    while ((await request(path)).status !== 'completed') {
      assert.ok(Date.now() < deadline, 'Collection did not complete');
      await delay(25);
    }
    const before = await request(path + '/results');
    assert.equal(calls, 0);
    const analyze = path + '/analysis';
    assert.equal((await request(analyze, 'POST', undefined, 502)).code, 'invalid_proposal');
    await request(analyze, 'GET', undefined, 404);
    const proposal = await request(analyze, 'POST');
    assert.equal(proposal.status, 'pending');
    const decision = '/proposals/' + proposal.proposalId + '/decision';
    const choice = { choice: 'accept', comment: 'Проверю публикации перед выпуском' };
    const final = await request(decision, 'POST', choice);
    assert.equal(final.decision.choice, 'accept');
    await stop();
    await start();
    assert.deepEqual(await request(analyze), final);
    assert.deepEqual(await request(decision, 'POST', choice), final);
    assert.deepEqual(await request(path + '/results'), before);
    assert.equal(calls, 2);
    const log = events.filter((e) => ['analyze_job', 'decide_proposal'].includes(e.operation));
    assert.equal(log[0].failureCode, 'invalid_proposal');
    assert.equal(log.length, 4);
    assert.equal(new Set(log.map((e) => e.correlationId)).size, 4);
    assert.ok(log.every((e) => e.jobId === job.id));
    assert.ok(log.slice(1).every((e) => e.proposalId === proposal.proposalId));
    for (const marker of ['demoToken', 'demoJob', choice.comment, sources[0].entries[0].summary]) {
      assert.ok(!JSON.stringify(events).includes(marker));
    }
    for (const event of log) console.log(JSON.stringify(event));
    console.log(JSON.stringify({ action: proposal.advice.action, choice: final.decision.choice, restartVerified: true }));
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
