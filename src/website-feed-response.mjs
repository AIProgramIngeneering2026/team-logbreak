import { isDateTime, isPublication, toolError } from './tool.mjs';

export const MAX_FEED_BYTES = 1024 * 1024;
const invalidResponse = () => toolError('invalid_source_response', { retryable: false });

function realDateTime(value) {
  if (!isDateTime(value)
    || !/T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(value)) return false;
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

function publicUrl(value) {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

function responseContractError(status, headers) {
  if (status === 429) {
    const raw = headers.get('retry-after');
    const seconds = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
    return toolError('source_rate_limited', {
      retryAfterSeconds: Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null,
    });
  }
  if (status >= 500 && status <= 599) return toolError('source_unavailable');
  if (status === 403) return toolError('collection_not_allowed', { retryable: false });
  if (status !== 200 || headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return invalidResponse();
  }
  return null;
}

/** Validate an already-read provider response. Never expose provider diagnostics. */
export function validateWebsiteFeed({ status, headers, body }, { from, to, pageSize }) {
  if (!realDateTime(from) || !realDateTime(to) || Date.parse(from) > Date.parse(to)
    || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    return toolError('invalid_tool_request', { retryable: false });
  }
  const contractError = responseContractError(status, headers);
  if (contractError) return contractError;
  let page;
  try { page = JSON.parse(body); } catch { return invalidResponse(); }
  if (!page || typeof page !== 'object' || Array.isArray(page)
    || !Array.isArray(page.records) || page.records.length > pageSize
    || !realDateTime(page.observedAt)
    || page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor.trim())
    || page.nextCursor !== null && page.records.length === 0) return invalidResponse();

  for (const record of page.records) {
    if (!isPublication(record) || !realDateTime(record.publishedAt) || !publicUrl(record.originalUrl)
      || typeof record.attributes.brand !== 'string' || !record.attributes.brand.trim()
      || record.attributes.price != null && (!Number.isFinite(record.attributes.price) || record.attributes.price < 0)
      || ['category', 'color', 'material'].some((key) => record.attributes[key] != null
        && typeof record.attributes[key] !== 'string')) return invalidResponse();
    const withinWindow = Date.parse(record.publishedAt) >= Date.parse(from)
      && Date.parse(record.publishedAt) <= Date.parse(to);
    if (!withinWindow) return invalidResponse();
  }
  // Ignore provider extensions without passing them to the project.
  return { records: page.records, nextCursor: page.nextCursor, observedAt: page.observedAt };
}

/** The caller owns fetch(), attempt timeout, total deadline and cancellation. */
export async function readWebsiteFeedResponse(response, request) {
  const contractError = responseContractError(response.status, response.headers);
  if (contractError) {
    // Error classification must not depend on the size or contents of an error body.
    try { await response.body?.cancel(); } catch { /* Preserve the HTTP error. */ }
    return contractError;
  }
  let reader;
  try {
    if (!response.body) return invalidResponse();
    reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_FEED_BYTES) {
        await reader.cancel().catch(() => {});
        return invalidResponse();
      }
      chunks.push(value);
    }
    let body;
    try { body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { return invalidResponse(); }
    return validateWebsiteFeed({ status: response.status, headers: response.headers, body }, request);
  } catch {
    return toolError('source_unavailable');
  } finally { reader?.releaseLock(); }
}
