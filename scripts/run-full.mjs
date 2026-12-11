// 一条命令跑完整流程：Midscene 测试 → 入库 → 清理散落产物 → 设备还原
//
// 之所以用 Node 脚本而不是 package.json 里用 && 串命令：
//   1. 每步都要判断成败，测试失败时仍然要入库（失败数据更要分析）
//   2. Python 解释器在 Windows / Linux 下路径不同，需要自动探测
//
// 用法：
//   node scripts/run-full.mjs --project smoke
//   node scripts/run-full.mjs --project explore
//   node scripts/run-full.mjs --project smoke --skip-test     # 只跑入库+清理
//   node scripts/run-full.mjs --project smoke --no-clean      # 保留散落报告便于排查
//   node scripts/run-full.mjs --project smoke --files a.yaml,b.yaml   # 只跑指定文件（串行）
//   node scripts/run-full.mjs --project smoke --json          # 每次运行输出一行 JSON 事件，供服务端读日志
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const project = valueOf('--project', 'smoke');
const skipTest = has('--skip-test');
const noClean = has('--no-clean');
const attribute = has('--attribute');
const jsonMode = has('--json');
// 只跑某个游戏（渠道/游戏目录）。会给 midscene-test 加 --only games/<game>，
// 从而"只跑这个游戏"与"一个进程跑完复用会话"两者兼得。
const game = valueOf('--game', '').trim();
// 一条用例一个 YAML 之后，"跑哪几条"就等于"跑哪几个文件"。
// midscene-test 一次只接受一个路径，所以这里串行逐个调用。
const files = valueOf('--files', '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const isWindows = process.platform === 'win32';
const projectRoot = process.cwd();

// json 模式下 stdout 只能有 JSON 事件，人看的文字一律走 stderr
const log = (message = '') => {
  if (jsonMode) {
    console.error(message);
  } else {
    console.log(message);
  }
};

const emit = (event) => {
  if (jsonMode) process.stdout.write(`${JSON.stringify(event)}\n`);
};

// 必须用绝对路径：Windows 的 cmd 不认 .venv/Scripts/python.exe 这种正斜杠相对路径
function findPython() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const candidates = isWindows
    ? ['.venv/Scripts/python.exe', '.venv/Scripts/python']
    : ['.venv/bin/python', '.venv/bin/python3'];
  for (const candidate of candidates) {
    const absolute = resolve(projectRoot, candidate);
    if (existsSync(absolute)) return absolute;
  }
  return isWindows ? 'python' : 'python3';
}

// Node 在 Windows 上不允许直接 spawn .cmd（会报 EINVAL），
// 所以不走 pnpm，直接用 node 执行 midscene-test 的 bin 入口
const MIDSCENE_BIN = resolve(projectRoot, 'node_modules/@midscene/test/bin/midscene-test');
const CODELY_CLEANUP = resolve(projectRoot, 'scripts/cleanup-codely.mjs');
const RESET_DEVICE = resolve(projectRoot, 'scripts/reset-device.mjs');
// 传单个 YAML 时 CLI 会把配置搜索目录当成该文件所在目录，必须显式指定配置
const CONFIG_PATH = resolve(projectRoot, 'midscene.config.ts');

const python = findPython();

/** 列出已登记的游戏（用于 --game 缺失时报错提示）。 */
function listGames() {
  const root = resolve(projectRoot, 'games');
  if (!existsSync(root)) return [];
  const names = [];
  for (const channel of readdirSync(root, { withFileTypes: true })) {
    if (!channel.isDirectory()) continue;
    const channelDir = resolve(root, channel.name);
    for (const game of readdirSync(channelDir, { withFileTypes: true })) {
      if (!game.isDirectory()) continue;
      if (existsSync(resolve(channelDir, game.name, 'game.config.ts'))) {
        names.push(`${channel.name}/${game.name}`);
      }
    }
  }
  return names.sort();
}

/** 本次计划跑多少个用例文件：--files 用传入数量，--game 扫该游戏套件目录。 */
function countPlannedFiles() {
  if (skipTest) return 0;
  if (files.length > 0) return files.length;
  if (!game) return 0;
  const dir = resolve(projectRoot, 'games', game, project);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name)).length;
}

// Midscene 每执行一次命令就产生一个运行目录（runId 为该目录名）。
// 跑前记下已有目录、跑后对比新增，就能准确知道"这次产生了哪几条运行"，不用猜时间窗口。
//
// 但多设备并行时必须独占目录：两个进程都对着共用的 test-results 做快照/差集，
// 会互相把对方新建的目录算成自己的。所以每次运行写进自己的 pending 目录，
// 差集在自己目录里做，跑完再整体搬回 test-results（ingest 只认那里）。
const RESULT_DIR = resolve(projectRoot, '.midscene/test-results');
const PENDING_DIR = resolve(
  projectRoot,
  '.midscene',
  `test-results.pending-${process.pid}-${Date.now()}`,
);
// 进程被强杀（超时 taskkill）时 pending 目录会留下，超过这个年龄的视作孤儿
const PENDING_STALE_MS = 2 * 60 * 60 * 1000;

/** 清掉之前被强杀留下的 pending 目录：单次任务最长 30 分钟，2 小时前的肯定没人用了。 */
function sweepStalePending() {
  const base = resolve(projectRoot, '.midscene');
  if (!existsSync(base)) return;
  const now = Date.now();
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('test-results.pending-')) continue;
    const full = join(base, entry.name);
    try {
      if (now - statSync(full).mtimeMs < PENDING_STALE_MS) continue;
      rmSync(full, { recursive: true, force: true });
      log(`--- 清理超时的临时结果目录 ${entry.name}`);
    } catch {
      // 清理失败不影响主流程
    }
  }
}

function listRunDirs(dir = RESULT_DIR) {
  if (!existsSync(dir)) return new Set();
  return new Set(
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
  );
}

function readRunMeta(dirName, dir = RESULT_DIR) {
  try {
    const summary = JSON.parse(readFileSync(join(dir, dirName, 'summary.json'), 'utf8'));
    return {
      run_id: summary.runId || dirName,
      status: summary.status || null,
      passed: summary.summary?.passed ?? null,
      failed: summary.summary?.failed ?? null,
      not_run: summary.summary?.notRun ?? null,
      total: summary.summary?.total ?? null,
    };
  } catch {
    return { run_id: dirName, status: null, passed: null, failed: null, not_run: null, total: null };
  }
}

// 把"跑完之后新冒出来的运行目录"逐个作为 run 事件报告出去。
// 只看本次独占的 pending 目录，并行的另一个进程写不到这里。
function reportNewRuns(seen, file) {
  const current = listRunDirs(PENDING_DIR);
  // 归属按"产出这条 run 的文件"解析，而不是 summary.sourcePath：
  // 单文件模式下 sourcePath 只剩文件名，跨游戏同名时会歧义。
  const gameKey = file ? gameFromFile(file) : game || null;
  const added = [];
  for (const dirName of current) {
    if (seen.has(dirName)) continue;
    seen.add(dirName);
    const meta = { ...readRunMeta(dirName, PENDING_DIR), gameKey };
    emit({ type: 'run', file, ...meta });
    log(
      '--- 产生运行 ' +
        meta.run_id +
        (file ? ' （' + file + '）' : '') +
        ' status=' +
        (meta.status ?? 'unknown'),
    );
    added.push(meta);
  }
  return added;
}

// 发送飞书通知：独立子进程 + 超时 + 吞掉异常。
// 这一步的成败不参与退出码——通知发不出去，测试结果该是什么还是什么。
function notifyFeishu(runIds) {
  log('');
  log('=== 发送飞书通知 ===');
  const script = resolve(projectRoot, 'server/notify.py');
  try {
    const result = spawnSync(python, [script, '--runs', runIds.join(',')], {
      cwd: projectRoot,
      timeout: 20000,
      encoding: 'utf8',
    });
    if (result.error) {
      log('通知未发送（不影响运行结果）：' + result.error.message);
      return;
    }
    const out = (result.stdout || '').trim();
    if (out) log(out);
    if (result.status !== 0) {
      const err = (result.stderr || '').trim();
      log('通知未送达（不影响运行结果）' + (err ? '：' + err : ''));
    }
  } catch (error) {
    log('通知发送异常（不影响运行结果）：' + error.message);
  }
}

/** 把 pending 目录里的运行搬进 test-results，随后入库/清理才能看见它们。 */
function publishNewRuns() {
  if (!existsSync(PENDING_DIR)) return;
  const pending = listRunDirs(PENDING_DIR);
  if (pending.size > 0 && !existsSync(RESULT_DIR)) {
    mkdirSync(RESULT_DIR, { recursive: true });
  }
  let moved = 0;
  for (const dirName of pending) {
    const target = join(RESULT_DIR, dirName);
    if (existsSync(target)) {
      log(`--- 跳过已存在的运行目录 ${dirName}`);
      continue;
    }
    try {
      renameSync(join(PENDING_DIR, dirName), target);
      moved += 1;
    } catch (error) {
      log(`--- 归位运行目录失败 ${dirName}：${error.message}`);
    }
  }
  try {
    rmdirSync(PENDING_DIR);
  } catch {
    // 目录非空或已被移除都不影响后续步骤
  }
  if (moved > 0) log(`--- 已归位 ${moved} 个运行目录`);
}

/** 从 --files 路径解析游戏键 games/<渠道>/<游戏>/...；解析不出返回 null，绝不猜。 */
function gameFromFile(file) {
  const match = file.replace(/\\/g, '/').match(/(?:^|\/)games\/([^/]+)\/([^/]+)\//);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** 本次涉及的渠道：--game 直接取前缀，--files 从游戏键里取渠道。 */
function collectChannels() {
  const channels = new Set();
  if (game) channels.add(game.split('/')[0]);
  for (const file of files) {
    const key = gameFromFile(file);
    if (key) channels.add(key.split('/')[0]);
  }
  return [...channels];
}

// 交互模式：保持原有行为（输出直接继承终端，进度条/颜色都不受影响）
function runSync(label, command, commandArgs) {
  log('');
  log('=== ' + label + ' ===');
  log('$ ' + [command, ...commandArgs].join(' '));
  const result = spawnSync(command, commandArgs, { stdio: 'inherit' });
  if (result.error) {
    log('启动失败：' + result.error.message);
    return false;
  }
  return result.status === 0;
}

// json 模式：逐行转发子进程输出，服务端才能实时看到日志。
// spawnSync 会等进程结束才一次性拿到输出，所以这里必须用异步 spawn。
function runStreaming(label, command, commandArgs) {
  log('');
  log('=== ' + label + ' ===');
  log('$ ' + [command, ...commandArgs].join(' '));
  emit({ type: 'cmd', label, command, args: commandArgs });

  return new Promise((resolvePromise) => {
    const child = spawn(command, commandArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const forward = (name, stream) => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, '');
          buffer = buffer.slice(index + 1);
          emit({ type: 'log', stream: name, line });
          console.error(line);
          index = buffer.indexOf('\n');
        }
      });
      stream.on('end', () => {
        if (buffer.length > 0) {
          emit({ type: 'log', stream: name, line: buffer.replace(/\r$/, '') });
          console.error(buffer);
          buffer = '';
        }
      });
    };

    forward('stdout', child.stdout);
    forward('stderr', child.stderr);

    child.on('error', (error) => {
      emit({ type: 'error', message: error.message });
      resolvePromise(false);
    });
    child.on('close', (code, signal) => {
      resolvePromise(code === 0 ? true : false);
      if (signal) emit({ type: 'signal', signal });
    });
  });
}

async function step(label, command, commandArgs) {
  emit({ type: 'step', label, status: 'running' });
  const ok = jsonMode
    ? await runStreaming(label, command, commandArgs)
    : runSync(label, command, commandArgs);
  log(ok ? '--- ' + label + ' 完成' : '--- ' + label + ' 失败');
  emit({ type: 'step', label, status: ok ? 'ok' : 'fail' });
  return ok;
}

async function main() {
  sweepStalePending();
  // 本次独占的 pending 目录由下面的测试步骤创建，此刻必然还不存在，
  // 所以"已报告过的运行"从空集开始就是准确的。
  const seenRuns = new Set();
  // 本次真正产生的运行，最后用来发飞书通知
  const producedRuns = [];
  const onlyArgs = game ? ['--only', `games/${game}`] : [];
  let testOk = true;
  if (!skipTest) {
    // 多游戏之后"不带 --game 就跑整个套件"会把多个游戏串着跑，容易因状态污染产生假失败，
    // 所以这里直接拒绝，把可用游戏列出来。
    if (!game && files.length === 0) {
      const available = listGames();
      const message =
        '请用 --game <渠道>/<游戏> 指定要跑的游戏（多游戏混跑会产生假失败）' +
        (available.length ? `。可用游戏：${available.join(', ')}` : '。当前还没有任何游戏');
      log('错误：' + message);
      emit({ type: 'error', message });
      // 用法/配置错误：结果不可信，按环境问题处理
      emit({ type: 'result', test: false, ingest: false, clean: false, exitCode: 2 });
      process.exitCode = 2;
      return;
    }

    // 上一次若被强杀，会留下孤儿 codely 进程，先清掉再开跑
    await step('1/4 清理遗留 codely 进程', process.execPath, [CODELY_CLEANUP]);

    if (files.length > 0) {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        const label = `2/4 跑测试 ${index + 1}/${files.length}：${file}`;
        // 一个文件失败不影响后面的文件，最后统一看结果
        const ok = await step(label, process.execPath, [
          MIDSCENE_BIN,
          file,
          '--project',
          project,
          '--config',
          CONFIG_PATH,
          '--result-dir',
          PENDING_DIR,
        ]);
        testOk = testOk && ok;
        producedRuns.push(...reportNewRuns(seenRuns, file));
      }
    } else {
      testOk = await step(
        `2/4 跑测试（project=${project}${game ? `，game=${game}` : ''}）`,
        process.execPath,
        [MIDSCENE_BIN, '--project', project, ...onlyArgs, '--result-dir', PENDING_DIR],
      );
      producedRuns.push(...reportNewRuns(seenRuns, null));
    }
    // 测试产物先归位：入库、清理、看板都只认 .midscene/test-results
    publishNewRuns();
  } else {
    log('跳过测试（--skip-test）');
  }

  // 计划数在这里定下来：--game 模式要扫目录，--files 模式直接用传入数量
  const plannedFiles = countPlannedFiles();

  // 测试失败也继续入库：失败运行恰恰是最需要被记录和分析的。
  // 游戏归属按"本次产生的 run → 产出它的文件"逐条传：单文件模式下
  // summary.sourcePath 只剩文件名，跨游戏同名文件会歧义，而 run-full
  // 自己知道每条 run 是哪个文件跑出来的。解析不出的 run 不传映射，
  // 继续走 ingest 的 known_games / 路径分类兜底（绝不猜）。
  const ingestArgs = [resolve(projectRoot, 'server/ingest.py')];
  if (producedRuns.length > 0) {
    const keys = [...new Set(producedRuns.map((item) => item.gameKey).filter(Boolean))];
    const allMapped = producedRuns.every((item) => item.gameKey);
    if (keys.length > 0 || game) {
      ingestArgs.push(
        '--runs',
        producedRuns
          .map((item) => (item.gameKey ? `${item.run_id}=${item.gameKey}` : item.run_id))
          .join(','),
      );
      // 同属一个游戏时补 --game 简写，ingest 日志更直观
      if (allMapped && keys.length === 1) ingestArgs.push('--game', keys[0]);
      else if (game) ingestArgs.push('--game', game);
    }
  }
  const ingestOk = await step('3/4 入库', python, ingestArgs);

  // AI 判定默认不跑（会调模型、耗时且花额度），只有显式传 --attribute 才执行
  let attributeOk = true;
  if (attribute) {
    attributeOk = await step('3.5/4 AI 判定', python, [
      resolve(projectRoot, 'server/attribute.py'),
      '--replay',
      '--limit',
      '10',
    ]);
  } else {
    log('跳过 AI 判定（未传 --attribute）');
  }

  let cleanOk = true;
  if (!noClean) {
    cleanOk = await step('4/4 清理散落报告', python, [
      resolve(projectRoot, 'server/clean_runs.py'),
      '--purge-loose',
      '--yes',
    ]);
  } else {
    log('跳过清理（--no-clean），散落报告保留在 midscene_run/report/');
  }

  // 正常结束时本来就会关会话，这里兜底清理异常退出留下的孤儿
  if (!skipTest) {
    await step('收尾 清理 codely 残留', process.execPath, [CODELY_CLEANUP]);

    // 无人值守（Jenkins 定时）跑完不能把手机留在游戏页面：挂机会耗电发热，
    // 别人拿到手机也先看到游戏。失败只打印原因，不改变测试结论。
    const channels = collectChannels();
    if (channels.length > 0) {
      await step('收尾 设备还原', process.execPath, [
        RESET_DEVICE,
        ...channels.flatMap((channel) => ['--channel', channel]),
      ]);
    } else {
      log('--- 无法确定渠道，跳过设备还原');
    }
  }

  // 最后才发通知：此时结果已入库、清理已结束，消息里描述的是最终状态。
  // 通知失败不影响下面的退出码。
  if (producedRuns.length > 0) {
    notifyFeishu(producedRuns.map((item) => item.run_id));
  } else if (!skipTest) {
    log('');
    log('=== 发送飞书通知 ===');
    log('本次没有产生运行记录，跳过通知');
  }

  log('');
  log('=== 结果 ===');
  log('测试: ' + (skipTest ? '已跳过' : testOk ? '通过' : '失败'));
  log('入库: ' + (ingestOk ? '成功' : '失败'));
  log('清理: ' + (noClean ? '已跳过' : cleanOk ? '成功' : '失败'));

  const actualRuns = producedRuns.length;
  const missingRuns = plannedFiles > 0 && actualRuns < plannedFiles;
  const emptyRuns = producedRuns.filter((item) => (item.total ?? 0) === 0);
  const hasFailed = producedRuns.some((item) => (item.failed ?? 0) > 0);
  // 用例压根没执行（设备掉线、启动失败时常表现为 not-run）
  const hasNotRun = producedRuns.some((item) => (item.not_run ?? 0) > 0);
  // 测试步骤失败，却没有 failed 计数：多半是 preflight/配置错误，结果不可信
  const failedWithoutReason = testOk === false && !hasFailed && !hasNotRun;

  // 结果不可信：没跑起来 / 空用例 / 用例没执行 / 有文件漏跑 / 入库或清理失败
  const envBroken =
    (!skipTest && actualRuns === 0) ||
    emptyRuns.length > 0 ||
    hasNotRun ||
    missingRuns ||
    failedWithoutReason ||
    !ingestOk ||
    !cleanOk;

  // 有真实失败时优先报 1（结果可信，内有产品/用例问题）；
  // 否则只要结果不完整就报 2。
  const exitCode = hasFailed ? 1 : envBroken ? 2 : 0;
  const exitLabel = exitCode === 0 ? '全绿' : exitCode === 1 ? '用例失败' : '环境/配置异常';

  log(
    `用例数: 计划 ${plannedFiles || '-'} / 实际 ${actualRuns}${missingRuns ? ' ❌ 有文件没跑' : ''}`,
  );
  const notRunCount = producedRuns.reduce((sum, item) => sum + (item.not_run ?? 0), 0);
  if (notRunCount > 0) {
    log(`未执行: ${notRunCount} 条用例（设备或环境问题）`);
  }
  if (emptyRuns.length > 0) {
    log(`空运行: ${emptyRuns.map((item) => item.run_id).join(', ')}（total=0）`);
  }
  log(`退出码: ${exitCode}（${exitLabel}）`);

  emit({
    type: 'result',
    test: skipTest ? 'skipped' : testOk,
    ingest: ingestOk,
    clean: noClean ? 'skipped' : cleanOk,
    plannedFiles,
    actualRuns,
    missingRuns,
    emptyRuns: emptyRuns.map((item) => item.run_id),
    exitCode,
  });

  // 让 CI / 人一眼看出这轮到底成功没有
  process.exitCode = exitCode;
}

await main();