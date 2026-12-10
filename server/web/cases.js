// 用例管理页：左侧渠道/游戏树 + 右侧套件列表 + 运行 / 实时进度 / 停止 / 编辑 / 新增 / 删除
// 零框架、原生 fetch，与 index.html、analytics.html 保持一致

const SUITE_LABELS = { smoke: '冒烟用例', explore: '探索用例' };
const SUITE_NOTES = {
  smoke: '每次版本必跑',
  explore: '新游戏首测时手动跑 · 一套跑完约 30-40 分钟',
};

const state = {
  items: [],
  tree: [],
  collapsedChannels: {},
  selected: new Set(),
  selectedSuite: null,
  selectedGame: null,
  collapsed: {},
  activeGame: null, // null = 全部用例视图（只读，不能运行）
  flake: new Map(), // 「游戏|文件名」→ 稳定性统计（来自 /api/cases/flake）
  flakeWindow: 10,
  devices: [], // 当前连接的设备（只读展示）
  runs: new Map(), // runId -> 运行卡片状态（并行时会有多个）
};

const el = (id) => document.getElementById(id);

async function api(path, options) {
  const response = await fetch(path, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { detail: text };
  }
  if (!response.ok) {
    const error = new Error((data && data.detail) || response.statusText);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

// ------------------------------------------------------------------ 数据

async function load() {
  // 用例列表用于渲染具体文件；游戏树用于渲染左侧渠道/游戏（含还没有任何用例的空游戏）；
  // flake 统计用于行内稳定性列与顶部提示条；设备列表只做状态展示
  const [cases, tree, flake, devices, tasks] = await Promise.all([
    api('/api/cases'),
    api('/api/game-tree'),
    api(`/api/cases/flake?last=${state.flakeWindow}`).catch(() => ({ items: [] })),
    api('/api/devices').catch(() => ({ devices: [] })),
    api('/api/tasks').catch(() => ({ tasks: [] })),
  ]);
  state.items = cases.items || [];
  state.tree = tree.channels || [];
  state.devices = devices.devices || [];
  state.flake = new Map();
  for (const entry of flake.items || []) {
    const key = flakeKey(entry.game_key, entry.source_path);
    const existing = state.flake.get(key);
    // 一个文件拆成多条 case 时保留 flake 最高的那条，别让稳定的 case 盖住抖动的
    if (!existing || entry.flake_rate > existing.flake_rate) state.flake.set(key, entry);
  }
  const alive = new Set(state.items.map((item) => item.path));
  for (const path of [...state.selected]) {
    if (!alive.has(path)) state.selected.delete(path);
  }
  const games = allGames();
  const keys = new Set(games.map((item) => item.game_key));
  if (state.activeGame && !keys.has(state.activeGame)) state.activeGame = null;
  // 支持 ?game=douyin/xxx 直接定位；没有指定就默认选中第一个游戏（不留"全部"这种中间态）
  const requested = new URLSearchParams(location.search).get('game');
  if (!state.activeGame && requested && keys.has(requested)) state.activeGame = requested;
  if (!state.activeGame && games.length) state.activeGame = games[0].game_key;
  render();

  // 刷新页面后恢复正在跑/排队的卡片：这些任务只存在服务端内存里
  for (const job of tasks.tasks || []) restoreRun(job);
}

/** 从任务信息反推一个可读标题（刷新恢复时前端拿不到提交时传的标题）。 */
function runTitleFromJob(job) {
  const game = (job.game_key || '').split('/').pop() || '任务';
  const file = (job.files || [])[0];
  return file ? `${game} · ${file.split('/').pop()}` : `${game} · 整个套件`;
}

function restoreRun(job) {
  if (state.runs.has(job.run_id)) return;
  const run = createRunCard(job, runTitleFromJob(job));
  if (job.status === 'queued') pollQueued(run);
  else watch(run);
}

/** flake 统计按「游戏 + 文件名」索引：后端把单文件运行的历史路径归一成了裸文件名。 */
function flakeKey(gameKey, path) {
  const name = (path || '').split(/[\\/]/).pop() || '';
  return `${gameKey || ''}|${name}`;
}

/** 拍平游戏树，并把该游戏的用例文件挂上去（空游戏 items 为空数组）。 */
function allGames() {
  const games = [];
  for (const channel of state.tree) {
    for (const game of channel.games) {
      games.push({
        ...game,
        channel_label: channel.label,
        items: state.items.filter((item) => item.game_key === game.game_key),
      });
    }
  }
  return games.sort((a, b) => a.game_key.localeCompare(b.game_key));
}

function gamesFromItems() {
  return allGames();
}

function currentScope() {
  const games = allGames();
  if (!state.activeGame) return games.slice(0, 1);
  return games.filter((game) => game.game_key === state.activeGame);
}

// ------------------------------------------------------------------ 渲染

function render() {
  const games = allGames();
  renderSidebar(games);

  const host = el('suites');
  host.innerHTML = '';

  if (!games.length) {
    host.innerHTML =
      '<div class="suite-block" style="padding:18px"><span class="hint">还没有任何游戏。在左侧渠道名旁点「+ 新建游戏」开始。</span></div>';
    return;
  }

  const notice = flakeNotice(games);
  if (notice) host.appendChild(notice);

  const devices = deviceBar();
  if (devices) host.appendChild(devices);

  for (const game of currentScope()) {
    for (const suite of ['smoke', 'explore']) {
      const items = game.items.filter((item) => item.suite === suite);
      host.appendChild(suiteBlock(game, suite, items));
    }
  }
}

/**
 * 设备状态条：只读展示，不做设备选择。
 * 任务由调度器分配，用户不需要知道设备拓扑；这里只是让"现在有几台、在忙什么"可见。
 */
function deviceBar() {
  const devices = state.devices || [];
  if (!devices.length) return null;

  const bar = document.createElement('div');
  bar.className = 'device-bar';
  const label = document.createElement('span');
  label.className = 'device-label';
  const idle = devices.filter((device) => device.status === 'idle').length;
  label.textContent = `设备 ${devices.length} 台（空闲 ${idle}）`;
  bar.appendChild(label);

  for (const device of devices) {
    const chip = document.createElement('span');
    chip.className = `device-chip ${device.status}`;
    const dot = document.createElement('i');
    dot.className = 'dot';
    chip.appendChild(dot);

    const text = document.createElement('span');
    const gameName = device.game_key ? device.game_key.split('/').pop() : '';
    text.textContent =
      device.status === 'busy' && gameName
        ? `${device.alias} · ${gameName}`
        : device.status === 'offline'
          ? `${device.alias} · 离线`
          : device.alias;
    chip.appendChild(text);

    chip.title = [device.serial, device.account ? `测试号 ${device.account}` : null]
      .filter(Boolean)
      .join(' · ');
    bar.appendChild(chip);
  }
  return bar;
}

/**
 * 页顶「最不稳」提示条：按 flake 率取前 5 条，再把 flake 为 0 的剔掉。
 * 剔除后不足 5 条就显示几条（不补位）；一条不剩时整块不渲染。
 */
function flakeNotice(games) {
  const entries = [...state.flake.values()]
    .sort((a, b) => b.flake_rate - a.flake_rate || b.runs - a.runs)
    .slice(0, 5)
    .filter((entry) => entry.flake_rate > 0);
  if (!entries.length) return null;

  const gameNames = new Map(games.map((game) => [game.game_key, game.game_name || game.game_key]));

  const box = document.createElement('div');
  box.className = 'flake-notice';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = `最近 ${state.flakeWindow} 次最不稳`;
  box.appendChild(label);

  const chips = document.createElement('span');
  chips.className = 'chips';
  for (const entry of entries) {
    const key = flakeKey(entry.game_key, entry.source_path);
    const gameName = gameNames.get(entry.game_key) || entry.game_key || '未知游戏';
    const fileName = (entry.source_path || '').replace(/\.ya?ml$/i, '');
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    const rate = Math.round(entry.flake_rate * 100);
    chip.dataset.path = key;
    chip.title = `${gameName} / ${entry.source_path}\n通过率 ${Math.round(
      entry.pass_rate * 100,
    )}%（${entry.passed}/${entry.runs}）· flake ${rate}%（${entry.flip_count}/${
      Math.max(entry.runs - 1, 1)
    }）`;
    chip.innerHTML = `<span class="game-tag"></span><span class="file"></span><b>flake ${rate}%</b>`;
    const tag = chip.querySelector('.game-tag');
    tag.textContent = gameName;
    tag.title = gameName;
    chip.querySelector('.file').textContent = fileName;
    chip.addEventListener('click', () => revealCase(key));
    chips.appendChild(chip);
  }
  box.appendChild(chips);
  return box;
}

/** 跳到某条用例：先切到它所属游戏，再滚动定位并高亮。不碰勾选状态。 */
function revealCase(flakeId) {
  const target = state.items.find((item) => flakeKey(item.game_key, item.path) === flakeId);
  if (!target) {
    // 静默失败最坑：用户以为点了没反应，其实是数据对不上
    showNoticeHint('找不到该用例，可能刚被删除');
    return;
  }
  const suiteKey = `${target.game_key}/${target.suite}`;
  // explore 默认折叠；不展开就扫不到行，所以折叠状态变化也要重渲染
  const collapsed = state.collapsed[suiteKey] ?? (target.suite === 'explore');
  if (collapsed) state.collapsed[suiteKey] = false;
  const gameChanged = state.activeGame !== target.game_key;
  if (gameChanged) state.activeGame = target.game_key;
  if (gameChanged || collapsed) render();
  const row = [...document.querySelectorAll('#suites .case-row')].find(
    (node) => node.dataset.path === target.path,
  );
  if (!row) {
    showNoticeHint('找不到该用例，可能刚被删除');
    return;
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  // 行本来就在视口里时滚动没有任何变化，靠高亮告诉用户"就是这一条"。
  // 先移除再加，连续点同一个 chip 也能重放动画。
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
  clearTimeout(row._flashTimer);
  row._flashTimer = setTimeout(() => row.classList.remove('flash'), 2000);
}

/** 提示条上的临时说明（比如定位失败），几秒后自己消失。 */
function showNoticeHint(text) {
  const box = document.querySelector('.flake-notice');
  if (!box) return;
  let hint = box.querySelector('.notice-error');
  if (!hint) {
    hint = document.createElement('span');
    hint.className = 'notice-error';
    box.appendChild(hint);
  }
  hint.textContent = text;
  clearTimeout(hint._timer);
  hint._timer = setTimeout(() => hint.remove(), 3000);
}

function renderSidebar(games) {
  const host = el('sidebar');
  host.innerHTML = '';

  // 渠道分组：标题可折叠（默认展开），右侧带"+ 新建游戏"
  for (const channel of state.tree) {
    const collapsed = state.collapsedChannels[channel.channel] === true;
    const header = document.createElement('div');
    header.className = 'side-channel';
    header.innerHTML = `
      <span class="caret${collapsed ? ' collapsed' : ''}"></span>
      <span class="channel-name">${channel.label}</span>
      <span class="count">${channel.games.length}</span>
      <button class="side-add" data-new-game="${channel.channel}" title="在 ${channel.label} 下新建游戏">+</button>
    `;
    header.addEventListener('click', (event) => {
      if (event.target.closest('[data-new-game]')) return;
      state.collapsedChannels[channel.channel] = !collapsed;
      render();
    });
    host.appendChild(header);

    if (collapsed) continue;
    for (const game of channel.games) {
      const node = document.createElement('div');
      node.className = 'side-item' + (state.activeGame === game.game_key ? ' active' : '');
      node.dataset.game = game.game_key;
      node.title = game.game_key;
      const count = game.smoke + game.explore;
      // 数量与操作图标放在同一个右侧槽位里，保证图标永远贴着行尾、hover 时不会跳位
      node.innerHTML = `
        <span class="game-name">${game.game_name}</span>
        <span class="right-slot">
          <span class="count">${count}</span>
          <span class="game-actions">
            <button class="side-icon" data-edit-config="${game.config_path}" title="编辑游戏配置 game.config.ts">⚙</button>
            <button class="side-icon danger" data-delete-game="${game.game_key}" title="删除这个游戏">✕</button>
          </span>
        </span>
      `;
      host.appendChild(node);
    }
  }
}

function suiteBlock(game, suite, items) {
  const block = document.createElement('div');
  block.className = 'suite-block';
  const key = `${game.game_key}/${suite}`;
  const collapsed = suite === 'explore' ? (state.collapsed[key] ?? true) : false;
  const selectedInSuite = items.filter((item) => state.selected.has(item.path)).length;
  const allSelected = selectedInSuite === items.length && items.length > 0;
  const canRun = Boolean(state.activeGame);

  const title = state.activeGame
    ? `${SUITE_LABELS[suite]} (${items.length})`
    : `${game.channel_label} · ${game.game_name} · ${SUITE_LABELS[suite]} (${items.length})`;

  const head = document.createElement('div');
  head.className = 'suite-head';
  head.innerHTML = `
    ${suite === 'explore' ? `<button class="btn-mini" data-toggle="${key}">${collapsed ? '▸' : '▾'}</button>` : ''}
    <h3>${title}</h3>
    <span class="hint">${SUITE_NOTES[suite] || ''}</span>
    <span class="spacer"></span>
    <button class="btn-mini" data-new="${suite}" data-game="${game.game_key}">+ 新增</button>
    <button class="btn ghost" data-run-suite="${suite}" data-game="${game.game_key}" ${canRun ? '' : 'disabled title="请先在左侧选择游戏"'}>运行整个${SUITE_LABELS[suite]}</button>
  `;
  block.appendChild(head);

  if (!collapsed) {
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'case-row';
      empty.innerHTML =
        '<span class="hint" style="padding-left:4px">这个套件还没有用例，点右上角「+ 新增」创建第一条。</span>';
      block.appendChild(empty);
    }
    for (const item of items) block.appendChild(caseRow(item, game));
    const bar = document.createElement('div');
    bar.className = 'toolbar';
    bar.innerHTML = `
      <button class="btn-mini" data-select-all="${suite}" data-game="${game.game_key}" ${
        canRun && items.length ? '' : 'disabled'
      }>全选</button>
      <span class="hint">${
        allSelected
          ? '已全部选中，运行时会自动改用整包模式（复用会话，更快）'
          : `已选 ${selectedInSuite} / ${items.length}`
      }</span>
      <span class="spacer"></span>
      <button class="btn" data-run-selected="${suite}" data-game="${game.game_key}" ${
        selectedInSuite === 0 || !canRun ? 'disabled' : ''
      }>运行选中 (${selectedInSuite})</button>
    `;
    block.appendChild(bar);
  }
  return block;
}

function caseRow(item, game) {
  const row = document.createElement('div');
  row.className = 'case-row' + (item.parse_error ? ' broken' : '');
  row.dataset.path = item.path; // 供「最不稳」提示条滚动定位

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = state.selected.has(item.path);
  // 一次只能在一个「游戏 + 套件」里勾选：跨游戏跑会因状态污染产生假失败
  const blocked =
    (state.selectedGame && state.selectedGame !== item.game_key) ||
    (state.selectedSuite && state.selectedSuite !== item.suite) ||
    !state.activeGame;
  checkbox.disabled = Boolean(blocked);
  if (!state.activeGame) checkbox.title = '请先在左侧选择一个游戏';
  else if (blocked) checkbox.title = '一次只能在一个游戏的一个套件里勾选';
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) {
      state.selectedGame = item.game_key;
      state.selectedSuite = item.suite;
      state.selected.add(item.path);
    } else {
      state.selected.delete(item.path);
      if (!state.selected.size) {
        state.selectedGame = null;
        state.selectedSuite = null;
      }
    }
    render();
  });

  const file = document.createElement('div');
  file.className = 'file';
  file.textContent = item.path.split('/').pop();

  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = item.parse_error
    ? item.parse_error
    : `${item.case_name || '(未命名)'}${item.case_count > 1 ? ` 等 ${item.case_count} 条` : ''}`;

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.gap = '6px';
  actions.innerHTML = `
    ${item.parse_error ? '<span class="tag-error">解析失败</span>' : ''}
    ${item.seq != null ? `<span class="tag-seq">${String(item.seq).padStart(2, '0')}</span>` : ''}
  `;
  const edit = document.createElement('button');
  edit.className = 'btn-mini';
  edit.textContent = '编辑';
  edit.addEventListener('click', () => openEditor(item.path));
  const remove = document.createElement('button');
  remove.className = 'btn-mini danger';
  remove.textContent = '删除';
  remove.addEventListener('click', () => confirmDelete(item));
  actions.appendChild(edit);
  actions.appendChild(remove);

  row.appendChild(checkbox);
  row.appendChild(file);
  row.appendChild(name);
  row.appendChild(flakeCell(item));
  row.appendChild(actions);
  return row;
}

/**
 * 稳定性列：通过率带迷你进度条，flake 率带括号里的原始次数（翻转/相邻对）。
 * 样本少于 2 次时两个指标都不可信，显示「样本不足」而不是 0%。
 */
function flakeCell(item) {
  const cell = document.createElement('div');
  cell.className = 'flake-cell';
  const stats = state.flake.get(flakeKey(item.game_key, item.path));
  // 数据所属代与当前文件指纹不一致 = 用例改过但还没重跑，这时的数字是旧版本的
  const stale = Boolean(
    stats && stats.generation_hash && stats.case_hash && stats.generation_hash !== stats.case_hash,
  );

  if (!stats || stats.runs < 2) {
    cell.innerHTML = `
      <span class="rate none">样本不足</span>
      <span class="note${stale ? ' stale' : ''}">${
        stale ? '用例已修改，待重跑' : stats ? `仅 ${stats.runs} 次运行` : '还没运行过'
      }</span>
    `;
    return cell;
  }

  const passRate = Math.round(stats.pass_rate * 100);
  const flakeRate = Math.round(stats.flake_rate * 100);
  const pairs = Math.max(stats.runs - 1, 1);
  const level = passRate >= 90 ? 'good' : passRate >= 60 ? 'mid' : 'bad';
  cell.innerHTML = `
    <span class="rate ${level}" title="通过率：${stats.passed}/${stats.runs} 次通过">${passRate}%</span>
    <div class="flake-bar"><i class="${level}" style="width:${passRate}%"></i></div>
    <span class="note${flakeRate > 0 ? ' flaky' : ''}"
      title="flake 率：${stats.flip_count} 次翻转 / ${pairs} 个相邻对">flake ${flakeRate}% (${stats.flip_count}/${pairs})</span>
    ${stale ? '<span class="note stale">用例已修改，待重跑</span>' : ''}
  `;
  return cell;
}

// ------------------------------------------------------------------ 运行

async function startRun(payload, title) {
  try {
    const job = await api('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const run = createRunCard(job, title);
    // 排队中的任务还没有 Runner，拿不到 SSE，先轮询到分配为止
    if (job.status === 'queued') pollQueued(run);
    else watch(run);
  } catch (error) {
    alert('启动失败：' + error.message);
  }
}

/** 每个任务一张卡：并行时能同时看到多条进度，排队时显示等待原因。 */
function createRunCard(job, title) {
  const card = document.createElement('section');
  card.className = 'log-box run-card';
  card.dataset.run = job.run_id;
  card.innerHTML = `
    <div class="run-head">
      <strong class="run-title"></strong>
      <span class="hint run-device"></span>
      <span class="spacer"></span>
      <span class="hint run-elapsed"></span>
      <button type="button" class="btn ghost run-stop">停止运行</button>
    </div>
    <div class="hint run-queue" hidden></div>
    <div class="run-lines"></div>
    <div class="run-result" hidden></div>
  `;

  const run = {
    id: job.run_id,
    title,
    device: job.device || null,
    status: job.status,
    startedAt: null,
    finished: false,
    source: null,
    poll: null,
    phaseLines: new Map(),
    card,
  };
  state.runs.set(job.run_id, run);
  card.querySelector('.run-title').textContent = titleTextFor(job.status, title);
  card.querySelector('.run-device').textContent = job.device ? deviceLabel(job.device) : '';
  card.querySelector('.run-stop').addEventListener('click', () => confirmStop(run));
  el('run-panels').appendChild(card);
  updateQueueNote(run, job);
  return run;
}

function deviceLabel(serial) {
  const device = (state.devices || []).find((item) => item.serial === serial);
  return device ? device.alias : serial;
}

/** 排队中的卡不能写"正在运行"，否则和下面的排队提示自相矛盾。 */
function titleTextFor(status, title) {
  if (status === 'queued') return `排队中：${title}`;
  if (status === 'assigned' || status === 'running') return `正在运行：${title}`;
  return title;
}

/** 排队原因要写清楚：等设备 / 等同一个游戏跑完 / 设备掉线重排。 */
function updateQueueNote(run, job) {
  const note = run.card.querySelector('.run-queue');
  if (job.status !== 'queued') {
    note.hidden = true;
    return;
  }
  const game = (job.game_key || '').split('/').pop();
  const reason =
    job.wait_reason === 'game_locked' && game
      ? `等待「${game}」在其它设备上跑完`
      : '等待空闲设备';
  const ahead = job.queue_position > 1 ? `（前面还有 ${job.queue_position - 1} 个）` : '';
  note.hidden = false;
  note.textContent = `排队中 · ${reason}${ahead}`;
}

function pollQueued(run) {
  run.poll = setInterval(async () => {
    try {
      const job = await api(`/api/tasks/${run.id}`);
      run.status = job.status;
      updateQueueNote(run, job);
      if (job.status === 'queued') return;
      clearInterval(run.poll);
      run.poll = null;
      if (job.status === 'assigned' || job.status === 'running') {
        run.card.querySelector('.run-title').textContent = titleTextFor(job.status, run.title);
        if (job.device) {
          run.device = job.device;
          run.card.querySelector('.run-device').textContent = deviceLabel(job.device);
        }
        watch(run);
        return;
      }
      // 还在排队就被取消：没有 SSE 可听，这里直接收尾
      finish(run, { status: job.status, exit_code: job.exit_code ?? null, runs: job.runs || [] });
    } catch {
      // 查询失败就等下一轮，排队阶段不弹错误
    }
  }, 1500);
}

// 所有卡片共用一个计时器，避免每个任务各起一个 interval
setInterval(() => {
  for (const run of state.runs.values()) {
    if (!run.startedAt || run.finished) continue;
    const seconds = Math.floor((Date.now() - run.startedAt) / 1000);
    run.card.querySelector('.run-elapsed').textContent =
      `已运行 ${Math.floor(seconds / 60)}分${String(seconds % 60).padStart(2, '0')}秒`;
  }
}, 1000);

function appendLine(run, text, className) {
  const box = run.card.querySelector('.run-lines');
  const line = document.createElement('div');
  line.className = 'log-line';
  const span = document.createElement('span');
  if (className) span.className = className;
  span.textContent = text;
  line.appendChild(span);
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.appendChild(line);
  if (stick) box.scrollTop = box.scrollHeight;
}

function phaseText(event) {
  const mark = event.status === 'running' ? '▸' : event.status === 'ok' ? '✓' : '✗';
  const ms = event.ms != null ? ` ${(event.ms / 1000).toFixed(1)}s` : '';
  return `${mark} ${event.phase} ${event.index}/${event.total}: ${event.node}${ms}`;
}

function watch(run) {
  if (run.source) run.source.close();
  const source = new EventSource(`/api/runs/${run.id}/events?from=0`);
  run.source = source;
  const card = run.card;

  source.addEventListener('state', (message) => {
    const data = JSON.parse(message.data);
    if (data.device) {
      run.device = data.device;
      card.querySelector('.run-device').textContent = deviceLabel(data.device);
    }
    if (data.status === 'running' && !run.startedAt) {
      run.startedAt = Date.now();
      run.status = 'running';
      card.querySelector('.run-queue').hidden = true;
    }
    if (data.note) appendLine(run, '· ' + data.note, 'run');
  });

  source.addEventListener('step', (message) => {
    const data = JSON.parse(message.data);
    if (data.status === 'running') appendLine(run, `● ${data.label}`, 'ctx');
    else if (data.status === 'ok') appendLine(run, `  ✓ ${data.label} 完成`, 'ok');
    else appendLine(run, `  ✗ ${data.label} 失败`, 'fail');
  });

  source.addEventListener('context', (message) => {
    const data = JSON.parse(message.data);
    if (data.kind === 'project') return;
    const text =
      data.kind === 'case'
        ? `[用例 ${data.index}/${data.total}] ${data.label}`
        : `[文件 ${data.index}/${data.total}] ${data.label}`;
    appendLine(run, text, 'ctx');
  });

  source.addEventListener('phase', (message) => {
    const data = JSON.parse(message.data);
    const key = `${data.phase}-${data.index}-${data.node}`;
    const indent = data.phase === 'step' ? 2 : 1;
    const text = '  '.repeat(indent) + phaseText(data);
    if (run.phaseLines.has(key)) {
      const node = run.phaseLines.get(key);
      node.textContent = text;
      node.className = `indent${indent} ${data.status === 'ok' ? 'ok' : data.status === 'fail' ? 'fail' : ''}`;
      return;
    }
    const box = card.querySelector('.run-lines');
    const line = document.createElement('div');
    line.className = 'log-line';
    const span = document.createElement('span');
    span.className = `indent${indent}`;
    span.textContent = text;
    line.appendChild(span);
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.appendChild(line);
    run.phaseLines.set(key, span);
    if (stick) box.scrollTop = box.scrollHeight;
  });

  source.addEventListener('run', (message) => {
    const data = JSON.parse(message.data);
    appendLine(run, `· 产生运行 ${data.run_id} status=${data.status || 'unknown'}`, 'run');
  });

  source.addEventListener('done', (message) => finish(run, JSON.parse(message.data)));

  source.addEventListener('error', () => {
    if (run.finished) source.close();
  });
}

async function finish(run, done) {
  run.finished = true;
  run.status = done.status;
  if (run.source) {
    run.source.close();
    run.source = null;
  }

  const card = run.card;
  const stop = card.querySelector('.run-stop');
  if (stop) stop.disabled = true;
  card.querySelector('.run-queue').hidden = true;

  // exit=2 是环境异常（设备/模型/管道），和"用例失败"分开展示
  const envBroken = done.exit_code === 2;
  const statusText = envBroken
    ? '环境/配置异常'
    : done.status === 'passed'
      ? '通过'
      : done.status === 'cancelled'
        ? '已取消'
        : '失败';
  const className = envBroken
    ? 'fail'
    : done.status === 'passed'
      ? 'ok'
      : done.status === 'cancelled'
        ? 'run'
        : 'fail';
  const badgeClass = envBroken
    ? 'warn'
    : done.status === 'passed'
      ? 'ok'
      : done.status === 'cancelled'
        ? 'muted'
        : 'bad';
  // 结束后抬头不能再写"正在运行"
  card.querySelector('.run-title').textContent = `已结束：${run.title}`;
  const badge = document.createElement('span');
  badge.className = `badge ${badgeClass}`;
  badge.textContent = statusText;
  const head = card.querySelector('.run-head');
  head.insertBefore(badge, head.querySelector('.spacer'));
  appendLine(run, `● 任务结束：${statusText}（exit=${done.exit_code ?? '-'}）`, className);

  const items = done.runs || [];
  const result = card.querySelector('.run-result');
  result.hidden = false;
  result.innerHTML = `<div class="run-head"><strong>本次结果（${items.length} 条运行记录）</strong></div>`;
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'result-row';
    empty.innerHTML = '<span class="hint">本次没有产生运行记录（可能启动前就失败了）</span>';
    result.appendChild(empty);
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'result-row';
    row.innerHTML =
      (item.status === 'success'
        ? '<span class="msg ok">✓ 通过</span>'
        : item.status === 'cancelled'
          ? '<span class="msg">已取消</span>'
          : '<span class="msg err">✗ 失败</span>') +
      `<span class="file">${item.run_id}</span>` +
      `<span>${item.total != null ? `总 ${item.total} / 通过 ${item.passed} / 失败 ${item.failed}` : ''}</span>` +
      '<span style="flex:1"></span><a class="btn-mini" target="_blank">查看报告</a>';
    result.appendChild(row);
    api(`/api/runs/${item.run_id}`)
      .then((detail) => {
        const link = row.querySelector('a');
        if (detail.report_url) link.href = detail.report_url;
        else link.textContent = '无报告';
        if (detail.cases && detail.cases.length === 1 && detail.cases[0].error_code) {
          const info = document.createElement('span');
          info.className = 'msg err';
          info.textContent = `${detail.cases[0].failed_node || ''} ${detail.cases[0].error_code}`;
          row.insertBefore(info, link);
        }
      })
      .catch(() => {
        row.querySelector('a').textContent = '无报告';
      });
  }

  await load();
}

function confirmStop(run) {
  const elapsed = run.card.querySelector('.run-elapsed').textContent || '';
  confirmBox(
    '确认停止这个任务？',
    `「${run.title}」${elapsed ? `已${elapsed}` : ''}。<br /><br />` +
      '停止会连 codely 子进程一起杀掉，已跑完的用例仍会保留记录（标记为"已取消"）。',
    () => stopRun(run.id),
    true,
  );
}

async function stopRun(runId) {
  const run = state.runs.get(runId);
  if (!run) return;
  const stop = run.card.querySelector('.run-stop');
  if (stop) stop.disabled = true;
  try {
    const result = await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
    appendLine(run, `· 已请求停止（原状态 ${result.was}）`, 'run');
  } catch (error) {
    alert('停止失败：' + error.message);
    if (stop) stop.disabled = false;
  }
}

// ------------------------------------------------------------------ 弹窗

function openModal(html, narrow) {
  const mask = el('modal-mask');
  mask.hidden = false;
  mask.innerHTML = `<div class="modal${narrow ? ' narrow' : ''}">${html}</div>`;
  mask.addEventListener('click', (event) => {
    if (event.target === mask) closeModal();
  });
  return mask.querySelector('.modal');
}

function closeModal() {
  const mask = el('modal-mask');
  mask.hidden = true;
  mask.innerHTML = '';
}

function confirmBox(title, message, onConfirm, danger) {
  const modal = openModal(
    `<div class="modal-head"><h3>${title}</h3></div>
     <div class="modal-body">${message}</div>
     <div class="modal-foot"><span class="spacer"></span>
       <button class="btn ghost" data-cancel>取消</button>
       <button class="btn${danger ? ' danger' : ''}" data-ok>确定</button>
     </div>`,
    true,
  );
  modal.querySelector('[data-cancel]').addEventListener('click', closeModal);
  modal.querySelector('[data-ok]').addEventListener('click', () => {
    closeModal();
    onConfirm();
  });
}

// ------------------------------------------------------------------ 编辑器

async function openEditor(path) {
  const isConfig = path.endsWith('game.config.ts');
  const file = await api(`/api/cases/file?path=${encodeURIComponent(path)}`);
  const modal = openModal(
    `<div class="modal-head">
       <h3>${isConfig ? '游戏配置' : path.split('/').pop()}</h3>
       <span class="spacer"></span>
       <span class="hint">${path}</span>
       <button class="btn-mini" data-close>关闭</button>
     </div>
     <div class="modal-body">
       ${
         isConfig
           ? '<div class="notice" style="margin-bottom:10px">保存会先跑 TypeScript 编译校验，失败会自动回滚，不会把项目弄坏。改 <code>menuPrompt</code> / <code>name</code> / <code>key</code> 后建议重跑一次探索用例。</div>'
           : ''
       }
       <div class="editor-wrap">
         <div class="gutter" id="gutter"></div>
         <textarea id="editor" spellcheck="false"></textarea>
       </div>
     </div>
     <div class="modal-foot">
       <span class="msg" id="edit-msg"></span>
       <span class="spacer"></span>
       ${isConfig ? '' : '<button class="btn ghost" data-validate>校验</button>'}
       <button class="btn" data-save>保存</button>
     </div>`,
  );

  const textarea = modal.querySelector('#editor');
  const gutter = modal.querySelector('#gutter');
  const msg = modal.querySelector('#edit-msg');
  let currentHash = file.hash;

  const refreshGutter = () => {
    const count = textarea.value.split('\n').length;
    gutter.innerHTML = Array.from({ length: count }, (_, i) => i + 1).join('<br />');
    gutter.scrollTop = textarea.scrollTop;
  };

  textarea.value = file.content;
  refreshGutter();
  textarea.addEventListener('input', refreshGutter);
  textarea.addEventListener('scroll', () => {
    gutter.scrollTop = textarea.scrollTop;
  });
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const start = textarea.selectionStart;
      textarea.value = textarea.value.slice(0, start) + '  ' + textarea.value.slice(textarea.selectionEnd);
      textarea.selectionStart = textarea.selectionEnd = start + 2;
      refreshGutter();
    }
  });

  const showMessage = (text, ok) => {
    msg.textContent = text;
    msg.className = 'msg ' + (ok ? 'ok' : 'err');
  };

  modal.querySelector('[data-close]').addEventListener('click', closeModal);

  // 游戏配置没有"校验"按钮（YAML 校验不适用），保存时由后端跑 tsc
  modal.querySelector('[data-validate]')?.addEventListener('click', async () => {
    const result = await api('/api/cases/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: textarea.value }),
    });
    showMessage(result.message, result.ok);
  });

  modal.querySelector('[data-save]').addEventListener('click', async () => {
    try {
      const result = await api('/api/cases/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: textarea.value, expected_hash: currentHash }),
      });
      currentHash = result.hash;
      showMessage(`已保存（备份：${result.backup}）`, true);
      await load();
    } catch (error) {
      if (error.status === 409) {
        confirmBox(
          '文件已被外部修改',
          '这个文件在你编辑期间被别处改过了。<br />强制保存会覆盖外部改动，确定吗？',
          async () => {
            try {
              const forced = await api('/api/cases/file', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path, content: textarea.value }),
              });
              currentHash = forced.hash;
              showMessage(`已强制保存（备份：${forced.backup}）`, true);
              await load();
            } catch (inner) {
              showMessage(inner.message, false);
            }
          },
          true,
        );
      } else {
        showMessage(error.message, false);
      }
    }
  });
}

// ------------------------------------------------------------------ 新增 / 删除

function openNewGame(channel) {
  const info = state.tree.find((item) => item.channel === channel);
  const label = info ? info.label : channel;
  const modal = openModal(
    `<div class="modal-head"><h3>在「${label}」下新建游戏</h3></div>
     <div class="modal-body">
       <div class="field"><label>游戏目录名（决定 games/${channel}/&lt;这里&gt;）</label>
         <input id="ng-dir" placeholder="pop-2048" />
         <span class="hint">只能用小写字母、数字、连字符，例如 pop-2048</span>
       </div>
       <div class="field"><label>游戏中文名</label>
         <input id="ng-name" placeholder="泡泡2048" />
         <span class="hint">写进 game.config.ts 的 name，同时用于左侧树显示</span>
       </div>
       <div class="field"><label>搜索关键词（留空则用中文名）</label>
         <input id="ng-keyword" placeholder="泡泡2048" />
       </div>
       <div class="field"><label>主菜单判断（menuPrompt，必填）</label>
         <textarea id="ng-menu" rows="3" placeholder="屏幕上能看到&quot;新游戏&quot;和&quot;继续游戏&quot;这两个菜单文字"></textarea>
         <span class="hint">描述“看到什么就算进入了游戏主菜单”，尽量写界面上的具体文字或按钮；跑用例时用它判断是否进入成功</span>
       </div>
       <div class="msg" id="ng-msg"></div>
     </div>
     <div class="modal-foot"><span class="spacer"></span>
       <button class="btn ghost" data-cancel>取消</button>
       <button class="btn" data-ok>创建</button>
     </div>`,
    true,
  );

  const msg = modal.querySelector('#ng-msg');
  const nameInput = modal.querySelector('#ng-name');
  const keywordInput = modal.querySelector('#ng-keyword');
  // 中文名填了就把关键词同步过去（用户改过关键词后就不再自动覆盖）
  let keywordTouched = false;
  keywordInput.addEventListener('input', () => {
    keywordTouched = Boolean(keywordInput.value.trim());
  });
  nameInput.addEventListener('input', () => {
    if (!keywordTouched) keywordInput.value = nameInput.value.trim();
  });

  modal.querySelector('[data-cancel]').addEventListener('click', closeModal);
  modal.querySelector('[data-ok]').addEventListener('click', async () => {
    const dir = modal.querySelector('#ng-dir').value.trim();
    const name = nameInput.value.trim();
    const menuPrompt = modal.querySelector('#ng-menu').value.trim();
    if (!menuPrompt) {
      msg.textContent = '主菜单判断不能为空：它是运行时判断“是否进了游戏”的依据';
      msg.className = 'msg err';
      return;
    }
    try {
      const result = await api('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel,
          dir,
          name,
          keyword: keywordInput.value.trim() || null,
          menu_prompt: menuPrompt,
        }),
      });
      closeModal();
      state.activeGame = result.game_key;
      await load();
      confirmBox(
        '游戏已创建',
        `已生成：<br />· <code>${result.path}</code><br />· <code>${result.explore_case}</code><br /><br />` +
          '建议先点「运行整个探索用例」验证能否进入。<strong>第一次大概率失败</strong>，' +
          '失败说明 menuPrompt 与实际界面不符，按报错内容改 game.config.ts 里那一行再跑。',
        () => {},
      );
    } catch (error) {
      msg.textContent = error.message;
      msg.className = 'msg err';
    }
  });
}

function openNewCase(suite, gameKey) {
  const games = gamesFromItems();
  const options = games
    .map(
      (game) =>
        `<option value="${game.game_key}"${game.game_key === gameKey ? ' selected' : ''}>${game.channel_label} · ${game.game_name}</option>`,
    )
    .join('');
  const modal = openModal(
    `<div class="modal-head"><h3>新增用例</h3></div>
     <div class="modal-body">
       <div class="field"><label>所属游戏</label><select id="new-game">${options}</select></div>
       <div class="field"><label>所属套件</label>
         <select id="new-suite">
           <option value="smoke"${suite === 'smoke' ? ' selected' : ''}>smoke（冒烟）</option>
           <option value="explore"${suite === 'explore' ? ' selected' : ''}>explore（探索）</option>
         </select>
       </div>
       <div class="field"><label>文件名（不含 .yaml）</label>
         <input id="new-name" placeholder="05-newbie-guide" />
         <span class="hint">只能用小写字母、数字、连字符；建议「序号-功能」</span>
       </div>
       <div class="field"><label>用例名（name 字段）</label>
         <input id="new-case-name" placeholder="新手引导-首次进入可完整走完引导" />
         <span class="hint">建议「功能-可验证的现象」</span>
       </div>
       <div class="msg" id="new-msg"></div>
     </div>
     <div class="modal-foot"><span class="spacer"></span>
       <button class="btn ghost" data-cancel>取消</button>
       <button class="btn" data-ok>创建</button>
     </div>`,
    true,
  );
  const msg = modal.querySelector('#new-msg');
  modal.querySelector('[data-cancel]').addEventListener('click', closeModal);
  modal.querySelector('[data-ok]').addEventListener('click', async () => {
    try {
      const result = await api('/api/cases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          game_key: modal.querySelector('#new-game').value,
          suite: modal.querySelector('#new-suite').value,
          name: modal.querySelector('#new-name').value.trim(),
          case_name: modal.querySelector('#new-case-name').value.trim() || '新用例-待填写',
        }),
      });
      closeModal();
      if (result.warnings && result.warnings.length) {
        alert('已创建：' + result.path + '\n\n提示：\n' + result.warnings.join('\n'));
      }
      await load();
      openEditor(result.path);
    } catch (error) {
      msg.textContent = error.message;
      msg.className = 'msg err';
    }
  });
}

function confirmDeleteGame(gameKey) {
  const game = allGames().find((entry) => entry.game_key === gameKey);
  if (!game) return;
  const files = game.files || [];
  const list = files.length
    ? files.map((file) => `<li><code>${file.replace(`games/${gameKey}/`, '')}</code></li>`).join('')
    : '<li>（目录里没有文件）</li>';
  confirmBox(
    `删除游戏「${game.game_name}」`,
    `将<strong>永久删除</strong>以下 ${files.length} 个文件：<br />` +
      `<ul style="margin:8px 0 0 18px;padding:0;line-height:1.9">${list}</ul>` +
      '<br />历史运行记录会保留，不受影响。',
    async () => {
      try {
        const result = await api(`/api/games?game_key=${encodeURIComponent(gameKey)}`, {
          method: 'DELETE',
        });
        if (state.activeGame === gameKey) state.activeGame = null;
        state.selected.clear();
        state.selectedSuite = null;
        state.selectedGame = null;
        await load();
        alert(`已删除「${game.game_name}」，共移除 ${result.deleted_count} 个文件`);
      } catch (error) {
        alert('删除失败：' + error.message);
      }
    },
    true,
  );
}

function confirmDelete(item) {
  confirmBox(
    '删除用例',
    `确定删除 <strong>${item.path.split('/').pop()}</strong> 吗？<br /><br />` +
      '文件会先备份到 <code>.backup/cases/deleted/</code>，然后从磁盘删除。',
    async () => {
      try {
        const result = await api(`/api/cases/file?path=${encodeURIComponent(item.path)}`, {
          method: 'DELETE',
        });
        state.selected.delete(item.path);
        if (!state.selected.size) {
          state.selectedSuite = null;
          state.selectedGame = null;
        }
        await load();
        alert('已删除，备份在：' + result.backup);
      } catch (error) {
        alert('删除失败：' + error.message);
      }
    },
    true,
  );
}

// ------------------------------------------------------------------ 事件绑定

document.addEventListener('click', async (event) => {
  const target = event.target.closest('button, .side-item');
  if (!target) return;

  if (target.id === 'refresh') {
    await load();
    return;
  }

  // 渠道行右侧的"+ 新建游戏"
  const newGameChannel = target.dataset.newGame;
  if (newGameChannel) {
    openNewGame(newGameChannel);
    return;
  }

  // 游戏项上的「⚙ 编辑配置」
  const editConfigPath = target.dataset.editConfig;
  if (editConfigPath) {
    openEditor(editConfigPath);
    return;
  }

  // 游戏项上的「✕ 删除游戏」
  const deleteGameKey = target.dataset.deleteGame;
  if (deleteGameKey) {
    confirmDeleteGame(deleteGameKey);
    return;
  }

  // 左侧树：切换当前游戏
  if (target.classList.contains('side-item')) {
    state.activeGame = target.dataset.game || null;
    state.selected.clear();
    state.selectedSuite = null;
    state.selectedGame = null;
    render();
    return;
  }

  const toggle = target.dataset.toggle;
  if (toggle) {
    state.collapsed[toggle] = !(state.collapsed[toggle] ?? true);
    render();
    return;
  }

  const newSuite = target.dataset.new;
  if (newSuite) {
    openNewCase(newSuite, target.dataset.game);
    return;
  }

  const game = target.dataset.game;
  const selectAll = target.dataset.selectAll;
  if (selectAll) {
    const items = state.items.filter((item) => item.suite === selectAll && item.game_key === game);
    const allSelected = items.every((item) => state.selected.has(item.path));
    state.selected.clear();
    if (allSelected) {
      state.selectedSuite = null;
      state.selectedGame = null;
    } else {
      state.selectedSuite = selectAll;
      state.selectedGame = game;
      for (const item of items) state.selected.add(item.path);
    }
    render();
    return;
  }

  const runSuite = target.dataset.runSuite;
  if (runSuite) {
    const items = state.items.filter((item) => item.suite === runSuite && item.game_key === game);
    if (!items.length || !state.activeGame) return;
    const gameInfo = gamesFromItems().find((entry) => entry.game_key === game);
    confirmBox(
      '运行整个' + SUITE_LABELS[runSuite],
      `将运行「${gameInfo ? gameInfo.game_name : game}」的 ${items.length} 条用例，` +
        '一个进程跑完（会话可复用）。' +
        (runSuite === 'explore' ? '<br /><br />探索集耗时约 30-40 分钟，确定开始吗？' : ''),
      () =>
        startRun(
          { project: runSuite, files: [], clean: true, game_key: game },
          `${gameInfo ? gameInfo.game_name : game} · 整个${SUITE_LABELS[runSuite]}`,
        ),
    );
    return;
  }

  const runSelected = target.dataset.runSelected;
  if (runSelected) {
    const files = [...state.selected];
    if (!files.length) return;
    const total = state.items.filter(
      (item) => item.suite === runSelected && item.game_key === state.selectedGame,
    ).length;
    const gameInfo = gamesFromItems().find((entry) => entry.game_key === state.selectedGame);
    const title =
      files.length === total
        ? `${gameInfo ? gameInfo.game_name : ''} · 整个${SUITE_LABELS[runSelected]}（全选）`
        : `选中的 ${files.length} 条用例`;
    confirmBox('确认运行', `将运行 ${files.length} 条用例：<br />${files.map((f) => '· ' + f.split('/').pop()).join('<br />')}`, () =>
      startRun({ project: runSelected, files, clean: true, game_key: state.selectedGame }, title),
    );
  }
});

load().catch((error) => {
  el('suites').innerHTML = `<div class="suite-block" style="padding:18px"><span class="msg err">加载失败：${error.message}</span></div>`;
});