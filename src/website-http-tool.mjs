import { toolError } from './tool.mjs';
import { readWebsiteFeedResponse } from './website-feed-response.mjs';

const DEFAULT_ATTEMPT_TIMEOUT_MS = 5_000;

/**
 * Рабочий Tool сайта поверх HTTP feed (6.1, 6.4).
 *
 * Адрес зависимости задаёт `baseUrl` (в runtime - WEBSITE_API_BASE_URL), в тестах это адрес fake.
 * Контракт запроса и ответа описан в docs/website-feed-contract.md, проверку статуса, заголовков
 * и содержимого выполняет `readWebsiteFeedResponse`.
 *
 * Ожидание: каждая попытка живёт не дольше `attemptTimeoutMs` и не дольше остатка до
 * `context.deadline`. Один таймер покрывает и ожидание заголовков, и чтение тела.
 * Повторы выполняет только Dispatcher (до трёх попыток на страницу), сам Tool их не делает,
 * поэтому число попыток не перемножается.
 */
export function websiteHttpTool({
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

  return Object.freeze({
    sourceType: 'website',
    async collect(request, context) {
      if (request?.source?.type !== 'website' || typeof request.source.id !== 'string'
        || !request.source.id.trim() || !(request.cursor === null || typeof request.cursor === 'string')
        || !Number.isFinite(Date.parse(request.from)) || !Number.isFinite(Date.parse(request.to))) {
        return toolError('invalid_tool_request');
      }
      if (context.cancellationToken.aborted) return toolError('cancelled');
      const remaining = Date.parse(context.deadline) - Date.now();
      if (remaining <= 0) return toolError('source_timeout');

      const url = new URL('publications', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
      url.searchParams.set('sourceId', request.source.id);
      url.searchParams.set('from', new Date(request.from).toISOString());
      url.searchParams.set('to', new Date(request.to).toISOString());
      url.searchParams.set('pageSize', String(request.pageSize));
      if (request.cursor !== null) url.searchParams.set('cursor', request.cursor);

      const attempt = new AbortController();
      const timer = setTimeout(() => attempt.abort(), Math.min(attemptTimeoutMs, remaining));
      const signal = AbortSignal.any([attempt.signal, context.cancellationToken]);
      try {
        let outcome;
        try {
          const response = await fetchImpl(url, { signal, redirect: 'manual', headers: { accept: 'application/json' } });
          outcome = await readWebsiteFeedResponse(response, request);
        } catch {
          outcome = toolError('source_unavailable');
        }
        // Причину сбоя определяет адаптер: чтение тела при таймауте отдаёт source_unavailable.
        if (context.cancellationToken.aborted) return toolError('cancelled');
        if (attempt.signal.aborted) return toolError('source_timeout');
        return outcome;
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
