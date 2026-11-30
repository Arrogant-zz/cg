// Сквозные тесты конструктора прогонов (решение владельца от 29.11.2026):
// запуск без config/runs/, переключение режима одной корзины, дозапуск UI-прогона из снимка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, REPO, startStand } from './helpers.js';
import { App } from '../src/app.js';
import { loadEnv } from '../src/env.js';
import { stepLabel } from '../src/runner/operators.js';
import { operatorLabel } from '../src/results/compare.js';

/** Копия справочников без файлов в runs/ — для проверки запуска напрямую без config/runs/*.yaml. */
function configWithoutRuns(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawgym-noruns-cfg-'));
  fs.cpSync(CONFIG, dir, { recursive: true });
  fs.rmSync(path.join(dir, 'runs'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'runs'));
  return dir;
}

test('прямой запуск без config/runs/: одна корзина как checking и training, materials.zip и дозапуск rerun из снимка', async () => {
  const cfgDir = configWithoutRuns();
  // Первый /reset даёт сбой агента; retries: 0 оставляет техсбой для проверки rerun из снимка.
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir, FAKE_AGENT_FAIL_ON: '^/reset$', FAKE_AGENT_FAIL_TIMES: '1' });
  try {
    assert.equal(s.app.registry.runs.size, 0, 'в config/runs/ нет файлов');

    // 1. Запускаем обучающую корзину second-line-train в режиме checking.
    const rCheck = await s.app.runs.createSpec({
      basket: 'second-line-train',
      type: 'checking',
      checking: { confirmations: 'approve' },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      retries: 0,
    });
    assert.equal(rCheck.origin, 'ui');
    assert.equal(rCheck.configId, '');
    assert.equal(rCheck.configFile, '');
    assert.equal(rCheck.type, 'checking');
    assert.equal(rCheck.title, 'Проверка · СберСпасибо и операции по картам');

    const checkDone = await s.waitRun(rCheck.id);
    assert.equal(checkDone.status, 'completed');
    assert.equal(checkDone.lines[0].curatorPasses.length, 0, 'в проверке curator не запускается');
    assert.ok(
      s.agentRequests.every((q) => !q.text.startsWith('/skill:case-capture') && !q.text.startsWith('/skill:skill-curator') && !q.text.startsWith('/case-capture') && !q.text.startsWith('/skill-curator')),
      'в проверяющем прогоне поверх обучающей корзины нет capture и curator',
    );
    assert.equal(fs.readdirSync(path.join(cfgDir, 'runs')).length, 0, 'каталог config/runs/ не изменился');
    assert.ok(fs.existsSync(path.join(s.app.store.runDir(rCheck.id), 'snapshot/runs/ui-run.yaml')), 'снимок содержит runs/ui-run.yaml');

    // Архив materials.zip отдаётся без ошибок.
    const zipRes = await fetch(`${s.base}/api/runs/${rCheck.id}/materials.zip`);
    assert.equal(zipRes.status, 200);
    assert.ok((await zipRes.arrayBuffer()).byteLength > 100);

    // Позиция с card-hold-amount упала технически и доступна для rerun из снимка UI-прогона.
    assert.equal(checkDone.dorun.rerun.available, true, `rerun должен быть доступен: ${JSON.stringify(checkDone.dorun.rerun.reasons)}`);
    assert.equal(checkDone.dorun.rerun.items.length, 1);

    await s.app.runs.dorunStart(rCheck.id, 'rerun');
    const afterRerun = await s.waitRun(rCheck.id);
    assert.equal(afterRerun.status, 'completed');
    assert.equal(afterRerun.dorun.rerun.items.length, 0, 'после перезапуска технических сбоев не осталось');
    assert.ok(
      s.agentRequests.every((q) => !q.text.startsWith('/skill:case-capture') && !q.text.startsWith('/skill:skill-curator') && !q.text.startsWith('/case-capture') && !q.text.startsWith('/skill-curator')),
      'перезапуск сохранил режим checking',
    );

    // 2. Запускаем ту же корзину second-line-train уже в режиме training на том же операторе.
    const rTrain = await s.app.runs.createSpec(
      {
        basket: 'second-line-train',
        type: 'training',
        curator: { enabled: true, every: 0, final: true, resetBefore: true },
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: rCheck.id },
    );
    const trainDone = await s.waitRun(rTrain.id);
    assert.equal(trainDone.status, 'completed');
    assert.equal(trainDone.type, 'training');
    assert.equal(trainDone.lines[0].senderId, afterRerun.lines[0].senderId);
    assert.equal(trainDone.lines[0].curatorPasses.length, 1, 'выполнился финальный проход curator по переопределённой политике');
    assert.equal(trainDone.lines[0].curatorPasses[0].reason, 'final');
    assert.ok(s.agentRequests.some((q) => q.text.startsWith('/skill:case-capture')), 'в обучении уходили /skill:case-capture');
    assert.ok(s.agentRequests.some((q) => q.text.startsWith('/skill:skill-curator')), 'в обучении уходил /skill:skill-curator');
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('дозапуск resume для остановленного обучающего UI-прогона из снимка', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir, FAKE_AGENT_SLOW_ON: 'Тематика', FAKE_AGENT_SLOW_MS: '600' });
  try {
    const rTrain = await s.app.runs.createSpec({
      basket: 'second-line-train',
      type: 'training',
      curator: { enabled: true, every: 0, final: true, resetBefore: true },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
    });
    // Ждём, пока завершится 1-й кейс и начнётся 2-й (slow), затем останавливаем.
    const t0 = Date.now();
    while (Date.now() - t0 < 30_000) {
      const cur = s.app.runs.get(rTrain.id);
      if (cur.lines[0].items[0].outcome && cur.lines[0].items[1].status === 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await s.app.runs.stop(rTrain.id);
    const stopped = await s.waitRun(rTrain.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.dorun.resume.available, true, `resume должен быть доступен: ${JSON.stringify(stopped.dorun.resume.reasons)}`);
    assert.equal(stopped.dorun.resume.lines.length, 1);

    await s.app.runs.dorunStart(rTrain.id, 'resume');
    const resumed = await s.waitRun(rTrain.id);
    assert.equal(resumed.status, 'completed');
    assert.ok(resumed.lines[0].curatorPasses.some((p: any) => p.reason === 'final'), 'после продолжения выполнен финальный curator');
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('цепочка check -> train -> check сразу в очередь: общий senderId, история, блокировка ручной сессии и дозапуска', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir });
  try {
    // Ставим три прогона подряд без ожидания завершения предыдущего.
    const r1 = await s.app.runs.createSpec({
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
    });
    assert.ok(r1.lines[0].senderId, 'senderId выдан сразу при постановке в очередь');

    const r2 = await s.app.runs.createSpec(
      {
        basket: 'second-line-train',
        type: 'training',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: r1.id },
    );
    const r3 = await s.app.runs.createSpec(
      {
        basket: 'second-line-check',
        type: 'checking',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: r2.id },
    );

    assert.equal(r2.lines[0].senderId, r1.lines[0].senderId);
    assert.equal(r3.lines[0].senderId, r1.lines[0].senderId);
    assert.equal(operatorLabel(r2), `после #${r1.id} проверка`);
    assert.match(operatorLabel(r3), new RegExp(`#${r2.id} обучение`));

    // Пока цепочка в очереди/в работе, ручная сессия на том же операторе отклоняется 409.
    const manualRes = await s.api('POST', '/api/manual', {
      case: 'card-hold-amount',
      agent: 'fake-agent',
      sender: { mode: 'existing', id: r1.lines[0].senderId },
    });
    assert.equal(manualRes.status, 409);

    const d1 = await s.waitRun(r1.id);
    const d2 = await s.waitRun(r2.id);
    const d3 = await s.waitRun(r3.id);

    assert.equal(d1.status, 'completed');
    assert.equal(d2.status, 'completed');
    assert.equal(d3.status, 'completed');
    assert.deepEqual(d1.lines[0].history, []);
    assert.deepEqual(d2.lines[0].history.map(stepLabel), [`#${r1.id} проверка`]);
    assert.deepEqual(d3.lines[0].history.map(stepLabel), [`#${r1.id} проверка`, `#${r2.id} обучение`]);
    assert.ok(d3.score.value > d1.score.value, `после обучения балл вырос: ${d1.score.value} -> ${d3.score.value}`);
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('цепочка в очереди: зависимый прогон не обгоняет исходный со startAt и снимается каскадно при отмене/падении/перезапуске', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir });
  try {
    // 1. Исходный прогон с отложенным стартом, зависимый — без startAt: второй не стартует раньше первого.
    const future = new Date(Date.now() + 60_000).toISOString();
    const r1 = await s.app.runs.createSpec({
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      startAt: future,
    });
    const r2 = await s.app.runs.createSpec(
      {
        basket: 'second-line-train',
        type: 'training',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: r1.id },
    );
    const r3 = await s.app.runs.createSpec(
      {
        basket: 'second-line-check',
        type: 'checking',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: r2.id },
    );
    s.app.runs.tick();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s.app.runs.get(r1.id).status, 'queued');
    assert.equal(s.app.runs.get(r2.id).status, 'queued', 'r2 не обогнал отложенный r1');
    assert.equal(s.app.runs.get(r3.id).status, 'queued', 'r3 не обогнал r2');

    // Убираем r1 из очереди -> r2 и r3 автоматически снимаются с очереди, а резерв оператора освобождается.
    await s.app.runs.stop(r1.id);
    assert.equal(s.app.runs.get(r1.id).status, 'stopped');
    assert.equal(s.app.runs.get(r2.id).status, 'stopped');
    assert.match(s.app.runs.get(r2.id).error ?? '', new RegExp(`Снят с очереди: исходный прогон #${r1.id}`));
    assert.equal(s.app.runs.get(r3.id).status, 'stopped');
    assert.match(s.app.runs.get(r3.id).error ?? '', new RegExp(`Снят с очереди: исходный прогон #${r2.id}`));
    assert.equal(s.app.operators.holder(r1.lines[0].senderId), null, 'резерв оператора освобождён');

    // 2. Восстановление после перезапуска ClawGym: идущий #a -> failed, ожидающий за ним #b -> stopped с причиной.
    const a = await s.app.runs.createSpec({
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      startAt: future,
    });
    const b = await s.app.runs.createSpec(
      {
        basket: 'second-line-train',
        type: 'training',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
      },
      { continueFrom: a.id },
    );
    // Имитируем перезапуск ClawGym на том же каталоге varDir.
    const env = loadEnv({ CLAWGYM_CONFIG: cfgDir, CLAWGYM_VAR: s.dataDir, LOG_LEVEL: 'warn' }, REPO);
    const restarted = new App(env);
    await restarted.init();
    assert.equal(restarted.runs.get(a.id).status, 'failed');
    assert.equal(restarted.runs.get(b.id).status, 'stopped');
    assert.match(restarted.runs.get(b.id).error ?? '', new RegExp(`Снят с очереди: исходный прогон #${a.id}`));
    await restarted.close();
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('дозапуск проверяющего прогона блокируется, пока за ним в очереди стоит следующий прогон на том же операторе', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir, FAKE_AGENT_FAIL_ON: '^/reset$', FAKE_AGENT_FAIL_TIMES: '1' });
  try {
    const r1 = await s.app.runs.createSpec({
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      retries: 0,
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    const r2 = await s.app.runs.createSpec(
      {
        basket: 'second-line-train',
        type: 'training',
        agent: 'fake-agent',
        models: { operator: 'fake-operator', judge: 'fake-judge' },
        startAt: future,
      },
      { continueFrom: r1.id },
    );
    const d1 = await s.waitRun(r1.id);
    assert.equal(d1.status, 'completed');
    assert.equal(d1.dorun.rerun.available, false, 'rerun недоступен, пока r2 держит оператора в очереди');
    assert.ok(d1.dorun.rerun.reasons.some((x: string) => x.includes(`прогоном #${r2.id}`)), JSON.stringify(d1.dorun.rerun.reasons));
    await s.app.runs.stop(r2.id);
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('HTTP API (POST /api/runs/preview и POST /api/runs), сравнение режимов и каскадное снятие при остановке идущего прогона', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir });
  try {
    // Ошибки схемы -> 400.
    assert.equal((await s.api('POST', '/api/runs', { basket: 'second-line-train', type: 'hybrid', agent: 'fake-agent', models: { operator: 'fake-operator' } })).status, 400);
    assert.equal((await s.api('POST', '/api/runs', { config: 'demo-check', basket: 'second-line-train', agent: 'fake-agent', models: { operator: 'fake-operator' } })).status, 400);
    assert.equal((await s.api('POST', '/api/runs', {})).status, 400);

    // Ошибка ссылок -> preview ok:false (200), POST /api/runs -> 422.
    const badPrev = await s.api('POST', '/api/runs/preview', { basket: 'no-such-basket', type: 'checking', agent: 'fake-agent', models: { operator: 'fake-operator' } });
    assert.equal(badPrev.status, 200);
    assert.equal(badPrev.data.ok, false);
    const badRun = await s.api('POST', '/api/runs', { basket: 'no-such-basket', type: 'checking', agent: 'fake-agent', models: { operator: 'fake-operator' } });
    assert.equal(badRun.status, 422);

    // Предпросмотр прямой спецификации: обучающая корзина в режиме checking.
    const prevCheck = await s.api('POST', '/api/runs/preview', {
      basket: 'second-line-train',
      type: 'checking',
      checking: { confirmations: 'approve' },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
    });
    assert.equal(prevCheck.status, 200);
    assert.equal(prevCheck.data.ok, true);
    assert.equal(prevCheck.data.resolved.mode.type, 'checking');
    assert.ok(prevCheck.data.plan.every((x: any) => x.kind === 'case' && !x.capture));

    // Запускаем цепочку одной корзины second-line-train через HTTP API:
    // #1 checking (approve) -> #2 training -> #3 checking (approve) -> #4 checking (operator).
    const r1 = await s.api('POST', '/api/runs', {
      basket: 'second-line-train',
      type: 'checking',
      checking: { confirmations: 'approve' },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.origin, 'ui');
    assert.equal(r1.data.basketId, 'second-line-train');

    // Пока #1 в очереди/идёт, он сразу появляется в continueOptions предпросмотра.
    const prevChain = await s.api('POST', '/api/runs/preview', {
      basket: 'second-line-train',
      type: 'training',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      overrides: { continueFrom: r1.data.id },
    });
    assert.equal(prevChain.status, 200);
    assert.equal(prevChain.data.ok, true);
    assert.ok(prevChain.data.continueOptions.some((o: any) => o.id === r1.data.id && (o.status === 'queued' || o.status === 'running')));

    const r2 = await s.api('POST', '/api/runs', {
      basket: 'second-line-train',
      type: 'training',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      overrides: { continueFrom: r1.data.id },
    });
    assert.equal(r2.status, 200);

    const r3 = await s.api('POST', '/api/runs', {
      basket: 'second-line-train',
      type: 'checking',
      checking: { confirmations: 'approve' },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      overrides: { continueFrom: r2.data.id },
    });
    assert.equal(r3.status, 200);

    const r4 = await s.api('POST', '/api/runs', {
      basket: 'second-line-train',
      type: 'checking',
      checking: { confirmations: 'operator' },
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      overrides: { continueFrom: r3.data.id },
    });
    assert.equal(r4.status, 200);

    await s.waitRun(r1.data.id);
    await s.waitRun(r2.data.id);
    await s.waitRun(r3.data.id);
    await s.waitRun(r4.data.id);

    // Сравнение #1 и #3 (одна корзина, оба checking/approve, разные операторы) -> сопоставимо!
    const cmp13 = await s.api('GET', `/api/compare?a=${r1.data.id}&b=${r3.data.id}`);
    assert.equal(cmp13.status, 200);
    assert.equal(cmp13.data.comparable, true, JSON.stringify(cmp13.data.rows));
    assert.equal(cmp13.data.rows.find((row: any) => row.key === 'mode')?.same, true);

    // Сравнение #1 (checking) и #2 (training) одной корзины -> несопоставимо по строке «Режим прогона».
    const cmp12 = await s.api('GET', `/api/compare?a=${r1.data.id}&b=${r2.data.id}`);
    assert.equal(cmp12.data.comparable, false);
    assert.equal(cmp12.data.rows.find((row: any) => row.key === 'mode')?.same, false);

    // Сравнение #3 (checking/approve) и #4 (checking/operator) -> несопоставимо по строке «Режим прогона».
    const cmp34 = await s.api('GET', `/api/compare?a=${r3.data.id}&b=${r4.data.id}`);
    assert.equal(cmp34.data.comparable, false);
    assert.equal(cmp34.data.rows.find((row: any) => row.key === 'mode')?.same, false);
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('остановка уже идущего прогона через POST /api/runs/:id/stop каскадно снимает зависимый прогон из очереди', async () => {
  const cfgDir = configWithoutRuns();
  const s = await startStand({ CLAWGYM_CONFIG: cfgDir, FAKE_AGENT_SLOW_ON: 'Тематика', FAKE_AGENT_SLOW_MS: '1500' });
  try {
    const r1 = await s.api('POST', '/api/runs', {
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
    });
    const r2 = await s.api('POST', '/api/runs', {
      basket: 'second-line-train',
      type: 'training',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      overrides: { continueFrom: r1.data.id },
    });
    // Дожидаемся, пока r1 перейдёт в статус running, и останавливаем его.
    const t0 = Date.now();
    while (Date.now() - t0 < 15_000 && s.app.runs.get(r1.data.id).status !== 'running') {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(s.app.runs.get(r1.data.id).status, 'running');
    assert.equal(s.app.runs.get(r2.data.id).status, 'queued');

    const stopRes = await s.api('POST', `/api/runs/${r1.data.id}/stop`);
    assert.equal(stopRes.status, 200);
    const d1 = await s.waitRun(r1.data.id);
    const d2 = await s.waitRun(r2.data.id);
    assert.equal(d1.status, 'stopped');
    assert.equal(d2.status, 'stopped');
    assert.match(d2.error ?? '', new RegExp(`Снят с очереди: исходный прогон #${r1.data.id} остановлен`));
    assert.equal(d2.startedAt, null, 'зависимый прогон даже не стартовал');
  } finally {
    await s.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});
