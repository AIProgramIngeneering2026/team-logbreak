import { AnalysisError, analysisFor, decide, mockAgent } from './analysis.mjs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { emitEvent, reportInternalError } from './event-log.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const statuses = new Set([
  'created', 'queued', 'collecting', 'processing',
  'completed', 'partial', 'failed', 'cancelled',
]);
const resultStatuses = new Set(['completed', 'partial']);
const domainErrors = {
  idempotency_conflict: [409, 'Ключ уже использован с другими параметрами', null],
  invalid_state_transition: [409, 'Недопустимый переход состояния задания', null],
  unknown_operation: [422, 'Неизвестная операция', 'operation'],
  invalid_tool_request: [422, 'Некорректные параметры задания', null],
  collection_not_allowed: [403, 'Сбор из источника запрещён', 'sourceIds'],
  unsupported_source: [422, 'Тип источника не поддерживается', 'sourceIds'],
  private_source_not_allowed: [422, 'Закрытые источники запрещены', 'sourceIds'],
};

class ApiError extends Error {
  constructor(status, code, message, field = null) {
    super(message);
    Object.assign(this, { status, code, field });
  }
}

function invalid(field, message) {
  return new ApiError(422, 'validation_error', message, field);
}

export function tokenAuthenticator(tokens) {
  const editors = new Map(Object.entries(tokens));
  if (!editors.size || [...editors].some(([token, editor]) =>
    !token || typeof editor !== 'string' || !editor.trim())) {
    throw new TypeError('Configure at least one token and editor ID');
  }
  return (token) => editors.get(token) ?? null;
}

function authenticateEditor(request, authenticate) {
  const match = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '');
  return match ? authenticate(match[1]) : null;
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}

function validateCreation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('body', 'Ожидается JSON-объект');
  }
  const fields = ['from', 'to', 'sourceIds'];
  for (const field of Object.keys(body)) {
    if (!fields.includes(field)) throw invalid(field, 'Неизвестное поле запроса');
  }
  if (!isDate(body.from)) throw invalid('from', 'Ожидается существующая дата YYYY-MM-DD');
  if (!isDate(body.to) || body.to < body.from) {
    throw invalid('to', 'Дата должна существовать и быть не раньше from');
  }
  if (!Array.isArray(body.sourceIds) || body.sourceIds.length < 1 || body.sourceIds.length > 20
    || body.sourceIds.some((id) => typeof id !== 'string' || !id.trim())
    || new Set(body.sourceIds).size !== body.sourceIds.length) {
    throw invalid('sourceIds', 'Нужны от 1 до 20 различных непустых идентификаторов источников');
  }
  return body;
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    request.resume();
    throw new ApiError(415, 'unsupported_media_type', 'Ожидается Content-Type application/json');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    request.resume();
    throw new ApiError(413, 'payload_too_large', 'Тело запроса превышает 64 КиБ');
  }
  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAbort);
    };
    const onData = (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        cleanup();
        request.resume();
        reject(new ApiError(413, 'payload_too_large', 'Тело запроса превышает 64 КиБ'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const onError = () => {
      cleanup();
      reject(new ApiError(400, 'request_incomplete', 'Не удалось полностью прочитать тело запроса'));
    };
    const onAbort = () => {
      onError();
      // IncomingMessage may emit error after aborted, when our listener was removed.
      request.once('error', () => {});
    };
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAbort);
  });
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json', 'Синтаксически некорректный JSON');
  }
}

function requestPath(target) {
  const rawPath = target.split('?', 1)[0];
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('\\')) {
    throw new ApiError(404, 'unknown_operation', 'Операция не найдена');
  }
  try {
    return new URL(target, 'http://localhost').pathname;
  } catch {
    throw new ApiError(404, 'unknown_operation', 'Операция не найдена');
  }
}

function jobView(job) {
  if (typeof job?.id !== 'string' || !statuses.has(job.status)) {
    throw new Error('Store returned an invalid job');
  }
  return {
    id: job.id,
    status: job.status,
    failureCode: job.result?.code ?? null,
    resultUrl: resultStatuses.has(job.status)
      ? `/jobs/${encodeURIComponent(job.id)}/results` : null,
    failures: job.result?.sourceFailures ?? [],
  };
}

function send(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  response.end(data);
}

/**
 * Store methods may be synchronous or asynchronous.
 * The store owns atomic creation, idempotency and queueing.
 */
export function createApiServer({
  agent = mockAgent, agentTimeoutMs = 1000,
  store, authenticate, allowedSourceIds, onError = reportInternalError, onEvent = () => {},
}) {
  if (typeof store?.createJob !== 'function' || typeof store?.getJob !== 'function'
    || typeof authenticate !== 'function' || !allowedSourceIds) {
    throw new TypeError('Expected store, authenticate and allowedSourceIds');
  }
  const allowed = new Set(allowedSourceIds);
  const server = createServer(async (request, response) => {
    const correlationId = randomUUID();
    response.setHeader('x-correlation-id', correlationId);
    let operation = 'unknown';
    let jobId = null;
    let proposalId;
    let failureCode = null;
    try {
      const path = requestPath(request.url);
      if (path === '/health/live' || path === '/health/ready') {
        operation = path.endsWith('/live') ? 'liveness' : 'readiness';
        if (request.method !== 'GET') {
          response.setHeader('allow', 'GET');
          throw new ApiError(405, 'unknown_operation', 'Метод не поддерживается');
        }
        if (path.endsWith('/live')) {
          send(response, 200, { status: 'alive' });
        } else {
          let ready = false;
          try { ready = await store.health?.() === true; } catch { /* Safe health response only. */ }
          if (!ready) failureCode = 'database_unavailable';
          send(response, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
        }
        return;
      }
      const jobRoute = /^\/jobs\/([^/]+)(\/results|\/analysis)?$/.exec(path);
      const decisionRoute = /^\/proposals\/([^/]+)\/decision$/.exec(path);
      const isCreation = path === '/jobs';
      const analysis = jobRoute?.[2] === '/analysis';
      if (!isCreation && !jobRoute && !decisionRoute) {
        throw new ApiError(404, 'unknown_operation', 'Операция не найдена');
      }
      const method = isCreation || decisionRoute || (analysis && request.method === 'POST') ? 'POST' : 'GET';
      if (decisionRoute) operation = 'decide_proposal';
      else if (analysis) operation = method === 'POST' ? 'analyze_job' : 'get_analysis';
      else operation = isCreation ? 'create_job' : jobRoute[2] ? 'get_job_results' : 'get_job';
      if (request.method !== method) {
        response.setHeader('allow', analysis ? 'GET, POST' : method);
        throw new ApiError(405, 'unknown_operation', 'Метод не поддерживается');
      }
      const editorId = await authenticateEditor(request, authenticate);
      if (typeof editorId !== 'string' || !editorId.trim()) {
        response.setHeader('www-authenticate', 'Bearer');
        throw new ApiError(401, 'authentication_required', 'Требуется токен редактора');
      }
      if (decisionRoute) {
        const saved = await decide(store, editorId, decisionRoute[1], await readBody(request));
        jobId = saved.jobId;
        proposalId = saved.proposalId;
        send(response, 200, saved);
        return;
      }
      if (isCreation) {
        const keys = request.headersDistinct['idempotency-key'] ?? [];
        const [idempotencyKey] = keys;
        if (keys.length !== 1 || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 128) {
          throw invalid('Idempotency-Key', 'Нужен ключ длиной от 1 до 128 символов');
        }
        const { from, to, sourceIds } = validateCreation(await readBody(request));
        if (sourceIds.some((id) => !allowed.has(id))) {
          throw new ApiError(403, 'collection_not_allowed', 'Сбор из источника запрещён', 'sourceIds');
        }
        const outcome = await store.createJob({
          editorId, idempotencyKey, from, to, sourceIds, correlationId,
        });
        if (typeof outcome?.created !== 'boolean') throw new Error('Invalid creation outcome');
        jobId = outcome.job?.id ?? null;
        send(response, outcome.created ? 202 : 200, jobView(outcome.job));
        return;
      }
      let requestedJobId;
      try {
        requestedJobId = decodeURIComponent(jobRoute[1]);
      } catch {
        throw new ApiError(404, 'job_not_found', 'Задание не найдено');
      }
      const job = await store.getJob({ editorId, jobId: requestedJobId, correlationId });
      if (!job) throw new ApiError(404, 'job_not_found', 'Задание не найдено');
      jobId = job.id;
      if (analysis) {
        request.resume();
        const saved = await analysisFor({
          store, editorId, job, create: method === 'POST', agent, timeoutMs: agentTimeoutMs,
        });
        proposalId = saved.proposalId;
        send(response, 200, saved);
        return;
      }
      if (!jobRoute[2]) {
        send(response, 200, jobView(job));
        return;
      }
      if (!resultStatuses.has(job.status)) {
        throw new ApiError(409, 'job_results_unavailable', 'Результат задания пока недоступен');
      }
      if (!Array.isArray(job.result?.items) || !Array.isArray(job.result?.sourceFailures)) {
        throw new Error('Store returned an invalid result');
      }
      send(response, 200, { items: job.result.items, failures: job.result.sourceFailures });
    } catch (error) {
      let failure = error;
      if (!(failure instanceof ApiError || failure instanceof AnalysisError)) {
        const known = domainErrors[error?.code];
        if (known) {
          const [status, message, field] = known;
          // Only documented field names may cross the HTTP boundary.
          const safeField = ['from', 'to', 'sourceIds', 'pageSize', 'operation', 'cursor']
            .includes(error.field) ? error.field : field;
          failure = new ApiError(status, error.code, message, safeField);
        } else {
          try { onError(error); } catch { /* Logging must not prevent an HTTP response. */ }
          failure = new ApiError(500, 'internal_error', 'Внутренняя ошибка сервиса');
        }
      }
      failureCode = failure.code;
      if (failure.code === 'decision_conflict') {
        jobId = failure.jobId ?? jobId;
        proposalId = failure.proposalId ?? proposalId;
      }
      if (!request.complete) request.resume();
      if (response.destroyed) return;
      send(response, failure.status, {
        code: failure.code, message: failure.message, field: failure.field,
      });
    } finally {
      emitEvent(onEvent, {
        event: 'http_request', level: failureCode ? 'error' : 'info',
        correlationId, jobId, operation, ...(proposalId && { proposalId }),
        outcome: failureCode ? 'error' : 'success',
        statusCode: response.statusCode,
        ...(failureCode && { failureCode }),
      });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}
