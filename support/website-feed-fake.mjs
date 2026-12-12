import { createServer } from 'node:http';
import { once } from 'node:events';

export function feedPage(overrides = {}) {
  return { records: [{
    externalId: 'item-1', publishedAt: '2026-11-20T12:00:00Z',
    originalUrl: 'https://brand.example/items/1', text: 'Public collection',
    attributes: { brand: 'Fake Brand', price: 1500 },
  }], nextCursor: null, observedAt: '2026-11-30T12:00:00Z', ...overrides };
}

export function fakeScenario(name) {
  const success = { body: feedPage() };
  switch (name) {
    case 'success': return [success];
    case 'wrong-content-type': return [{ headers: { 'content-type': 'text/html' }, body: feedPage() }];
    case 'outside-period': {
      const page = feedPage();
      page.records[0].publishedAt = '2026-12-01T12:00:00Z';
      return [{ body: page }];
    }
    case 'malformed-json': return [{ rawBody: '{' }];
    case 'temporary-error': return [{ status: 503, body: { diagnostic: 'fake only' } }, success];
    case 'forbidden': return [{ status: 403, body: {} }];
    case 'rate-limit': return [{ status: 429, headers: { 'retry-after': '0' }, body: {} }, success];
    case 'hang': return [{ hang: true }];
    case 'slow-body': return [{ ...success, delayMs: 2000, headersFirst: true }];
    case 'disconnect': return [{ disconnect: true }];
    default: throw new TypeError(`Unknown fake scenario: ${name}`);
  }
}

/** A real local HTTP dependency; repeated calls consume a scripted response list. */
export async function startWebsiteFeedFake({ responses = fakeScenario('success'), port = 0 } = {}) {
  if (!Array.isArray(responses) || responses.length === 0) throw new TypeError('Expected fake responses');
  const requests = [];
  const timers = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method !== 'GET' || url.pathname !== '/publications') {
      response.writeHead(404); response.end(); return;
    }
    const scenario = responses[Math.min(requests.length, responses.length - 1)];
    requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if (scenario.disconnect) { request.socket.destroy(); return; }
    if (scenario.hang) return;
    const headers = { 'content-type': 'application/json; charset=utf-8', ...scenario.headers };
    for (const [key, value] of Object.entries(headers)) if (value !== null) response.setHeader(key, value);
    response.statusCode = scenario.status ?? 200;
    if (scenario.headersFirst) response.flushHeaders();
    const finish = () => response.end(scenario.rawBody ?? JSON.stringify(scenario.body ?? feedPage()));
    if (scenario.delayMs) {
      const timer = setTimeout(() => { timers.delete(timer); finish(); }, scenario.delayMs);
      timers.add(timer);
      response.once('close', () => { clearTimeout(timer); timers.delete(timer); });
    } else finish();
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  let closing;
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests,
    close() {
      closing ??= new Promise((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.close(resolve);
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
