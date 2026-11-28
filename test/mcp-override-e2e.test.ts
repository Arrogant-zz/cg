// E2E-, API- и CLI-тесты подмены файла MCP для прогона, очереди «1 прогон в моменте», конфликта с ручной сессией,
// контроля свежести tools/list, дозапуска и сравнения прогонов (решения владельца от 28.11.2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';
import { CONFIG, startStand, until } from './helpers.js';
import { startFakeAgent } from '../dev/fake-agent/server.js';
import { startFakeGigaChat } from '../dev/fake-gigachat/server.js';

const execFileAsync = promisify(execFile);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

function baseToolsJson(): any {
  return JSON.parse(fs.readFileSync(path.join(CONFIG, 'contracts/tools.json'), 'utf8'));
}

function makeCleanTools(mutator: (tools: any[]) => any[] | void): string {
  const raw = baseToolsJson();
  const list = raw.tools.map((t: any) => {
    const copy = { ...t };
    delete copy.requiresConfirmation;
    delete copy.kind;
    delete copy.enabled;
    delete copy.terminal;
    return copy;
  });
  const res = mutator(list) ?? list;
  return JSON.stringify({ tools: res }, null, 2);
}

async function mcpToolsList(baseUrl: string): Promise<any[]> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(res.status, 200);
  const json: any = await res.json();
  return json.result.tools;
}

test('API preview/run с подменённым MCP-файлом: валидация, переключение tools/list, снимок, возврат к базовому и сравнение A/B и B/C', async () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'clawgym-mcp-ov-cfg-'));
  fs.cpSync(CONFIG, config, { recursive: true });
  const origContractText = fs.readFileSync(path.join(config, 'contracts/tools.json'), 'utf8');
  const s = await startStand({ CLAWGYM_CONFIG: config });
  try {
    // 1. Неверная форма overrides.mcpTools -> 400.
    const badForm = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: 'tools.json' } });
    assert.equal(badForm.status, 400);
    const badEmpty = await s.api('POST', '/api/run-configs/demo-check/preview', { overrides: { mcpTools: { name: 'a.json', text: '   ' } } });
    assert.equal(badEmpty.status, 400);

    // 2. Несовместимый файл (смена типа аргумента) -> preview ok:false, POST /api/runs -> 422.
    const broken = makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').inputSchema.properties.fromDate.type = 'number';
    });
    const prevBad = await s.api('POST', '/api/run-configs/demo-check/preview', { overrides: { mcpTools: { name: 'broken.json', text: broken } } });
    assert.equal(prevBad.status, 200);
    assert.equal(prevBad.data.ok, false);
    assert.ok(prevBad.data.issues.some((i: any) => i.severity === 'error' && i.reason.includes('изменился тип')));
    const runBad = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'broken.json', text: broken } } });
    assert.equal(runBad.status, 422);
    assert.equal((await s.api('GET', '/api/runs')).data.runs.length, 0, 'невалидный прогон не создан');

    // 3. Валидный чистый MCP-файл v2: изменено описание get_card_history и убран card_info.
    const v2Text = makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').description = 'ОПИСАНИЕ-V2: история операций по карте';
      return list.filter((t) => t.name !== 'card_info');
    });
    const prevOk = await s.api('POST', '/api/run-configs/demo-check/preview', { overrides: { mcpTools: { name: 'tools-v2.json', text: v2Text } } });
    assert.equal(prevOk.status, 200);
    assert.equal(prevOk.data.ok, true, JSON.stringify(prevOk.data.issues));
    assert.equal(prevOk.data.mcpOverride.name, 'tools-v2.json');
    assert.ok(prevOk.data.mcpOverride.summary.some((l: string) => l.includes('get_card_history')));
    assert.ok(prevOk.data.mcpOverride.summary.some((l: string) => l.includes('card_info')));
    // Полный текст файла не отражается обратно в overrides.
    assert.equal(prevOk.data.overrides.mcpTools.text, undefined);

    // 4. Прогон A — на базовом контракте.
    const rA = await s.api('POST', '/api/runs', { config: 'demo-check' });
    assert.equal(rA.status, 200);
    const runA = await s.waitRun(rA.data.id);
    assert.equal(runA.status, 'completed');

    // 5. Прогон B — с подменённым tools-v2.json.
    const rB = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'tools-v2.json', text: v2Text } } });
    assert.equal(rB.status, 200);
    assert.equal(rB.data.mcpFile, 'tools-v2.json');
    const runB = await s.waitRun(rB.data.id);
    assert.equal(runB.status, 'completed');
    assert.equal(runB.settings.contract.override.name, 'tools-v2.json');
    assert.equal(runB.overrides.mcpTools.text, undefined, 'полный текст не раздувает run.json');
    assert.ok(!runB.warnings.some((w: any) => /не запросив обновлённый tools\/list/.test(w.reason)), 'fake-agent запрашивал свежий tools/list');

    // В трафике MCP во время прогона B ответ tools/list содержал новое описание и не содержал card_info.
    const traffic = (await s.api('GET', '/api/mcp/traffic?unbound=1')).data as any[];
    const v2ListReply = traffic.find((x) => x.label === 'tools/list' && String(x.response?.body ?? '').includes('ОПИСАНИЕ-V2'));
    assert.ok(v2ListReply, 'агент получил обновлённый tools/list в прогоне B');
    assert.ok(!String(v2ListReply.response.body).includes('"name":"card_info"'), 'выключенный card_info скрыт в tools/list');

    // После завершения прогона B tools/list снова отдаёт базовый контракт, а config/contracts/tools.json на диске не тронут.
    const afterTools = await mcpToolsList(s.base);
    assert.ok(!afterTools.find((t) => t.name === 'get_card_history').description.includes('ОПИСАНИЕ-V2'));
    assert.ok(afterTools.some((t) => t.name === 'card_info'));
    assert.equal(fs.readFileSync(path.join(config, 'contracts/tools.json'), 'utf8'), origContractText);

    // Снимок прогона B доступен через /file.
    const snapFile = await s.api('GET', `/api/runs/${runB.id}/file?path=${encodeURIComponent('snapshot/contracts/tools.json')}`);
    assert.equal(snapFile.status, 200);
    assert.ok(snapFile.data.content.includes('ОПИСАНИЕ-V2'));

    // 6. Прогон C — с другим файлом tools-v3.json (изменено описание create_expertise).
    const v3Text = makeCleanTools((list) => {
      list.find((t) => t.name === 'create_expertise').description = 'ОПИСАНИЕ-V3: создание экспертизы';
    });
    const rC = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'tools-v3.json', text: v3Text } } });
    const runC = await s.waitRun(rC.data.id);
    assert.equal(runC.status, 'completed');

    // 7. Сравнение A vs B: сопоставимо, фокус на контракте, видны имя файла и сводка.
    const cmpAB = (await s.api('GET', `/api/compare?a=${runA.id}&b=${runB.id}`)).data;
    assert.equal(cmpAB.comparable, true);
    assert.equal(cmpAB.conclusion, 'Отличается только: контракт инструментов');
    const cAB = cmpAB.rows.find((r: any) => r.key === 'contract');
    assert.equal(cAB.focus, true);
    assert.match(cAB.b, /^tools-v2\.json @/);
    assert.ok(cAB.details.some((d: string) => d.includes('get_card_history')));
    assert.ok(cAB.details.some((d: string) => d.includes('card_info')));

    // 8. Сравнение B vs C: прямой diff между двумя разными подменёнными файлами из снимков!
    const cmpBC = (await s.api('GET', `/api/compare?a=${runB.id}&b=${runC.id}`)).data;
    assert.equal(cmpBC.comparable, true);
    const cBC = cmpBC.rows.find((r: any) => r.key === 'contract');
    assert.equal(cBC.focus, true);
    assert.ok(cBC.details.some((d: string) => d.includes('get_card_history') && d.includes('create_expertise')));
    assert.ok(cBC.details.some((d: string) => d.includes('Включены') && d.includes('card_info')));
  } finally {
    await s.close();
    fs.rmSync(config, { recursive: true, force: true });
  }
});

test('глобальная очередь (1 прогон в моменте) и конфликт подменённого MCP-файла с ручной сессией', async () => {
  const s = await startStand({ FAKE_AGENT_SLOW_ON: 'Тематика', FAKE_AGENT_SLOW_MS: '500', MAX_PARALLEL_SESSIONS: '3' });
  try {
    const v2Text = makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').description = 'ОПИСАНИЕ-ОЧЕРЕДЬ';
    });

    // 1. Два прогона подряд при MAX_PARALLEL_SESSIONS=3: второй обязан стоять в очереди, пока первый идёт.
    const r1 = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'q-v2.json', text: v2Text } } });
    const r2 = await s.api('POST', '/api/runs', { config: 'demo-check' });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    await until(async () => (await s.api('GET', `/api/runs/${r1.data.id}`)).data.status === 'running', 10_000, 'прогон #1 идёт');
    const r2While1 = (await s.api('GET', `/api/runs/${r2.data.id}`)).data;
    assert.equal(r2While1.status, 'queued', 'второй прогон стоит в очереди, пока идёт первый');

    // Пока идёт прогон #1 с подменённым MCP, открыть ручную сессию нельзя (409).
    const mBlocked = await s.api('POST', '/api/manual', { case: 'spasibo-bonus-missing', agent: 'fake-agent' });
    assert.equal(mBlocked.status, 409);
    assert.match(mBlocked.data.error, new RegExp(`#${r1.data.id}`));

    // Оба прогона доходят до конца по очереди.
    const done1 = await s.waitRun(r1.data.id);
    const done2 = await s.waitRun(r2.data.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done2.status, 'completed');
    assert.ok(Date.parse(done2.startedAt) >= Date.parse(done1.finishedAt) - 50, 'второй прогон начался после завершения первого');

    // 2. Открыта ручная сессия -> прогон с подменённым MCP ждёт её закрытия, затем стартует.
    const mOpen = await s.api('POST', '/api/manual', { case: 'spasibo-bonus-missing', agent: 'fake-agent' });
    assert.equal(mOpen.status, 200);
    const r3 = await s.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'after-manual.json', text: v2Text } } });
    assert.equal(r3.status, 200);
    await new Promise((r) => setTimeout(r, 350));
    assert.equal((await s.api('GET', `/api/runs/${r3.data.id}`)).data.status, 'queued', 'прогон с подменённым MCP ждёт закрытия ручной сессии');

    await until(async () => !(await s.api('GET', `/api/manual/${mOpen.data.id}`)).data.busy, 15_000, 'ручная сессия свободна');
    assert.equal((await s.api('POST', `/api/manual/${mOpen.data.id}/finish`, {})).status, 200);
    const done3 = await s.waitRun(r3.data.id);
    assert.equal(done3.status, 'completed');
  } finally {
    await s.close();
  }
});

test('контроль кэша tools/list: предупреждение при tools/call без свежего tools/list, и дозапуск rerun сохраняет подменённый контракт', async () => {
  // 1. Агент, который не запрашивает tools/list (имитация глобального кэша).
  const sStale = await startStand({ FAKE_AGENT_SKIP_TOOLS_LIST: '1' });
  try {
    const v2Text = makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').description = 'ОПИСАНИЕ-STALE';
    });
    const created = await sStale.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'stale-test.json', text: v2Text } } });
    const run = await sStale.waitRun(created.data.id);
    assert.equal(run.status, 'completed');
    const warns = run.warnings.filter((w: any) => /не запросив обновлённый tools\/list/.test(w.reason));
    assert.equal(warns.length, 1, 'предупреждение записано ровно один раз');
    const standLog = (await sStale.api('GET', '/api/stand-log')).data as any[];
    assert.ok(standLog.some((e) => e.kind === 'mcp.stale_tools' && e.message.includes(`#${run.id}`)));
  } finally {
    await sStale.close();
  }

  // 2. Остановленный проверяющий прогон с подменённым MCP -> дозапуск rerun работает на контракте снимка и отдаёт его в tools/list.
  const sRerun = await startStand({ FAKE_AGENT_SLOW_ON: 'Тематика', FAKE_AGENT_SLOW_MS: '600' });
  try {
    const v2Text = makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').description = 'ОПИСАНИЕ-RERUN';
    });
    const created = await sRerun.api('POST', '/api/runs', { config: 'demo-check', overrides: { mcpTools: { name: 'rerun-v2.json', text: v2Text } } });
    const id = created.data.id;
    await until(async () => (await sRerun.api('GET', `/api/runs/${id}`)).data.lines[0].items[0].status === 'running', 10_000, 'первый кейс');
    await sRerun.api('POST', `/api/runs/${id}/stop`);
    const stopped = await sRerun.waitRun(id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.dorun.rerun.available, true, JSON.stringify(stopped.dorun));

    const rr = await sRerun.api('POST', `/api/runs/${id}/rerun`, {});
    assert.equal(rr.status, 200);
    // Во время дозапуска tools/list снова отдаёт подменённый контракт из снимка.
    await until(async () => (await sRerun.api('GET', `/api/runs/${id}`)).data.status === 'running', 10_000, 'дозапуск идёт');
    const duringTools = await mcpToolsList(sRerun.base);
    assert.equal(duringTools.find((t) => t.name === 'get_card_history').description, 'ОПИСАНИЕ-RERUN');
    const done = await sRerun.waitRun(id);
    assert.equal(done.status, 'completed');
  } finally {
    await sRerun.close();
  }
});

test('CLI: clawgym preview --tools и clawgym run --tools', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawgym-cli-ov-'));
  const varDir = path.join(tmp, 'var');
  const validPath = path.join(tmp, 'cli-tools-v2.json');
  const invalidPath = path.join(tmp, 'cli-tools-bad.json');
  fs.writeFileSync(
    validPath,
    makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').description = 'ОПИСАНИЕ-CLI';
    }),
  );
  fs.writeFileSync(
    invalidPath,
    makeCleanTools((list) => {
      list.find((t) => t.name === 'get_card_history').inputSchema.properties.id.type = 'boolean';
    }),
  );
  const cli = path.resolve('dist/src/cli.js');
  const env = {
    ...process.env,
    CLAWGYM_CONFIG: CONFIG,
    CLAWGYM_VAR: varDir,
    FAKE_AGENT_URL: 'http://127.0.0.1:19999',
    FAKE_GIGACHAT_URL: 'http://127.0.0.1:19998',
  };
  try {
    // 1. preview с валидным --tools -> код 0, печатает имя и сводку.
    const ok = await execFileAsync(process.execPath, [cli, 'preview', 'demo-check', '--tools', validPath], { env });
    assert.match(ok.stdout, /Файл MCP: cli-tools-v2\.json/);
    assert.match(ok.stdout, /get_card_history/);
    assert.match(ok.stdout, /Прогон можно запустить/);

    // 2. preview с несовместимым --tools -> код 1, печатает ошибку.
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, 'preview', 'demo-check', '--tools', invalidPath], { env }),
      (e: any) => e.code === 1 && /изменился тип/.test(e.stdout),
    );

    // 3. preview с несуществующим файлом --tools -> код 1.
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, 'preview', 'demo-check', '--tools', path.join(tmp, 'missing.json')], { env }),
      (e: any) => e.code === 1 && /Не удалось прочитать файл --tools/.test(e.stderr),
    );

    // 4. clawgym run --tools на офлайн fake-agent + fake-gigachat.
    const port = await freePort();
    const runVar = path.join(tmp, 'cli-run-var');
    const llm = await startFakeGigaChat({ port: 0 });
    const agent = await startFakeAgent({
      port: 0,
      mcpUrl: `http://127.0.0.1:${port}/mcp`,
      workspaces: path.join(tmp, 'cli-ws'),
      buildSkills: path.resolve('dev/fake-agent/build'),
    });
    try {
      const runRes = await execFileAsync(process.execPath, [cli, 'run', 'demo-check', '--tools', validPath], {
        env: {
          ...process.env,
          PORT: String(port),
          HOST: '127.0.0.1',
          CLAWGYM_CONFIG: CONFIG,
          CLAWGYM_VAR: runVar,
          FAKE_AGENT_URL: agent.url,
          FAKE_GIGACHAT_URL: llm.url,
          LOG_LEVEL: 'warn',
        },
        timeout: 60_000,
      });
      assert.match(runRes.stdout, /файл MCP: cli-tools-v2\.json/);
      assert.match(runRes.stdout, /Прогон #1: completed/);
      const savedSnap = fs.readFileSync(path.join(runVar, 'results/run-0001/snapshot/contracts/tools.json'), 'utf8');
      assert.ok(savedSnap.includes('ОПИСАНИЕ-CLI'), 'CLI run сохранил подменённый контракт в snapshot');
    } finally {
      await new Promise<void>((r) => agent.server.close(() => r()));
      await llm.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
