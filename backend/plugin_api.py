"""DeepSeek 余额鲸的后端：读密钥 → 调 DeepSeek 账户接口 → 原样交给小鲸鱼。

挂在 <hermes home>/plugins/deepseek-whale/dashboard/ 下，路由前缀
/api/plugins/deepseek-whale/。密钥只在这里用，不进渲染进程：

1. 环境变量 DEEPSEEK_API_KEY（Hermes 启动时会把 .env 读进环境）
2. <hermes home>/.env 里的 DEEPSEEK_API_KEY（环境里没有时兜底）

接口：
- GET /ping     —— 探活：有没有密钥、密钥从哪来
- GET /balance  —— 取余额：{ok, body, key_source}；失败时 {ok: false, error, message}
- GET /status   —— DeepSeek 服务状态（status.deepseek.com 官网页面的数据接口，无需密钥）
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Tuple

from fastapi import APIRouter

router = APIRouter()

BALANCE_URL = "https://api.deepseek.com/user/balance"
TIMEOUT_SECONDS = 12.0
_ENV_LINE = re.compile(r"^\s*(?:export\s+)?DEEPSEEK_API_KEY\s*[:=]\s*(.+?)\s*$")

# 状态页（Flashcat 托管的 status.deepseek.com）：页面 id 写死在它的前端里。
STATUS_BASE = "https://status.deepseek.com/api/status-page/6410630422455"
STATUS_TIMEOUT_SECONDS = 12.0
STATUS_TTL_SECONDS = 90.0  # 在线状态：90 秒内复用
RECENT_TTL_SECONDS = 600.0  # 最近事件：10 分钟内复用
UPTIME_DAYS = 90
RECENT_LIMIT = 3

# 严重程度排序：数字越大越严重。
STATE_RANK = {
    "operational": 0,
    "resolved": 0,
    "maintenance": 1,
    "degraded": 2,
    "partial_outage": 3,
    "full_outage": 4,
}
STATE_TEXT = {
    "operational": "一切正常",
    "degraded": "部分降级",
    "partial_outage": "部分中断",
    "full_outage": "大面积中断",
    "maintenance": "维护中",
}

_status_cache: dict[str, Any] = {"at": 0.0, "payload": None}
_recent_cache: dict[str, Any] = {"at": 0.0, "items": None}


def _hermes_home() -> Path:
    """Hermes 数据目录：HERMES_HOME 优先，其次 %LOCALAPPDATA%\\hermes，最后 ~/.hermes。"""
    override = os.environ.get("HERMES_HOME") or ""
    if override.strip():
        return Path(override.strip())
    local = os.environ.get("LOCALAPPDATA") or ""
    if local.strip():
        return Path(local.strip()) / "hermes"
    return Path.home() / ".hermes"


def _key_from_dotenv() -> str:
    path = _hermes_home() / ".env"
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return ""
    for line in text.splitlines():
        match = _ENV_LINE.match(line)
        if not match:
            continue
        value = match.group(1).strip().strip('"').strip("'")
        if value:
            return value
    return ""


def _api_key() -> Tuple[str, str]:
    """(密钥, 来源)。来源是给人看的中文。"""
    key = (os.environ.get("DEEPSEEK_API_KEY") or "").strip()
    if key:
        return key, "环境变量"
    key = _key_from_dotenv()
    if key:
        return key, ".env"
    return "", ""


def _fetch_balance(key: str) -> dict:
    request = urllib.request.Request(
        BALANCE_URL,
        headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
        method="GET",
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        return json.loads(response.read().decode("utf-8", errors="replace"))


@router.get("/ping")
def ping() -> dict:
    key, source = _api_key()
    return {"ok": True, "has_key": bool(key), "key_source": source, "home": str(_hermes_home())}


@router.get("/balance")
def balance() -> dict[str, Any]:
    key, source = _api_key()
    if not key:
        return {
            "ok": False,
            "error": "no_key",
            "message": "Hermes 的 .env 里没有 DEEPSEEK_API_KEY。",
            "key_source": "",
        }
    try:
        body = _fetch_balance(key)
    except urllib.error.HTTPError as exc:
        code = exc.code
        if code in (401, 403):
            return {"ok": False, "error": "auth", "message": "密钥无效或没有权限（HTTP %d）。" % code, "key_source": source}
        return {"ok": False, "error": "http", "message": "DeepSeek 返回 HTTP %d。" % code, "key_source": source}
    except urllib.error.URLError:
        return {"ok": False, "error": "network", "message": "网络不通，连不上 api.deepseek.com。", "key_source": source}
    except TimeoutError:
        return {"ok": False, "error": "network", "message": "请求超时。", "key_source": source}
    except (ValueError, json.JSONDecodeError):
        return {"ok": False, "error": "http", "message": "DeepSeek 返回的不是合法 JSON。", "key_source": source}
    if not isinstance(body.get("balance_infos"), list) or not body["balance_infos"]:
        return {"ok": False, "error": "http", "message": "DeepSeek 没有返回余额字段。", "key_source": source}
    return {"ok": True, "body": body, "key_source": source}


# ────────────────────── 服务状态（status.deepseek.com） ──────────────────────


def _status_json(path: str) -> dict:
    request = urllib.request.Request(
        STATUS_BASE + path,
        headers={"Accept": "application/json", "User-Agent": "hermes-deepseek-whale"},
        method="GET",
    )
    with urllib.request.urlopen(request, timeout=STATUS_TIMEOUT_SECONDS) as response:
        return json.loads(response.read().decode("utf-8", errors="replace"))


def _cn_only(text: str) -> str:
    """「DeepSeek 网页/Chat 性能下降（DeepSeek Web/Chat ...）」→ 只留中方那半句。"""
    out = (text or "").strip()
    for sep in ("（", "("):
        cut = out.find(sep)
        if cut > 0:
            out = out[:cut]
    return out.strip()


def _first_line(text: str) -> str:
    """事件说明是中英双语，用空行隔开；只取中文第一段。"""
    out = (text or "").strip()
    for sep in ("\r\n\r\n", "\n\n"):
        cut = out.find(sep)
        if cut > 0:
            out = out[:cut]
    return out.strip()


def _recent_changes() -> list[dict]:
    """最近几次已结束的事件（10 分钟内复用）。"""
    now = time.time()
    items = _recent_cache["items"]
    if items is not None and now - float(_recent_cache["at"] or 0) < RECENT_TTL_SECONDS:
        return items
    end = int(now)
    start = end - UPTIME_DAYS * 86400
    body = _status_json("/change/list?start_at_seconds=%d&end_at_seconds=%d" % (start, end))
    rows: list[dict] = []
    for change in (body.get("data") or {}).get("items") or []:
        rows.append(
            {
                "id": str(change.get("change_id") or ""),
                "title": _cn_only(change.get("title") or ""),
                "type": change.get("type") or "incident",
                "status": change.get("status") or "",
                "startedAt": int(change.get("start_at_seconds") or 0),
                "endedAt": int(change.get("close_at_seconds") or 0),
            }
        )
        if len(rows) >= RECENT_LIMIT:
            break
    _recent_cache["items"] = rows
    _recent_cache["at"] = now
    return rows


def _uptimes() -> dict[str, Any]:
    """近 90 天各组件可用性（百分比）。"""
    now = int(time.time())
    body = _status_json(
        "/summary/structure?start_at_from_seconds=%d&start_at_to_seconds=%d"
        % (now - UPTIME_DAYS * 86400, now)
    )
    out: dict[str, Any] = {}
    for row in (body.get("data") or {}).get("component_uptimes") or []:
        cid = str(row.get("component_id") or "")
        if cid:
            out[cid] = row.get("uptime")
    return out


def _collect_status() -> dict:
    body = _status_json("/summary/active")
    data = body.get("data") or {}
    page = data.get("page") or {}

    impact: dict[str, str] = {}
    active: list[dict] = []
    for change in data.get("active_changes") or []:
        if (change.get("status") or "") == "resolved":
            continue
        affected = change.get("affected_components") or []
        worst = "degraded"
        for item in affected:
            state = item.get("status") or "operational"
            cid = str(item.get("component_id") or "")
            if cid and STATE_RANK.get(state, 0) > STATE_RANK.get(impact.get(cid, "operational"), 0):
                impact[cid] = state
            if STATE_RANK.get(state, 0) > STATE_RANK.get(worst, 0):
                worst = state
        updates = change.get("updates") or []
        active.append(
            {
                "id": str(change.get("change_id") or ""),
                "title": _cn_only(change.get("title") or ""),
                "phase": change.get("status") or "",
                "impact": worst,
                "startedAt": int(change.get("start_at_seconds") or 0),
                "components": [_cn_only(a.get("name") or "") for a in affected],
                "latest": _first_line(updates[0].get("description") or "") if updates else "",
            }
        )
    active.sort(key=lambda row: row["startedAt"], reverse=True)

    state = "operational"
    for row in active:
        if STATE_RANK.get(row["impact"], 0) > STATE_RANK.get(state, 0):
            state = row["impact"]

    try:
        uptimes = _uptimes()
    except Exception:  # 可用性取不到不影响「现在的状态」
        uptimes = {}

    components = []
    for item in page.get("components") or []:
        cid = str(item.get("component_id") or "")
        components.append(
            {
                "id": cid,
                "name": _cn_only(item.get("name") or ""),
                "section": str(item.get("section_id") or ""),
                "status": impact.get(cid, "operational"),
                "uptime": uptimes.get(cid),
            }
        )

    # 分组（如「对话服务(Chat Service)」）：前端据此把整组过滤掉
    sections = [
        {"id": str(item.get("section_id") or ""), "name": _cn_only(item.get("name") or "")}
        for item in page.get("sections") or []
    ]

    try:
        recent = _recent_changes()
    except Exception:
        recent = []

    return {
        "ok": True,
        "source": "status.deepseek.com",
        "state": state,
        "stateText": STATE_TEXT.get(state, state),
        "active": active,
        "components": components,
        "sections": sections,
        "recent": recent,
        "uptimeDays": UPTIME_DAYS,
        "fetchedAt": int(time.time()),
    }


# ───────────────────── 本会话花费（只读 Hermes 会话库） ───────────────────── #

SESSION_TTL_SECONDS = 1.5
_session_cache: dict[str, Tuple[float, dict[str, Any]]] = {}


# DeepSeek 按北京时间分峰谷：工作日 9–12、14–18 是高峰价（= 谷价 × 2），其余全是谷价。
# Hermes 定价表只存谷价（usage_pricing.py 的注释写着 peak = 2x，代码里没有按时间加倍），
# 所以这里按每段 usage 的起止时间补上峰谷系数。
_BJ_TZ = timezone(timedelta(hours=8))


def _is_peak(ts: float) -> bool:
    d = datetime.fromtimestamp(ts, _BJ_TZ)
    if d.weekday() >= 5:
        return False
    minute = d.hour * 60 + d.minute
    return 9 * 60 <= minute < 12 * 60 or 14 * 60 <= minute < 18 * 60


def _peak_share(start: float, end: float) -> float:
    """一段调用区间里落在高峰的比例（区间退化时按起点那一刻算）。"""
    if not start or not end or end <= start:
        return 1.0 if start and _is_peak(start) else 0.0
    step = 300.0
    total = peak = 0.0
    at = start
    while at < end:
        nxt = min(at + step, end)
        total += nxt - at
        if _is_peak(at):
            peak += nxt - at
        at = nxt
    return peak / total if total else 0.0


def _peak_multipliers(conn: sqlite3.Connection, ids: list[str]) -> dict[str, float]:
    """每个会话的费用倍率：1 = 全在谷时，2 = 全在高峰。

    按 session_model_usage 的行时间加权；只对 DeepSeek 的行加倍，其它 provider 原价。
    行是聚合过的（first_seen→last_seen 可能跨时段），组内按均匀分布近似。
    """
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    rows = conn.execute(
        "SELECT session_id, billing_provider, estimated_cost_usd, first_seen, last_seen"
        " FROM session_model_usage WHERE session_id IN (%s) AND estimated_cost_usd > 0" % marks,
        tuple(ids),
    ).fetchall()
    acc: dict[str, list[float]] = {}
    for sid, provider, cost, start, end in rows:
        item = acc.setdefault(sid, [0.0, 0.0, 0.0])  # all, deepseek, 加权后
        item[0] += float(cost or 0.0)
        if (provider or "").lower() == "deepseek":
            item[1] += float(cost or 0.0)
            item[2] += float(cost or 0.0) * (1.0 + _peak_share(start or 0, end or 0))
    out: dict[str, float] = {}
    for sid, (total, deepseek, weighted) in acc.items():
        out[sid] = (weighted + (total - deepseek)) / total if total > 0 else 1.0
    return out


def _session_spend(session_id: str) -> dict[str, Any]:
    """一个会话花了多少：本行 + 它派生出的子代理会话（递归）。

    Hermes 每轮把估算费用写进 sessions.estimated_cost_usd（美元，按 DeepSeek 官方
    价目），回合结束才落库；子代理是独立一行，parent_session_id 指回来。只读打开，
    不与网关抢写锁。
    """
    db = _hermes_home() / "state.db"
    if not db.is_file():
        return {"ok": False, "error": "no-db", "message": "本机还没有会话库。"}
    try:
        conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=3.0)
    except sqlite3.Error:
        return {"ok": False, "error": "db", "message": "打不开会话库。"}
    try:
        row = conn.execute(
            "SELECT title, source, model, estimated_cost_usd, actual_cost_usd, cost_status,"
            " input_tokens, output_tokens, cache_read_tokens, api_call_count"
            " FROM sessions WHERE id = ?",
            (session_id,),
        ).fetchone()
        if row is None:
            return {"ok": True, "session": None}
        children = conn.execute(
            "WITH RECURSIVE d(id) AS ("
            "  SELECT id FROM sessions WHERE parent_session_id = ? AND source = 'subagent'"
            "  UNION ALL"
            "  SELECT s.id FROM sessions s JOIN d ON s.parent_session_id = d.id"
            "  WHERE s.source = 'subagent'"
            ") SELECT id, estimated_cost_usd, input_tokens, output_tokens, api_call_count"
            " FROM sessions WHERE id IN (SELECT id FROM d)",
            (session_id,),
        ).fetchall()
        multipliers = _peak_multipliers(conn, [session_id] + [c[0] for c in children])
    except sqlite3.Error:
        return {"ok": False, "error": "db", "message": "读会话库失败。"}
    finally:
        conn.close()

    estimated, actual = row[3], row[4]
    if actual is not None:
        own_cost = float(actual)  # provider 报的实际价，不再叠加峰谷
    else:
        own_cost = float(estimated or 0.0) * multipliers.get(session_id, 1.0)
    own_tokens = int(row[6] or 0) + int(row[7] or 0)
    child_cost = sum(float(c[1] or 0.0) * multipliers.get(c[0], 1.0) for c in children)
    child_tokens = sum(int(c[2] or 0) + int(c[3] or 0) for c in children)
    child_count = len(children)
    child_calls = sum(int(c[4] or 0) for c in children)
    return {
        "ok": True,
        "session": {
            "id": session_id,
            "title": row[0] or "",
            "source": row[1] or "",
            "model": row[2] or "",
            "costUsd": round(own_cost, 6),
            "inputTokens": int(row[6] or 0),
            "outputTokens": int(row[7] or 0),
            "cacheReadTokens": int(row[8] or 0),
            "calls": int(row[9] or 0),
            "status": row[5] or "",
        },
        "subagents": {
            "count": child_count,
            "costUsd": round(child_cost, 6),
            "tokens": child_tokens,
            "calls": child_calls,
        },
        "total": {
            "costUsd": round(own_cost + child_cost, 6),
            "tokens": own_tokens + child_tokens,
            "calls": int(row[9] or 0) + child_calls,
        },
    }


@router.get("/session")
def session_spend(id: str = "") -> dict[str, Any]:
    """这个会话（含它派生出的子代理）累计花了多少，供状态栏随会话切换取值。"""
    session_id = (id or "").strip()
    if not session_id or len(session_id) > 200:
        return {"ok": False, "error": "bad-id", "message": "缺少会话标识。"}
    now = time.time()
    cached = _session_cache.get(session_id)
    if cached and now - cached[0] < SESSION_TTL_SECONDS:
        return dict(cached[1], cached=True)
    payload = _session_spend(session_id)
    if payload.get("ok"):
        _session_cache[session_id] = (now, payload)
        if len(_session_cache) > 64:  # 长跑的桌面端不会把内存堆起来
            for key in sorted(_session_cache, key=lambda k: _session_cache[k][0])[:32]:
                _session_cache.pop(key, None)
    return payload


@router.get("/status")
def status() -> dict[str, Any]:
    now = time.time()
    cached = _status_cache.get("payload")
    age = now - float(_status_cache.get("at") or 0)
    if cached and age < STATUS_TTL_SECONDS:
        return dict(cached, cached=True)
    try:
        payload = _collect_status()
    except urllib.error.HTTPError as exc:
        if cached:
            return dict(cached, cached=True, stale=True, message="状态页返回 HTTP %d，先看 %d 秒前的数据。" % (exc.code, int(age)))
        return {"ok": False, "error": "http", "message": "状态页返回 HTTP %d。" % exc.code}
    except urllib.error.URLError:
        if cached:
            return dict(cached, cached=True, stale=True, message="连不上状态页，先看 %d 秒前的数据。" % int(age))
        return {"ok": False, "error": "network", "message": "网络不通，连不上 status.deepseek.com。"}
    except TimeoutError:
        if cached:
            return dict(cached, cached=True, stale=True, message="状态页超时，先看 %d 秒前的数据。" % int(age))
        return {"ok": False, "error": "network", "message": "状态页请求超时。"}
    except (ValueError, json.JSONDecodeError):
        return {"ok": False, "error": "http", "message": "状态页返回的不是合法 JSON。"}
    _status_cache["payload"] = payload
    _status_cache["at"] = now
    return payload
