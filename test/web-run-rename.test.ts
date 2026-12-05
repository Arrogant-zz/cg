// Инлайн-редактирование названия прогона в веб-интерфейсе (web/js/pages/run.js, web/js/pages/runs.js, web/js/lib.js, web/app.css).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const web = (file: string) => import(pathToFileURL(path.resolve('web/js', file)).href);
const appCss = fs.readFileSync(path.resolve('web/app.css'), 'utf8');

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

function cssRule(selector: string): Record<string, string> {
  const line = appCss.split('\n').find((l) => l.startsWith(`${selector}{`));
  assert.ok(line, `в web/app.css нет правила ${selector}`);
  const body = line.slice(selector.length + 1, line.lastIndexOf('}'));
  return Object.fromEntries(
    body
      .split(';')
      .filter(Boolean)
      .map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]),
  );
}

const T = '2026-12-05T10:00:00.000Z';

function makeRunDetail(status: string, title = 'Проверка · базовая корзина') {
  return {
    id: 12,
    key: 'run-0012',
    origin: 'ui',
    configId: '',
    configFile: '',
    title,
    type: 'checking',
    status,
    error: status === 'failed' ? 'Сбой стенда' : null,
    createdAt: T,
    startAt: null,
    startedAt: status === 'queued' ? null : T,
    finishedAt: ['completed', 'stopped', 'failed'].includes(status) ? T : null,
    testOperatorLabel: 'новый · стартовые скиллы сборки',
    settings: {
      basket: { id: 'second-line-check', title: 'Проверка', items: 1, type: 'checking', curator: { enabled: false }, checking: { confirmations: 'approve' } },
      agent: { id: 'fake-agent', title: 'FakeAgent', model: 'fake' },
      operator: { id: 'fake-operator', title: 'FakeOp' },
      judge: { id: 'fake-judge', title: 'FakeJudge' },
      metrics: [],
      limits: { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 },
      repetitions: 1,
      prompts: { operator: 'v1', judge: 'v1' },
      contract: { file: 'contracts/tools.json', hash: 'abcd', version: 'v1', conditional: true },
    },
    snapshot: { createdAt: T, files: [], settings: [] },
    plan: [{ kind: 'case', index: 0, pos: 1, solution: 's1', case: 'c1', capture: false }],
    planText: ['Проверка без обучения'],
    warnings: [],
    lines: [
      {
        index: 1,
        senderId: 'cg-12-1',
        history: [],
        status,
        startedAt: status === 'queued' ? null : T,
        finishedAt: ['completed', 'stopped', 'failed'].includes(status) ? T : null,
        error: null,
        prep: { status: 'ok', items: [], durationMs: 10 },
        items: [
          {
            index: 0,
            kind: 'case',
            pos: 1,
            solution: { id: 's1', title: 'Решение 1' },
            case: { id: 'c1', title: 'Кейс 1' },
            execName: status === 'queued' ? null : 'L1-P01',
            status: status === 'completed' ? 'completed' : status === 'running' ? 'running' : 'not_started',
            outcome: status === 'completed' ? 'passed' : null,
            reason: '',
            startedAt: status === 'queued' ? null : T,
            finishedAt: status === 'completed' ? T : null,
            attempts: [],
            reevaluated: false,
            steps: { reset: 'ok', dialog: 'completed', checks: { passed: 1, total: 1 }, judge: { status: 'ok', passed: 1, total: 1 }, capture: null, curatorPass: null },
            checks: [],
            answerFailed: [],
            scores: null,
            stats: null,
            repeated: [],
          },
        ],
        curatorPasses: [],
        counter: 0,
        current: null,
      },
    ],
    summary: [],
    score: { value: 100, zone: 'high', evaluated: 1, total: 1, passed: 1, actions: 100, answer: 100, noAnswer: 0, reason: '', lines: [{ line: 1, value: 100, evaluated: 1, total: 1 }], items: [{ line: 1, index: 0, value: 100 }] },
    retried: { attempts: 0, reevaluated: 0 },
    dorun: null,
  };
}

/** Минимальный EventTarget-заменитель для проверки mount(main, ctx) без браузера. */
function makeFakeMain() {
  const map = new Map<string, Set<(ev: any) => void>>();
  return {
    addEventListener(type: string, fn: (ev: any) => void) {
      let s = map.get(type);
      if (!s) map.set(type, (s = new Set()));
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      map.get(type)?.delete(fn);
    },
    dispatch(type: string, ev: any) {
      for (const fn of [...(map.get(type) ?? [])]) fn(ev);
    },
    listenerCount(type: string) {
      return map.get(type)?.size ?? 0;
    },
    querySelector() {
      return null;
    },
  };
}

test('lib.js и app.css: иконка pencil, экспорт patch и стили инлайн-редактора заголовка', async () => {
  const lib = await web('lib.js');
  assert.equal(typeof lib.patch, 'function');
  const svg = String(lib.icon('pencil'));
  assert.match(svg, /<svg class="ic\s*" viewBox="0 0 24 24"/);
  assert.match(svg, /<path d="M16\.5 4\.5/);

  let seen: { method?: string; url?: string; ct?: string | null; body?: string } = {};
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    seen = {
      method: init?.method,
      url: String(url),
      ct: (init?.headers as Record<string, string>)?.['Content-Type'] ?? null,
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    return new Response(JSON.stringify({ id: 7, title: 'Новое' }), { status: 200 });
  }) as typeof fetch;

  const res = await lib.patch('/api/runs/7', { title: 'Новое' });
  assert.equal(seen.method, 'PATCH');
  assert.equal(seen.url, '/api/runs/7');
  assert.equal(seen.ct, 'application/json');
  assert.equal(seen.body, JSON.stringify({ title: 'Новое' }));
  assert.deepEqual(res, { id: 7, title: 'Новое' });

  assert.equal(cssRule('.title-row')['min-width'], '0');
  assert.equal(cssRule('.title-row .h1')['overflow-wrap'], 'anywhere');
  assert.equal(cssRule('.title-row .h1')['min-width'], '0');
  assert.equal(cssRule('.title-input')['min-width'], '0');
});

test('run.js: кнопка карандаша есть в каждом статусе, а на главной / кнопок редактирования нет', async () => {
  const runPage = await web('pages/run.js');
  const runsPage = await web('pages/runs.js');

  for (const st of ['queued', 'running', 'completed', 'stopped', 'failed']) {
    const run = makeRunDetail(st);
    globalThis.fetch = (async () => new Response(JSON.stringify(run), { status: 200 })) as typeof fetch;
    const html = String(await runPage.render({ params: ['12'], state: {}, query: new URLSearchParams() }));
    assert.match(html, /data-action="editTitle"/, `нет карандаша в статусе ${st}`);
    assert.match(html, /#12 Проверка · базовая корзина/, `нет заголовка в статусе ${st}`);
  }

  // Главная страница «Прогоны» (/) не должна содержать кнопок редактирования названия.
  const listRuns = [
    { id: 1, title: 'Идёт', type: 'checking', status: 'running', error: null, configId: '', configFile: '', basketId: 'b1', testOperator: 'новый', startedAt: T, bars: [['live']], progress: { done: 0, total: 1, pos: 1, phase: 'ход' }, models: { operator: 'op', judge: 'j' }, success: { passed: 0, evaluated: 0 }, score: { value: null, reason: '' }, corrections: null, tech: 0, notEvaluated: 0, notStarted: 0, repetitions: 1 },
    { id: 2, title: 'В очереди', type: 'checking', status: 'queued', error: null, configId: '', configFile: '', basketId: 'b1', testOperator: 'новый', startAt: null, bars: [['']], progress: { done: 0, total: 1, pos: null, phase: null }, models: { operator: 'op', judge: 'j' }, success: { passed: 0, evaluated: 0 }, score: { value: null, reason: '' }, corrections: null, tech: 0, notEvaluated: 0, notStarted: 0, repetitions: 1 },
    { id: 3, title: 'Завершён', type: 'checking', status: 'completed', error: null, configId: '', configFile: '', basketId: 'b1', testOperator: 'новый', finishedAt: T, bars: [['ok']], progress: { done: 1, total: 1, pos: null, phase: null }, models: { operator: 'op', judge: 'j' }, success: { passed: 1, evaluated: 1 }, score: { value: 100, zone: 'high', evaluated: 1, total: 1 }, corrections: null, tech: 0, notEvaluated: 0, notStarted: 0, repetitions: 1 },
  ];
  const data: Record<string, unknown> = { '/api/runs': { runs: listRuns, manual: [] }, '/api/status': { stand: [] }, '/api/mcp/traffic?unbound=1': [] };
  globalThis.fetch = (async (u: unknown) => new Response(JSON.stringify(data[String(u)] ?? null), { status: 200 })) as typeof fetch;
  const mainHtml = String(await runsPage.render({ params: [], state: {}, query: new URLSearchParams() }));
  assert.doesNotMatch(mainHtml, /data-action="editTitle"/);
  assert.doesNotMatch(mainHtml, /Переименовать прогон/);
});

test('run.js: полный цикл редактирования — Enter, blur, Esc, отмена, пустой ввод, ошибка API и пауза refreshOn', async () => {
  const runPage = await web('pages/run.js');
  let serverRun = makeRunDetail('completed', 'Исходное имя');
  let patchCalls: { url: string; body: any }[] = [];
  let failNextPatch: string | null = null;

  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const p = String(url);
    if (init?.method === 'PATCH' && p === '/api/runs/12') {
      const parsed = JSON.parse(String(init.body));
      patchCalls.push({ url: p, body: parsed });
      if (failNextPatch) {
        const msg = failNextPatch;
        failNextPatch = null;
        return new Response(JSON.stringify({ error: msg }), { status: 500 });
      }
      serverRun = { ...serverRun, title: parsed.title };
      return new Response(JSON.stringify({ id: 12, title: serverRun.title }), { status: 200 });
    }
    if (p === '/api/runs/12') return new Response(JSON.stringify(serverRun), { status: 200 });
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }) as typeof fetch;

  let rendered = '';
  const ctx: any = {
    params: ['12'],
    state: {},
    query: new URLSearchParams(),
    async rerender() {
      rendered = String(await runPage.render(ctx));
    },
  };
  await ctx.rerender();
  assert.match(rendered, /#12 Исходное имя/);
  assert.match(rendered, /data-action="remove" data-title="Исходное имя"/);
  assert.equal(runPage.refreshOn({ topic: 'run:12', type: 'run' }, ctx), true);

  const main = makeFakeMain();
  const cleanup = runPage.mount(main, ctx);

  // 1. Вход в редактирование: пауза refreshOn, рендер поля с неизменяемым #12 и maxlength="200".
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  assert.equal(ctx.state.editingTitle, true);
  assert.equal(runPage.refreshOn({ topic: 'run:12', type: 'run' }, ctx), false);
  assert.match(rendered, /<span class="title-num">#12<\/span>/);
  assert.match(rendered, /id="run-title-input"[^>]*maxlength="200"/);
  assert.match(rendered, /data-enter="saveTitle"/);

  // 2. Явное сохранение пустого имени: PATCH не уходит, редактор остаётся открыт с ошибкой.
  main.dispatch('input', { target: { id: 'run-title-input', value: '   ' } });
  await runPage.actions.saveTitle({}, ctx);
  assert.equal(patchCalls.length, 0);
  assert.equal(ctx.state.editingTitle, true);
  assert.match(rendered, /role="alert">Введите название прогона</);
  assert.match(rendered, /title-input invalid/);

  // 3. Потеря фокуса (blur) с пустым полем: PATCH не уходит, редактор закрывается с прежним именем.
  main.dispatch('focusout', { target: { id: 'run-title-input' }, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(patchCalls.length, 0);
  assert.equal(ctx.state.editingTitle, false);
  assert.equal(runPage.refreshOn({ topic: 'run:12', type: 'run' }, ctx), true);
  assert.match(rendered, /#12 Исходное имя/);

  // 4. Вход и отмена по Esc: PATCH не уходит, имя не меняется.
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: 'Черновик для отмены' } });
  let escPrevented = false;
  main.dispatch('keydown', { key: 'Escape', target: { id: 'run-title-input' }, preventDefault: () => (escPrevented = true) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(escPrevented, true);
  assert.equal(patchCalls.length, 0);
  assert.equal(ctx.state.editingTitle, false);

  // 5. Сохранение неизменённого имени (с пробелами по краям): закрывается без PATCH.
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: '  Исходное имя  ' } });
  await runPage.actions.saveTitle({}, ctx);
  assert.equal(patchCalls.length, 0);
  assert.equal(ctx.state.editingTitle, false);

  // 6. Защита от гонки blur при клике/Tab на кнопки Сохранить/Отмена.
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: 'Новое через отмену' } });
  let mdPrevented = false;
  main.dispatch('mousedown', { target: { closest: (s: string) => (s === '[data-title-ctrl]' ? {} : null) }, preventDefault: () => (mdPrevented = true) });
  assert.equal(mdPrevented, true);
  main.dispatch('focusout', { target: { id: 'run-title-input' }, relatedTarget: { closest: (s: string) => (s === '[data-title-ctrl]' ? {} : null) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(patchCalls.length, 0);
  assert.equal(ctx.state.editingTitle, true);
  await runPage.actions.cancelTitle({}, ctx);
  assert.equal(ctx.state.editingTitle, false);

  // 7. Успешное сохранение по Enter / кнопке «Сохранить» обновляет заголовок и data-title кнопки «Удалить».
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: '  Проверка\nветки MCP  ' } });
  await runPage.actions.saveTitle({}, ctx);
  assert.equal(patchCalls.length, 1);
  assert.deepEqual(patchCalls[0], { url: '/api/runs/12', body: { title: 'Проверка ветки MCP' } });
  assert.equal(ctx.state.editingTitle, false);
  assert.match(rendered, /#12 Проверка ветки MCP/);
  assert.match(rendered, /data-action="remove" data-title="Проверка ветки MCP"/);

  // 8. Автосохранение по blur.
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: 'Автосохранено по blur' } });
  main.dispatch('focusout', { target: { id: 'run-title-input' }, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(patchCalls.length, 2);
  assert.deepEqual(patchCalls[1], { url: '/api/runs/12', body: { title: 'Автосохранено по blur' } });
  assert.equal(ctx.state.editingTitle, false);
  assert.match(rendered, /#12 Автосохранено по blur/);

  // 9. Ошибка PATCH: редактор остаётся открыт с черновиком, показана причина, refreshOn на паузе.
  failNextPatch = 'Диск недоступен';
  await runPage.actions.editTitle({ dataset: { title: serverRun.title } }, ctx);
  main.dispatch('input', { target: { id: 'run-title-input', value: 'Несохранившийся черновик' } });
  await runPage.actions.saveTitle({}, ctx);
  assert.equal(ctx.state.editingTitle, true);
  assert.equal(ctx.state.titleDraft, 'Несохранившийся черновик');
  assert.equal(runPage.refreshOn({ topic: 'run:12', type: 'run' }, ctx), false);
  assert.match(rendered, /value="Несохранившийся черновик"/);
  assert.match(rendered, /role="alert">Диск недоступен</);

  // 10. Cleanup снимает все обработчики.
  cleanup();
  for (const ev of ['input', 'keydown', 'mousedown', 'focusout']) {
    assert.equal(main.listenerCount(ev), 0, `утечка слушателя ${ev}`);
  }
});
