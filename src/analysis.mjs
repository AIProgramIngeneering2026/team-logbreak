// Only this projection crosses the Tool boundary. No IDs, URLs, tokens or publication text.
const terminal = new Set(['completed', 'partial', 'failed', 'cancelled']);
const safeCodes = new Set([
  'invalid_tool_request', 'collection_not_allowed', 'source_timeout', 'source_rate_limited',
  'invalid_source_response', 'source_unavailable', 'cancelled', 'job_interrupted', 'unexpected_error',
]);
const actions = new Set(['review_items', 'review_period', 'check_source', 'check_access', 'review_failures']);

export function contextFor(job) {
  if (!terminal.has(job.status)) throw new AnalysisError('job_not_finished');
  const failures = job.result?.sourceFailures ?? [];
  const code = job.result?.code ?? failures[0]?.code;
  return Object.freeze({
    status: job.status, itemCount: job.result?.items?.length ?? 0, failureCount: failures.length,
    errorCode: safeCodes.has(code) ? code : null,
  });
}

const errors = {
  job_not_finished: [409, 'Сбор ещё не завершён'],
  proposal_not_found: [404, 'Предложение не найдено'],
  decision_conflict: [409, 'Решение уже принято'],
  invalid_decision: [422, 'Нужны выбор accept или reject и непустой комментарий'],
  analysis_unavailable: [503, 'Хранилище предложений недоступно'],
  agent_timeout: [504, 'Истекло время ожидания агента'],
  agent_unavailable: [502, 'Агент недоступен'],
  invalid_proposal: [502, 'Неверная структура предложения'],
  invalid_action: [502, 'Недопустимая рекомендация'],
  invalid_confidence: [502, 'Уверенность вне диапазона'],
  invalid_evidence: [502, 'Факты не совпадают с контекстом'],
};
export class AnalysisError extends Error {
  constructor(code) {
    const [status, message] = errors[code];
    super(message);
    this.status = status;
    this.code = code;
    this.field = null;
  }
}

export const mockAgent = {
  async analyze(input) {
    function advice(action, reason, field) {
      return { action, reason, evidence: [{ field, value: input[field] }], confidence: 0.9 };
    }
    if (input.status === 'completed') {
      return input.itemCount
        ? advice('review_items', 'В подборке есть публикации. Проверьте их перед выпуском.', 'itemCount')
        : advice('review_period', 'Подборка пуста. Уточните период сбора.', 'itemCount');
    }
    if (input.errorCode === 'collection_not_allowed') {
      return advice('check_access', 'Источник отказал в доступе. Проверьте разрешения.', 'errorCode');
    }
    if (['source_timeout', 'source_unavailable', 'source_rate_limited'].includes(input.errorCode)) {
      return advice('check_source', 'Проверьте доступность источника и ограничения запросов.', 'errorCode');
    }
    return advice('review_failures', 'Сбор завершён не полностью. Проверьте журнал задания.', 'status');
  },
};

function exact(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

function validate(answer, input) {
  if (!exact(answer, ['action', 'reason', 'evidence', 'confidence'])
    || typeof answer.reason !== 'string' || !answer.reason.trim() || answer.reason.includes('\0')) {
    throw new AnalysisError('invalid_proposal');
  }
  const { action, reason, evidence, confidence } = answer;
  if (!actions.has(action)) throw new AnalysisError('invalid_action');
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new AnalysisError('invalid_confidence');
  if (!Array.isArray(evidence) || !evidence.length) throw new AnalysisError('invalid_evidence');
  const facts = [];
  for (const fact of evidence) {
    if (!exact(fact, ['field', 'value']) || typeof fact.field !== 'string'
      || !Object.hasOwn(input, fact.field) || fact.value !== input[fact.field]) {
      throw new AnalysisError('invalid_evidence');
    }
    facts.push({ field: fact.field, value: fact.value });
  }
  return { action, reason, confidence, evidence: facts };
}

async function runAgent(agent, input, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new AnalysisError('agent_timeout'));
      controller.abort();
    }, timeoutMs);
  });
  let answer;
  try {
    answer = await Promise.race([agent.analyze(input, { signal: controller.signal }), deadline]);
  } catch {
    throw new AnalysisError(controller.signal.aborted ? 'agent_timeout' : 'agent_unavailable');
  } finally { clearTimeout(timer); }
  return validate(answer, input);
}

export async function analysisFor({ store, editorId, job, create, agent, timeoutMs }) {
  const input = contextFor(job);
  if (!store.getProposal || !store.saveProposal) throw new AnalysisError('analysis_unavailable');
  const owner = { editorId, jobId: job.id };
  const prior = await store.getProposal(owner);
  if (prior) return prior;
  if (!create) throw new AnalysisError('proposal_not_found');
  const advice = await runAgent(agent, input, timeoutMs);
  const saved = await store.saveProposal({ ...owner, advice });
  if (!saved) throw new AnalysisError('proposal_not_found');
  return saved;
}

export async function decide(store, editorId, proposalId, body) {
  if (!exact(body, ['choice', 'comment']) || !['accept', 'reject'].includes(body.choice)
    || typeof body.comment !== 'string' || !body.comment.trim() || body.comment.includes('\0')) {
    throw new AnalysisError('invalid_decision');
  }
  if (!store.saveDecision) throw new AnalysisError('analysis_unavailable');
  const saved = await store.saveDecision({ editorId, proposalId, choice: body.choice, comment: body.comment });
  if (!saved) throw new AnalysisError('proposal_not_found');
  if (saved.decision.choice !== body.choice || saved.decision.comment !== body.comment) {
    const error = new AnalysisError('decision_conflict');
    error.jobId = saved.jobId;
    error.proposalId = saved.proposalId;
    throw error;
  }
  return saved;
}
