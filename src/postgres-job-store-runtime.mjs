import { PostgresJobStore } from './postgres-job-store.mjs';
import { createDispatcher, runWorker } from './job-store-runtime.mjs';

export async function createStore(options) {
  const { databaseUrl = process.env.DATABASE_URL, onEvent = () => {}, onError = () => {} } = options;
  const { dispatcher, sourceIds } = createDispatcher(options);
  const store = await PostgresJobStore.open(databaseUrl);
  try { await store.recoverInterrupted({ onEvent }); }
  catch (error) { await store.close(); throw error; }
  const stopping = new AbortController();
  // Error objects can contain SQL / credentials. The caller receives a fixed
  // safe code; no raw database error is sent to stderr or the event journal.
  const safeError = () => { try { onError('job_store_unavailable'); } catch { /* best effort */ } };
  const work = runWorker(store, dispatcher, stopping.signal, safeError, onEvent).catch((error) => {
    if (!(stopping.signal.aborted && error.name === 'AbortError')) safeError();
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
