import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApiServer } from '../src/http-api.mjs';
import { SqliteJobStore } from '../src/sqlite-job-store.mjs';
import { Dispatcher } from '../src/dispatcher.mjs';
import { Registry } from '../src/registry.mjs';
import { MAX_FEED_BYTES, readWebsiteFeedResponse, validateWebsiteFeed } from '../src/website-feed-response.mjs';
import { fakeScenario, feedPage, startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

const request = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T23:59:59.999Z', pageSize: 100 };
const input = { from: '2026-11-01', to: '2026-11-30', sourceIds: ['website'] };

async function fakeFor(t, responses) {
  const fake = await startWebsiteFeedFake({ responses });
  t.after(() => fake.close());
  return fake;
}

async function project(t, responses) {
  let fake;
  let store;
  let server;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    } finally {
      try { store?.close(); } finally { await fake?.close(); }
    }
  });
  fake = await startWebsiteFeedFake({ responses });
  store = new SqliteJobStore(':memory:');
  const source = { id: 'website', type: 'website', url: fake.baseUrl, enabled: true, allowed: true };
  // Test composition only: Danil's production adapter owns transport, timeouts and retry policy.
  // The actual HTTP body validation, Dispatcher, Job, persistence and API stay real.
  const tool = { sourceType: 'website', async collect(parameters, context) {
    const url = new URL('/publications', fake.baseUrl);
    for (const key of ['from', 'to', 'pageSize']) url.searchParams.set(key, parameters[key]);
    url.searchParams.set('sourceId', parameters.source.id);
    if (parameters.cursor !== null) url.searchParams.set('cursor', parameters.cursor);
    const response = await fetch(url, { signal: context.cancellationToken, redirect: 'manual' });
    return readWebsiteFeedResponse(response, parameters);
  } };
  const dispatcher = new Dispatcher(new Registry([tool]), { findSource: () => source });
  server = createApiServer({ store, authenticate: () => 'editor', allowedSourceIds: ['website'] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(path, options = {}) {
    const response = await fetch(origin + path, { ...options, headers: {
      authorization: 'Bearer test', ...options.headers,
    } });
    return { status: response.status, value: await response.json() };
  }
  async function run() {
    const created = await call('/jobs', { method: 'POST', headers: {
      'content-type': 'application/json', 'idempotency-key': 'feed',
    }, body: JSON.stringify(input) });
    assert.equal(created.status, 202);
    await store.runNext(dispatcher);
    return { state: await call(`/jobs/${created.value.id}`),
      result: await call(`/jobs/${created.value.id}/results`) };
  }
  return { fake, run };
}

test('test_job_with_valid_external_feed_completes_and_exposes_result', async (t) => {
  // Arrange
  const app = await project(t, fakeScenario('success'));
  // Act
  const { state, result } = await app.run();
  // Assert
  assert.equal(state.value.status, 'completed');
  assert.equal(result.status, 200);
  assert.equal(result.value.items[0].brand, 'Fake Brand');
  assert.deepEqual(result.value.failures, []);
  assert.equal(app.fake.requests.length, 1);
  assert.equal(app.fake.requests[0].query.sourceId, 'website');
  assert.equal(app.fake.requests[0].query.from, request.from);
});

for (const [name, response] of [
  ['wrong_content_type', { headers: { 'content-type': 'text/html' }, body: feedPage() }],
  ['missing_content_type', { headers: { 'content-type': null }, body: feedPage() }],
  ['unexpected_status', { status: 201, body: feedPage() }],
  ['redirect', { status: 302, headers: { location: '/private' }, body: feedPage() }],
]) {
  test(`test_job_with_${name}_fails_without_successful_result`, async (t) => {
    // Arrange
    const app = await project(t, [response]);
    // Act
    const { state, result } = await app.run();
    // Assert
    assert.equal(state.value.status, 'failed');
    assert.equal(state.value.failures[0].code, 'invalid_source_response');
    assert.equal(result.status, 409);
    assert.equal(result.value.code, 'job_results_unavailable');
    assert.equal(app.fake.requests.length, 1);
  });
}

test('test_readable_body_with_wrong_header_is_consumed_but_rejected', async (t) => {
  // Arrange: valid JSON bytes, invalid media type; the body really crosses HTTP.
  const fake = await fakeFor(t, fakeScenario('wrong-content-type'));
  const response = await fetch(fake.baseUrl + '/publications');
  // Act
  const body = await response.text();
  const result = validateWebsiteFeed({ status: response.status, headers: response.headers, body }, request);
  // Assert
  assert.equal(response.bodyUsed, true);
  assert.equal(result.code, 'invalid_source_response');
  assert.equal(result.retryable, false);
});

test('test_job_when_feed_is_outside_period_fails_without_result', async (t) => {
  // Arrange: 200 + JSON + structurally valid publication, but outside from..to.
  const app = await project(t, fakeScenario('outside-period'));
  // Act
  const { state, result } = await app.run();
  // Assert: accepting the payload would incorrectly publish December in a November Job.
  assert.equal(state.value.status, 'failed');
  assert.equal(state.value.failures[0].code, 'invalid_source_response');
  assert.equal(result.status, 409);
  assert.equal(result.value.code, 'job_results_unavailable');
  assert.equal(app.fake.requests.length, 1);
});

for (const [name, change] of [
  ['missing_brand', (page) => { delete page.records[0].attributes.brand; }],
  ['negative_price', (page) => { page.records[0].attributes.price = -1; }],
  ['impossible_date', (page) => { page.records[0].publishedAt = '2026-02-30T12:00:00Z'; }],
  ['non_http_url', (page) => { page.records[0].originalUrl = 'file:///private/feed'; }],
  ['empty_page_with_cursor', (page) => { page.records = []; page.nextCursor = 'more'; }],
]) {
  test(`test_job_with_${name}_rejects_content`, async (t) => {
    // Arrange
    const page = feedPage(); change(page);
    const app = await project(t, [{ body: page }]);
    // Act
    const { state, result } = await app.run();
    // Assert
    assert.equal(state.value.status, 'failed');
    assert.equal(state.value.failures[0].code, 'invalid_source_response');
    assert.equal(result.status, 409);
  });
}

test('test_json_decoding_and_stream_size_limit_reject_invalid_body', async (t) => {
  for (const [name, rawBody] of [
    ['broken_json', '{'], ['oversized', 'x'.repeat(MAX_FEED_BYTES + 1)],
    ['invalid_utf8', Buffer.from([0xff, 0xfe])],
  ]) await t.test(name, async (t) => {
    // Arrange
    const fake = await fakeFor(t, [{ rawBody }]);
    const response = await fetch(fake.baseUrl + '/publications');
    // Act
    const result = await readWebsiteFeedResponse(response, request);
    // Assert
    assert.equal(result.code, 'invalid_source_response');
    assert.equal(result.retryable, false);
  });
});

test('test_fake_reproduces_transient_statuses_and_success_in_order', async (t) => {
  // Arrange: test the dependency script, not Danil's future adapter retry policy.
  const fake = await fakeFor(t, fakeScenario('temporary-error'));
  // Act
  const first = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
  const second = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
  // Assert
  assert.equal(first.code, 'source_unavailable');
  assert.equal(first.retryable, true);
  assert.equal(second.records[0].externalId, 'item-1');
  assert.equal(fake.requests.length, 2);
});

test('test_error_status_is_preserved_when_body_exceeds_success_limit', async (t) => {
  for (const [status, code, retryable] of [
    [503, 'source_unavailable', true], [429, 'source_rate_limited', true],
    [403, 'collection_not_allowed', false], [404, 'invalid_source_response', false],
  ]) await t.test(String(status), async (t) => {
    // Arrange: the error body must not change HTTP classification or retryability.
    const fake = await fakeFor(t, [{ status, rawBody: 'x'.repeat(MAX_FEED_BYTES + 1) }]);
    // Act
    const error = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
    // Assert
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal(fake.requests.length, 1);
  });
});

test('test_cancel_failure_does_not_replace_http_status_error', async () => {
  // Arrange: cancellation itself may fail after headers have arrived.
  const response = new Response(new ReadableStream({ cancel() { throw new Error('cancel failed'); } }), { status: 503 });
  // Act
  const error = await readWebsiteFeedResponse(response, request);
  // Assert
  assert.equal(error.code, 'source_unavailable');
  assert.equal(error.retryable, true);
});

test('test_unknown_root_fields_do_not_break_or_escape_the_feed_contract', async (t) => {
  // Arrange
  const fake = await fakeFor(t, [{ body: feedPage({ providerExtension: { version: 2 } }) }]);
  // Act
  const page = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
  // Assert
  assert.equal(page.records[0].externalId, 'item-1');
  assert.deepEqual(Object.keys(page).sort(), ['nextCursor', 'observedAt', 'records']);
});

test('test_fake_rate_limit_and_forbidden_produce_typed_errors', async (t) => {
  for (const [scenario, code, retryable] of [
    ['rate-limit', 'source_rate_limited', true], ['forbidden', 'collection_not_allowed', false],
  ]) await t.test(scenario, async (t) => {
    // Arrange
    const fake = await fakeFor(t, fakeScenario(scenario));
    // Act
    const error = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
    // Assert
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal('diagnostic' in error, false);
  });
});

test('test_fake_can_hang_headers_and_be_closed_without_leaking_connections', async (t) => {
  // Arrange: verify controllable fake, not production timeout policy (6.4).
  const fake = await fakeFor(t, [{ hang: true }]);
  const pending = fetch(fake.baseUrl + '/publications');
  const rejected = assert.rejects(pending);
  // Act: close the fake after it has accepted the request.
  const deadline = Date.now() + 2000;
  while (fake.requests.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(fake.requests.length, 1);
  await fake.close();
  // Assert
  await rejected;
});

test('test_fake_slow_body_arrives_after_headers_and_can_be_interrupted', async (t) => {
  // Arrange: unlike hang, slow-body immediately delivers the status and headers.
  const fake = await fakeFor(t, fakeScenario('slow-body'));
  const response = await fetch(fake.baseUrl + '/publications');
  assert.equal(response.status, 200);
  assert.equal(response.bodyUsed, false);
  // Act
  const pending = readWebsiteFeedResponse(response, request);
  await fake.close();
  const result = await pending;
  // Assert
  assert.equal(response.bodyUsed, true);
  assert.equal(result.code, 'source_unavailable');
});

test('test_records_at_both_period_boundaries_are_accepted', async (t) => {
  // Arrange
  const page = feedPage();
  page.records = [request.from, request.to].map((publishedAt, index) => ({
    ...page.records[0], externalId: String(index), publishedAt,
  }));
  const fake = await fakeFor(t, [{ body: page }]);
  // Act
  const result = await readWebsiteFeedResponse(await fetch(fake.baseUrl + '/publications'), request);
  // Assert
  assert.equal(result.records.length, 2);
});
