// Unit-тесты проверки совместимости, сборки и сравнения подменённого файла MCP (решение владельца от 28.11.2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry } from '../src/config/loader.js';
import { applyMcpToolsOverride, diffContractTexts, formatOverrideDiff } from '../src/config/contract-override.js';
import { resolveRun } from '../src/runner/resolve.js';
import { compareRuns } from '../src/results/compare.js';
import { loadEnv } from '../src/env.js';
import { sha256, shortHash } from '../src/util/core.js';
import type { ContractDef } from '../src/config/types.js';
import type { RunRecord } from '../src/runner/types.js';

const DEMO_CONFIG = path.resolve('dev/config');

async function baseRegistry() {
  const reg = await loadRegistry(DEMO_CONFIG);
  assert.ok(reg.contract, 'базовый контракт загружен');
  return reg;
}

function baseJson(): any {
  return JSON.parse(fs.readFileSync(path.join(DEMO_CONFIG, 'contracts/tools.json'), 'utf8'));
}

test('полная копия tools.json: описания, examples, title, annotations, порядок тулов и required — разрешены; снимок валиден для loadRegistry', async () => {
  const reg = await baseRegistry();
  const base = reg.contract!;
  const copy = baseJson();
  const hist = copy.tools.find((t: any) => t.name === 'get_card_history');
  hist.description = 'Новое подробное описание истории операций по карте';
  hist.title = 'История карты';
  hist.annotations = { ...hist.annotations, readOnlyHint: true };
  hist.inputSchema.properties.fromDate.description = 'Дата начала в ISO-формате';
  hist.inputSchema.properties.fromDate.examples = ['2026-10-20T00:00:00'];
  hist.inputSchema.required = [...hist.inputSchema.required].reverse();
  copy.version = 'exp-v2';
  copy.note = 'Эксперимент с формулировками';
  // Меняем порядок первых двух инструментов.
  [copy.tools[0], copy.tools[1]] = [copy.tools[1], copy.tools[0]];

  const res = applyMcpToolsOverride(base, { name: 'tools-exp-v2.json', text: JSON.stringify(copy, null, 2) });
  assert.equal(res.issues.filter((i) => i.severity === 'error').length, 0, JSON.stringify(res.issues));
  assert.ok(res.contract && res.diff);
  assert.equal(res.diff.identical, false);
  assert.equal(res.diff.reordered, true);
  assert.equal(res.diff.disabled.length, 0);
  const changed = res.diff.changedTools.find((c) => c.name === 'get_card_history');
  assert.ok(changed, JSON.stringify(res.diff));
  assert.ok(changed.fields.includes('description'));
  assert.ok(changed.fields.includes('title'));
  assert.ok(changed.fields.includes('annotations'));
  assert.ok(changed.fields.includes('inputSchema.fromDate'));
  // Порядок инструментов сохранён.
  assert.equal(res.contract.tools[0].name, copy.tools[0].name);
  assert.equal(res.contract.tools[1].name, copy.tools[1].name);
  // Сохранённый в snapshot/contracts/tools.json текст валидно читается loadRegistry без ошибок.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawgym-ov-snap-'));
  try {
    fs.cpSync(DEMO_CONFIG, tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'contracts/tools.json'), res.contract.source.text);
    const reloaded = await loadRegistry(tmp);
    assert.equal(reloaded.issues.filter((i) => i.severity === 'error').length, 0, JSON.stringify(reloaded.issues));
    assert.equal(reloaded.contract?.version, 'exp-v2');
    assert.equal(reloaded.contract?.tools.find((t) => t.name === 'get_card_history')?.description, hist.description);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('чистый список MCP (массив, { tools }, ответ tools/list): пометки ClawGym наследуются, отсутствующие тулы получают enabled: false', async () => {
  const reg = await baseRegistry();
  const base = reg.contract!;
  const clean = base.tools
    .filter((t) => t.name !== 'card_info')
    .map((t) => ({
      ...t.listed,
      ...(t.name === 'create_expertise' ? { description: 'Создать экспертизу по спорной операции' } : {}),
    }));

  for (const [label, payload] of [
    ['массив', clean],
    ['объект { tools }', { tools: clean }],
    ['ответ JSON-RPC tools/list', { jsonrpc: '2.0', id: 1, result: { tools: clean } }],
  ] as const) {
    const res = applyMcpToolsOverride(base, { name: `${label}.json`, text: JSON.stringify(payload, null, 2) });
    assert.equal(res.issues.filter((i) => i.severity === 'error').length, 0, `${label}: ${JSON.stringify(res.issues)}`);
    assert.ok(res.contract && res.diff);
    const close = res.contract.tools.find((t) => t.name === 'get_close_with_answer')!;
    assert.equal(close.requiresConfirmation, true, `${label}: requiresConfirmation унаследован`);
    assert.equal(close.kind, 'action', `${label}: kind унаследован`);
    assert.ok(close.terminal, `${label}: terminal унаследован`);
    assert.equal('requiresConfirmation' in close.listed, false, `${label}: пометки ClawGym не попадают в listed`);
    const missing = res.contract.tools.find((t) => t.name === 'card_info')!;
    assert.equal(missing.enabled, false, `${label}: отсутствующий тул помечен enabled: false`);
    assert.deepEqual(res.diff.disabled, ['card_info']);
    assert.equal(res.diff.reordered, false, `${label}: пропуск тула не считается сменой порядка`);
    assert.deepEqual(res.diff.changedTools, [{ name: 'create_expertise', fields: ['description'] }]);
  }
});

test('запрещённые изменения: неизвестный тул, дубликат, сломанная inputSchema, аргумент description/title в properties и служебные поля стенда', async () => {
  const reg = await baseRegistry();
  const base = reg.contract!;

  // 1. Битый JSON.
  const badJson = applyMcpToolsOverride(base, { name: 'broken.json', text: '{ не json' });
  assert.equal(badJson.contract, null);
  assert.ok(badJson.issues.some((i) => i.severity === 'error' && /Некорректный JSON/.test(i.reason)));

  // 2. Неизвестный инструмент.
  const unknown = baseJson();
  unknown.tools.push({ name: 'invented_tool', description: 'x', inputSchema: { type: 'object', properties: {}, required: [] } });
  const rUnknown = applyMcpToolsOverride(base, { name: 'unknown.json', text: JSON.stringify(unknown, null, 2) });
  assert.equal(rUnknown.contract, null);
  assert.ok(rUnknown.issues.some((i) => i.severity === 'error' && i.reason.includes('invented_tool') && i.line));

  // 3. Дубликат имени.
  const dup = baseJson();
  dup.tools.push(structuredClone(dup.tools[0]));
  const rDup = applyMcpToolsOverride(base, { name: 'dup.json', text: JSON.stringify(dup, null, 2) });
  assert.equal(rDup.contract, null);
  assert.ok(rDup.issues.some((i) => i.severity === 'error' && /дважды/.test(i.reason)));

  // 4. Смена типа и переименование аргумента.
  const badSchema = baseJson();
  const hist = badSchema.tools.find((t: any) => t.name === 'get_card_history');
  hist.inputSchema.properties.fromDate.type = 'integer';
  hist.inputSchema.properties.card_id = hist.inputSchema.properties.id;
  delete hist.inputSchema.properties.id;
  const rSchema = applyMcpToolsOverride(base, { name: 'bad-schema.json', text: JSON.stringify(badSchema, null, 2) });
  assert.equal(rSchema.contract, null);
  assert.ok(rSchema.issues.some((i) => i.severity === 'error' && i.reason.includes('изменился тип') && i.line));
  assert.ok(rSchema.issues.some((i) => i.severity === 'error' && i.reason.includes('удалено поле «id»')));
  assert.ok(rSchema.issues.some((i) => i.severity === 'error' && i.reason.includes('добавлено неизвестное поле «card_id»')));

  // 5. Изменение вложенного required.
  const badReq = baseJson();
  const close = badReq.tools.find((t: any) => t.name === 'get_close_with_answer');
  close.inputSchema.properties.request.required = ['shortAnswer'];
  const rReq = applyMcpToolsOverride(base, { name: 'bad-req.json', text: JSON.stringify(badReq, null, 2) });
  assert.equal(rReq.contract, null);
  assert.ok(rReq.issues.some((i) => i.severity === 'error' && i.reason.includes('required') && i.reason.includes('extendedAnswer')));

  // 6. Ловушка: аргумент с именем description или title внутри properties не должен игнорироваться.
  const syntheticBase: ContractDef = {
    ...base,
    tools: [
      {
        name: 'custom_with_doc_args',
        description: 'Тестовый тул',
        inputSchema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'Текст описания' },
            title: { type: 'string', description: 'Заголовок' },
          },
          required: ['description', 'title'],
        },
        listed: {
          name: 'custom_with_doc_args',
          description: 'Тестовый тул',
          inputSchema: {
            type: 'object',
            properties: {
              description: { type: 'string', description: 'Текст описания' },
              title: { type: 'string', description: 'Заголовок' },
            },
            required: ['description', 'title'],
          },
        },
        requiresConfirmation: false,
        kind: 'info',
        enabled: true,
        terminal: null,
      },
    ],
  };
  const dropDescProp = [
    {
      name: 'custom_with_doc_args',
      description: 'Тестовый тул',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'integer', description: 'Новое описание' } },
        required: ['description', 'title'],
      },
    },
  ];
  const rTrap = applyMcpToolsOverride(syntheticBase, { name: 'trap.json', text: JSON.stringify(dropDescProp, null, 2) });
  assert.equal(rTrap.contract, null);
  assert.ok(rTrap.issues.some((i) => i.severity === 'error' && i.reason.includes('удалено поле «description»')));
  assert.ok(rTrap.issues.some((i) => i.severity === 'error' && i.reason.includes('изменился тип аргумента «title»')));

  // 7. Служебные поля стенда: requiresConfirmation, terminal, errors, result.mode, startMessage.
  const badStand = baseJson();
  badStand.result.mode = 'structured';
  badStand.startMessage = 'contracts/other.txt';
  badStand.errors.rejected = 'Другой текст';
  const chg = badStand.tools.find((t: any) => t.name === 'change_stage');
  chg.requiresConfirmation = false;
  chg.terminal = true;
  const rStand = applyMcpToolsOverride(base, { name: 'bad-stand.json', text: JSON.stringify(badStand, null, 2) });
  assert.equal(rStand.contract, null);
  assert.ok(rStand.issues.some((i) => i.field === 'result.mode'));
  assert.ok(rStand.issues.some((i) => i.field === 'startMessage'));
  assert.ok(rStand.issues.some((i) => i.field === 'errors.rejected'));
  assert.ok(rStand.issues.some((i) => i.reason.includes('requiresConfirmation')));
  assert.ok(rStand.issues.some((i) => i.reason.includes('terminal')));
});

test('предупреждения: идентичный файл и выключенный инструмент из эталона кейсов корзины', async () => {
  const reg = await baseRegistry();
  const env = loadEnv({ CLAWGYM_CONFIG: DEMO_CONFIG, FAKE_AGENT_URL: 'http://127.0.0.1:19999', FAKE_GIGACHAT_URL: 'http://127.0.0.1:19998' }, process.cwd());

  // 1. Идентичный файл — предупреждение, но запуск разрешён.
  const sameText = fs.readFileSync(path.join(DEMO_CONFIG, 'contracts/tools.json'), 'utf8');
  const pSame = resolveRun(reg, env, 'demo-check', { mcpTools: { name: 'same.json', text: sameText } });
  assert.equal(pSame.ok, true, JSON.stringify(pSame.issues));
  assert.ok(pSame.issues.some((i) => i.severity === 'warning' && /не отличается от базового/.test(i.reason)));
  assert.ok(pSame.mcpOverride?.diff.identical);

  // 2. Выключен инструмент get_card_history (есть в required и reference.tools кейса card-operation-dispute).
  const copy = baseJson();
  copy.tools.find((t: any) => t.name === 'get_card_history').enabled = false;
  const pDis = resolveRun(reg, env, 'demo-check', { mcpTools: { name: 'no-hist.json', text: JSON.stringify(copy) } });
  assert.equal(pDis.ok, true, JSON.stringify(pDis.issues));
  assert.ok(pDis.issues.some((i) => i.severity === 'warning' && i.reason.includes('get_card_history') && i.field === 'reference.actions.required'));
  assert.ok(pDis.issues.some((i) => i.severity === 'warning' && i.reason.includes('get_card_history') && i.field === 'reference.tools'));
});

test('diffContractTexts и compareRuns: сопоставимость при отличии только contracts/tools.json и несопоставимость при смешанных факторах', () => {
  const aJson = baseJson();
  const bJson = baseJson();
  bJson.tools.find((t: any) => t.name === 'get_card_history').description = 'Улучшенное описание карты';
  bJson.tools.find((t: any) => t.name === 'card_info').enabled = false;
  const textA = JSON.stringify(aJson, null, 2);
  const textB = JSON.stringify(bJson, null, 2);

  const d = diffContractTexts(textA, textB)!;
  assert.ok(d);
  assert.deepEqual(d.changedTools, [{ name: 'get_card_history', fields: ['description'] }]);
  assert.deepEqual(d.disabled, ['card_info']);
  assert.ok(formatOverrideDiff(d).some((l) => l.includes('get_card_history') && l.includes('описание')));

  const mkRun = (id: number, toolsText: string, extra: { start?: string; op?: string; ovName?: string } = {}): RunRecord =>
    ({
      id,
      key: `run-000${id}`,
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
      overrides: {},
      settings: {
        basket: { id: 'b', title: 'b', file: 'baskets/b.yaml', hash: 'b1', type: 'checking', curator: { enabled: false, every: 0, final: false, resetBefore: true }, checking: { confirmations: 'approve' }, items: 1 },
        agent: { id: 'a', title: 'Agent', file: 'agents/a.yaml', hash: 'a1', build: null, model: null, learningKit: null },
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
          hash: shortHash(toolsText),
          version: 'v1',
          conditional: true,
          ...(extra.ovName ? { override: { name: extra.ovName, diff: d } } : {}),
        },
      },
      snapshot: {
        createdAt: '2026-11-28T10:00:00Z',
        files: [
          { file: 'baskets/b.yaml', group: 'basket', hash: 'b1', sha256: 'sb' },
          { file: 'contracts/tools.json', group: 'contract', hash: shortHash(toolsText), sha256: sha256(toolsText) },
          { file: 'contracts/start-message.txt', group: 'contract', hash: 's1', sha256: sha256(extra.start ?? 'start-v1') },
        ],
        settings: [{ key: 'TURN_TIMEOUT_MS', group: 'stand', value: '900000' }],
      },
      plan: [],
      planText: [],
      metricsAvailability: [],
      warnings: [],
      lines: [
        {
          index: 1,
          senderId: 's1',
          history: extra.op ? [{ kind: 'run', run: 99, title: extra.op, type: 'training', line: 1 }] : [],
          status: 'completed',
          startedAt: null,
          finishedAt: null,
          error: null,
          prep: { status: 'ok', items: [], durationMs: 0 },
          items: [],
          curatorPasses: [],
          counter: 0,
          current: null,
        },
      ],
      reruns: [],
      summary: null,
    }) as RunRecord;

  // 1. Отличается только contracts/tools.json -> сопоставимо, фокус на контракте.
  const r1 = mkRun(1, textA);
  const r2 = mkRun(2, textB, { ovName: 'tools-v2.json' });
  const cmp = compareRuns(r1, r2, { a: textA, b: textB });
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.conclusion, 'Отличается только: контракт инструментов');
  const cRow = cmp.rows.find((r) => r.key === 'contract')!;
  assert.equal(cRow.focus, true);
  assert.match(cRow.b, /^tools-v2\.json @/);
  assert.ok(cRow.details?.some((x) => x.includes('get_card_history')));
  assert.ok(cRow.details?.some((x) => x.includes('card_info')));

  // 2. Отличается start-message.txt -> НЕ сопоставимо!
  const rStart = mkRun(3, textB, { start: 'start-v2', ovName: 'tools-v2.json' });
  const cmpStart = compareRuns(r1, rStart, { a: textA, b: textB });
  assert.equal(cmpStart.comparable, false);
  assert.ok(!cmpStart.rows.find((r) => r.key === 'contract')?.focus);

  // 3. Отличаются И тестовый оператор, И contracts/tools.json -> НЕ сопоставимо!
  const rMixed = mkRun(4, textB, { op: 'Обучение', ovName: 'tools-v2.json' });
  const cmpMixed = compareRuns(r1, rMixed, { a: textA, b: textB });
  assert.equal(cmpMixed.comparable, false);
  assert.ok(!cmpMixed.rows.find((r) => r.key === 'contract')?.focus);
  assert.equal(cmpMixed.rows.find((r) => r.key === 'operator')?.focus, true);
});
