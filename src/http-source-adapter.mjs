const DEFAULT_ATTEMPT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 5_000_000;

function fail(code, retryAfterSeconds = null) {
  return Object.assign(new Error(code), { code, retryAfterSeconds });
}

function retryAfter(headers) {
  const seconds = Number(headers.get('retry-after'));
  return Number.isInteger(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * Адаптер внешнего сервиса страниц сайтов (6.1).
 *
 * Возвращает `readSnapshot(source, context)` для `websiteTool`. Адрес зависимости задаётся
 * `baseUrl` (в приложении — переменная WEBSITE_API_BASE_URL), поэтому в тестах его заменяют
 * адресом fake-сервиса. `fetchImpl` тоже подменяется.
 *
 * Ограничение ожидания (6.4): каждая попытка живёт не дольше `attemptTimeoutMs`, а также не дольше
 * оставшегося до `context.deadline` времени и прерывается по `context.cancellationToken`.
 * Таймаут попытки превращается в `source_timeout`; повторы и общий предел делает Dispatcher (6.5).
 *
 * Соответствие HTTP → код Tool:
 *   200 + JSON {pages: [...]}  → записи;   403 → null (collection_not_allowed);
 *   429 → source_rate_limited (Retry-After);   5xx, сетевая ошибка → source_unavailable;
 *   прочие 4xx, не-JSON, неверная форма → invalid_source_response (без повтора).
 */
export function createWebsiteHttpReader({
  baseUrl,
  fetchImpl = fetch,
  attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
} = {}) {
  if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl)) {
    throw new TypeError('baseUrl must be an absolute URL');
  }
  if (!Number.isSafeInteger(attemptTimeoutMs) || attemptTimeoutMs < 1) {
    throw new TypeError('attemptTimeoutMs must be a positive integer');
  }

  return async function readSnapshot(source, context) {
    const remaining = Date.parse(context.deadline) - Date.now();
    if (remaining <= 0) throw fail('source_timeout');

    const attempt = new AbortController();
    const timer = setTimeout(() => attempt.abort(), Math.min(attemptTimeoutMs, remaining));
    const signal = AbortSignal.any([attempt.signal, context.cancellationToken]);
    const url = new URL('pages', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    url.searchParams.set('source', source.id);
    try {
      let response;
      try {
        response = await fetchImpl(url, { signal, headers: { accept: 'application/json' } });
      } catch {
        // Отмена Job приходит отдельно; здесь различаем зависшую попытку и сетевой сбой.
        throw fail(attempt.signal.aborted ? 'source_timeout' : 'source_unavailable');
      }

      if (response.status === 403) {
        await response.body?.cancel();
        return null;
      }
      if (response.status === 429) {
        await response.body?.cancel();
        throw fail('source_rate_limited', retryAfter(response.headers));
      }
      if (response.status >= 500) {
        await response.body?.cancel();
        throw fail('source_unavailable');
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw fail('invalid_source_response');
      }

      let body;
      try {
        const text = await response.text();
        if (text.length > MAX_RESPONSE_BYTES) throw fail('invalid_source_response');
        body = JSON.parse(text);
      } catch (error) {
        // Тело могло зависнуть уже после заголовков — это тоже таймаут попытки.
        if (attempt.signal.aborted) throw fail('source_timeout');
        throw error.code ? error : fail('invalid_source_response');
      }
      if (!Array.isArray(body?.pages)) throw fail('invalid_source_response');
      return body.pages;
    } finally {
      clearTimeout(timer);
    }
  };
}
