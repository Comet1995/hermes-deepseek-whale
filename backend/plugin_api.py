"""余额鲸的后端：读密钥 → 调各厂商账户接口 → 原样交给小鲸鱼。

挂在 <hermes home>/plugins/deepseek-whale/dashboard/ 下，路由前缀
/api/plugins/deepseek-whale/。密钥只在这里用，不进渲染进程。
支持的平台（顺序就是面板里的标签顺序）：

- deepseek：GET https://api.deepseek.com/user/balance，key = DEEPSEEK_API_KEY
- xiaomi  ：GET https://api.xiaomimimo.com/v1/platform/balance，key = XIAOMI_API_KEY / MIMO_API_KEY

两家的响应字段不一样（DeepSeek 是 total/granted/topped_up，小米是
cash/gift/frozen/credit/total_available），这里统一成同一套字段再返回，
前端只按一套结构渲染。

接口：
- GET /ping        —— 探活：各平台有没有密钥、密钥从哪来
- GET /balances    —— 一次取回所有平台的余额（新前端用这个）
- GET /balance     —— 单平台余额（旧前端兼容，?provider=deepseek|xiaomi）
- GET /status      —— DeepSeek 服务状态（status.deepseek.com，无需密钥）
- GET /session     —— 某个会话花了多少，按平台、按模型拆开
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Tuple

from fastapi import APIRouter

router = APIRouter()

TIMEOUT_SECONDS = 12.0

# 平台登记表：加一家新厂商只改这里 + 下面的余额归一化 + 单价表。
PROVIDERS: dict[str, dict[str, Any]] = {
    "deepseek": {
        "label": "DeepSeek",
        "url": "https://api.deepseek.com/user/balance",
        "keys": ("DEEPSEEK_API_KEY",),
    },
    "xiaomi": {
        "label": "小米 MiMo",
        "url": "https://api.xiaomimimo.com/v1/platform/balance",
        "keys": ("XIAOMI_API_KEY", "MIMO_API_KEY"),
    },
}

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


def _key_from_dotenv(names: tuple[str, ...]) -> str:
    path = _hermes_home() / ".env"
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return ""
    for line in text.splitlines():
        for name in names:
            match = re.match(r"^\s*(?:export\s+)?" + name + r"\s*[:=]\s*(.+?)\s*$", line)
            if not match:
                continue
            value = match.group(1).strip().strip('"').strip("'")
            if value:
                return value
    return ""


def _api_key(provider: str = "deepseek") -> Tuple[str, str]:
    """(密钥, 来源)。来源是给人看的中文。"""
    names = PROVIDERS.get(provider, {}).get("keys", ())
    for name in names:  # 环境变量优先（Hermes 启动时会把 .env 读进来）
        key = (os.environ.get(name) or "").strip()
        if key:
            return key, "环境变量"
    key = _key_from_dotenv(names)
    if key:
        return key, ".env"
    return "", ""


def _fetch_balance(url: str, key: str) -> dict:
    request = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
        method="GET",
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        return json.loads(response.read().decode("utf-8", errors="replace"))


def _normalize_balance(provider: str, body: dict) -> dict[str, Any]:
    """把两家的余额字段统一成一套。金额保持字符串（两位小数），前端自己决定精度。"""
    info = (body.get("balance_infos") or [{}])[0]
    if provider == "xiaomi":
        total = info.get("total_available") or info.get("cash_balance") or "0.00"
        return {
            "provider": provider,
            "label": PROVIDERS[provider]["label"],
            "ok": True,
            "currency": info.get("currency") or "CNY",
            "total": str(total),
            "cash": str(info.get("cash_balance") or "0.00"),
            "gift": str(info.get("gift_balance") or "0.00"),
            "frozen": str(info.get("frozen_balance") or "0.00"),
            "creditLimit": str(info.get("credit_limit") or "0.00"),
            "creditAvailable": str(info.get("credit_available") or "0.00"),
            "available": body.get("is_available") is not False,
        }
    total = info.get("total_balance") or "0.00"
    return {
        "provider": provider,
        "label": PROVIDERS[provider]["label"],
        "ok": True,
        "currency": info.get("currency") or "CNY",
        "total": str(total),
        "cash": str(info.get("topped_up_balance") or "0.00"),
        "gift": str(info.get("granted_balance") or "0.00"),
        "frozen": "0.00",
        "creditLimit": "0.00",
        "creditAvailable": "0.00",
        "available": body.get("is_available") is not False,
    }


def _provider_balance(provider: str) -> dict[str, Any]:
    label = PROVIDERS.get(provider, {}).get("label", provider)
    key, source = _api_key(provider)
    if not key:
        names = " / ".join(PROVIDERS.get(provider, {}).get("keys", ()))
        return {
            "provider": provider,
            "label": label,
            "ok": False,
            "error": "no_key",
            "message": "Hermes 的 .env 里没有 %s。" % (names or "密钥"),
            "keySource": "",
        }
    try:
        body = _fetch_balance(PROVIDERS[provider]["url"], key)
    except urllib.error.HTTPError as exc:
        code = exc.code
        if code in (401, 403):
            return {"provider": provider, "label": label, "ok": False, "error": "auth",
                    "message": "密钥无效或没有权限（HTTP %d）。" % code, "keySource": source}
        return {"provider": provider, "label": label, "ok": False, "error": "http",
                "message": "%s 返回 HTTP %d。" % (label, code), "keySource": source}
    except urllib.error.URLError:
        return {"provider": provider, "label": label, "ok": False, "error": "network",
                "message": "网络不通，连不上 %s。" % label, "keySource": source}
    except TimeoutError:
        return {"provider": provider, "label": label, "ok": False, "error": "network",
                "message": "请求超时。", "keySource": source}
    except (ValueError, json.JSONDecodeError):
        return {"provider": provider, "label": label, "ok": False, "error": "http",
                "message": "%s 返回的不是合法 JSON。" % label, "keySource": source}
    if not isinstance(body.get("balance_infos"), list) or not body["balance_infos"]:
        return {"provider": provider, "label": label, "ok": False, "error": "http",
                "message": "%s 没有返回余额字段。" % label, "keySource": source}
    item = _normalize_balance(provider, body)
    item["keySource"] = source
    item["fetchedAt"] = int(time.time())
    return item


@router.get("/ping")
def ping() -> dict:
    out = {}
    for provider in PROVIDERS:
        key, source = _api_key(provider)
        out[provider] = {"has_key": bool(key), "key_source": source}
    first = out.get("deepseek", {})
    return {
        "ok": True,
        "has_key": bool(first.get("has_key")),
        "key_source": first.get("key_source") or "",
        "providers": out,
        "home": str(_hermes_home()),
    }


@router.get("/balances")
def balances() -> dict[str, Any]:
    """一次取回所有平台的余额。某一家失败只让那一家 ok=false，不影响另一家。"""
    rows = [_provider_balance(provider) for provider in PROVIDERS]
    return {"ok": True, "providers": rows, "fetchedAt": int(time.time())}


@router.get("/balance")
def balance(provider: str = "deepseek") -> dict[str, Any]:
    """单平台余额。旧前端只会调 /balance（不带参数），默认走 DeepSeek。

    返回里同时带旧形状的 body（DeepSeek 字段名），这样网关先重启、插件后热加载的
    几秒里，旧前端也不会把余额显示成 0。
    """
    pid = (provider or "deepseek").strip().lower()
    if pid not in PROVIDERS:
        return {"ok": False, "error": "bad-provider", "message": "没有这个平台：%s。" % pid}
    row = _provider_balance(pid)
    if not row.get("ok"):
        return dict(row, key_source=row.get("keySource", ""))
    legacy_body = {
        "is_available": bool(row.get("available", True)),
        "balance_infos": [
            {
                "currency": row.get("currency", "CNY"),
                "total_balance": row.get("total"),
                "granted_balance": row.get("gift"),
                "topped_up_balance": row.get("cash"),
                "cash_balance": row.get("cash"),
                "gift_balance": row.get("gift"),
                "frozen_balance": row.get("frozen"),
                "credit_limit": row.get("creditLimit"),
                "credit_available": row.get("creditAvailable"),
                "total_available": row.get("total"),
            }
        ],
    }
    return {
        "ok": True,
        "provider": pid,
        "balance": row,
        "body": legacy_body,
        "key_source": row.get("keySource", ""),
    }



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


def _peak_detail(conn: sqlite3.Connection, ids: list[str]) -> dict[tuple[str, str], dict[str, float]]:
    """{(会话, 平台): {"cost": 会话库里的美元估算, "mult": 峰谷倍率}}。

    峰谷只对 DeepSeek 有意义（小米价格全天一样），小米行倍率恒为 1。
    峰时占比优先用 messages 表里 assistant 消息的时间分布（每条≈一次 API 调用），
    没有消息可依的行（title_generation、cache_warm、background_review）回退到区间均匀近似。
    """
    if not ids:
        return {}
    marks = ", ".join("?" * len(ids))
    rows = conn.execute(
        "SELECT session_id, billing_provider, model, estimated_cost_usd, first_seen, last_seen"
        " FROM session_model_usage WHERE session_id IN (%s)" % marks,
        tuple(ids),
    ).fetchall()
    if not rows:
        return {}
    lo = min(r[4] or 0 for r in rows)
    hi = max(r[5] or 0 for r in rows)
    calls: dict[str, list[float]] = {}
    for sid, ts in conn.execute(
        "SELECT session_id, timestamp FROM messages WHERE session_id IN (%s)"
        " AND role = 'assistant' AND timestamp >= ? AND timestamp <= ?" % marks,
        tuple(ids) + (lo, hi),
    ):
        calls.setdefault(sid, []).append(ts)
    acc: dict[tuple[str, str], list[float]] = {}
    for sid, provider, model, cost, start, end in rows:
        pid = _provider_of(provider or "", model or "")
        pts = [t for t in calls.get(sid, ()) if (start or 0) <= t <= (end or 0)]
        share = (sum(1 for t in pts if _is_peak(t)) / len(pts)) if len(pts) >= 2 else _peak_share(start or 0, end or 0)
        mult = (1.0 + share) if pid == "deepseek" else 1.0
        item = acc.setdefault((sid, pid), [0.0, 0.0])
        item[0] += float(cost or 0.0)
        item[1] += float(cost or 0.0) * mult
    out: dict[tuple[str, str], dict[str, float]] = {}
    for key, (cost, weighted) in acc.items():
        out[key] = {"cost": cost, "mult": (weighted / cost) if cost > 0 else 1.0}
    return out


def _peak_multipliers(conn: sqlite3.Connection, ids: list[str]) -> dict[str, float]:
    """每个会话的费用倍率：1 = 全在谷时，2 = 全在高峰（各平台按费用加权）。"""
    detail = _peak_detail(conn, ids)
    acc: dict[str, list[float]] = {}
    for (sid, _pid), item in detail.items():
        pair = acc.setdefault(sid, [0.0, 0.0])
        pair[0] += item["cost"]
        pair[1] += item["cost"] * item["mult"]
    return {sid: (weighted / cost if cost > 0 else 1.0) for sid, (cost, weighted) in acc.items()}


_DEEPSEEK_RATES = {
    # 官方人民币价目（元 / 百万 token）：(缓存命中, 未命中输入, 输出)，均为谷时；峰时 ×2
    "deepseek-flash": (0.02, 1.0, 4.0),
    "deepseek-v4-flash": (0.02, 1.0, 4.0),
    "deepseek-chat": (0.02, 1.0, 4.0),
    "deepseek-reasoner": (0.02, 1.0, 4.0),
    "deepseek-v4-pro": (0.15, 4.5, 13.5),
}

# 小米 MiMo（mimo.mi.com/docs/zh-CN/price，2026-11-18 更新）。
# v2.5 与 v2.6 同价；没有峰谷，全天一个价。v2-pro / v2-omni 官方未随 v2.5 调价、
# 现价目表已不列，按 pro 同价兜底（标「估算」，宁可略高不报 0）。
_XIAOMI_RATES = {
    "mimo-v2.6-pro": (0.025, 3.0, 6.0),
    "mimo-v2.6-flash": (0.02, 1.0, 2.0),
    "mimo-v2.6-pro-ultraspeed": (0.25, 30.0, 60.0),
    "mimo-v2.5-pro": (0.025, 3.0, 6.0),
    "mimo-v2.5": (0.02, 1.0, 2.0),
    "mimo-v2.5-pro-ultraspeed": (0.25, 30.0, 60.0),
}

_CNY_RATES = _DEEPSEEK_RATES  # 旧名字，避免外部引用断掉


def _provider_of(provider: str, model: str) -> str:
    """provider 字段缺失/不认识的，按模型名前缀猜（老会话行有过空 provider）。"""
    p = (provider or "").strip().lower()
    if p in PROVIDERS:
        return p
    name = (model or "").strip().lower()
    if name.startswith("mimo"):
        return "xiaomi"
    if name.startswith("deepseek"):
        return "deepseek"
    return p


def _rates_for(provider: str, model: str) -> Tuple[float, float, float] | None:
    """(缓存命中, 未命中输入, 输出) 元/百万 token；查不到的模型返回 None。"""
    pid = _provider_of(provider, model)
    name = (model or "").strip().lower()
    if pid == "deepseek":
        if name in _DEEPSEEK_RATES:
            return _DEEPSEEK_RATES[name]
        if "v4-pro" in name or name.endswith("-pro"):
            return _DEEPSEEK_RATES["deepseek-v4-pro"]
        if name.startswith("deepseek") or not name:
            return _DEEPSEEK_RATES["deepseek-flash"]
        return None
    if pid == "xiaomi":
        if name in _XIAOMI_RATES:
            return _XIAOMI_RATES[name]
        if "ultraspeed" in name:
            return _XIAOMI_RATES["mimo-v2.6-pro-ultraspeed"]
        if "pro" in name:
            return _XIAOMI_RATES["mimo-v2.6-pro"]
        if name.startswith("mimo"):
            return _XIAOMI_RATES["mimo-v2.6-flash"]
    return None


def _cny_rates(model: str) -> Tuple[float, float, float] | None:
    """兼容旧调用：只按 DeepSeek 价目查。"""
    return _rates_for("deepseek", model)


def _cny_rate(model: str) -> float:
    """人民币价目 ÷ 美元价目的实际比值（不是外汇牌价），只用于 USD 估算值折人民币。"""
    name = (model or "").strip().lower()
    if name.startswith("mimo"):
        # 海外价：pro 0.435/0.87 ↔ 3/6 元；flash 0.14/0.28 ↔ 1/2 元
        return 6.90 if "pro" in name else 7.14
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
_log_state: dict[str, Any] = {"path": "", "offset": 0, "ino": 0, "sessions": {}}
_log_lock = threading.Lock()  # FastAPI 的同步路由跑在线程池，日志解析必须串行


def _stat(path: Path) -> tuple[int, int]:
    """(inode, 字节数)；取不到时给 (0, 0)。inode 用来认出「原文件被改名成 .1」。"""
    try:
        st = path.stat()
    except OSError:
        return 0, 0
    return int(getattr(st, "st_ino", 0) or 0), int(st.st_size)


def _rotated_logs(path: Path) -> list[Path]:
    """agent.log.3 / .2 / .1，按旧到新（N 从大到小）。"""
    found: list[tuple[int, Path]] = []
    for item in path.parent.glob(path.name + ".*"):
        tail = item.name[len(path.name) + 1:]
        if tail.isdigit():
            found.append((int(tail), item))
    found.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in found]


def _new_log_entry() -> dict:
    return {
        "cny": 0.0, "calls": 0, "input": 0, "output": 0, "cache": 0,
        "days": {}, "points": [], "providers": {}, "models": {},
    }


def _bump(entry: dict, day: str, cost: float, inp: int, out: int, hit: int,
          model: str = "", provider: str = "") -> None:
    """把一次调用同时累加进会话总账、平台分账、模型分账。"""
    entry["cny"] += cost
    entry["calls"] += 1
    entry["input"] += inp
    entry["output"] += out
    entry["cache"] += hit
    entry["days"][day] = entry["days"].get(day, 0.0) + cost
    if provider:
        pv = entry["providers"].setdefault(provider, _new_log_entry())
        pv["cny"] += cost
        pv["calls"] += 1
        pv["input"] += inp
        pv["output"] += out
        pv["cache"] += hit
        pv["days"][day] = pv["days"].get(day, 0.0) + cost
        mv = pv["models"].setdefault(model or "未知模型", {"cny": 0.0, "calls": 0, "input": 0, "output": 0})
        mv["cny"] += cost
        mv["calls"] += 1
        mv["input"] += inp
        mv["output"] += out
    if model:
        mm = entry["models"].setdefault(model, {"cny": 0.0, "calls": 0, "provider": provider})
        mm["cny"] += cost
        mm["calls"] += 1


def _ingest(body: bytes) -> None:
    """把一段完整的日志行累加进内存账本。

    一行一次 API 调用，带 model / provider / in / out / cache。DeepSeek 与小米都收，
    各按各的人民币价目算；DeepSeek 再按峰谷 ×2，小米没有峰谷。
    """
    for raw in body.decode("utf-8", "ignore").splitlines():
        m = _LOG_LINE.match(raw)
        if not m:
            continue
        provider = _provider_of(m.group("provider"), m.group("model"))
        rates = _rates_for(provider, m.group("model"))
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
        mult = 2.0 if provider == "deepseek" and _is_peak(ts) else 1.0
        cost = (miss * rates[1] + hit * rates[0] + out * rates[2]) / 1e6 * mult
        item = _log_state["sessions"].setdefault(m.group("sid"), _new_log_entry())
        item["points"].append((ts, cost))
        _bump(item, m.group("ts")[:10], cost, inp, out, hit,
              model=m.group("model"), provider=provider)



def _consume(path: Path, start: int, limit: int) -> int:
    """读 [start, limit) 里的完整行，返回新 offset；最后一行没写完就留给下次。"""
    if limit <= start:
        return start
    try:
        with path.open("rb") as fh:
            fh.seek(start)
            chunk = fh.read(limit - start)
    except OSError:
        return start
    cut = chunk.rfind(b"\n")
    if cut < 0:
        return start
    _ingest(chunk[: cut + 1])
    return start + cut + 1


def _refresh_log() -> None:
    with _log_lock:  # 并发请求同时读会重复累加、把 offset 冲乱
        _refresh_log_locked()


def _refresh_log_locked() -> None:
    """增量读 agent.log，把每次 API 调用按官方价目 + 峰谷算成人民币。

    日志一行一次调用，带 session id、时间、in/out 与缓存命中数——比 state.db 的
    会话级聚合精确得多。只认 DeepSeek 行，其它 provider 由 state.db 估算兜底。

    日志满 5 MB 会轮转（config.yaml logging.backup_count = 3）。网关重启或日志轮转后
    如果只读当前 agent.log，会把之前的调用全丢掉（本会话金额偏少就是这么来的），所以：
    - 进程刚起：agent.log.3/.2/.1 按旧→新整份补读一遍，再读当前文件；
    - 读到一半碰上轮转：旧文件已改名成 agent.log.1，从上次 offset 接着读完它的尾巴，
      再从头读新的 agent.log。用 inode 确认 .1 就是刚才那个文件，避免把清空当轮转。
    """
    path = _hermes_home() / "logs" / "agent.log"
    ino, size = _stat(path)
    if not size:
        return
    state = _log_state
    if state["path"] != str(path):
        state.update(path=str(path), offset=0, ino=ino, sessions={})
        for old in _rotated_logs(path):
            _, old_size = _stat(old)
            if old_size:
                _consume(old, 0, old_size)
        state["offset"] = _consume(path, 0, size)
        state["ino"] = ino
        return
    if size < state["offset"]:
        rotated = path.with_name(path.name + ".1")
        r_ino, r_size = _stat(rotated)
        if r_size > state["offset"] and (not state["ino"] or r_ino == state["ino"]):
            _consume(rotated, state["offset"], r_size)
        state["offset"] = _consume(path, 0, size)
        state["ino"] = ino
        return
    if size > state["offset"]:
        state["offset"] = _consume(path, state["offset"], size)
    state["ino"] = ino


def _log_cost(session_id: str) -> dict[str, Any] | None:
    _refresh_log()
    item = _log_state["sessions"].get(session_id)
    return dict(item) if item else None


def _lineage_ids(conn: sqlite3.Connection, session_id: str) -> list[str]:
    """压缩/继续拆出去的祖先会话：用户眼里还是同一个会话，费用要合在一起。

    只在「子会话继承了历史转录」时合并（messages 最早时间早于子会话创建时间），
    避免把 /branch 出来的另一条对话也算进来。
    """
    inherited = conn.execute("SELECT min(timestamp) FROM messages WHERE session_id = ?", (session_id,)).fetchone()
    started = conn.execute("SELECT started_at FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if not inherited or inherited[0] is None or not started or inherited[0] >= (started[0] or 0):
        return []
    out: list[str] = []
    cur = session_id
    for _ in range(10):
        row = conn.execute("SELECT parent_session_id FROM sessions WHERE id = ?", (cur,)).fetchone()
        if not row or not row[0]:
            break
        cur = row[0]
        out.append(cur)
    return out


def _new_bucket() -> dict:
    return {"cny": 0.0, "calls": 0, "tokens": 0, "today": 0.0, "today_ok": True, "models": {}}


def _bucket(acc: dict, provider: str) -> dict:
    item = acc.get(provider)
    if item is None:
        item = _new_bucket()
        acc[provider] = item
    return item


def _bucket_model(bucket: dict, model: str) -> dict:
    item = bucket["models"].get(model)
    if item is None:
        item = {"model": model, "costCny": 0.0, "calls": 0, "tokens": 0}
        bucket["models"][model] = item
    return item


def _merge_bucket(dst: dict, src: dict) -> None:
    dst["cny"] += src["cny"]
    dst["calls"] += src["calls"]
    dst["tokens"] += src["tokens"]
    dst["today"] += src["today"]
    dst["today_ok"] = dst["today_ok"] and src["today_ok"]
    for model, mv in src["models"].items():
        d = _bucket_model(dst, model)
        d["costCny"] += mv["costCny"]
        d["calls"] += mv["calls"]
        d["tokens"] += mv["tokens"]


def _session_spend(session_id: str) -> dict[str, Any]:
    """一个会话花了多少：本行 + 压缩链上的祖先 + 它派生出的子代理，按平台与模型拆开。

    钱的来源分两层：
    - agent.log 逐次记录（model / provider / in / out / cache）→ 按各家人民币价目逐次算，最准；
    - state.db 的 session_model_usage（会话级聚合，按平台+模型分行）→ 日志覆盖不到的老会话，
      用行里的 token 数 × 同一张价目表算；查不到价目的模型才退回 estimated_cost_usd × 比值。
    子代理是独立一行，parent_session_id 指回来；只读打开，不与网关抢写锁。
    """
    _refresh_log()
    today_key = datetime.now(_BJ_TZ).strftime("%Y-%m-%d")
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
        ancestors = _lineage_ids(conn, session_id)
        ids = [session_id] + [c[0] for c in children] + ancestors
        marks = ", ".join("?" * len(ids))
        usage = conn.execute(
            "SELECT session_id, billing_provider, model,"
            " SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens),"
            " SUM(estimated_cost_usd), SUM(api_call_count)"
            " FROM session_model_usage WHERE session_id IN (%s)"
            " GROUP BY session_id, billing_provider, model" % marks,
            tuple(ids),
        ).fetchall()
        peak = _peak_detail(conn, ids)
    except sqlite3.Error:
        return {"ok": False, "error": "db", "message": "读会话库失败。"}
    finally:
        conn.close()

    # 1) 逐次日志（精确）：每个平台、每个模型都分开累加
    per_sid: dict[str, dict] = {sid: {} for sid in ids}
    log_hits = 0
    for sid in ids:
        entry = _log_state["sessions"].get(sid)
        if not entry or not entry.get("calls"):
            continue
        log_hits += 1
        for pid, pv in (entry.get("providers") or {}).items():
            b = _bucket(per_sid[sid], pid)
            b["cny"] += float(pv.get("cny") or 0.0)
            b["calls"] += int(pv.get("calls") or 0)
            b["tokens"] += int(pv.get("input") or 0) + int(pv.get("output") or 0)
            days = pv.get("days") or {}
            if days:
                b["today"] += float(days.get(today_key, 0.0))
            else:  # 旧进程缓存下来的条目可能没有 days：宁可只显示合计，也不报一个假的「今天 0」
                b["today_ok"] = False
            for model, mv in (pv.get("models") or {}).items():
                d = _bucket_model(b, model)
                d["costCny"] += float(mv.get("cny") or 0.0)
                d["calls"] += int(mv.get("calls") or 0)
                d["tokens"] += int(mv.get("input") or 0) + int(mv.get("output") or 0)

    # 2) 会话库兜底：这个平台没有逐次记录时（老会话、或日志里没有的那一家）
    used_db = False
    for sid, provider, model, tin, tout, tcache, est, calls in usage:
        pid = _provider_of(provider or "", model or "")
        have = per_sid.get(sid, {}).get(pid)
        if have and have["calls"]:
            continue  # 这个平台已有逐次记录，别重复累加
        tin, tout, tcache = int(tin or 0), int(tout or 0), int(tcache or 0)
        rates = _rates_for(pid, model or "")
        mult = (peak.get((sid, pid)) or {}).get("mult", 1.0)
        if rates:
            cost = (tin * rates[1] + tcache * rates[0] + tout * rates[2]) / 1e6 * mult
        else:
            cost = float(est or 0.0) * _cny_rate(model or "")
        b = _bucket(per_sid[sid], pid or "其它")
        b["cny"] += cost
        b["calls"] += int(calls or 0)
        b["tokens"] += tin + tout + tcache
        b["today_ok"] = False
        used_db = True
        d = _bucket_model(b, model or "未知模型")
        d["costCny"] += cost
        d["calls"] += int(calls or 0)
        d["tokens"] += tin + tout + tcache

    own: dict = {}
    for pid, b in per_sid[session_id].items():
        _merge_bucket(_bucket(own, pid), b)
    for aid in ancestors:  # 压缩链上的祖先也算同一个会话
        for pid, b in per_sid[aid].items():
            _merge_bucket(_bucket(own, pid), b)
    kids: dict = {}
    for c in children:
        for pid, b in per_sid[c[0]].items():
            _merge_bucket(_bucket(kids, pid), b)
    combined: dict = {}
    for src in (own, kids):
        for pid, b in src.items():
            _merge_bucket(_bucket(combined, pid), b)

    def _sum(acc: dict, key: str) -> float:
        return sum(float(b[key]) for b in acc.values())

    def _today(acc: dict) -> float | None:
        if not acc:
            return 0.0
        if all(b["today_ok"] for b in acc.values()):
            return sum(float(b["today"]) for b in acc.values())
        return None

    own_cny = _sum(own, "cny")
    child_cny = _sum(kids, "cny")
    own_tokens = int(_sum(own, "tokens"))
    child_tokens = int(_sum(kids, "tokens"))
    own_calls = int(_sum(own, "calls"))
    child_calls = int(_sum(kids, "calls"))
    own_today = _today(own)
    child_today = _today(kids)
    total_today = (own_today + child_today) if own_today is not None and child_today is not None else None

    def _label(pid: str) -> str:
        return PROVIDERS.get(pid, {}).get("label", pid or "其它")

    by_provider: list[dict] = []
    for pid, b in sorted(combined.items(), key=lambda kv: -kv[1]["cny"]):
        if b["calls"] <= 0 and b["cny"] <= 0:
            continue
        models = [
            {"model": m["model"], "costCny": round(m["costCny"], 6),
             "calls": int(m["calls"]), "tokens": int(m["tokens"])}
            for m in sorted(b["models"].values(), key=lambda x: -x["costCny"])
        ]
        by_provider.append(
            {
                "provider": pid or "其它",
                "label": _label(pid),
                "costCny": round(b["cny"], 6),
                "costCnyToday": round(b["today"], 6) if b["today_ok"] else None,
                "calls": int(b["calls"]),
                "tokens": int(b["tokens"]),
                "models": models,
            }
        )

    if not used_db:
        price_source = "log"
    elif log_hits:
        price_source = "mixed"
    else:
        price_source = "estimate"
    rate = _cny_rate(row[2])
    own_cost = own_cny / rate if rate else 0.0
    child_cost = child_cny / rate if rate else 0.0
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
            "calls": own_calls,
            "status": row[5] or "",
        },
        "subagents": {
            "count": len(children),
            "costUsd": round(child_cost, 6),
            "costCny": round(child_cny, 6),
            "tokens": child_tokens,
            "calls": child_calls,
        },
        "total": {
            "costUsd": round(own_cost + child_cost, 6),
            "costCny": round(own_cny + child_cny, 6),
            "costCnyToday": round(total_today, 6) if total_today is not None else None,
            "tokens": own_tokens + child_tokens,
            "calls": own_calls + child_calls,
            "providers": [p["provider"] for p in by_provider],
        },
        # 按平台拆开：前端每个标签只取自己那一份，模型名也从这里带出去
        "byProvider": by_provider,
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
