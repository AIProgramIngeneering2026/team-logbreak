import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CollectionJob, JobPersistenceError } from '../src/job.mjs';
import { Registry } from '../src/registry.mjs';
import { Dispatcher } from '../src/dispatcher.mjs';
import { telegramChannelTool } from '../src/telegram-tool.mjs';
import { websiteTool } from '../src/website-tool.mjs';

const states = ['created', 'queued', 'collecting', 'processing', 'completed', 'partial', 'failed', 'cancelled'];
const success = { items: [], sourceFailures: [] };
const partial = { items: [], sourceFailures: [{ sourceId: 'source', code: 'source_unavailable' }] };
// Expected domain rules are declared independently of the implementation's transition map.
const commands = [
  ['enqueue', 'queued', ['created'], (job) => job.enqueue()],
  ['start', 'collecting', ['queued'], (job) => job.start()],
  ['process', 'processing', ['collecting'], (job) => job.process()],
  ['finish', 'completed', ['processing'], (job) => job.finish(success)],
  ['finish_partial', 'partial', ['processing'], (job) => job.finish(partial)],
  ['fail', 'failed', ['collecting', 'processing'], (job) => job.fail({ code: 'source_unavailable' })],
  ['cancel', 'cancelled', ['queued', 'collecting', 'processing'], (job) => job.cancel()],
];

for (const state of states) {
  for (const [command, target, allowed, execute] of commands) {
    const accepted = allowed.includes(state);
    test(`test_job_${command}_из_${state}_${accepted ? 'переходит_в_' + target : 'отклонён_без_изменений'}`, () => {
      // Arrange
      const job = CollectionJob.restore({ id: 'matrix', status: state,
        result: state === 'completed' ? success : state === 'partial' ? partial : null });
      const before = job.snapshot();
      const abortedBefore = job.signal.aborted;
      // Act / Assert
      if (accepted) {
        execute(job);
        assert.equal(job.status, target);
        assert.equal(job.signal.aborted, target === 'failed' || target === 'cancelled');
        assert.deepEqual(job.result, command === 'finish' ? success
          : command === 'finish_partial' ? partial
            : command === 'fail' ? { code: 'source_unavailable' } : null);
      } else {
        assert.throws(() => execute(job), { code: 'invalid_state_transition', from: state, to: target });
        assert.deepEqual(job.snapshot(), before);
        assert.equal(job.signal.aborted, abortedBefore);
      }
    });
  }
}

for (const [command, from, target, execute] of [
  ['finish', 'processing', 'completed', (job) => job.finish(success)],
  ['fail', 'collecting', 'failed', (job) => job.fail({ code: 'source_unavailable' })],
  ['cancel', 'queued', 'cancelled', (job) => job.cancel()],
]) {
  test(`test_job_при_сбое_сохранения_на_${command}_не_публикует_состояние_и_не_прерывает_работу`, () => {
    // Arrange: persistence is the external boundary, domain transition is real.
    const cause = new Error('test persistence failure');
    const writes = [];
    const job = CollectionJob.restore({ id: 'persist', status: from, result: null }, {
      saveTransition(next, previous) { writes.push({ next, previous }); throw cause; },
    });
    // Act / Assert
    assert.throws(() => execute(job), (error) => error instanceof JobPersistenceError && error.cause === cause);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].previous, from);
    assert.equal(writes[0].next.status, target);
    assert.equal(job.status, from);
    assert.equal(job.result, null);
    assert.equal(job.signal.aborted, false);
  });
}

test('test_job_при_изменении_копии_результата_сохраняет_исходные_данные', () => {
  // Arrange
  const result = { items: [{ brand: 'Original' }], sourceFailures: [] };
  const job = CollectionJob.restore({ id: 'clone', status: 'processing', result: null });
  // Act
  job.finish(result);
  result.items[0].brand = 'Changed input';
  const snapshot = job.snapshot();
  snapshot.result.items[0].brand = 'Changed snapshot';
  // Assert
  assert.equal(job.result.items[0].brand, 'Original');
});

for (const [name, tools] of [
  ['нет_типа', [{ collect() {} }]],
  ['нет_collect', [{ sourceType: 'website' }]],
  ['пустой_тип', [{ sourceType: '', collect() {} }]],
  ['дубликат', [{ sourceType: 'website', collect() {} }, { sourceType: 'website', collect() {} }]],
]) {
  test(`test_registry_при_${name}_отклоняет_конфигурацию`, () => {
    // Arrange: table entry contains the invalid configuration.
    // Act / Assert
    assert.throws(() => new Registry(tools), TypeError);
  });
}

test('test_registry_при_известном_и_неизвестном_типе_возвращает_tool_или_явную_ошибку', () => {
  // Arrange
  const tool = { sourceType: 'website', collect() {} };
  const registry = new Registry([tool]);
  // Act / Assert
  assert.equal(registry.get('website'), tool);
  assert.throws(() => registry.get('missing'), { code: 'unknown_operation', field: 'source.type' });
});

const from = '2026-11-01T00:00:00Z';
const to = '2026-11-30T23:59:59Z';
for (const [kind, factory] of [['telegram', telegramChannelTool], ['website', websiteTool]]) {
  for (const [name, change, field] of [
    ['нулевой_pageSize', { pageSize: 0 }, 'pageSize'],
    ['дробный_pageSize', { pageSize: 1.5 }, 'pageSize'],
    ['слишком_большой_pageSize', { pageSize: 501 }, 'pageSize'],
    ['неверный_from', { from: 'invalid' }, 'from'],
    ['обратный_период', { to: '2026-10-01T00:00:00Z' }, 'to'],
    ['курсор_не_строка', { cursor: 1 }, 'cursor'],
  ]) {
    test(`test_${kind}_при_${name}_отклоняет_запрос_до_чтения`, async () => {
      // Arrange: spy on the source read, real Tool validation.
      let reads = 0;
      const tool = factory(() => { reads++; return []; });
      const request = { source: { id: kind, type: kind, url: 'https://example.com' },
        from, to, pageSize: 1, cursor: null, ...change };
      const context = { cancellationToken: new AbortController().signal,
        deadline: new Date(Date.now() + 60_000).toISOString(), requestId: 'validation' };
      // Act
      const result = await tool.collect(request, context);
      // Assert
      assert.equal(result.code, 'invalid_tool_request');
      assert.equal(result.field, field);
      assert.equal(reads, 0);
    });
  }
  for (const pageSize of [1, 500]) {
    test(`test_${kind}_при_pageSize_${pageSize}_принимает_границу_и_читает_источник`, async () => {
      // Arrange
      let reads = 0;
      const tool = factory(() => { reads++; return []; });
      const context = { cancellationToken: new AbortController().signal,
        deadline: new Date(Date.now() + 60_000).toISOString(), requestId: 'boundary' };
      // Act
      const result = await tool.collect({ source: { id: kind, type: kind, url: 'https://example.com' },
        from, to, pageSize, cursor: null }, context);
      // Assert
      assert.deepEqual(result.records, []);
      assert.equal(result.nextCursor, null);
      assert.equal(reads, 1);
    });
  }
}

for (const [name, tools, expectedCode, expectedCalls] of [
  ['неизвестный_tool', [], 'unknown_operation', 0],
  ['исключение_tool', [{ sourceType: 'website', collect: () => { throw new Error('private'); } }], 'source_unavailable', 3],
]) {
  test(`test_dispatcher_при_${name}_завершает_job_ошибкой`, async () => {
    // Arrange: fake source lookup and real Registry/Dispatcher; spy wraps the Tool.
    let calls = 0;
    const registry = new Registry(tools.map((tool) => ({ ...tool,
      collect(...args) { calls++; return tool.collect(...args); } })));
    const dispatcher = new Dispatcher(registry, { findSource: (id) => ({
      id, type: 'website', allowed: true, enabled: true,
    }), onUnexpectedError: () => {} });
    const job = new CollectionJob('dispatcher');
    job.enqueue();
    // Act
    await dispatcher.run(job, { sourceIds: ['website'], from, to });
    // Assert
    assert.equal(job.status, 'failed');
    assert.equal(job.result.sourceFailures[0].code, expectedCode);
    assert.equal(calls, expectedCalls);
    assert.doesNotMatch(JSON.stringify(job.result), /private/);
  });
}
