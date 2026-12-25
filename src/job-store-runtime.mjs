import { reportInternalError } from './event-log.mjs';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Dispatcher } from './dispatcher.mjs';
import { Registry } from './registry.mjs';
import { SqliteJobStore } from './sqlite-job-store.mjs';
import { telegramChannelTool } from './telegram-tool.mjs';
import { isUri } from './tool.mjs';
import { websiteHttpTool } from './website-http-tool.mjs';
import { websiteTool } from './website-tool.mjs';

function loadSources() {
  const filename = process.env.JOB_SOURCES_FILE;
  if (!filename) throw new Error('Configure JOB_SOURCES_FILE');
  return JSON.parse(readFileSync(filename, 'utf8'));
}

export function createDispatcher({
  sources = loadSources(),
  allowedSourceIds,
  websiteApiBaseUrl = process.env.WEBSITE_API_BASE_URL,
  websiteAttemptTimeoutMs = process.env.WEBSITE_API_ATTEMPT_TIMEOUT_MS === undefined
    ? undefined : Number(process.env.WEBSITE_API_ATTEMPT_TIMEOUT_MS),
  fetchImpl,
  onError = reportInternalError,
}) {
  // Если задан адрес feed, сайты читаются по HTTP; иначе из entries источника (локальный снимок).
  const httpWebsite = typeof websiteApiBaseUrl === 'string' && websiteApiBaseUrl !== '';
  if (!Array.isArray(sources) || !sources.length) throw new TypeError('Expected a list of Job sources');

  const catalog = new Map();
  for (const source of sources) {
    if (typeof source?.id !== 'string' || !source.id.trim() || catalog.has(source.id)
      || !['telegram', 'website'].includes(source.type) || !isUri(source.url)
      || (!Array.isArray(source.entries) && !(httpWebsite && source.type === 'website'))) {
      throw new TypeError('Invalid or duplicate Job source');
    }
    catalog.set(source.id, { ...source, enabled: true, allowed: true });
  }

  if (allowedSourceIds !== undefined && (!Array.isArray(allowedSourceIds)
    || allowedSourceIds.some((id) => !catalog.has(id)))) {
    throw new TypeError('ALLOWED_SOURCE_IDS must refer to sources in JOB_SOURCES_FILE');
  }

  const allowed = new Set(allowedSourceIds ?? catalog.keys());
  const readSnapshot = (source) => catalog.get(source.id).entries;
  const dispatcher = new Dispatcher(
    new Registry([
      telegramChannelTool(readSnapshot, onError),
      httpWebsite
        ? websiteHttpTool({ baseUrl: websiteApiBaseUrl, attemptTimeoutMs: websiteAttemptTimeoutMs, fetchImpl })
        : websiteTool(readSnapshot, onError),
    ]),
    { findSource: (id) => allowed.has(id) ? catalog.get(id) : undefined, onUnexpectedError: onError },
  );
  return { dispatcher, sourceIds: [...catalog.keys()] };
}

export function createStore(options) {
  const { databasePath, onError = reportInternalError, onEvent = () => {} } = options;
  const { dispatcher, sourceIds } = createDispatcher(options);
  const store = new SqliteJobStore(databasePath);
  try {
    store.recoverInterrupted({ onEvent });
  } catch (error) {
    store.close();
    throw error;
  }

  const stopping = new AbortController();
  const work = runWorker(store, dispatcher, stopping.signal, onError, onEvent).catch((error) => {
    if (!(stopping.signal.aborted && error.name === 'AbortError')) onError(error);
  });
  let closing;
  return {
    sourceIds,
    health: () => store.health(),
    createJob: (request) => store.createJob(request),
    getJob: (request) => store.getJob(request),
    getProposal: (request) => store.getProposal(request),
    saveProposal: (request) => store.saveProposal(request),
    saveDecision: (request) => store.saveDecision(request),
    close() {
      stopping.abort();
      closing ??= work.finally(() => store.close());
      return closing;
    },
  };
}

export async function runWorker(store, dispatcher, signal, onError, onEvent) {
  let recoveryPending = false;
  while (!signal.aborted) {
    let waitMs = 50;
    try {
      if (recoveryPending) {
        await store.recoverInterrupted({ onEvent });
        recoveryPending = false;
      }
      if (await store.runNext(dispatcher, { onEvent })) continue;
    } catch (error) {
      if (!recoveryPending) onError(error);
      recoveryPending = true;
      waitMs = 250;
    }
    if (!signal.aborted) await delay(waitMs, undefined, { signal, ref: false });
  }
}
