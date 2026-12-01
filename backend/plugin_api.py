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

# 国务院办公厅公布的法定节假日（含调休连休），按北京时间的日期。周末本来就不算高峰，
# 列出来是为了让「工作日放假」也按谷价。2026 年来自国办发明电〔2025〕7 号，
# 2027 年来自国办发明电〔2026〕10 号；每年 11 月公布次年安排后要补一段。
_HOLIDAYS = frozenset({
    # 2026：元旦 3 天、春节 9 天、清明 3 天、劳动节 5 天、端午 3 天、中秋 3 天、国庆 7 天
    "2026-01-01", "2026-01-02", "2026-01-03", "2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
    "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23", "2026-04-04", "2026-04-05", "2026-04-06", "2026-05-01",
    "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05", "2026-06-19", "2026-06-20", "2026-06-21", "2026-09-25",
    "2026-09-26", "2026-09-27", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06",
    "2026-10-07",
    # 2027：元旦 3 天、春节 9 天、清明 3 天、劳动节 5 天、端午 1 天、中秋 1 天、国庆 7 天
    "2027-01-01", "2027-01-02", "2027-01-03", "2027-02-05", "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-09",
    "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13", "2027-04-03", "2027-04-04", "2027-04-05", "2027-05-01",
    "2027-05-02", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09", "2027-09-15", "2027-10-01", "2027-10-02",
    "2027-10-03", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
})


def _is_peak(ts: float) -> bool:
    d = datetime.fromtimestamp(ts, _BJ_TZ)
    if d.weekday() >= 5:  # 周末全天谷价（调休上班的周末也一样，官方就是这么算的）
        return False
    if d.strftime("%Y-%m-%d") in _HOLIDAYS:  # 法定节假日全天谷价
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

    优先用 messages 表里 assistant 消息的时间分布（每条≈一次 API 调用）判断峰时占比，
    比按 usage 行区间均匀摊准得多——会话常常「峰段猛调、谷段空闲」，均匀摊会把高峰摊没。
    没有消息可依的行（title_generation、cache_warm、background_review）回退到区间均匀近似。
    只对 DeepSeek 的行加倍，其它 provider 原价。
    """
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    rows = conn.execute(
        "SELECT session_id, billing_provider, estimated_cost_usd, first_seen, last_seen"
        " FROM session_model_usage WHERE session_id IN (%s) AND estimated_cost_usd > 0" % marks,
        tuple(ids),
    ).fetchall()
    if not rows:
        return {}
    lo = min(r[3] or 0 for r in rows)
    hi = max(r[4] or 0 for r in rows)
    calls: dict[str, list[float]] = {}
    for sid, ts in conn.execute(
        "SELECT session_id, timestamp FROM messages WHERE session_id IN (%s)"
        " AND role = 'assistant' AND timestamp >= ? AND timestamp <= ?" % marks,
        tuple(ids) + (lo, hi),
    ):
        calls.setdefault(sid, []).append(ts)
    acc: dict[str, list[float]] = {}
    for sid, provider, cost, start, end in rows:
        pts = [t for t in calls.get(sid, ()) if (start or 0) <= t <= (end or 0)]
        share = (sum(1 for t in pts if _is_peak(t)) / len(pts)) if len(pts) >= 2 else _peak_share(start or 0, end or 0)
        item = acc.setdefault(sid, [0.0, 0.0, 0.0])  # all, deepseek, 加权后
        item[0] += float(cost or 0.0)
        if (provider or "").lower() == "deepseek":
            item[1] += float(cost or 0.0)
            item[2] += float(cost or 0.0) * (1.0 + share)
    out: dict[str, float] = {}
    for sid, (total, deepseek, weighted) in acc.items():
        out[sid] = (weighted + (total - deepseek)) / total if total > 0 else 1.0
    return out


_CNY_RATES = {
    # 官方人民币价目（元 / 百万 token）：(缓存命中, 未命中输入, 输出)，均为谷时；峰时 ×2
    "deepseek-flash": (0.02, 1.0, 4.0),
    "deepseek-v4-flash": (0.02, 1.0, 4.0),
    "deepseek-chat": (0.02, 1.0, 4.0),
    "deepseek-reasoner": (0.02, 1.0, 4.0),
    "deepseek-v4-pro": (0.15, 4.5, 13.5),
}


def _cny_rates(model: str) -> Tuple[float, float, float] | None:
    name = (model or "").strip().lower()
    if name in _CNY_RATES:
        return _CNY_RATES[name]
    if "v4-pro" in name or name.endswith("-pro"):
        return _CNY_RATES["deepseek-v4-pro"]
    if name.startswith("deepseek") or not name:
        return _CNY_RATES["deepseek-flash"]
    return None


def _cny_rate(model: str) -> float:
    """DeepSeek 官方人民币价目与美元价目的实际比值（不是外汇牌价）。

    flash：缓存 0.02/0.003、输入 1/0.15、输出 4/0.6 → 6.67；
    v4-pro：0.15/0.022、4.5/0.66、13.5/1.98 → 6.82。
    其它 provider 没有人民币价目，按外汇牌价近似。
    """
    name = (model or "").strip().lower()
    if "v4-pro" in name or name.endswith("-pro"):
        return 6.82
    if name.startswith("deepseek") or not name:
        return 6.67
    return 7.1


_LOG_LINE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+ [A-Z]+ \[(?P<sid>[^\]]+)\][^:]*: "
    r"API call #\d+: model=(?P<model>\S+) provider=(?P<provider>\S+) in=(?P<in>\d+) out=(?P<out>\d+)"
)
_LOG_CACHE = re.compile(r"cache=(\d+)/(\d+)")
_log_state: dict[str, Any] = {"path": "", "offset": 0, "sessions": {}}


def _refresh_log() -> None:
    """增量读 agent.log，把每次 API 调用按官方价目 + 峰谷算成人民币。

    日志一行一次调用，带 session id、时间、in/out 与缓存命中数——比 state.db 的
    会话级聚合精确得多。只认 DeepSeek 行，其它 provider 由 state.db 估算兜底。
    """
    path = _hermes_home() / "logs" / "agent.log"
    try:
        size = path.stat().st_size
    except OSError:
        return
    state = _log_state
    if state["path"] != str(path) or size < state["offset"]:  # 轮转或换文件：重来
        state.update(path=str(path), offset=0, sessions={})
    if size <= state["offset"]:
        return
    try:
        with path.open("rb") as fh:
            fh.seek(state["offset"])
            chunk = fh.read(size - state["offset"])
    except OSError:
        return
    cut = chunk.rfind(b"\n")  # 最后一行可能还没写完，等下次
    if cut < 0:
        return
    body = chunk[: cut + 1]
    state["offset"] += len(body)
    for raw in body.decode("utf-8", "ignore").splitlines():
        m = _LOG_LINE.match(raw)
        if not m or (m.group("provider") or "").lower() != "deepseek":
            continue
        rates = _cny_rates(m.group("model"))
        if not rates:
            continue
        try:
            ts = datetime.strptime(m.group("ts"), "%Y-%m-%d %H:%M:%S").replace(tzinfo=_BJ_TZ).timestamp()
        except ValueError:
            continue
        inp, out = int(m.group("in")), int(m.group("out"))
        cm = _LOG_CACHE.search(raw)
        hit = min(inp, int(cm.group(1))) if cm else 0
        miss = max(0, inp - hit)
        mult = 2.0 if _is_peak(ts) else 1.0
        item = state["sessions"].setdefault(
            m.group("sid"), {"cny": 0.0, "calls": 0, "input": 0, "output": 0, "cache": 0, "days": {}}
        )
        cost = (miss * rates[1] + hit * rates[0] + out * rates[2]) / 1e6 * mult
        item["cny"] += cost
        item["days"][m.group("ts")[:10]] = item["days"].get(m.group("ts")[:10], 0.0) + cost
        item["calls"] += 1
        item["input"] += inp
        item["output"] += out
        item["cache"] += hit


def _log_cost(session_id: str) -> dict[str, Any] | None:
    _refresh_log()
    item = _log_state["sessions"].get(session_id)
    return dict(item) if item else None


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

    rate = _cny_rate(row[2])
    log = _log_cost(session_id)
    if log and log["calls"]:
        own_cny = float(log["cny"])
        price_source = "log"
    elif row[4] is not None:  # provider 报的实际价
        own_cny = float(row[4]) * rate
        price_source = "actual"
    else:
        own_cny = float(row[3] or 0.0) * multipliers.get(session_id, 1.0) * rate
        price_source = "estimate"
    child_cny = 0.0
    child_logged = 0
    for c in children:
        clog = _log_cost(c[0])
        if clog and clog["calls"]:
            child_cny += float(clog["cny"])
            child_logged += 1
        else:
            child_cny += float(c[1] or 0.0) * multipliers.get(c[0], 1.0) * rate
    if children and child_logged < len(children) and price_source == "log":
        price_source = "mixed"
    own_cost = own_cny / rate if rate else 0.0
    child_cost = child_cny / rate if rate else 0.0
    own_tokens = int(row[6] or 0) + int(row[7] or 0)
    child_tokens = sum(int(c[2] or 0) + int(c[3] or 0) for c in children)
    child_count = len(children)
    child_calls = sum(int(c[4] or 0) for c in children)
    return {
        "ok": True,
        "priceSource": price_source,
        "session": {
            "id": session_id,
            "title": row[0] or "",
            "source": row[1] or "",
            "model": row[2] or "",
            "costUsd": round(own_cost, 6),
            "costCny": round(own_cny, 6),
            "inputTokens": int(row[6] or 0),
            "outputTokens": int(row[7] or 0),
            "cacheReadTokens": int(row[8] or 0),
            "calls": int(row[9] or 0),
            "status": row[5] or "",
        },
        "subagents": {
            "count": child_count,
            "costUsd": round(child_cost, 6),
            "costCny": round(child_cny, 6),
            "tokens": child_tokens,
            "calls": child_calls,
        },
        "total": {
            "costUsd": round(own_cost + child_cost, 6),
            "costCny": round(own_cny + child_cny, 6),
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
