// Тесты конструктора запуска прогона, последовательной постановки цепочки и обновлённых экранов
// (setup.js, run.js, runs.js, baskets.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const web = (file: string) => import(pathToFileURL(path.resolve('web/js', file)).href);

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(handlers: Record<string, (body?: any, url?: string) => unknown>) {
  const calls: { url: string; method: string; body: any }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const fn = handlers[`${method} ${url}`] ?? handlers[url];
    if (!fn) return new Response(JSON.stringify({ error: `Не замокано: ${method} ${url}` }), { status: 404 });
    return new Response(JSON.stringify(fn(body, url)), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const BASKETS = [
  {
    id: 'second-line-train',
    title: 'Вторая линия · обучение',
    type: 'training',
    hasCurator: true,
    hasExplicitCurator: false,
    curator: { enabled: true, every: 3, final: true, resetBefore: true },
    checking: { confirmations: 'approve' },
    file: 'baskets/second-line-train.yaml',
    items: 7,
    cases: 4,
    errors: 0,
    warnings: 0,
  },
  {
    id: 'check-only',
    title: 'Проверка без curator',
    type: 'checking',
    hasCurator: false,
    hasExplicitCurator: false,
    curator: { enabled: false, every: 0, final: false, resetBefore: true },
    checking: { confirmations: 'approve' },
    file: 'baskets/check-only.yaml',
    items: 4,
    cases: 4,
    errors: 0,
    warnings: 0,
  },
  {
    id: 'universal',
    title: 'Универсальная корзина',
    type: null,
    hasCurator: false,
    hasExplicitCurator: false,
    curator: { enabled: false, every: 0, final: false, resetBefore: true },
    checking: { confirmations: 'operator' },
    file: 'baskets/universal.yaml',
    items: 3,
    cases: 3,
    errors: 0,
    warnings: 0,
  },
];

const DIR = {
  agents: [{ id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', build: 'b1', model: 'm1', health: null }],
  models: [
    { id: 'fake-op', title: 'Оператор', roles: ['operator'], provider: 'gigachat-v1' },
    { id: 'fake-jg', title: 'Судья', roles: ['judge'], provider: 'gigachat-v1' },
  ],
  metrics: [
    { id: 'm1', title: 'M1' },
    { id: 'm2', title: 'M2' },
  ],
};

function makePreview(spec: any, extra: Record<string, unknown> = {}) {
  const type = spec?.type ?? 'checking';
  const b = BASKETS.find((x) => x.id === spec?.basket) ?? BASKETS[0];
  return {
    ok: true,
    issues: [],
    plan: type === 'training' ? [{ kind: 'case', pos: 1, capture: true }, { kind: 'curator', pass: 1, afterPos: 1, reason: 'final' }] : [{ kind: 'case', pos: 1, capture: false }],
    planText: type === 'training' ? ['Обучение: capture и финальный curator'] : ['Проверка: без capture и curator'],
    metrics: [
      { id: 'm1', title: 'M1', available: true, source: 'builtin', reason: '' },
      { id: 'm2', title: 'M2', available: true, source: 'builtin', reason: '' },
    ],
    files: 8,
    queueAhead: [],
    sessions: { used: 0, capacity: 2 },
    overrides: spec?.overrides ?? {},
    mcpOverride: null,
    contract: { file: 'contracts/tools.json', version: 'v1', hash: 'a1', tools: 10, enabledTools: 10 },
    continueFrom: null,
    continueOptions: [],
    resolved: {
      title: spec?.title || `${type === 'training' ? 'Обучение' : 'Проверка'} · ${b.title}`,
      file: spec?.config ? `runs/${spec.config}.yaml` : '',
      origin: spec?.config ? 'config' : 'ui',
      basket: { id: b.id, title: b.title, type, file: b.file, items: b.items, cases: b.cases },
      mode: {
        type,
        curator: spec?.curator ?? b.curator,
        checking: spec?.checking ?? b.checking,
      },
      agent: { id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', commands: { reset: '/reset' }, build: 'b1', model: 'm1' },
      testOperator: spec?.overrides?.continueFrom && spec.overrides.continueFrom !== 'new' ? { mode: 'continue', run: Number(spec.overrides.continueFrom), status: 'queued', later: [] } : { mode: 'new' },
      operator: { id: 'fake-op', title: 'Оператор', provider: 'gigachat-v1' },
      judge: spec?.models?.judge === null ? null : { id: 'fake-jg', title: 'Судья', provider: 'gigachat-v1' },
      items: [],
      limits: spec?.limits ?? { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 },
      repetitions: spec?.repetitions ?? 1,
      retries: spec?.retries ?? 1,
      startAt: spec?.startAt ?? null,
    },
    ...extra,
  };
}

test('setup.js: переключение типа прогона на одной корзине и дефолтный curator на корзине без блока curator', async () => {
  const mod = await web('pages/setup.js');
  const calls = mockFetch({
    'GET /api/baskets': () => BASKETS,
    'GET /api/directory': () => DIR,
    'GET /api/run-configs': () => [],
    'POST /api/runs/preview': (body) => makePreview(body),
  });

  const ctx: any = { params: [], query: new URLSearchParams(), state: {}, rerender: async () => String(await mod.render(ctx)) };

  // 1. По умолчанию выбрана первая корзина second-line-train (обучение с curator.every = 3).
  const initial = String(await mod.render(ctx));
  assert.match(initial, /Curator включён/);
  assert.match(initial, /data-change="curEvery" value="3"/);
  assert.doesNotMatch(initial, /Подтверждения инструментов/);

  // 2. Переключаем тип на «Проверка»: появляются confirmations, исчезают поля curator, план без capture/curator.
  const asCheck = await mod.actions.setType({ dataset: { type: 'checking' } }, ctx);
  assert.match(asCheck, /Подтверждения инструментов/);
  assert.doesNotMatch(asCheck, /Curator включён/);
  assert.match(asCheck, /Проверка: без capture и curator/);
  const lastCheckReq = calls.filter((c) => c.url === '/api/runs/preview').at(-1)!.body;
  assert.equal(lastCheckReq.basket, 'second-line-train');
  assert.equal(lastCheckReq.type, 'checking');
  assert.deepEqual(lastCheckReq.checking, { confirmations: 'approve' });
  assert.equal(lastCheckReq.curator, undefined);

  // 3. Переключаем корзину на check-only (без блока curator), затем включаем «Обучение».
  await mod.actions.basket({ value: 'check-only' }, ctx);
  assert.equal(ctx.state.form.type, 'checking');
  const asTrain = await mod.actions.setType({ dataset: { type: 'training' } }, ctx);
  assert.match(asTrain, /Curator включён/);
  assert.match(asTrain, /Обучение: capture и финальный curator/);
  const lastTrainReq = calls.filter((c) => c.url === '/api/runs/preview').at(-1)!.body;
  assert.equal(lastTrainReq.basket, 'check-only');
  assert.equal(lastTrainReq.type, 'training');
  assert.deepEqual(lastTrainReq.curator, { enabled: true, every: 0, final: true, resetBefore: true });
});

test('setup.js: предзаполнение из шаблона runs/ и переход к своему прогону при изменении', async () => {
  const mod = await web('pages/setup.js');
  const configs = [{ id: 'demo-train', title: 'Обучение из файла', file: 'runs/demo-train.yaml', basket: { id: 'second-line-train', title: 'Вторая линия · обучение', type: 'training', items: 7 }, agent: 'fake-agent', continueFrom: null, testOperator: 'новый', ok: true, errors: 0, warnings: 0, lastRun: null }];
  const calls = mockFetch({
    'GET /api/baskets': () => BASKETS,
    'GET /api/directory': () => DIR,
    'GET /api/run-configs': () => configs,
    'GET /api/run-configs/demo-train/preview': () => makePreview({ config: 'demo-train', basket: 'second-line-train', type: 'training', title: 'Обучение из файла', repetitions: 2 }),
    'POST /api/runs/preview': (body) => makePreview(body),
  });

  const ctx: any = { params: [], query: new URLSearchParams(), state: {}, rerender: async () => String(await mod.render(ctx)) };
  const initial = String(await mod.render(ctx));
  assert.match(initial, /Шаблоны из runs\//);
  assert.match(initial, /Обучение из файла/);

  // Выбор шаблона предзаполняет форму и шлёт { config: 'demo-train', overrides } в preview.
  const picked = await mod.actions.pickPreset({ dataset: { id: 'demo-train' } }, ctx);
  assert.match(picked, /шаблон <span class="mono">demo-train<\/span>/);
  assert.equal(ctx.state.form.presetId, 'demo-train');
  assert.equal(ctx.state.form.repetitions, 2);
  assert.equal(calls.filter((c) => c.url === '/api/runs/preview').at(-1)!.body.config, 'demo-train');

  // Переключение типа переводит в свой прогон без presetId.
  await mod.actions.setType({ dataset: { type: 'checking' } }, ctx);
  assert.equal(ctx.state.form.presetId, null);
  const customBody = calls.filter((c) => c.url === '/api/runs/preview').at(-1)!.body;
  assert.equal(customBody.config, undefined);
  assert.equal(customBody.type, 'checking');
});

test('setup.js: «Запустить и добавить следующий на операторе» и статусы queued/running в continueOptions', async () => {
  const mod = await web('pages/setup.js');
  const continueOptions: any[] = [];
  const calls = mockFetch({
    'GET /api/baskets': () => BASKETS,
    'GET /api/directory': () => DIR,
    'GET /api/run-configs': () => [],
    'POST /api/runs/preview': (body) => makePreview(body, { continueOptions }),
    'POST /api/runs': (body) => {
      continueOptions.unshift({
        id: 11,
        title: body.title || 'Проверка · вторая линия',
        type: body.type,
        status: 'queued',
        configId: '',
        finishedAt: '2026-11-29T10:00:00Z',
        lines: 1,
        testOperator: 'новый',
        later: [],
        manualBusy: null,
      });
      return { id: 11, status: 'queued' };
    },
  });

  let navigated: string | null = null;
  const ctx: any = {
    params: [],
    query: new URLSearchParams('basket=check-only&type=checking'),
    state: {},
    navigate: (url: string) => {
      navigated = url;
    },
    rerender: async () => String(await mod.render(ctx)),
  };

  await mod.render(ctx);
  ctx.state.form.title = 'Проверка до обучения';
  const afterQueue = await mod.actions.startNext({}, ctx);

  // Остаёмся на форме запуска, оператор переключён на #11, название сброшено, виден статус «в очереди».
  assert.equal(navigated, null, 'не уходит со страницы конструктора');
  assert.equal(ctx.state.form.continueFrom, '11');
  assert.equal(ctx.state.form.title, '');
  assert.match(afterQueue, /Продолжить на операторе #11 · в очереди · проверка · Проверка до обучения/);
  assert.match(afterQueue, /стоит в очереди: новый прогон встанет за ним с тем же оператором/);
  const postRun = calls.find((c) => c.method === 'POST' && c.url === '/api/runs')!;
  assert.equal(postRun.body.basket, 'check-only');
  assert.equal(postRun.body.type, 'checking');
  assert.equal(postRun.body.title, 'Проверка до обучения');
});

test('run.js и setup.js: кнопки «Проверить на этом операторе» и «Повторить настройки» при пустом runs/ и предзаполнение по ?from=', async () => {
  const runMod = await web('pages/run.js');
  const setupMod = await web('pages/setup.js');

  const uiRun = {
    id: 5,
    key: 'run-0005',
    origin: 'ui',
    configId: '',
    configFile: '',
    configHash: 'h1',
    title: 'Обучение · Вторая линия',
    type: 'training',
    status: 'completed',
    error: null,
    createdAt: '2026-11-29T10:00:00Z',
    startAt: null,
    startedAt: '2026-11-29T10:00:00Z',
    finishedAt: '2026-11-29T10:05:00Z',
    testOperatorLabel: 'новый · стартовые скиллы сборки',
    settings: {
      basket: { id: 'second-line-train', title: 'Вторая линия · обучение', file: 'baskets/second-line-train.yaml', hash: 'b1', type: 'training', curator: { enabled: true, every: 2, final: false, resetBefore: false }, checking: { confirmations: 'approve' }, items: 7 },
      agent: { id: 'fake-agent', title: 'FakeAgent', file: 'agents/fake-agent.yaml', hash: 'a1', build: 'b1', model: 'm1', learningKit: null },
      testOperator: { mode: 'new' },
      operator: { id: 'fake-op', title: 'Оператор', provider: 'gigachat-v1', model: 'm', file: 'models/op.yaml', hash: 'm1' },
      judge: { id: 'fake-jg', title: 'Судья', provider: 'gigachat-v1', model: 'm', file: 'models/jg.yaml', hash: 'm2' },
      metrics: [{ id: 'm1', title: 'M1', builtin: 'final-action' }],
      limits: { maxTurns: 15, maxDurationSec: 600, maxOperatorCalls: 25, maxReminders: 3 },
      repetitions: 2,
      retries: 0,
      prompts: { operator: 'v4', operatorCheck: 'v1', judge: 'v1' },
      contract: { file: 'contracts/tools.json', hash: 'c1', version: 'v1', conditional: true },
    },
    snapshot: { createdAt: '2026-11-29T10:00:00Z', files: [], settings: [] },
    plan: [],
    planText: [],
    metricsAvailability: [],
    warnings: [],
    lines: [{ index: 1, senderId: 'lab-5-1', history: [], status: 'completed', startedAt: null, finishedAt: null, error: null, prep: { status: 'ok', items: [], durationMs: 0 }, items: [], curatorPasses: [], counter: 0, current: null }],
    reruns: [],
    summary: [],
    retried: { attempts: 0, reevaluated: 0 },
    score: { value: 90, zone: 'high', evaluated: 1, total: 1, passed: 1, actions: 100, answer: 100, noAnswer: 0, reason: '', lines: [], items: [] },
    dorun: null,
  };

  // run.js не требует /api/run-configs, показывает источник UI-прогона и обе кнопки.
  const runCalls = mockFetch({ 'GET /api/runs/5': () => uiRun });
  const runHtml = String(await runMod.render({ params: ['5'], state: {}, query: new URLSearchParams() }));
  assert.ok(!runCalls.some((c) => c.url.includes('/api/run-configs')), 'run.js не запрашивает runs/');
  assert.match(runHtml, /из интерфейса · second-line-train/);
  assert.match(runHtml, /href="\/runs\/new\?from=5"[^>]*>.*Повторить настройки/);
  assert.match(runHtml, /href="\/runs\/new\?from=5&type=checking&continue=5"[^>]*>.*Проверить на этом операторе/);

  // Остановленный прогон: есть «Повторить настройки», нет «Проверить на этом операторе».
  mockFetch({ 'GET /api/runs/5': () => ({ ...uiRun, status: 'stopped' }) });
  const stoppedHtml = String(await runMod.render({ params: ['5'], state: {}, query: new URLSearchParams() }));
  assert.match(stoppedHtml, /Повторить настройки/);
  assert.doesNotMatch(stoppedHtml, /Проверить на этом операторе/);

  // Переход по «Проверить на этом операторе» (?from=5&type=checking&continue=5) при пустом runs/.
  const setupCalls = mockFetch({
    'GET /api/baskets': () => BASKETS,
    'GET /api/directory': () => DIR,
    'GET /api/run-configs': () => [],
    'GET /api/runs/5': () => uiRun,
    'POST /api/runs/preview': (body) => makePreview(body),
  });
  const ctxCheck: any = { params: [], state: {}, query: new URLSearchParams('from=5&type=checking&continue=5') };
  await setupMod.render(ctxCheck);
  const checkBody = setupCalls.find((c) => c.url === '/api/runs/preview')!.body;
  assert.equal(checkBody.basket, 'second-line-train');
  assert.equal(checkBody.type, 'checking');
  assert.equal(checkBody.agent, 'fake-agent');
  assert.deepEqual(checkBody.models, { operator: 'fake-op', judge: 'fake-jg' });
  assert.equal(checkBody.overrides.continueFrom, '5');
  assert.equal(checkBody.limits.maxTurns, 15);
  assert.deepEqual(checkBody.metrics, ['m1']);

  // Переход по «Повторить настройки» (?from=5) сохраняет тип training и настройки curator.
  const ctxRepeat: any = { params: [], state: {}, query: new URLSearchParams('from=5') };
  await setupMod.render(ctxRepeat);
  assert.equal(ctxRepeat.state.form.type, 'training');
  assert.deepEqual(ctxRepeat.state.form.curator, { enabled: true, every: 2, final: false, resetBefore: false });
  assert.equal(ctxRepeat.state.form.repetitions, 2);
  assert.equal(ctxRepeat.state.form.retries, 0);
});

test('runs.js и baskets.js: подпись UI-прогона без configFile и универсальная корзина без type', async () => {
  const runsMod = await web('pages/runs.js');
  const basketsMod = await web('pages/baskets.js');

  mockFetch({
    'GET /api/runs': () => ({
      runs: [
        {
          id: 20,
          title: 'Проверка · Универсальная корзина',
          type: 'checking',
          status: 'queued',
          error: null,
          origin: 'ui',
          basketId: 'universal',
          configId: '',
          configFile: '',
          mcpFile: null,
          createdAt: '2026-11-29T10:00:00Z',
          startAt: null,
          startedAt: null,
          finishedAt: null,
          testOperator: 'после #19 обучение',
          senders: ['lab-19-1'],
          agent: { id: 'fake-agent', title: 'FakeAgent', build: null, model: null },
          models: { operator: 'fake-op', judge: null },
          bars: [['', '', '']],
          progress: { done: 0, total: 3, phase: null, pos: null, turns: null },
          success: { passed: 0, evaluated: 0 },
          score: { value: null, zone: null, evaluated: 0, total: 3, passed: 0, actions: null, answer: null, noAnswer: 0, reason: '' },
          corrections: null,
          tech: 0,
          notEvaluated: 0,
          notStarted: 3,
          repetitions: 1,
        },
      ],
      manual: [],
    }),
    'GET /api/status': () => ({ stand: [] }),
    'GET /api/mcp/traffic?unbound=1': () => [],
  });
  const runsHtml = String(await runsMod.render({ params: [], state: {}, query: new URLSearchParams() }));
  assert.match(runsHtml, /корзина universal · из интерфейса/);
  assert.match(runsHtml, /Тестовый оператор: после #19 обучение/);

  mockFetch({
    'GET /api/baskets': () => [BASKETS[2]],
    'GET /api/baskets/universal': () => ({
      ...BASKETS[2],
      description: 'Работает в обоих режимах',
      defaultMode: { type: 'checking', curator: BASKETS[2].curator, checking: BASKETS[2].checking },
      plan: [{ kind: 'case', pos: 1, capture: false }],
      planText: ['Проверка по умолчанию'],
      items: [{ kind: 'solution', index: 0, pos: 1, solution: 'c1/s1', title: 'Решение 1', case: 'c1', missing: false, capture: false, curatorAfter: [], note: null }],
      runsUsing: [],
      lastRun: null,
      issues: [],
    }),
  });
  const basketsHtml = String(await basketsMod.render({ params: ['universal'], state: {}, query: new URLSearchParams() }));
  assert.match(basketsHtml, /class="type uni"><span class="ring"><\/span>Универсальная<\/span>/);
  assert.match(basketsHtml, /curator\.final: false/);
  assert.match(basketsHtml, /href="\/runs\/new\?basket=universal"[^>]*>.*Запустить корзину/);
});
