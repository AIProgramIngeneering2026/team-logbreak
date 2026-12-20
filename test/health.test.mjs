import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from '../src/server.mjs';

test('health: readiness recovers, liveness stays up, health replies contain no database errors', async (t) => {
  let available = true;
  let checks = 0;
  const events = [];
  const store = {
    createJob() {}, getJob() {},
    health() { checks++; if (!available) throw new Error('postgres://SECRET:password@database/private'); return true; },
  };
  const server = await startServer({ store, tokens: { token: 'editor' }, allowedSourceIds: ['website'],
    port: 0, onEvent: (event) => events.push(event) });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  async function check(path, status, body, options) {
    const response = await fetch(url + path, options);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
    assert.ok(response.headers.get('x-correlation-id'));
  }
  await check('/health/ready', 200, { status: 'ready' });
  available = false;
  await check('/health/ready', 503, { status: 'not_ready' });
  await check('/health/live', 200, { status: 'alive' });
  assert.equal(checks, 2, 'liveness must not call the database');
  available = true;
  await check('/health/ready', 200, { status: 'ready' });
  await check('/health/live', 405, { code: 'unknown_operation', message: 'Метод не поддерживается', field: null }, { method: 'POST' });
  assert.equal(events[1].failureCode, 'database_unavailable');
  assert.ok(!JSON.stringify(events).includes('SECRET'));
});

test('health: a store without a working health probe is not ready', async (t) => {
  const store = { createJob() {}, getJob() {} };
  const server = await startServer({ store, tokens: { token: 'editor' }, allowedSourceIds: [], port: 0 });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(url + '/health/ready')).status, 503);
  assert.equal((await fetch(url + '/health/live')).status, 200);
});
