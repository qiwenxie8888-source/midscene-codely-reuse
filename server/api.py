"""运行看板 API：读库 + 触发/观测/取消测试运行。

启动（在项目根目录执行）：
  .venv/Scripts/python -m uvicorn server.api:app --reload --port 8000

接口：
  GET  /                    页面（运行历史）
  GET  /api/health          库是否可用 + 数据量 + 当前执行态
  GET  /api/runs            运行历史（可按 game / suite / status 过滤）
  GET  /api/runs/{run_id}   单次运行明细（含用例列表与报告链接）
  POST /api/runs            起一次测试运行（排队执行）
  GET  /api/runs/{id}/events  SSE 实时日志（支持 from 序号回放）
  GET  /api/runs/{id}/log   轮询式取日志（SSE 的兜底）
  POST /api/runs/{id}/cancel 取消（排队中出队，运行中杀进程树）
  GET  /api/games           游戏清单 + 各自最近一次运行
  GET  /api/stats           按天统计的通过情况
  GET  /reports/...         Midscene 原生 HTML 报告（静态挂载）

读库部分只读；只有 POST /api/runs 会真的启动测试进程。
"""
from __future__ import annotations

import json
import sqlite3
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .case_index import (
    CaseError,
    ConflictError,
    create_case,
    delete_case,
    list_cases,
    read_case,
    refresh_index,
    save_case,
    save_game_config,
    validate_content,
)
from .game_index import create_game, delete_game, list_channels, list_games as list_game_configs
from .causes import CATEGORIES as CAUSE_CATEGORIES
from .causes import is_valid_category
from .devices import discover_devices
from .pool import DevicePool
from .runner import BusyError

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DB_PATH = PROJECT_ROOT / "server" / "data" / "smoke.db"

# 设备池：每台设备一个 Runner，任务按空闲设备分配；没有设备时任务排队等待
pool = DevicePool(discover_devices())

DEVICE_CONFIG = PROJECT_ROOT / "server" / "data" / "devices.json"

# 设备列表要频繁刷新，但 adb devices 有几十到上百毫秒开销，做 5 秒缓存
_DEVICE_CACHE: dict[str, Any] = {"at": 0.0}
_DEVICE_CACHE_TTL = 5.0


def load_device_aliases() -> dict[str, dict]:
    """读设备别名与测试号。文件不存在或格式坏了就退回用 serial 显示。"""
    try:
        data = json.loads(DEVICE_CONFIG.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def refresh_pool(force: bool = False) -> None:
    """刷新设备池。起任务时必须 force，保证新接上的设备参与调度。"""
    import time

    now = time.time()
    if force or now - _DEVICE_CACHE["at"] > _DEVICE_CACHE_TTL:
        pool.refresh(discover_devices(load_device_aliases()))
        _DEVICE_CACHE["at"] = now
REPORT_ROOT = (PROJECT_ROOT / "midscene_run" / "report").resolve()

app = FastAPI(title="game-smoke API", version="0.1.0")


@app.middleware("http")
async def no_store_for_assets(request, call_next):
    """页面与前端资源一律不缓存。

    开发期改完前端直接刷新就能看到，避免浏览器拿旧的 HTML/JS 导致"改了没生效"。
    """
    response = await call_next(request)
    content_type = response.headers.get("content-type", "")
    # 注意：Starlette 的 StaticFiles 给 .js 的类型是 text/javascript（不是 application/javascript），
    # 只匹配前者会漏掉 JS，浏览器就继续用缓存里的旧文件。
    cacheable = content_type.startswith(("text/html", "text/css")) or "javascript" in content_type
    if cacheable:
        response.headers["Cache-Control"] = "no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        # MutableHeaders 没有 pop()，只能判断存在后 del
        for name in ("etag", "last-modified"):
            if name in response.headers:
                del response.headers[name]
    return response


def connect() -> sqlite3.Connection:
    """每次请求开一个只读连接，避免多线程共享连接的问题。"""
    if not DB_PATH.exists():
        raise HTTPException(
            status_code=503,
            detail=f"数据库不存在：{DB_PATH}；请先运行 python server/ingest.py",
        )
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def connect_write() -> sqlite3.Connection:
    """写连接：失败定性改判要落库，只读连接（mode=ro）用不了。"""
    if not DB_PATH.exists():
        raise HTTPException(
            status_code=503,
            detail=f"数据库不存在：{DB_PATH}；请先运行 python server/ingest.py",
        )
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def to_list(rows) -> list[dict[str, Any]]:
    return [dict(row) for row in rows]


def report_url(report_file: str | None) -> str | None:
    """把库里的绝对路径映射成 /reports/... 的 URL；不在报告目录下则返回 None。"""
    if not report_file:
        return None
    try:
        relative = Path(report_file).resolve().relative_to(REPORT_ROOT)
    except (ValueError, OSError):
        return None
    return "/reports/" + relative.as_posix()


WEB_ROOT = (Path(__file__).resolve().parent / "web").resolve()


@app.get("/", include_in_schema=False)
def cases_home() -> FileResponse:
    """首页是用例管理：日常第一步是选用例跑，跑完再去看板。"""
    return FileResponse(WEB_ROOT / "cases.html")


@app.get("/dashboard", include_in_schema=False)
def dashboard_page() -> FileResponse:
    return FileResponse(WEB_ROOT / "index.html")


@app.get("/analytics", include_in_schema=False)
def analytics_page() -> FileResponse:
    return FileResponse(WEB_ROOT / "analytics.html")


@app.get("/api")
def api_index() -> dict[str, Any]:
    return {
        "name": "game-smoke API",
        "docs": "/docs",
        "endpoints": [
            "/api/health",
            "/api/runs?game=&suite=&status=&limit=50",
            "/api/runs/{run_id}",
            "POST /api/runs",
            "/api/runs/{run_id}/events?from=0",
            "/api/runs/{run_id}/log?from=0",
            "POST /api/runs/{run_id}/cancel",
            "/api/games",
            "/api/causes",
            "POST /api/cases/cause",
            "/api/stats?game=&days=30",
            "/api/analytics/trend?days=30",
            "/api/analytics/failures?days=30&limit=10",
            "/api/analytics/matrix?limit=10",
            "/api/analytics/compare?a=&b=",
            "/api/analytics/distribution?days=30",
            "/reports/...",
        ],
    }


@app.get("/api/health")
def health() -> dict[str, Any]:
    conn = connect()
    try:
        runs = conn.execute("SELECT count(*) FROM runs").fetchone()[0]
        cases = conn.execute("SELECT count(*) FROM cases").fetchone()[0]
    finally:
        conn.close()
    return {
        "ok": True,
        "db": str(DB_PATH),
        "runs": runs,
        "cases": cases,
        "report_root": str(REPORT_ROOT),
        "report_root_exists": REPORT_ROOT.exists(),
        "runner": pool.snapshot(),
    }


@app.get("/api/devices")
def devices() -> dict[str, Any]:
    """当前连接的 Android 设备（USB 与 WiFi 一视同仁）。"""
    refresh_pool()
    snapshot = pool.snapshot()
    return {"devices": snapshot["devices"], "count": len(snapshot["devices"])}


@app.get("/api/runs")
def list_runs(
    game: str | None = Query(None, description="游戏 key，如 douyin/edge-space"),
    suite: str | None = Query(None, description="用例集：smoke / explore"),
    status: str | None = Query(None, description="success / failed"),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
) -> dict[str, Any]:
    where = ["1 = 1"]
    params: dict[str, Any] = {}

    if game:
        where.append(
            "EXISTS (SELECT 1 FROM cases c "
            "WHERE c.run_id = r.run_id AND c.game_key = :game)"
        )
        params["game"] = game
    if suite:
        where.append("',' || coalesce(r.suites, '') || ',' LIKE :suite")
        params["suite"] = f"%,{suite},%"
    if status:
        where.append("r.status = :status")
        params["status"] = status

    condition = ' AND '.join(where)
    sql = f"""
        SELECT * FROM runs r
        WHERE {condition}
        ORDER BY r.started_at DESC
        LIMIT :limit OFFSET :offset
    """
    count_sql = f"SELECT count(*) FROM runs r WHERE {condition}"
    page_params = {**params, 'limit': limit, 'offset': offset}

    conn = connect()
    try:
        items = to_list(conn.execute(sql, page_params))
        # total 与过滤条件保持同一口径，供前端分页使用
        total = conn.execute(count_sql, params).fetchone()[0]
    finally:
        conn.close()

    for item in items:
        item["report_url"] = report_url(item.get("report_file"))
    return {"total": total, "count": len(items), "items": items}


@app.get("/api/runs/{run_id}")
def get_run(run_id: str) -> dict[str, Any]:
    conn = connect()
    try:
        row = conn.execute(
            "SELECT * FROM runs WHERE run_id = ?", (run_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail=f"run 不存在：{run_id}")
        run = dict(row)
        # 模型初判放在独立表里，ingest 的"删了重写"碰不到它；表还没建时降级成不 join
        has_ai = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='case_ai_causes'"
        ).fetchone()
        ai_columns = (
            "ai.category AS ai_category, ai.reason AS ai_reason, "
            "ai.evidence_quote AS ai_evidence, ai.confidence AS ai_confidence, "
            "ai.ai_error AS ai_error, ai.checked_at AS ai_checked_at, "
            "ai.agreement AS ai_agreement, ai.rule_category AS ai_rule_category"
            if has_ai
            else "NULL AS ai_category, NULL AS ai_reason, NULL AS ai_evidence, "
            "NULL AS ai_confidence, NULL AS ai_error, NULL AS ai_checked_at, "
            "NULL AS ai_agreement, NULL AS ai_rule_category"
        )
        ai_join = (
            "LEFT JOIN case_ai_causes ai ON ai.run_id = c.run_id "
            "AND ai.source_path = c.source_path AND ai.case_index = c.case_index"
            if has_ai
            else ""
        )
        cases = to_list(
            conn.execute(
                "SELECT c.id, c.project, c.suite, c.game_key, c.source_path, c.case_index, "
                "c.name, c.status, c.attempts, c.duration_ms, c.failed_node, c.failed_phase, "
                "c.error_code, c.error_message, c.error_detail, c.evidence_shot, c.evidence_dump, "
                "c.cause_category, c.cause_source, c.cause_reason, c.cause_confidence, "
                f"{ai_columns} "
                f"FROM cases c {ai_join} WHERE c.run_id = ? ORDER BY c.case_index, c.id",
                (run_id,),
            )
        )
    finally:
        conn.close()

    run["report_url"] = report_url(run.get("report_file"))
    run["cases"] = cases
    return run


# ---------------------------------------------------------------- 失败定性
# 纯标注：只记录"这次失败是环境/过期/用例写法/产品缺陷"，不重跑、不改运行结果


class CaseCauseRequest(BaseModel):
    run_id: str
    source_path: str
    case_index: int
    category: str
    note: str | None = None


@app.get("/api/causes")
def cause_catalog() -> dict[str, Any]:
    """分类词表：前端徽章与改判按钮都用它，保证只有一份真身。"""
    return {
        "items": [{"key": key, **meta} for key, meta in CAUSE_CATEGORIES.items()]
    }


@app.post("/api/cases/cause")
def set_case_cause(payload: CaseCauseRequest) -> dict[str, Any]:
    """人工改判某条用例的失败定性。写死 cause_source='manual'，重跑 ingest 也会保留。"""
    if not is_valid_category(payload.category):
        raise HTTPException(status_code=400, detail=f"未知分类：{payload.category}")
    conn = connect_write()
    try:
        cursor = conn.execute(
            "UPDATE cases SET cause_category = ?, cause_source = 'manual', "
            "cause_reason = ?, cause_confidence = 1.0 "
            "WHERE run_id = ? AND source_path = ? AND case_index = ?",
            (
                payload.category,
                payload.note or "人工判定",
                payload.run_id,
                payload.source_path,
                payload.case_index,
            ),
        )
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="找不到这条用例记录")
        conn.commit()
        row = conn.execute(
            "SELECT run_id, source_path, case_index, cause_category, cause_source, "
            "cause_reason, cause_confidence FROM cases "
            "WHERE run_id = ? AND source_path = ? AND case_index = ?",
            (payload.run_id, payload.source_path, payload.case_index),
        ).fetchone()
    finally:
        conn.close()
    return dict(row)


# ---------------------------------------------------------------- AI 初判（按按钮触发）
# 只允许同时跑一个：模型调用很慢，并发只会互相拖慢，还容易把设备/会话搞乱
_attribute_state: dict[str, dict[str, Any]] = {}
_attribute_running = False


@app.post("/api/runs/{run_id}/attribute")
def start_attribution(run_id: str) -> dict[str, Any]:
    """对某次运行的失败用例触发一次 AI 初判（异步，返回后前端轮询状态）。"""
    import subprocess
    import sys
    import threading
    from pathlib import Path

    global _attribute_running
    if _attribute_running:
        raise HTTPException(status_code=409, detail="已有归因任务在跑，请稍后再试")

    root = Path(__file__).resolve().parent.parent
    _attribute_running = True
    _attribute_state[run_id] = {"state": "running"}

    def worker() -> None:
        global _attribute_running
        try:
            proc = subprocess.run(
                [
                    sys.executable,
                    str(root / "server" / "attribute.py"),
                    "--replay",
                    "--run",
                    run_id,
                    # 按钮语义＝「点了就判这一次」，不跳过任何行
                    "--force",
                ],
                capture_output=True,
                cwd=str(root),
            )
            tail = (proc.stdout or b"").decode("utf-8", "replace")[-600:]
            _attribute_state[run_id] = {
                "state": "done" if proc.returncode == 0 else "error",
                "message": tail,
            }
        except Exception as exc:  # noqa: BLE001 - 失败原因要原样带给前端
            _attribute_state[run_id] = {"state": "error", "message": str(exc)}
        finally:
            _attribute_running = False

    threading.Thread(target=worker, daemon=True).start()
    return _attribute_state[run_id]


@app.get("/api/runs/{run_id}/attribute")
def attribution_state(run_id: str) -> dict[str, Any]:
    """查询归因状态：idle / running / done / error（只存内存，重启后回到 idle）。"""
    return _attribute_state.get(run_id, {"state": "idle"})


@app.get("/api/cases/flake")
def case_flake(
    game: str | None = None,
    last: int = Query(10, ge=2, le=50),
    since: str | None = None,
) -> dict[str, Any]:
    """按用例统计稳定性：最近 N 次的通过率、翻转次数与 flake 率。

    口径：只统计 success/failed——not-run（生命周期失败）根本没执行，不代表用例不稳。
    按用例文件内容 hash 分代：改了用例就从零累积，否则看不出改造前后的差别。
    """
    import os
    from pathlib import Path

    import yaml

    from .ingest import case_file_hash

    where = ["status IN ('success', 'failed')"]
    params: dict[str, Any] = {}
    if since:
        where.append("run_id >= :since")
        params["since"] = since

    conn = connect()
    try:
        rows = to_list(
            conn.execute(
                f"SELECT source_path, case_index, game_key, run_id, status, name, suite, file_hash FROM cases "
                f"WHERE {' AND '.join(where)} ORDER BY run_id ASC",
                params,
            )
        )
    finally:
        conn.close()

    games_root = Path(__file__).resolve().parent.parent / "games"
    # 早期单文件直跑的历史行只存了文件名、game_key 为空，需要认领回所属游戏。
    # 判据优先用「文件名 + 用例名」：同名文件（01-enter-game.yaml）可能属于多个游戏，
    # 但用例名各不相同。先从正常的行建映射，再回填；都对不上才保留空值。
    claimed: dict[tuple[str, str], set[str]] = {}
    for row in rows:
        if row.get("game_key"):
            key = (os.path.basename(row["source_path"]), row.get("name") or "")
            claimed.setdefault(key, set()).add(row["game_key"])

    file_games: dict[str, set[str]] = {}
    # 「文件名 + 用例名」→ 游戏：直接读磁盘上的 YAML，这样即使某个游戏从没有过
    # 带 game_key 的历史行，也能把早期的空键记录认领回来
    file_names: dict[tuple[str, str], set[str]] = {}
    for path in games_root.rglob("*.y*ml"):
        rel = path.relative_to(games_root)
        if len(rel.parts) < 3:
            continue
        owner = f"{rel.parts[0]}/{rel.parts[1]}"
        file_games.setdefault(path.name, set()).add(owner)
        try:
            document = yaml.safe_load(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, yaml.YAMLError):
            continue
        for case in (document or {}).get("cases") or []:
            if isinstance(case, dict) and case.get("name"):
                file_names.setdefault((path.name, str(case["name"])), set()).add(owner)

    grouped: dict[tuple[str, str, int, str], list[dict]] = {}
    for row in rows:
        source_name = os.path.basename(row["source_path"])
        game_key = row.get("game_key") or ""
        if not game_key:
            name = row.get("name") or ""
            owners = claimed.get((source_name, name), set()) or file_names.get(
                (source_name, name), set()
            )
            if len(owners) != 1:
                # 用例名对不上时退一步：该文件名只属于一个游戏也能认
                owners = file_games.get(source_name, set())
            if len(owners) == 1:
                game_key = next(iter(owners))
        # game 过滤放在归一化之后：否则空 game_key 的历史行会被 SQL 提前排除，
        # 结果仍然只按后半段样本统计
        if game and game_key != game:
            continue
        # 单文件运行的历史行 source_path 只剩文件名，按 (游戏, 文件名, 序号) 归并，
        # 否则同一条用例会被拆成两组；再加上用例文件指纹，避免改了用例后新旧混算
        grouped.setdefault(
            (game_key, source_name, row["case_index"], row.get("file_hash") or ""), []
        ).append(row)

    # 先把同一用例的各代收在一起：flake 只算最新一代，旧代直接不参与
    by_case: dict[tuple[str, str, int], list[list[dict]]] = {}
    for (game_key, source_path, case_index, _digest), history in grouped.items():
        by_case.setdefault((game_key, source_path, case_index), []).append(history)

    items = []
    for (game_key, source_path, case_index), generations in by_case.items():
        # run_id 前 14 位是时间戳，字典序即时间序；取最近跑过的那一代
        history = max(generations, key=lambda gen: gen[-1]["run_id"])
        generation_hash = history[-1].get("file_hash") or ""
        window = history[-last:]
        statuses = [entry["status"] for entry in window]
        flips = sum(1 for a, b in zip(statuses, statuses[1:]) if a != b)
        passed = statuses.count("success")
        digest = case_file_hash(
            source_path, game_key or None, window[-1].get("suite"), window[-1].get("name")
        )
        items.append(
            {
                "source_path": source_path,
                "case_index": case_index,
                "name": window[-1].get("name"),
                "game_key": game_key,
                "runs": len(statuses),
                "passed": passed,
                "pass_rate": round(passed / len(statuses), 3) if statuses else 0.0,
                "flip_count": flips,
                "flake_rate": round(flips / (len(statuses) - 1), 3) if len(statuses) > 1 else 0.0,
                "case_hash": digest,
                "generation_hash": generation_hash,
                "statuses": statuses,
            }
        )

    items.sort(key=lambda item: (item["flake_rate"], item["runs"]), reverse=True)
    return {"items": items, "window": last, "game": game, "since": since}


@app.get("/api/games")
def list_games() -> dict[str, Any]:
    conn = connect()
    try:
        rows = to_list(
            conn.execute(
                """
                SELECT c.game_key,
                       g.display_name,
                       count(*) AS case_rows,
                       sum(CASE WHEN c.status = 'success' THEN 1 ELSE 0 END) AS passed,
                       (
                         SELECT r.run_id FROM runs r
                         JOIN cases c2 ON c2.run_id = r.run_id
                         WHERE c2.game_key = c.game_key
                         ORDER BY r.started_at DESC LIMIT 1
                       ) AS last_run_id
                FROM cases c
                LEFT JOIN games g ON g.game_key = c.game_key
                WHERE c.game_key IS NOT NULL
                GROUP BY c.game_key
                ORDER BY c.game_key
                """
            )
        )
        for game in rows:
            last = game.get("last_run_id")
            game["channel"], _, game_dir = game["game_key"].partition("/")
            game["game_dir"] = game_dir
            # 展示名来自 game.config.ts；读不到就退回目录名
            game["name"] = game.get("display_name") or game_dir
            game["last_run"] = None
            if last:
                run = conn.execute(
                    "SELECT run_id, started_at, status, total, passed, failed FROM runs WHERE run_id = ?",
                    (last,),
                ).fetchone()
                if run:
                    game["last_run"] = dict(run)
            # 展示名：配置里是中文，库里只有目录名，前端可自行映射
    finally:
        conn.close()
    return {"count": len(rows), "items": rows}


@app.get("/api/stats")
def stats(
    game: str | None = Query(None, description="按游戏 key 过滤"),
    days: int = Query(30, ge=1, le=365),
) -> dict[str, Any]:
    since = (date.today() - timedelta(days=days - 1)).isoformat()
    where = ["r.started_at >= :since", "coalesce(r.status, '') <> 'cancelled'"]
    params: dict[str, Any] = {"since": since}
    if game:
        where.append(
            "EXISTS (SELECT 1 FROM cases c "
            "WHERE c.run_id = r.run_id AND c.game_key = :game)"
        )
        params["game"] = game

    sql = f"""
        SELECT substr(r.started_at, 1, 10) AS day,
               count(*) AS runs,
               sum(r.passed) AS passed,
               sum(r.failed) AS failed,
               sum(r.not_run) AS not_run,
               cast(avg(r.duration_ms) AS INTEGER) AS avg_duration_ms
        FROM runs r
        WHERE {' AND '.join(where)}
        GROUP BY day
        ORDER BY day
    """

    conn = connect()
    try:
        items = to_list(conn.execute(sql, params))
    finally:
        conn.close()
    return {"days": days, "since": since, "game": game, "items": items}


def _since(days: int) -> str:
    return (date.today() - timedelta(days=days - 1)).isoformat()


def _scope(tables: str, days: int, game: str | None, suite: str | None):
    """拼 days / game / suite 三种过滤条件，返回 (WHERE 片段, 参数)。

    取消的运行不算通过也不算失败（是人为中断），统一排除在统计口径之外。
    """
    where = ["r.started_at >= :since", "coalesce(r.status, '') <> 'cancelled'"]
    params: dict[str, Any] = {"since": _since(days)}
    if game:
        where.append(f"c.game_key = :game")
        params["game"] = game
    if suite:
        where.append(f"c.suite = :suite")
        params["suite"] = suite
    return " AND ".join(where), params


@app.get("/api/analytics/trend")
def analytics_trend(
    days: int = Query(30, ge=1, le=365),
    game: str | None = Query(None),
    suite: str | None = Query(None),
) -> dict[str, Any]:
    """按天统计用例级通过率与平均耗时。"""
    where, params = _scope("c JOIN runs r ON r.run_id = c.run_id", days, game, suite)
    sql = f"""
        SELECT substr(r.started_at, 1, 10) AS day,
               sum(CASE WHEN c.status = 'success' THEN 1 ELSE 0 END) AS passed,
               sum(CASE WHEN c.status = 'failed' THEN 1 ELSE 0 END) AS failed,
               cast(avg(c.duration_ms) AS INTEGER) AS avg_case_ms
        FROM cases c JOIN runs r ON r.run_id = c.run_id
        WHERE {where}
        GROUP BY day
        ORDER BY day
    """
    conn = connect()
    try:
        items = to_list(conn.execute(sql, params))
    finally:
        conn.close()
    for item in items:
        done = (item["passed"] or 0) + (item["failed"] or 0)
        item["pass_rate"] = round((item["passed"] or 0) / done, 3) if done else None
    return {"days": days, "items": items}


@app.get("/api/analytics/failures")
def analytics_failures(
    days: int = Query(30, ge=1, le=365),
    game: str | None = Query(None),
    suite: str | None = Query(None),
    limit: int = Query(10, ge=1, le=100),
) -> dict[str, Any]:
    """失败用例排行，附带最常见的失败节点与错误码。"""
    where, params = _scope("c JOIN runs r ON r.run_id = c.run_id", days, game, suite)
    sql = f"""
        SELECT c.name,
               c.suite,
               c.game_key,
               count(*) AS failures,
               group_concat(DISTINCT c.error_code) AS error_codes,
               group_concat(DISTINCT c.failed_node) AS failed_nodes,
               max(r.started_at) AS last_failed_at
        FROM cases c JOIN runs r ON r.run_id = c.run_id
        WHERE {where} AND c.status = 'failed'
        GROUP BY c.name
        ORDER BY failures DESC
        LIMIT :limit
    """
    params["limit"] = limit
    conn = connect()
    try:
        items = to_list(conn.execute(sql, params))
        for item in items:
            row = conn.execute(
                """
                SELECT error_message FROM cases
                WHERE name = ? AND error_message IS NOT NULL
                ORDER BY id DESC LIMIT 1
                """,
                (item["name"],),
            ).fetchone()
            item["last_error_message"] = row[0] if row else None
    finally:
        conn.close()
    return {"days": days, "count": len(items), "items": items}


@app.get("/api/analytics/matrix")
def analytics_matrix(
    limit: int = Query(10, ge=1, le=50),
    game: str | None = Query(None),
) -> dict[str, Any]:
    """用例稳定性矩阵：行=用例，列=最近 N 次运行。"""
    conn = connect()
    try:
        run_sql = "SELECT run_id, started_at, status FROM runs"
        params: dict[str, Any] = {"limit": limit}
        if game:
            run_sql += " WHERE EXISTS (SELECT 1 FROM cases c WHERE c.run_id = runs.run_id AND c.game_key = :game)"
            params["game"] = game
        run_sql += " ORDER BY started_at DESC LIMIT :limit"
        runs = to_list(conn.execute(run_sql, params))
        if not runs:
            return {"runs": [], "rows": []}

        placeholders = ",".join("?" for _ in runs)
        case_rows = to_list(
            conn.execute(
                f"""
                SELECT run_id, name, suite, game_key, status, error_code
                FROM cases WHERE run_id IN ({placeholders})
                """,
                tuple(run["run_id"] for run in runs),
            )
        )
    finally:
        conn.close()

    order = [run["run_id"] for run in runs]
    table: dict[str, dict[str, Any]] = {}
    for row in case_rows:
        entry = table.setdefault(
            row["name"],
            {
                "name": row["name"],
                "suite": row["suite"],
                "game_key": row["game_key"],
                "cells": {},
                "failures": 0,
            },
        )
        entry["cells"][row["run_id"]] = {"status": row["status"], "error_code": row["error_code"]}
        if row["status"] == "failed":
            entry["failures"] += 1

    rows = sorted(table.values(), key=lambda item: (-item["failures"], item["name"]))
    for row in rows:
        row["cells"] = [row["cells"].get(run_id) for run_id in order]

    return {"runs": runs, "rows": rows}


@app.get("/api/analytics/compare")
def analytics_compare(
    a: str = Query(..., description="基准运行（较早）"),
    b: str = Query(..., description="对比运行（较新）"),
) -> dict[str, Any]:
    """对比两次运行：新增失败 / 新增通过 / 仍然失败。"""
    conn = connect()
    try:
        def statuses(run_id: str) -> dict[str, dict[str, Any]]:
            rows = conn.execute(
                "SELECT source_path, case_index, name, status, error_code, duration_ms "
                "FROM cases WHERE run_id = ?",
                (run_id,),
            )
            return {
                f"{row[0]}#{row[1]}": {
                    "name": row[2],
                    "status": row[3],
                    "error_code": row[4],
                    "duration_ms": row[5],
                }
                for row in rows
            }

        before, after = statuses(a), statuses(b)
    finally:
        conn.close()

    newly_failed, newly_passed, still_failed, not_run = [], [], [], []
    for key, later in after.items():
        earlier = before.get(key)
        earlier_status = earlier["status"] if earlier else None
        if later["status"] == "failed":
            if earlier_status == "failed":
                still_failed.append({**later, "key": key, "before": earlier_status})
            else:
                newly_failed.append({**later, "key": key, "before": earlier_status})
        elif later["status"] == "success" and earlier_status == "failed":
            newly_passed.append({**later, "key": key, "before": earlier_status})
        elif later["status"] == "not-run":
            not_run.append({**later, "key": key, "before": earlier_status})

    return {
        "a": a,
        "b": b,
        "counts": {
            "newly_failed": len(newly_failed),
            "newly_passed": len(newly_passed),
            "still_failed": len(still_failed),
            "not_run": len(not_run),
        },
        "newly_failed": newly_failed,
        "newly_passed": newly_passed,
        "still_failed": still_failed,
        "not_run": not_run,
    }


@app.get("/api/analytics/distribution")
def analytics_distribution(
    days: int = Query(30, ge=1, le=365),
) -> dict[str, Any]:
    """按游戏 / 用例集统计通过失败分布。"""
    where, params = _scope("c JOIN runs r ON r.run_id = c.run_id", days, None, None)
    sql = f"""
        SELECT coalesce(c.game_key, '(未关联)') AS game_key,
               coalesce(c.suite, '(未知)') AS suite,
               sum(CASE WHEN c.status = 'success' THEN 1 ELSE 0 END) AS passed,
               sum(CASE WHEN c.status = 'failed' THEN 1 ELSE 0 END) AS failed
        FROM cases c JOIN runs r ON r.run_id = c.run_id
        WHERE {where} AND c.status IN ('success', 'failed')
        GROUP BY game_key, suite
        ORDER BY failed DESC
    """
    conn = connect()
    try:
        items = to_list(conn.execute(sql, params))
    finally:
        conn.close()
    return {"days": days, "items": items}


# ---------------------------------------------------------------- 用例管理
# 磁盘上的 YAML 是唯一真身；这里只做"索引 + 读写"，不把用例存进数据库


class SaveCaseRequest(BaseModel):
    path: str
    content: str
    expected_hash: str | None = None


class ValidateCaseRequest(BaseModel):
    content: str


class CreateCaseRequest(BaseModel):
    game_key: str
    suite: str = "smoke"
    name: str
    case_name: str


@app.get("/cases", include_in_schema=False)
def cases_page() -> FileResponse:
    return FileResponse(WEB_ROOT / "cases.html")


@app.get("/api/cases")
def cases_list(
    game: str | None = Query(None),
    suite: str | None = Query(None),
    refresh: bool = Query(True, description="是否先扫盘刷新索引（按 mtime 增量解析）"),
) -> dict[str, Any]:
    stats = refresh_index() if refresh else None
    items = list_cases(game, suite)
    return {
        "total": len(items),
        "items": items,
        "suites": {"smoke": sum(1 for i in items if i["suite"] == "smoke"),
                   "explore": sum(1 for i in items if i["suite"] == "explore")},
        "refresh": stats,
    }


@app.get("/api/cases/file")
def cases_read(path: str = Query(..., description="相对项目根的用例路径")) -> dict[str, Any]:
    try:
        return read_case(path)
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.put("/api/cases/file")
def cases_save(payload: SaveCaseRequest) -> dict[str, Any]:
    try:
        # game.config.ts 是代码，保存后要跑 tsc；用例 YAML 只做语法与节点校验
        if payload.path.endswith("game.config.ts"):
            return save_game_config(payload.path, payload.content, payload.expected_hash)
        return save_case(payload.path, payload.content, payload.expected_hash)
    except ConflictError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.post("/api/cases/validate")
def cases_validate(payload: ValidateCaseRequest) -> dict[str, Any]:
    return validate_content(payload.content)


@app.post("/api/cases", status_code=201)
def cases_create(payload: CreateCaseRequest) -> dict[str, Any]:
    try:
        return create_case(payload.game_key, payload.suite, payload.name, payload.case_name)
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.delete("/api/cases/file")
def cases_delete(path: str = Query(...)) -> dict[str, Any]:
    try:
        return delete_case(path)
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


# ---------------------------------------------------------------- 游戏目录


class CreateGameRequest(BaseModel):
    channel: str
    dir: str
    name: str
    keyword: str | None = None
    menu_prompt: str


@app.get("/api/game-tree")
def game_tree() -> dict[str, Any]:
    """渠道 + 游戏（含还没有任何用例的空游戏）。"""
    games = list_game_configs()
    channels = []
    labels = {item["channel"]: item["label"] for item in list_channels()}
    for channel, label in labels.items():
        items = [game for game in games if game["channel"] == channel]
        channels.append(
            {
                "channel": channel,
                "label": label,
                "games": items,
                "case_count": sum(game["smoke"] + game["explore"] for game in items),
            }
        )
    return {"channels": channels, "total_games": len(games)}


@app.post("/api/games", status_code=201)
def create_game_endpoint(payload: CreateGameRequest) -> dict[str, Any]:
    """新建游戏：生成 game.config.ts + 空 smoke 目录 + explore/01-enter.yaml，并刷新注册表。"""
    try:
        return create_game(
            payload.channel, payload.dir, payload.name, payload.keyword, payload.menu_prompt
        )
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.delete("/api/games")
def delete_game_endpoint(game_key: str = Query(..., description="渠道/游戏目录")) -> dict[str, Any]:
    """真删游戏目录（含全部用例）并重算注册表；历史运行记录保留。"""
    try:
        return delete_game(game_key)
    except CaseError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


# ---------------------------------------------------------------- 运行控制
# 单执行槽：一台真机同时只能跑一个任务，多出来的排队（上限见 runner.MAX_QUEUE）


class StartRunRequest(BaseModel):
    """起一次运行。files 为空表示跑整个 project；指定 game_key 时只跑该游戏的用例。"""

    project: str = "smoke"
    files: list[str] = []
    clean: bool = True
    game_key: str | None = None


def _resolve_case_files(files: list[str]) -> list[str]:
    """只接受项目内的 YAML，避免接口被用来读任意路径。"""
    resolved: list[str] = []
    for item in files:
        candidate = Path(item)
        path = (candidate if candidate.is_absolute() else PROJECT_ROOT / candidate).resolve()
        try:
            relative = path.relative_to(PROJECT_ROOT)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=f"路径不在项目内：{item}") from error
        if path.suffix.lower() not in (".yaml", ".yml"):
            raise HTTPException(status_code=400, detail=f"只支持 YAML 用例文件：{item}")
        if not path.is_file():
            raise HTTPException(status_code=400, detail=f"文件不存在：{item}")
        resolved.append(relative.as_posix())
    return resolved


@app.post("/api/runs", status_code=201)
def start_run(payload: StartRunRequest) -> dict[str, Any]:
    """起一次测试运行。立即返回 run_id，日志走 /events 或 /log 取。"""
    if payload.project not in ("smoke", "explore"):
        raise HTTPException(status_code=400, detail=f"未知套件：{payload.project}")
    files = _resolve_case_files(payload.files)
    game_key = payload.game_key
    if game_key:
        channel, _, game = game_key.partition("/")
        if not (PROJECT_ROOT / "games" / channel / game).is_dir():
            raise HTTPException(status_code=400, detail=f"游戏目录不存在：{game_key}")
        # 只跑该游戏的用例，杜绝跨游戏混跑导致的状态污染
        if files and any(not item.startswith(f"games/{game_key}/") for item in files):
            raise HTTPException(status_code=400, detail=f"文件不属于游戏 {game_key}")
    refresh_pool(force=True)
    try:
        item = pool.start(payload.project, files, payload.clean, game_key)
    except BusyError as error:
        snapshot = pool.snapshot()
        raise HTTPException(
            status_code=409,
            detail={
                "message": str(error),
                "queue_depth": snapshot["queue_depth"],
            },
        ) from error
    return item.to_dict()


@app.get("/api/runs/{run_id}/events")
def stream_run_events(
    run_id: str,
    from_seq: int = Query(0, alias="from", ge=0, description="从哪个序号开始补历史"),
) -> StreamingResponse:
    """SSE 实时日志。断线重连带 from 就能补回历史，不会丢前面的行。"""
    task_runner = pool.runner_for(run_id)
    if task_runner is None or task_runner.get(run_id) is None:
        raise HTTPException(status_code=404, detail=f"任务不存在：{run_id}")

    def generate():
        try:
            for seq, event in task_runner.iter_events(run_id, from_seq):
                if event.get("type") == "heartbeat":
                    # SSE 注释行，只为保活，客户端会忽略
                    yield ": ping\n\n"
                    continue
                payload = json.dumps(event, ensure_ascii=False)
                yield f"id: {seq}\nevent: {event['type']}\ndata: {payload}\n\n"
        except GeneratorExit:
            return

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/runs/{run_id}/log")
def run_log(
    run_id: str,
    from_seq: int = Query(0, alias="from", ge=0),
) -> dict[str, Any]:
    """轮询式取日志：SSE 不可用或被中间层掐断时的兜底。"""
    task_runner = pool.runner_for(run_id)
    if task_runner is None:
        raise HTTPException(status_code=404, detail=f"任务不存在：{run_id}")
    try:
        items, last_seq, status = task_runner.log_slice(run_id, from_seq)
    except KeyError as error:
        raise HTTPException(status_code=404, detail=f"任务不存在：{run_id}") from error
    return {"items": items, "next": last_seq, "status": status}


@app.post("/api/runs/{run_id}/cancel")
def cancel_run(run_id: str) -> dict[str, Any]:
    """取消：排队中直接出队；运行中杀进程树（含 codely 子进程）。"""
    try:
        was = pool.cancel(run_id)
    except KeyError as error:
        raise HTTPException(status_code=404, detail=f"任务不存在：{run_id}") from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    job = pool.get(run_id)
    return {"run_id": run_id, "was": was, "status": getattr(job, "status", "unknown")}


@app.get("/api/tasks")
def list_tasks(active_only: bool = Query(True)) -> dict[str, Any]:
    """当前调度器里的任务。页面刷新后靠它恢复正在运行的卡片。"""
    snapshot = pool.snapshot()
    jobs = list(snapshot["jobs"])
    if active_only:
        jobs = [
            job
            for job in jobs
            if job["status"] not in ("passed", "failed", "cancelled", "interrupted")
        ]
    jobs.sort(key=lambda job: job.get("created_at") or 0)
    return {"tasks": jobs, "queue_depth": snapshot["queue_depth"]}


@app.get("/api/tasks/{run_id}")
def task_status(run_id: str) -> dict[str, Any]:
    """内存任务状态：排队位置、分配到的设备、当前阶段。

    与 /api/runs/{run_id}（历史运行明细）区分：这里查的是调度器里的任务，
    排队阶段还没有真正产生运行记录，只能从这里拿。
    """
    job = pool.get(run_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"任务不存在：{run_id}")
    return job.to_dict()


if REPORT_ROOT.exists():
    app.mount("/reports", StaticFiles(directory=REPORT_ROOT), name="reports")

app.mount("/static", StaticFiles(directory=WEB_ROOT), name="static")
