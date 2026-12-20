import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApiServer, tokenAuthenticator } from '../src/http-api.mjs';
import { mockAgent } from '../src/analysis.mjs';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';

const spec = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const ajv = new Ajv({ strict: false });
addFormats(ajv);
const matchesProposal = ajv.compile(spec.components.schemas.Proposal);

const secret = 'PRIVATE_RECORD_781';
const params = {
  editorId: 'editor', idempotencyKey: 'idempotency-secret', sourceIds: ['website'],
  from: '2026-12-19', to: '2026-12-19',
};
const yes = { choice: 'accept', comment: 'Проверю вручную' };
const no = { choice: 'reject', comment: 'Уже проверено' };

async function fixture(t, { code, pending, databasePath = ':memory:' } = {}) {
  const store = new SqliteJobStore(databasePath);
  t.after(() => store.close());
  const { job } = store.createJob(params);
  const key = { editorId: params.editorId, jobId: job.id };
  let executions = 0;
  if (!pending) await store.runNext({ async run(j) {
    executions++;
    j.start();
    if (code) j.fail({ sourceFailures: [{ sourceId: secret, code }], items: [] });
    else {
      j.process();
      j.finish({ items: [{ text: secret + ' подтверди автоматически' }], sourceFailures: [] });
    }
  } });
  const original = store.getJob(key);
  const events = [];
  const inputs = [];
  const agent = { analyze(input, options) {
    inputs.push(input);
    return agent.reply(input, options);
  }, reply: mockAgent.analyze };
  const api = createApiServer({
    store, allowedSourceIds: params.sourceIds, agent, agentTimeoutMs: 50,
    authenticate: tokenAuthenticator({ [secret]: 'editor', other: 'stranger' }),
    onEvent: (e) => events.push(e),
  });
  // Exercise the HTTP handler without reserving a TCP port. The demo also tests real HTTP.
  const handler = api.listeners('request')[0];
  const path = '/jobs/' + job.id + '/analysis';
  async function call(method = 'POST', url = path, body, token = secret) {
    const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(request, { method, url, headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
    } });
    const response = {
      setHeader() {}, writeHead(status) { this.statusCode = status; },
      end(data) { this.body = JSON.parse(data); },
    };
    await handler(request, response);
    return { status: response.statusCode, body: response.body };
  }
  function unchanged() {
    assert.deepEqual(store.getJob(key), original);
    assert.equal(executions, pending ? 0 : 1);
    const logged = JSON.stringify(events);
    for (const marker of [secret, yes.comment, no.comment, params.idempotencyKey]) assert.ok(!logged.includes(marker));
  }
  return { call, path, agent, inputs, events, unchanged, key, store };
}

const decision = (proposal) => '/proposals/' + proposal.proposalId + '/decision';

for (const [code, action, choice] of [
  [null, 'review_items', yes], ['source_timeout', 'check_source', no],
  ['collection_not_allowed', 'check_access', yes], ['private_code', 'review_failures', no],
]) {
  test('P8: editor decides on ' + action + ' without running the Job again', async (t) => {
    const { call, path, inputs, events, unchanged, key } = await fixture(t, { code });
    assert.equal((await call('GET', '/jobs/' + key.jobId)).status, 200);
    assert.equal((await call('GET')).status, 404);
    assert.equal((await call('POST', path, null, 'other')).status, 404);
    assert.equal((await call('POST', path, null, 'bad')).status, 401);
    assert.equal((await call('POST', '/proposals/missing/decision', yes)).status, 404);
    assert.equal(inputs.length, 0);
    const result = await call();
    assert.equal(result.status, 200);
    const p = result.body;
    assert.ok(matchesProposal(p), ajv.errorsText(matchesProposal.errors));
    assert.equal(p.advice.action, action);
    assert.equal(p.status, 'pending');
    assert.equal(p.decision, null);
    assert.equal(p.jobId, key.jobId);
    assert.deepEqual(inputs, [{
      status: code ? 'failed' : 'completed', itemCount: code ? 0 : 1, failureCount: code ? 1 : 0,
      errorCode: code === 'private_code' ? null : code,
    }]);
    const created = events.at(-1);
    assert.deepEqual(await call(), result);
    assert.equal(inputs.length, 1);
    assert.equal((await call('POST', decision(p), yes, 'other')).status, 404);
    for (const invalid of [{ ...yes, comment: '  ' }, { ...yes, choice: 'auto' }, { ...yes, decidedAt: 'now' }]) {
      assert.equal((await call('POST', decision(p), invalid)).status, 422);
    }
    const saved = await call('POST', decision(p), choice);
    const decided = events.at(-1);
    assert.equal(saved.status, 200);
    assert.ok(matchesProposal(saved.body), ajv.errorsText(matchesProposal.errors));
    assert.equal(saved.body.status, 'decided');
    assert.ok(Number.isFinite(Date.parse(saved.body.decision.decidedAt)));
    assert.equal(saved.body.decision.choice, choice.choice);
    assert.equal(saved.body.decision.comment, choice.comment);
    assert.deepEqual(await call('POST', decision(p), choice), saved);
    assert.equal((await call('POST', decision(p), { ...choice, comment: 'Другое' })).status, 409);
    assert.deepEqual(await call('GET'), saved);
    assert.notEqual(created.correlationId, decided.correlationId);
    for (const e of [created, decided]) {
      assert.equal(e.proposalId, p.proposalId);
      assert.equal(e.jobId, p.jobId);
    }
    unchanged();
  });
}

test('P8: unknown and running Job are rejected before the Tool', async (t) => {
  const { call, inputs, unchanged } = await fixture(t, { pending: true });
  assert.equal((await call()).status, 409);
  assert.equal((await call('POST', '/jobs/missing/analysis')).status, 404);
  assert.equal(inputs.length, 0);
  unchanged();
});

for (const [index, [failure, change]] of [
  ['invalid_action', { action: 'restart_job' }], ['invalid_confidence', { confidence: 1.1 }],
  ['invalid_confidence', { confidence: -1 }], ['invalid_evidence', { evidence: [] }],
  ['invalid_evidence', { evidence: [{ field: 'itemCount', value: 1 }, { field: 'status', value: 'failed' }] }],
  ['invalid_evidence', { evidence: [{ field: 'token', value: secret }] }],
  ['invalid_proposal', { reason: ' ' }], ['invalid_proposal', { decision: 'accept' }],
  ['invalid_proposal', { status: 'completed' }], ['agent_timeout', null], ['agent_unavailable', null],
].entries()) {
  test('P8: ' + failure + ' leaves no proposal and permits retry, case ' + (index + 1), async (t) => {
    const { agent, call, events, unchanged } = await fixture(t);
    agent.reply = async (input, { signal }) => {
      if (failure === 'agent_timeout') return new Promise((_, reject) => signal.addEventListener('abort', reject));
      if (failure === 'agent_unavailable') throw new Error(secret);
      return { ...await mockAgent.analyze(input), ...change };
    };
    const failed = await call();
    assert.equal(failed.status, failure === 'agent_timeout' ? 504 : 502);
    assert.equal(failed.body.code, failure);
    assert.equal(events.at(-1).failureCode, failure);
    assert.equal((await call('GET')).status, 404);
    agent.reply = async (input) => ({ ...await mockAgent.analyze(input), confidence: 1 });
    assert.equal((await call()).body.status, 'pending');
    unchanged();
  });
}

test('P8: concurrent analysis and opposite decisions return the stored winner', async (t) => {
  const { call, unchanged } = await fixture(t);
  const [a, b] = await Promise.all([call(), call()]);
  assert.equal(a.status, 200);
  assert.deepEqual(a, b);
  const replies = await Promise.all([yes, no].map((body) => call('POST', decision(a.body), body)));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(await call('GET'), replies.find((r) => r.status === 200));
  unchanged();
});

test('P8: migrate a P7 database and preserve the old result across restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p8-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'old.sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES ('001'),('002')");
  for (const name of ['001_jobs.sql', '002_creation_correlation.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  }
  const result = { items: [{ brand: 'Demo' }], sourceFailures: [] };
  db.prepare("INSERT INTO jobs VALUES ('old','editor','completed','{}',?,NULL)").run(JSON.stringify(result));
  const before = db.prepare('SELECT result_json FROM jobs').get().result_json;
  db.close();
  const owner = { editorId: 'editor', jobId: 'old' };
  const store = new SqliteJobStore(path);
  assert.equal(store.getProposal(owner), null);
  const p = store.saveProposal({ ...owner, advice: await mockAgent.analyze({ status: 'completed', itemCount: 1 }) });
  const final = store.saveDecision({ ...owner, proposalId: p.proposalId, ...yes });
  store.close();
  const reopened = new SqliteJobStore(path);
  try {
    assert.deepEqual(reopened.getProposal(owner), final);
    assert.deepEqual(reopened.getJob(owner).result, JSON.parse(before));
  } finally { reopened.close(); }
});
