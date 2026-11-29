// Экраны на справочниках без кейсов, корзин и настроек прогонов (web/js/pages): экран называет пустой каталог
// и не предлагает действие, которое без файлов не выполнится.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Модули страниц без DOM на верхнем уровне — загружаются как есть, без сборки; ответы API подменяются через fetch.
const page = (file: string) => import(pathToFileURL(path.resolve('web/js/pages', file)).href);

const realFetch = globalThis.fetch;
const realFormData = globalThis.FormData;
after(() => {
  globalThis.fetch = realFetch;
  globalThis.FormData = realFormData;
});

// Свёрнутые папки списка кейсов страница хранит в localStorage браузера. В тесте его заменяет пустое хранилище:
// результат не зависит от того, есть ли localStorage в этой версии Node.js.
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => undefined }, configurable: true });

/** Ответы API по адресу; адрес без ответа получает 404, как у стенда. Возвращает список запросов. */
function api(data: Record<string, unknown>): string[] {
  const requests: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const p = String(input);
    requests.push(`${init?.method ?? 'GET'} ${p}`);
    return p in data ? new Response(JSON.stringify(data[p]), { status: 200 }) : new Response(JSON.stringify({ error: 'Не найдено' }), { status: 404 });
  }) as typeof fetch;
  return requests;
}

const ctx = (state: Record<string, unknown> = {}) => ({ params: [] as string[], state, query: new URLSearchParams() });
const render = async (file: string, state?: Record<string, unknown>) => String(await (await page(file)).render(ctx(state)));

const noCases = { cases: [], solutions: 0, errors: 0, warnings: 0 };
const oneCase = { cases: [{ id: 'card-test', title: 'Тестовый кейс', topic: 'Карты / Тест', tags: [], file: 'cases/card-test.yaml', folder: '', solutions: 0, errors: 0, warnings: 0 }], solutions: 0, errors: 0, warnings: 0 };
const manualApi = { '/api/directory': { agents: [{ id: 'fake-agent', title: 'fake-agent', health: null }], tools: [], models: [] }, '/api/manual': [], '/api/runs': { runs: [], manual: [] } };
const disabledSubmit = /<button[^>]*type="submit"[^>]*\sdisabled/;

test('«Кейсы и решения»: без кейсов экран называет cases/ и что сделать; поиск без совпадений — «Ничего не найдено»', async () => {
  api({ '/api/cases': noCases });
  const empty = await render('cases.js');
  assert.match(empty, /В cases\/ нет кейсов\./);
  assert.match(empty, /Добавьте файл кейса в cases\/ и нажмите «Перечитать файлы»\./);
  assert.doesNotMatch(empty, /Ничего не найдено/, 'пустой каталог — не поиск без совпадений');
  assert.doesNotMatch(empty, /Поиск по кейсам/, 'искать не в чем');
  assert.match(empty, /data-action="reload"/, 'перечитать файлы можно');

  // Кейс есть: его страница в этом тесте не подменена (404), поэтому справа — «Выберите кейс».
  api({ '/api/cases': oneCase });
  const miss = await render('cases.js', { q: 'нет такого' });
  assert.match(miss, /Ничего не найдено/);
  assert.doesNotMatch(miss, /В cases\/ нет кейсов/);
  const found = await render('cases.js');
  assert.match(found, /card-test/);
  assert.match(found, /Выберите кейс\./);
  assert.doesNotMatch(found, /Ничего не найдено|В cases\/ нет кейсов|Добавьте файл кейса/);
});

test('«Ручной режим»: без кейсов на месте выбора кейса причина, «Начать кейс» недоступна и ничего не отправляет; с кейсами — выбор и доступная кнопка', async () => {
  const requests = api({ '/api/cases': noCases, ...manualApi });
  const empty = await render('manual.js');
  assert.match(empty, /В cases\/ нет кейсов\./);
  assert.match(empty, disabledSubmit);
  assert.doesNotMatch(empty, /<select[^>]*name="case"/, 'выбора кейса нет');

  // Отправка формы без кейса ничего не делает: запрос на открытие сессии не уходит.
  globalThis.FormData = class {
    get(): null {
      return null;
    }
  } as unknown as typeof FormData;
  requests.length = 0;
  await (await page('manual.js')).actions.start({}, ctx());
  assert.deepEqual(requests, []);

  api({ '/api/cases': oneCase, ...manualApi });
  const ready = await render('manual.js');
  assert.match(ready, /<select[^>]*name="case"/);
  assert.match(ready, /card-test · Тестовый кейс/);
  assert.doesNotMatch(ready, disabledSubmit);
  assert.doesNotMatch(ready, /В cases\/ нет кейсов/);
});

test('«Запуск прогона» и «Корзины»: пустой runs/ не мешает конструктору, а без baskets/, agents/ или моделей оператора запуск не предлагается', async () => {
  const dir = {
    agents: [{ id: 'fake-agent', title: 'fake-agent', file: 'agents/fake-agent.yaml', build: null, model: null, health: null }],
    models: [{ id: 'op', title: 'Оператор', roles: ['operator'], provider: 'gigachat-v1' }],
    metrics: [],
  };
  const oneBasket = [{ id: 'b1', title: 'Корзина 1', type: null, hasCurator: false, hasExplicitCurator: false, curator: { enabled: false, every: 0, final: false, resetBefore: true }, checking: { confirmations: 'approve' }, file: 'baskets/b1.yaml', items: 2, cases: 2, errors: 0, warnings: 0 }];
  const okPreview = {
    ok: true,
    issues: [],
    plan: [],
    planText: [],
    metrics: [],
    files: 5,
    queueAhead: [],
    sessions: { used: 0, capacity: 2 },
    overrides: {},
    mcpOverride: null,
    contract: null,
    continueFrom: null,
    continueOptions: [],
    resolved: {
      title: 'Проверка · Корзина 1',
      file: '',
      origin: 'ui',
      basket: { id: 'b1', title: 'Корзина 1', type: 'checking', file: 'baskets/b1.yaml', items: 2, cases: 2 },
      mode: { type: 'checking', curator: { enabled: false, every: 0, final: false, resetBefore: true }, checking: { confirmations: 'approve' } },
      agent: { id: 'fake-agent', title: 'fake-agent', file: 'agents/fake-agent.yaml', commands: { reset: '/reset' }, build: null, model: null },
      testOperator: { mode: 'new' },
      operator: { id: 'op', title: 'Оператор', provider: 'gigachat-v1' },
      judge: null,
      items: [],
      limits: { maxTurns: 20, maxDurationSec: 900, maxOperatorCalls: 30, maxReminders: 2 },
      repetitions: 1,
      retries: 1,
      startAt: null,
    },
  };

  // Пустой runs/ при наличии корзин, агента и модели оператора — конструктор открывается и позволяет запустить прогон.
  api({ '/api/run-configs': [], '/api/baskets': oneBasket, '/api/directory': dir, '/api/runs/preview': okPreview });
  const ready = await render('setup.js');
  assert.match(ready, /Параметры прогона/);
  assert.match(ready, /Запустить прогон/);
  assert.doesNotMatch(ready, /Шаблоны из runs\//);

  // Пустой baskets/ — называет baskets/, запуск не предлагается.
  api({ '/api/run-configs': [], '/api/baskets': [], '/api/directory': dir });
  const noBaskets = await render('setup.js');
  assert.match(noBaskets, /В каталоге baskets\/ нет корзин\./);
  assert.doesNotMatch(noBaskets, /data-action="start"/, 'запуск не предлагается');
  assert.match(await render('baskets.js'), /В baskets\/ нет корзин\./);

  // Пустой agents/ — называет agents/, запуск не предлагается.
  api({ '/api/run-configs': [], '/api/baskets': oneBasket, '/api/directory': { ...dir, agents: [] } });
  const noAgents = await render('setup.js');
  assert.match(noAgents, /В каталоге agents\/ нет подключений агентов\./);
  assert.doesNotMatch(noAgents, /data-action="start"/);

  // Нет модели с ролью operator — называет models/, запуск не предлагается.
  api({ '/api/run-configs': [], '/api/baskets': oneBasket, '/api/directory': { ...dir, models: [{ id: 'j', title: 'Судья', roles: ['judge'], provider: 'gigachat-v1' }] } });
  const noOp = await render('setup.js');
  assert.match(noOp, /В каталоге models\/ нет моделей с ролью operator\./);
  assert.doesNotMatch(noOp, /data-action="start"/);
});
