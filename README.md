# 小游戏冒烟测试（Codely 当模型）

基于 [Midscene Test](https://midscenejs.com/) 的 Android 小游戏自动化冒烟工程。

支持多设备并行、失败自动归因、结果推送飞书；配套一个本地看板，用例可以直接在网页上管理、运行和查看结果。

**和官方模板最大的区别：模型不走 OpenAI 兼容 API，而是用本机的 Codely CLI（ACP 协议）做推理。**
配置错一个字都跑不起来，先读下面的「模型配置」。

## 环境要求

- Node 20.19+ / 22.12+ / 24+
- Python 3.11+（看板、入库、清理用；项目内建 `.venv` 安装 `server/requirements.txt`）
- 本机已安装并登录 Codely CLI（`codely --version` 能输出、`--experimental-acp` 可用）
- Android 真机已连接（`adb devices` 能看到设备）

## 模型配置（必读）

`.env`（从 `.env.example` 复制，**不要提交**）里只需三行：

```
MIDSCENE_MODEL_BASE_URL=codely://acp
MIDSCENE_MODEL_NAME=codely-vl
MIDSCENE_MODEL_FAMILY=codely-vl
```

四个坑，踩过：

1. **不要填 `MIDSCENE_MODEL_API_KEY`** —— ACP 走本机 CLI 的登录态，不需要 key。
2. **不要设 `MIDSCENE_MODEL_REASONING_ENABLED=false`** 想当然去提速：Codely 会把思考文本直接拼进正文，污染 Midscene 的 JSON 解析。宁愿慢。
3. **`testTimeout` 必须 600s**（已写在 `midscene.config.ts`）：Codely 每次冷启动的首个 AI 调用实测 70~170s，官方默认 120s 会把 `game.enter` 直接打断。
4. **会话复用阈值**：`CODELY_SESSION_MAX_PROMPTS` 默认 16，超限重建会话。一条用例一个文件、一个游戏一个会话，正常不需要改。

验证连通性（不连设备、不调模型）：

```bash
pnpm exec midscene-test model verify
```

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm test` | 跑冒烟集（`games/**/smoke/**`） |
| `pnpm explore` | 跑探索集（`games/**/explore/**`） |
| `pnpm smoke:full` | 冒烟 + 入库 + 清理，一步到位（日常回归用这个） |
| `pnpm validate` | 离线校验用例 YAML 与节点名（不连设备、不调模型） |
| `pnpm typecheck` | TypeScript 类型检查 |
| `pnpm cleanup:codely` | 清理强杀留下的孤儿 codely 进程 |
| `pnpm dashboard` | 生成本地效果看板 |

看板服务（本地 API + 页面）：

```bash
.venv/Scripts/python -m uvicorn server.api:app --port 8010
# http://127.0.0.1:8010/
```

用 `pnpm smoke:full` 跑完会自动入库；手工单独跑过测试时，补一次入库：

```bash
.venv/Scripts/python server/ingest.py
```

## 用例管理页

`http://127.0.0.1:8010/cases` 直接管理磁盘上的 YAML 用例（不是数据库里的副本）：

- 左侧树：渠道 → 游戏（渠道可折叠），右侧只显示当前游戏的用例
- 列表按套件分组，**没跑过的用例也会显示**（扫 `games/**/*.yaml`）
- 每条用例显示**通过率**和 **flake 率**（相邻两次运行结果翻转的比例），按用例版本统计；改了用例没重跑会提示「用例已修改，待重跑」
- 页顶列出「最近 10 次最不稳」的用例，点一下直接定位
- 勾选跑（`--files`）或跑整个套件（`--project --only games/<渠道>/<游戏>`）；**全部勾选时自动改用整包模式**，复用会话快一倍
- 多个任务并行时**每个任务一张卡片**：有设备立即开始，没有就显示「排队中 · 等待空闲设备」
- 运行中显示步骤进度（`step 1/5: aiTap 11.9s`）+ 自动跟随，可随时停止（二次确认，会连同 codely 子进程一起杀）
- 点任意用例可编辑原文：保存前校验语法与节点名，比对文件指纹防覆盖，旧版本自动备份到 `.backup/cases/edits/`
- 新增用例生成空白骨架，删除会先备份到 `.backup/cases/deleted/`
- 渠道名旁「+」可直接新建游戏：生成 `game.config.ts` + 空 `smoke/` + `explore/01-enter.yaml`，并自动更新注册表

**多游戏必须按游戏跑**：跨游戏混跑会因进入链失败、界面残留而产生大量假失败，所以页面在「全部用例」视图下禁用了运行按钮。

**用例正文永远只存在磁盘上**，数据库里只有可随时重建的索引（`case_files` 表）和运行结果。

## 新增游戏

```bash
# 推荐：在页面左侧渠道名旁点「+」新建
# 手动建目录时，记得跑一次注册表生成（否则跑用例会报"未注册的游戏"）
pnpm sync-games
```

`scripts/games.ts` 是生成物，内容由 `games/*/*/game.config.ts` 推导，**不要手改**。

## 退出码与结果校验

`run-full.mjs` 用三态退出码，方便 CI（如 Jenkins）区分「产品坏了」和「环境坏了」：

| 码 | 含义 | Jenkins 建议映射 |
|---|---|---|
| 0 | 全绿 | 绿色 |
| 1 | 有用例失败（结果可信，内有产品 / 用例问题） | 红色 |
| 2 | 结果不可信：没跑起来、用例文件为空、用例未执行、有文件漏跑、入库或清理失败、参数或配置错误 | 黄色（环境 / 配置问题） |

每次运行结束会打印：

```
=== 结果 ===
测试: 失败
入库: 成功
清理: 成功
用例数: 计划 4 / 实际 4
退出码: 1（用例失败）
```

**用例数校验**：`--files` 对比传入文件数，`--game` 对比该套件目录下的 YAML 数量。
实际数少于计划数时判 exit 2（结果不完整），避免「漏跑当成通过」。

**游戏归属**：`--game` 优先；只带 `--files` 时从 `games/<渠道>/<游戏>/` 路径自动推断，
多游戏混跑按「产出该 run 的文件」逐条映射，不会因为同名文件（如两个游戏都有
`01-enter-game.yaml`）而串号。解析不出的文件（不在 `games/` 下）保持未关联，绝不猜。

## 运行控制接口

服务起来后可以直接用 HTTP 触发运行，不必开终端：

| 接口 | 作用 |
|---|---|
| `POST /api/runs` | 起一次运行，body `{project, files: [], game_key, clean}`；`files` 为空则跑该游戏整个套件 |
| `GET /api/runs/{id}/events` | SSE 实时日志，`?from=<seq>` 可断线重连回放 |
| `GET /api/runs/{id}/log` | 轮询式取日志（SSE 的兜底） |
| `POST /api/runs/{id}/cancel` | 取消：排队中直接出队，运行中杀整棵进程树 |
| `GET /api/tasks` | 当前活动任务（运行中 + 排队中） |
| `GET /api/tasks/{id}` | 单个任务状态，含设备、当前步骤、产生的运行记录 |
| `GET /api/devices` | 设备列表与占用状态 |

```bash
curl -X POST http://127.0.0.1:8010/api/runs \
  -H 'Content-Type: application/json' \
  -d '{"project":"smoke","game_key":"douyin/edge-space","files":["games/douyin/edge-space/smoke/02-inventory-open.yaml"]}'
```

**多设备并行**：每台设备一个执行槽，任务按空闲设备分配；同一个游戏不会同时跑（全局游戏锁），避免抢账号和界面状态。
没有空闲设备时进入队列，最多排队 3 个，再多返回 `409`。

取消运行中的任务会连 `codely` 子进程一起杀掉（Windows 用 `taskkill /T`），不会留孤儿。

## 跑完还原设备

`run-full` 收尾会关闭宿主应用（抖音）并按 Home 键回到桌面，避免无人值守（Jenkins 定时、页面点运行）跑完把手机留在游戏里挂机耗电：

- 包名从渠道适配器的 `defaultHostPackage` 读取；`--files` 模式会从 `games/<渠道>/<游戏>/` 路径解析渠道
- 多设备并行时按任务注入的 `ANDROID_DEVICE_ID` 只清理对应设备
- 纯保洁步骤：失败只打印原因，不影响测试结果与退出码

## 飞书通知

跑完自动把结果推送飞书群（可选）。配置读取顺序：**环境变量优先，`.env` 兜底**，两者都没有就跳过通知。

本地命令行写项目根目录 `.env`：

```
FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/xxx
FEISHU_SECRET=xxx
NOTIFY_ON=always        # always 每次都发；failure 只在失败时发
```

Jenkins 里不要写文件，用 Credentials 注入（见下一节）。

通知在 `run-full` 的最后一步执行：独立子进程、20 秒超时、异常全部吞掉，**不会影响测试结果和退出码**。

```bash
# 发一条假数据验证通路
.venv/Scripts/python server/notify.py --test

# 给某次运行补发
.venv/Scripts/python server/notify.py --runs 20261208102632-9e0d6374

# 只看卡片内容，不发送
.venv/Scripts/python server/notify.py --test --dry-run
```

### 接入你自己的飞书群

代码里没有任何密钥，只约定两个名字：`FEISHU_WEBHOOK`、`FEISHU_SECRET`。克隆项目后按自己的环境提供值即可：

| 场景 | 做法 |
|---|---|
| 本地命令行 | 复制 `.env.example` 为 `.env`，填两个值 |
| 自己的 Jenkins | Manage Jenkins → Credentials → System → Global credentials，建两个 **Secret text**，ID 用 `FEISHU_WEBHOOK` / `FEISHU_SECRET`；`Jenkinsfile` 已用 `withCredentials` 引用，无需改代码 |
| 不想用 Jenkins | 设系统环境变量（Windows `setx FEISHU_WEBHOOK "..."`），环境变量优先于 `.env` |

- ID 大小写敏感，且是项目约定；换成别的 ID 需要同步改 `Jenkinsfile` 里的 `credentialsId`
- Jenkins 没建凭据会直接报 `Could not find credentials` 并让构建失败（宁可失败，也不静默不发）
- 不想收通知就不填：`notify.py` 只打印提示，`run-full` 吞掉异常，不影响测试结果
- 建议先保留本地 `.env` 作为兜底，确认 Jenkins 注入生效后再决定是否移除

## 目录结构

```
platforms/                 # 渠道适配器：抖音 / 微信 / 官包 ……
  types.ts                 # 适配器契约（搜索关键词、深链）
  douyin.ts
games/<渠道>/<游戏>/
  game.config.ts           # 进入链参数 + AI 上下文（唯一维护点）
  smoke/NN-<feature>.yaml  # 冒烟回归，一条用例一个文件
  explore/*.yaml           # 结构化探索
scripts/
  games.ts                 # 游戏注册表（新增游戏在此登记）
  game-enter-node.ts       # game.enter / game.ensure 自定义 Node
  run-full.mjs             # 测试 → 入库 → 清理 → 设备还原
  validate-cases.mjs       # 离线用例校验
  cleanup-codely.mjs       # 孤儿进程清理
  reset-device.mjs         # 跑完关闭宿主并回到桌面
server/                    # 本地看板与调度（FastAPI + 原生前端）
  api.py                   # HTTP 接口与页面路由
  ingest.py                # summary.json → SQLite
  clean_runs.py            # 运行产物清理（并行安全：只清超过 60 分钟的文件）
  notify.py                # 飞书通知
  devices.py               # 设备发现与别名（server/data/devices.json）
  pool.py                  # 设备池与任务分配
  runner.py                # 单任务执行、日志泵、取消、超时
  executor.py              # 真实 / 假执行器
  scheduler.py             # 调度线程与全局游戏锁
  case_index.py            # 用例索引、编辑校验、备份
  game_index.py            # 游戏目录与配置管理
  web/                     # 页面（无框架、无构建）
midscene.config.ts         # 项目/节点/超时配置
```

新增一款游戏：复制 `games/douyin/edge-space` → 改 `game.config.ts` → 在 `scripts/games.ts` 登记。
用例里统一写 `- game.enter: { gameKey: douyin/<游戏目录> }`，不需要再重复进入链。

新增用例：新建独立 YAML，命名 `NN-<feature>.yaml`，`beforeAll` 用 `game.ensure`
（已在主菜单则跳过，省掉重复进游戏）。

## 上游模板说明

If you skipped installation during creation, run `pnpm install --ignore-workspace`. The `postinstall` script automatically generates the node spec after each dependency installation. If lifecycle scripts are disabled, run `pnpm run nodes` manually.

Copy `.env.example` to `.env`, then configure the model as described above. Do not commit `.env` to your repository.

Connect an Android device and verify it with `adb devices`. Set `ANDROID_DEVICE_ID` to select a device when several are attached.

Reports are written to `midscene_run/report/`.

After changing Node registrations in `midscene.config.ts`, run `pnpm run nodes` to refresh the spec. This loads the configuration without connecting to a device or running tests. Extension factories must only acquire runtime resources inside Node execution.