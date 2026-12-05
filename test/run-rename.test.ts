// Переименование прогона (решение владельца от 5 декабря 2026 года): нормализация, RunManager.rename во всех статусах,
// сохранность снимка, дозапуска и сравнения, а также HTTP API PATCH /api/runs/:id и SSE-события.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startStand, until, CONFIG } from './helpers.js';
import { MAX_RUN_TITLE_LENGTH, normalizeRunTitle } from '../src/runner/runner.js';
import { HttpError } from '../src/util/http.js';
import { ResultsStore } from '../src/results/store.js';
import { checkSnapshot } from '../src/runner/rerun.js';
import { compareRuns } from '../src/results/compare.js';

test('normalizeRunTitle: нормализация и ограничения', () => {
  assert.equal(normalizeRunTitle('  Проверка\nпосле\tправки  '), 'Проверка после правки');
  assert.equal(normalizeRunTitle('Имя\r\nс \x00управляющими\x07символами'), 'Имя с управляющимисимволами');
  assert.equal(normalizeRunTitle('  ' + 'а'.repeat(MAX_RUN_TITLE_LENGTH) + '  '), 'а'.repeat(MAX_RUN_TITLE_LENGTH));

  for (const bad of [null, undefined, 123, true, {}, []]) {
    assert.throws(() => normalizeRunTitle(bad), (e: unknown) => e instanceof HttpError && e.status === 400);
  }
  for (const empty of ['', '   ', '\n\t\r', '\x00\x1f']) {
    assert.throws(() => normalizeRunTitle(empty), (e: unknown) => e instanceof HttpError && e.status === 400);
  }
  assert.throws(
    () => normalizeRunTitle('x'.repeat(MAX_RUN_TITLE_LENGTH + 1)),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
});

test('RunManager.rename: все статусы, сохранность при перезагрузке, снимок, checkSnapshot, compareRuns и откат при сбое записи', async () => {
  // Замедлим fake-agent, чтобы гарантированно переименовать прогон прямо во время статуса running.
  const stand = await startStand({ FAKE_AGENT_SLOW_ON: 'Тематика', FAKE_AGENT_SLOW_MS: '500' });
  try {
    const configBefore = fs.readFileSync(path.join(CONFIG, 'runs/demo-check.yaml'), 'utf8');

    // 1. Запуск прогона #1 и переименование во время выполнения (running).
    const r1 = await stand.app.runs.create('demo-check');
    await until(async () => stand.app.runs.get(r1.id).status === 'running', 10_000, 'старт прогона #1');
    const renamedRunning = await stand.app.runs.rename(r1.id, '  Проверка\nво время хода  ');
    assert.equal(renamedRunning.title, 'Проверка во время хода');
    assert.equal(stand.app.runs.get(r1.id).status, 'running');

    // Дожидаемся естественного завершения: переименование не должно ломать выполнение.
    const done1 = await stand.waitRun(r1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.title, 'Проверка во время хода');

    // Снимем содержимое snapshot/ до переименования завершённого прогона.
    const snapDir = path.join(stand.app.store.runDir(r1.id), 'snapshot');
    const snapBefore = new Map(
      (await stand.app.store.listRunFiles(r1.id))
        .filter((f) => f.startsWith('snapshot/'))
        .map((f) => [f, fs.readFileSync(path.join(stand.app.store.runDir(r1.id), f), 'utf8')]),
    );

    // 2. Переименование завершённого прогона (completed).
    await stand.app.runs.rename(r1.id, 'Проверка · релиз 2.4');
    assert.equal(stand.app.runs.get(r1.id).title, 'Проверка · релиз 2.4');

    // Повторное переименование в то же имя — без лишней записи на диск.
    const origSave = stand.app.store.saveRun.bind(stand.app.store);
    let saveCalls = 0;
    stand.app.store.saveRun = async (run) => {
      saveCalls++;
      return origSave(run);
    };
    await stand.app.runs.rename(r1.id, '  Проверка · релиз 2.4  ');
    assert.equal(saveCalls, 0);

    // Откат в памяти при ошибке записи на диск.
    stand.app.store.saveRun = async () => {
      throw new Error('EIO: disk full');
    };
    await assert.rejects(() => stand.app.runs.rename(r1.id, 'Не сохранится'), /disk full/);
    assert.equal(stand.app.runs.get(r1.id).title, 'Проверка · релиз 2.4');
    stand.app.store.saveRun = origSave;

    // Проверяем, что snapshot/ и config/runs/ не изменились, а checkSnapshot проходит без расхождений.
    for (const [rel, text] of snapBefore) {
      assert.equal(fs.readFileSync(path.join(stand.app.store.runDir(r1.id), rel), 'utf8'), text);
    }
    assert.equal(fs.readFileSync(path.join(CONFIG, 'runs/demo-check.yaml'), 'utf8'), configBefore);
    const snapCheck = await checkSnapshot(stand.app.runs.get(r1.id), snapDir, stand.app.env);
    assert.deepEqual(snapCheck.errors, []);
    assert.deepEqual(snapCheck.diffs, []);

    // 3. Переименование в статусах queued и stopped.
    const future = new Date(Date.now() + 3600_000).toISOString();
    const r2 = await stand.app.runs.createSpec({
      basket: 'second-line-check',
      type: 'checking',
      agent: 'fake-agent',
      models: { operator: 'fake-operator', judge: 'fake-judge' },
      title: 'В очереди исходное',
      startAt: future,
    });
    assert.equal(r2.status, 'queued');
    await stand.app.runs.rename(r2.id, 'В очереди переименовано');
    assert.equal(stand.app.runs.get(r2.id).title, 'В очереди переименовано');
    assert.equal(stand.app.runs.get(r2.id).status, 'queued');

    await stand.app.runs.stop(r2.id);
    assert.equal(stand.app.runs.get(r2.id).status, 'stopped');
    await stand.app.runs.rename(r2.id, 'Остановленный прогон');
    assert.equal(stand.app.runs.get(r2.id).title, 'Остановленный прогон');

    // 4. Переименование в статусе failed (имитация упавшего прогона в записи).
    const rFailed = stand.app.runs.get(r2.id);
    rFailed.status = 'failed';
    await stand.app.store.saveRun(rFailed);
    await stand.app.runs.rename(r2.id, 'Упавший прогон');
    assert.equal(stand.app.runs.get(r2.id).title, 'Упавший прогон');

    // 5. Сохранность после повторной загрузки из CLAWGYM_VAR (перезапуск ClawGym).
    const reloaded = await new ResultsStore(stand.dataDir).loadRuns();
    assert.equal(reloaded.find((x) => x.id === r1.id)?.title, 'Проверка · релиз 2.4');
    assert.equal(reloaded.find((x) => x.id === r2.id)?.title, 'Упавший прогон');

    // 6. Сравнение прогонов после переименования работает и условия сопоставимы.
    const r3 = await stand.app.runs.create('demo-check');
    await stand.waitRun(r3.id);
    await stand.app.runs.rename(r3.id, 'Проверка · повтор');
    const cmp = compareRuns(stand.app.runs.get(r1.id), stand.app.runs.get(r3.id));
    assert.equal(cmp.comparable, true);
    assert.equal(cmp.a.title, 'Проверка · релиз 2.4');
    assert.equal(cmp.b.title, 'Проверка · повтор');
  } finally {
    await stand.close();
  }
});

test('PATCH /api/runs/:id: переименование с нормализацией, SSE-события и коды ошибок (400, 404, 415)', async () => {
  const stand = await startStand();
  try {
    const created = await stand.api('POST', '/api/runs', { config: 'demo-check' });
    assert.equal(created.status, 200);
    const id = created.data.id as number;
    await stand.waitRun(id);

    // 415 без Content-Type: application/json и с другим типом.
    const noCt = await fetch(`${stand.base}/api/runs/${id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Новое' }) });
    assert.equal(noCt.status, 415);
    const wrongCt = await fetch(`${stand.base}/api/runs/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ title: 'Новое' }),
    });
    assert.equal(wrongCt.status, 415);

    // 400 на невалидный JSON и не-объекты (null, массив, число, строка).
    for (const rawBody of ['{broken', 'null', '[]', '42', '"строка"']) {
      const r = await fetch(`${stand.base}/api/runs/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assert.equal(r.status, 400, `ожидался 400 для ${rawBody}`);
    }

    // 400 на некорректный номер прогона.
    assert.equal((await stand.api('PATCH', '/api/runs/1.5', { title: 'Ок' })).status, 400);
    assert.equal((await stand.api('PATCH', '/api/runs/abc', { title: 'Ок' })).status, 400);

    // 404 на несуществующий прогон.
    assert.equal((await stand.api('PATCH', '/api/runs/9999', { title: 'Тест' })).status, 404);

    // 400 на неизвестные поля, отсутствие title, неверный тип, пустое и слишком длинное имя.
    for (const body of [
      {},
      { name: 'Новое' },
      { title: 'Ок', extra: 1 },
      { title: 123 },
      { title: '   ' },
      { title: '\n\t' },
      { title: 'я'.repeat(MAX_RUN_TITLE_LENGTH + 1) },
    ]) {
      const r = await stand.api('PATCH', `/api/runs/${id}`, body);
      assert.equal(r.status, 400, `ожидался 400 для ${JSON.stringify(body)}`);
    }

    // Подписываемся на SSE /api/events и проверяем доставку топиков runs и run:<id>.
    const ac = new AbortController();
    const sseRes = await fetch(`${stand.base}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    const events: { topic?: string; type?: string; data?: any }[] = [];
    const pump = (async () => {
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch {
        /* закрытие потока по abort */
      }
    })();

    // Успешное переименование с нормализацией.
    const ok = await stand.api('PATCH', `/api/runs/${id}`, { title: '  Проверка\nпосле правки  ' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.id, id);
    assert.equal(ok.data.title, 'Проверка после правки');

    await until(
      async () =>
        events.some((e) => e.topic === 'runs' && e.type === 'run' && e.data?.id === id) &&
        events.some((e) => e.topic === `run:${id}` && e.type === 'run' && e.data?.id === id),
      5_000,
      'SSE-события runs и run:<id> после PATCH',
    );
    ac.abort();
    await pump;

    // GET /api/runs и GET /api/runs/:id возвращают обновлённое название.
    const list = await stand.api('GET', '/api/runs');
    assert.equal(list.data.runs.find((x: any) => x.id === id)?.title, 'Проверка после правки');
    const detail = await stand.api('GET', `/api/runs/${id}`);
    assert.equal(detail.data.title, 'Проверка после правки');
  } finally {
    await stand.close();
  }
});
