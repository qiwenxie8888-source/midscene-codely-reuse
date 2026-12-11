"""把一次运行的结果发到飞书群。

独立脚本：run-full 跑完会调用它，也可以手动运行。

用法：
  python server/notify.py --runs 20261207110344-4b5a921f
  python server/notify.py --runs id1,id2              # 一次跑多个文件时汇总成一条
  python server/notify.py --test                      # 发假数据，验证 webhook 通不通
  python server/notify.py --test --dry-run            # 只打印卡片 JSON，不发送

配置来源（环境变量优先，.env 兜底）：
  环境变量 FEISHU_WEBHOOK / FEISHU_SECRET / NOTIFY_ON
  项目根目录 .env 里的同名配置

  Jenkins 里用 Credentials（Secret text，ID 分别为 FEISHU_WEBHOOK、FEISHU_SECRET）
  + withCredentials 注入环境变量；本地命令行写 .env 即可。

退出码：0 表示已处理（包括"按配置跳过"），1 表示真正失败。
run-full 会忽略这里的退出码，通知不能影响测试结果。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DB_PATH = PROJECT_ROOT / "server" / "data" / "smoke.db"
ENV_PATH = PROJECT_ROOT / ".env"

MAX_CASE_LINES = 5


def load_env(path: Path = ENV_PATH) -> dict[str, str]:
    """读 .env 的 KEY=VALUE，忽略注释与空行。不引第三方库，避免多一个依赖。"""
    data: dict[str, str] = {}
    if not path.exists():
        return data
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        data[key.strip()] = value.strip().strip('"').strip("'")
    return data


def game_label(game_key: str) -> str:
    """把 douyin/edge-space 翻成 game.config.ts 里的中文名，读不到就退回目录名。"""
    channel, _, game = game_key.partition("/")
    config = PROJECT_ROOT / "games" / channel / game / "game.config.ts"
    try:
        text = config.read_text(encoding="utf-8")
    except OSError:
        return game or game_key
    match = re.search(r'name:\s*["\']([^"\']+)["\']', text)
    return match.group(1) if match else (game or game_key)


def run_games(run: dict) -> str:
    """一条运行可能覆盖多个游戏（混跑），用中文名顿号连接；没有归属就显示 -。"""
    keys = [item for item in (run.get("games") or "").split(",") if item]
    return "、".join(game_label(key) for key in keys) if keys else "-"


def human_ms(value: int | None) -> str:
    if not value:
        return "-"
    seconds = max(int(value) // 1000, 0)
    if seconds < 60:
        return f"{seconds}秒"
    return f"{seconds // 60}分{seconds % 60:02d}秒"


def collect(run_ids: list[str]) -> tuple[list[dict], list[dict]]:
    if not DB_PATH.exists():
        raise FileNotFoundError(f"数据库不存在：{DB_PATH}")
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        marks = ",".join("?" * len(run_ids))
        runs = [dict(row) for row in conn.execute(
            f"SELECT * FROM runs WHERE run_id IN ({marks}) ORDER BY started_at", run_ids
        )]
        cases = [dict(row) for row in conn.execute(
            f"SELECT * FROM cases WHERE run_id IN ({marks}) ORDER BY id", run_ids
        )]
    finally:
        conn.close()
    return runs, cases


def build_card(runs: list[dict], cases: list[dict]) -> dict:
    total = sum(int(r.get("total") or 0) for r in runs)
    passed = sum(int(r.get("passed") or 0) for r in runs)
    failed = sum(int(r.get("failed") or 0) for r in runs)
    not_run = sum(int(r.get("not_run") or 0) for r in runs)
    duration = sum(int(r.get("duration_ms") or 0) for r in runs)
    ok = failed == 0 and not_run == 0 and all(r.get("status") == "success" for r in runs)

    title = f"{'✅' if ok else '❌'} 冒烟{'通过' if ok else '失败'} {passed}/{total}"
    elements: list[dict] = []

    games = sorted({c["game_key"] for c in cases if c.get("game_key")})
    if games:
        elements.append({
            "tag": "div",
            "text": {"tag": "lark_md", "content": "**游戏**：" + "、".join(game_label(g) for g in games)},
        })

    elements.append({
        "tag": "div",
        "text": {
            "tag": "lark_md",
            "content": f"**结果**：通过 {passed} · 失败 {failed} · 未跑 {not_run}　**耗时**：{human_ms(duration)}",
        },
    })

    if len(runs) > 1:
        lines = [f"- {r['run_id']}　{run_games(r)}　{r.get('status')}　通过 {r.get('passed') or 0}/{r.get('total') or 0}"
                 for r in runs]
        elements.append({"tag": "hr"})
        elements.append({"tag": "div", "text": {"tag": "lark_md", "content": "**运行明细**\n" + "\n".join(lines)}})

    bad = [c for c in cases if c.get("status") != "success"]
    if bad:
        lines = []
        for case in bad[:MAX_CASE_LINES]:
            tags = " · ".join(
                str(item) for item in (case.get("failed_node"), case.get("error_code"), case.get("cause_category"))
                if item
            )
            lines.append(f"- {case.get('name') or case.get('source_path')}" + (f"（{tags}）" if tags else ""))
        if len(bad) > MAX_CASE_LINES:
            lines.append(f"- …… 另有 {len(bad) - MAX_CASE_LINES} 条")
        elements.append({"tag": "hr"})
        elements.append({"tag": "div", "text": {"tag": "lark_md", "content": "**失败用例**\n" + "\n".join(lines)}})

    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "green" if ok else "red",
            "title": {"tag": "plain_text", "content": title},
        },
        "elements": elements,
    }


def sign(secret: str, timestamp: str) -> str:
    """飞书的签名：以 `timestamp\\nsecret` 为 key，对空串做 HMAC-SHA256 再 base64。"""
    key = f"{timestamp}\n{secret}".encode("utf-8")
    return base64.b64encode(hmac.new(key, b"", digestmod=hashlib.sha256).digest()).decode("utf-8")


def send(card: dict, webhook: str, secret: str) -> dict:
    payload: dict = {"msg_type": "interactive", "card": card}
    if secret:
        stamp = str(int(time.time()))
        payload["timestamp"] = stamp
        payload["sign"] = sign(secret, stamp)
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        webhook,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        body = response.read().decode("utf-8", "replace")
    return json.loads(body) if body else {}


def test_data() -> tuple[list[dict], list[dict]]:
    now = int(time.time() * 1000)
    runs = [{
        "run_id": "TEST-RUN",
        "status": "failed",
        "total": 4,
        "passed": 3,
        "failed": 1,
        "not_run": 0,
        "duration_ms": 512000,
        "started_at": now - 512000,
    }]
    cases = [
        {"name": "抖音搜索进入边缘空间并加载主界面", "status": "success", "game_key": "douyin/edge-space"},
        {"name": "道具-背包界面可正常打开", "status": "success", "game_key": "douyin/edge-space"},
        {"name": "存档-杀宿主延时重进存档仍在", "status": "success", "game_key": "douyin/edge-space"},
        {
            "name": "支付-收银台可拉起且可取消",
            "status": "failed",
            "game_key": "douyin/edge-space",
            "failed_node": "aiTap",
            "error_code": "STEP_TIMEOUT",
            "cause_category": "env",
        },
    ]
    return runs, cases


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="把运行结果发到飞书")
    parser.add_argument("--runs", default="", help="逗号分隔的 run_id")
    parser.add_argument("--test", action="store_true", help="发一条假数据验证 webhook")
    parser.add_argument("--dry-run", action="store_true", help="只打印卡片 JSON，不发送")
    args = parser.parse_args()

    env = load_env()
    # 环境变量优先：Jenkins 用 withCredentials 注入，值不会落到磁盘；
    # .env 兜底：本地命令行照常写文件即可。两者都没有就跳过通知。
    webhook = (os.environ.get("FEISHU_WEBHOOK") or env.get("FEISHU_WEBHOOK", "")).strip()
    secret = (os.environ.get("FEISHU_SECRET") or env.get("FEISHU_SECRET", "")).strip()
    notify_on = (os.environ.get("NOTIFY_ON") or env.get("NOTIFY_ON", "failure")).strip().lower()

    if args.test:
        runs, cases = test_data()
        print("使用测试数据")
    elif args.runs:
        run_ids = [item.strip() for item in args.runs.split(",") if item.strip()]
        try:
            runs, cases = collect(run_ids)
        except (OSError, sqlite3.Error) as error:
            print(f"读取运行记录失败：{error}")
            return 1
        if not runs:
            print(f"库里找不到这些运行：{', '.join(run_ids)}")
            return 1
        if notify_on == "failure" and all(run.get("status") == "success" for run in runs):
            print("全部通过，NOTIFY_ON=failure 不发通知")
            return 0
    else:
        parser.error("需要 --runs 或 --test")

    card = build_card(runs, cases)

    if args.dry_run:
        print(json.dumps(card, ensure_ascii=False, indent=2))
        return 0

    if not webhook:
        print("没有配置 FEISHU_WEBHOOK：设置环境变量或在项目根目录 .env 里加一行")
        return 1

    try:
        result = send(card, webhook, secret)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        print(f"发送失败：{error}")
        return 1
    except json.JSONDecodeError:
        print("发送失败：飞书返回的不是 JSON")
        return 1

    code = result.get("code", result.get("StatusCode", -1))
    if code in (0, "0"):
        print(f"已发送（{len(cases)} 条用例，{len(runs)} 条运行）")
        return 0
    print(f"飞书拒绝了消息：{json.dumps(result, ensure_ascii=False)}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
