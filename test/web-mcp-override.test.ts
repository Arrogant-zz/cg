// Тесты экранов веб-интерфейса для подмены файла MCP: setup.js, runs.js, run.js и compare.js (решение владельца от 28.11.2026).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const web = (file: string) => import(pathToFileURL(path.resolve('web/js', file)).href);

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(handlers: Record<string, (opts?: RequestInit) => unknown>) {
  const calls: { url: string; method: string; body: any }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const key = `${method} ${url}`;
    const fn = handlers[key] ?? handlers[url];
    if (!fn) return new Response(JSON.stringify({ error: `Не замокано: ${key}` }), { status: 404 });
    return new Response(JSON.stringify(fn(init)), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const basePreview = {
  ok: true,
  issues: [],
  plan: [],
  planText: ['Проверка'],
  metrics: [],
  files: 10,
  queueAhead: [],
  sessions: { used: 0, capacity: 2 },
  overrides: {},
  mcpOverride: null,
  contract: { file: 'contracts/tools.json', version: 'v1', hash: 'aaaa', tools: 38, enabledTools: 38 },
  continueFrom: null,
  continueOptions: [],
  resolved: {
    title: 'Проверка',
    file: 'runs/demo-check.yaml',
    basket: { id: 'b1', title: 'Корзина', type: 'checking', file: 'baskets/b1.yaml', items: 4, cases: 4 },
    agent: { id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', commands: { reset: '/reset', capture: '/case-capture', curator: '/skill-curator' }, build: null, model: null },
    testOperator: { mode: 'new' },
    operator: { id: 'op', title: 'Оператор', provider: 'gigachat-v1' },
    judge: { id: 'jg', title: 'Судья', provider: 'gigachat-v1' },
    items: [],
    limits: { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 },
    repetitions: 1,
    retries: 1,
    startAt: null,
  },
};

test('setup.js: базовый режим, выбор валидного файла MCP через POST preview, невалидный файл блокирует запуск, сброс на базовый', async () => {
  const mod = await web('pages/setup.js');
  const baskets = [{ id: 'b1', title: 'Корзина', type: 'checking', hasCurator: false, hasExplicitCurator: false, curator: { enabled: false, every: 0, final: false, resetBefore: true }, checking: { confirmations: 'approve' }, file: 'baskets/b1.yaml', items: 4, cases: 4, errors: 0, warnings: 0 }];
  const dir = {
    agents: [{ id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', build: null, model: null, health: null }],
    models: [
      { id: 'op', title: 'Оператор', roles: ['operator'], provider: 'gigachat-v1' },
      { id: 'jg', title: 'Судья', roles: ['judge'], provider: 'gigachat-v1' },
    ],
    metrics: [],
  };
  const configs = [{ id: 'demo-check', title: 'Проверка', file: 'runs/demo-check.yaml', basket: { id: 'b1', title: 'Корзина', type: 'checking', items: 4 }, agent: 'fake-agent', continueFrom: null, testOperator: 'новый', ok: true, errors: 0, warnings: 0, lastRun: null }];

  // 1. Базовый контракт — POST /api/runs/preview, кнопка «Подложить файл MCP…».
  let calls = mockFetch({
    'GET /api/baskets': () => baskets,
    'GET /api/directory': () => dir,
    'GET /api/run-configs': () => configs,
    'POST /api/runs/preview': () => basePreview,
  });
  const ctx: any = { params: [], query: new URLSearchParams(), state: {} };
  const htmlBase = String(await mod.render(ctx));
  assert.match(htmlBase, /Контракт MCP/);
  assert.match(htmlBase, /Подложить файл MCP…/);
  assert.ok(!htmlBase.includes('Сбросить на базовый'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/runs/preview'));

  // 2. Валидный файл выбран -> POST /api/runs/preview с overrides.mcpTools, видны имя, сводка и «Сбросить на базовый».
  ctx.state.mcpTools = { name: 'tools-short.json', text: '{"tools":[]}' };
  calls = mockFetch({
    'GET /api/baskets': () => baskets,
    'GET /api/directory': () => dir,
    'GET /api/run-configs': () => configs,
    'POST /api/runs/preview': () => ({
      ...basePreview,
      mcpOverride: {
        name: 'tools-short.json',
        diff: { changedTools: [{ name: 'get_card_history', fields: ['description'] }], disabled: [], enabled: [], reordered: false, identical: false },
        summary: ['Изменены описания у 1 инструмента: get_card_history (описание)'],
      },
    }),
  });
  const htmlValid = String(await mod.render(ctx));
  const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/runs/preview');
  assert.ok(postCall, 'вызван POST /api/runs/preview');
  assert.equal(postCall.body.overrides.mcpTools.name, 'tools-short.json');
  assert.match(htmlValid, /tools-short\.json/);
  assert.match(htmlValid, /Сбросить на базовый/);
  assert.match(htmlValid, /Изменены описания у 1 инструмента/);
  assert.match(htmlValid, /data-action="start"/);

  // 3. Несовместимый файл -> ошибки, кнопка «Запустить прогон» disabled.
  mockFetch({
    'GET /api/baskets': () => baskets,
    'GET /api/directory': () => dir,
    'GET /api/run-configs': () => configs,
    'POST /api/runs/preview': () => ({
      ...basePreview,
      ok: false,
      issues: [{ severity: 'error', file: 'tools-short.json', line: 12, field: 'tools[0].inputSchema.properties.id.type', reason: 'Инструмент «get_card_history»: изменился тип' }],
      mcpOverride: null,
    }),
  });
  const htmlBad = String(await mod.render(ctx));
  assert.match(htmlBad, /изменился тип/);
  assert.match(htmlBad, /<button class="btn off" type="button" disabled>Запустить прогон<\/button>/);

  // 4. Сброс на базовый.
  let rerendered = false;
  ctx.rerender = () => {
    rerendered = true;
  };
  mod.actions.clearMcp({}, ctx);
  assert.equal(ctx.state.mcpTools, null);
  assert.equal(rerendered, true);
});

test('runs.js, run.js и compare.js: показ имени подменённого файла MCP только там, где он задан, и «сравниваем это» на контракте', async () => {
  const runsMod = await web('pages/runs.js');
  const runMod = await web('pages/run.js');
  const cmpMod = await web('pages/compare.js');

  const mkListRun = (id: number, mcpFile: string | null) => ({
    id,
    title: 'Проверка',
    type: 'checking',
    status: 'completed',
    error: null,
    configId: 'demo-check',
    configFile: 'runs/demo-check.yaml',
    mcpFile,
    createdAt: '2026-11-28T10:00:00Z',
    startAt: null,
    startedAt: '2026-11-28T10:00:00Z',
    finishedAt: '2026-11-28T10:01:00Z',
    testOperator: 'новый · стартовые скиллы сборки',
    senders: ['s1'],
    agent: { id: 'fake-agent', title: 'FakeAgent', build: null, model: null },
    models: { operator: 'op', judge: 'jg' },
    bars: [['ok', 'ok']],
    progress: { done: 2, total: 2, phase: null, pos: null, turns: null },
    success: { passed: 2, evaluated: 2 },
    score: { value: 100, evaluated: 2, total: 2, partial: false, passed: 2, actions: 100, answer: 100, withoutAnswer: 0, reason: '' },
    corrections: null,
    tech: 0,
    notEvaluated: 0,
    notStarted: 0,
    repetitions: 1,
  });

  // runs.js: у #11 виден MCP: tools-short.json, у #10 лишних меток нет, и кнопка «Сравнить #10 и #11» появилась!
  mockFetch({
    'GET /api/runs': () => ({ runs: [mkListRun(11, 'tools-short.json'), mkListRun(10, null)], manual: [] }),
    'GET /api/status': () => ({ stand: [] }),
    'GET /api/mcp/traffic?unbound=1': () => [],
  });
  const htmlRuns = String(await runsMod.render({ params: [], state: {}, query: new URLSearchParams() }));
  assert.match(htmlRuns, /MCP: tools-short\.json/);
  assert.match(htmlRuns, /Сравнить #10 и #11/);
  // У #10 без mcpFile метки MCP нет.
  assert.equal((htmlRuns.match(/MCP: /g) ?? []).length, 1);

  // run.js: шапка, снимок, сводка отличий и предупреждения.
  const runRec = {
    id: 11,
    key: 'run-0011',
    configId: 'demo-check',
    configFile: 'runs/demo-check.yaml',
    configHash: '1111',
    title: 'Проверка',
    type: 'checking',
    status: 'completed',
    error: null,
    createdAt: '2026-11-28T10:00:00Z',
    startAt: null,
    startedAt: '2026-11-28T10:00:00Z',
    finishedAt: '2026-11-28T10:01:00Z',
    testOperatorLabel: 'новый · стартовые скиллы сборки',
    mcpOverrideSummary: ['Изменены описания у 1 инструмента: get_card_history (описание)'],
    settings: {
      basket: { id: 'b1', title: 'Корзина', file: 'baskets/b1.yaml', hash: 'b1', type: 'checking', curator: { enabled: false, every: 0, final: false, resetBefore: true }, checking: { confirmations: 'approve' }, items: 1 },
      agent: { id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', hash: 'a1', build: null, model: null, learningKit: null },
      testOperator: { mode: 'new' },
      operator: { id: 'op', title: 'op', provider: 'gigachat-v1', model: 'm', file: 'models/op.yaml', hash: 'm1' },
      judge: null,
      metrics: [],
      limits: { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 },
      repetitions: 1,
      retries: 1,
      prompts: { operator: 'v1', judge: 'v1' },
      contract: {
        file: 'contracts/tools.json',
        hash: 'b2b2',
        version: 'v1',
        conditional: true,
        override: { name: 'tools-short.json', diff: { changedTools: [{ name: 'get_card_history', fields: ['description'] }], disabled: [], enabled: [], reordered: false, identical: false } },
      },
    },
    snapshot: { createdAt: '2026-11-28T10:00:00Z', files: [{ file: 'contracts/tools.json', hash: 'b2b2', group: 'contract', sha256: 'abc' }], settings: [] },
    plan: [],
    planText: [],
    metricsAvailability: [],
    warnings: [{ severity: 'warning', file: 'tools-short.json', reason: 'Агент вызвал инструмент, не запросив обновлённый tools/list' }],
    lines: [{ index: 1, senderId: 's1', history: [], status: 'completed', startedAt: null, finishedAt: null, error: null, prep: { status: 'ok', items: [], durationMs: 0 }, items: [], curatorPasses: [], counter: 0, current: null }],
    reruns: [],
    summary: [],
    retried: { attempts: 0, reevaluated: 0 },
    score: { value: null, evaluated: 0, total: 0, partial: false, passed: 0, actions: null, answer: null, withoutAnswer: 0, reason: 'нет оценённых кейсов', lines: [], items: [] },
    dorun: null,
  };
  mockFetch({
    'GET /api/runs/11': () => runRec,
    'GET /api/run-configs': () => [],
  });
  const htmlRun = String(await runMod.render({ params: ['11'], state: {}, query: new URLSearchParams() }));
  assert.match(htmlRun, /Файл MCP/);
  assert.match(htmlRun, /tools-short\.json/);
  assert.match(htmlRun, /Изменены описания у 1 инструмента/);
  assert.match(htmlRun, /Показать файл/);
  assert.match(htmlRun, /не запросив обновлённый tools\/list/);

  // compare.js: имя файла в <option>, бейдж в шапке и «сравниваем это» на строке контракта.
  mockFetch({
    'GET /api/runs': () => ({ runs: [mkListRun(11, 'tools-short.json'), mkListRun(10, null)], manual: [] }),
    'GET /api/compare?a=10&b=11': () => ({
      a: { id: 10, title: 'Проверка', type: 'checking', status: 'completed', finishedAt: '2026-11-28T10:01:00Z', testOperator: 'новый', mcpFile: null },
      b: { id: 11, title: 'Проверка', type: 'checking', status: 'completed', finishedAt: '2026-11-28T10:02:00Z', testOperator: 'новый', mcpFile: 'tools-short.json' },
      rows: [
        { key: 'contract', title: 'Контракт инструментов', a: 'v1 @aaaa', b: 'tools-short.json @b2b2', same: false, focus: true, details: ['Изменены описания у 1 инструмента: get_card_history (описание)'] },
        { key: 'operator', title: 'Тестовый оператор', a: 'новый', b: 'новый', same: true },
      ],
      conclusion: 'Отличается только: контракт инструментов',
      comparable: true,
      cases: [],
      counts: { better: 0, worse: 0, same: 0, na: 0 },
      common: { n: 0, passA: 0, passB: 0, scoreA: null, scoreB: null },
      metrics: [],
      limitations: [],
    }),
  });
  const htmlCmp = String(await cmpMod.render({ params: [], state: {}, query: new URLSearchParams('a=10&b=11') }));
  assert.match(htmlCmp, /MCP tools-short\.json/);
  assert.match(htmlCmp, /сравниваем это/);
  assert.match(htmlCmp, /Изменены описания у 1 инструмента/);
});
