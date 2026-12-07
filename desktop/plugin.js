/**
 * 余额鲸 —— Hermes 桌面插件（DeepSeek + 小米 MiMo）
 *
 * 把 DSH 上那只「住在界面右下角的小鲸鱼」搬到 Hermes：
 * - 状态栏右侧一只小鲸鱼 + 当前平台的余额，60 秒自动刷新，点开是明细面板
 * - 面板顶部两个标签：DeepSeek / 小米 MiMo，整个面板跟着标签切换（余额、今日已用、
 *   本会话花费、服务状态都只显示当前这一家的）
 * - 本会话花费按会话自动识别用了哪些模型，并分别算到各自平台上
 * - 余额变化 / 每一轮消耗时，让核心宠物替它冒个泡（ctx.pet.say）
 * - 余额过低、今日预算超了，弹一次提醒
 *
 * 取数：优先走后端 /api/plugins/deepseek-whale/balances（密钥从 Hermes 的 .env 读，
 * 不落到窗口里）；后端没挂上时，退回「设置里手填的密钥 + 窗口直接请求」。
 *
 * 纯 ESM，加载时不编译：UI 一律用 jsx()/jsxs()，不能写 JSX 语法。
 * 只允许 import '@hermes/plugin-sdk' / 'react' / 'react/jsx-runtime'。
 */

import {
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  atom,
  cn,
  haptic,
  host,
  PALETTE_AREA,
  useQuery,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { Fragment, useEffect, useRef, useState } from 'react'

const ID = 'deepseek-whale'
const NAME = '余额鲸'
const BALANCE_URL = 'https://api.deepseek.com/user/balance'
const XIAOMI_BALANCE_URL = 'https://api.xiaomimimo.com/v1/platform/balance'
const BJ_OFFSET = 8 * 3600 * 1000
const KEEP_DAYS = 120
const KEEP_SAMPLES = 400

/** 面板里的标签：顺序就是显示顺序，整个面板跟着切换。 */
const TABS = [
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'xiaomi', label: '小米 MiMo' }
]
const TAB_IDS = TABS.map((t) => t.id)

function tabLabel(id) {
  const hit = TABS.find((t) => t.id === id)
  return hit ? hit.label : id
}

const DEFAULTS = {
  activeTab: 'deepseek', // 当前看哪一家：面板标签与状态栏数字都跟着它
  warnBelow: 5, // 余额低于这个数提醒（0 = 不提醒），两家各自判断
  budget: 0, // 今天两家合计用超这个数提醒（0 = 不提醒）
  intervalSec: 60, // 自动刷新间隔
  petBubbles: true, // 余额变化时让宠物冒泡
  turnBubbles: true, // 每轮消耗冒泡
  statusWatch: true, // 服务出故障时弹一次提醒
  apiKey: '', // 后端不可用时的兜底密钥（DeepSeek）
  xiaomiKey: '' // 后端不可用时的兜底密钥（小米）
}


/* 服务状态（status.deepseek.com）。颜色只用主题变量，不写死色值。 */
const STATE_TEXT = {
  operational: '一切正常',
  degraded: '部分降级',
  partial_outage: '部分中断',
  full_outage: '大面积中断',
  maintenance: '维护中'
}

const STATE_COLOR = {
  operational: 'var(--ui-green)',
  degraded: 'var(--ui-yellow)',
  maintenance: 'var(--ui-blue)',
  partial_outage: 'var(--ui-orange)',
  full_outage: 'var(--ui-red)'
}

/** 插件的命令行实例，register() 时注入；组件里只读不写。 */
let ctxRef = null
/** 设置（响应式），任何组件都能 useValue。 */
const settingsAtom = atom({ ...DEFAULTS })
/** 账本（响应式）：两家各一本，余额下降按平台分别记。 */
const EMPTY_LEDGER = () => ({ last: null, days: {}, recent: [], alerts: {} })
const ledgersAtom = atom({ deepseek: EMPTY_LEDGER(), xiaomi: EMPTY_LEDGER() })
/** 角色图（data URL，来自插件自己的数据文件夹）；空 = 用内置手绘鲸鱼。 */
const avatarAtom = atom('')

/* ────────────────────────── 数字与时间 ────────────────────────── */

function num(v) {
  const n = typeof v === 'number' ? v : Number(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''))
  return Number.isFinite(n) ? n : 0
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6
}

/** ¥12.40 这种；digits=2 就是账本口径。 */
function money(v, digits = 2) {
  const n = num(v)
  return '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** 大数字用「12.4 万」更好读。 */
function tokens(v) {
  const n = num(v)
  if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿'
  if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万'
  return String(Math.round(n))
}

/** 后端直接给人民币（按 DeepSeek 官方价目折算）；这个汇率只在后端还是旧版时兜底。 */
const CNY_PER_USD = 7.1

/** 小额也要看得出差别：一元以上两位，一元以下三位。 */
function yuan(v) {
  const n = num(v)
  return money(n, Math.abs(n) >= 1 ? 2 : 3)
}

/** 北京时间墙钟分量（中国无夏令时，固定 +8）。 */
function bjParts(ts) {
  const d = new Date(ts + BJ_OFFSET)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    dow: d.getUTCDay()
  }
}

/** 某天的北京时间 hh:mm 对应的毫秒时间戳（dayOffset 以今天为 0）。 */
function bjStamp(ts, dayOffset, hh, mm) {
  const p = bjParts(ts)
  return Date.UTC(p.y, p.m - 1, p.d + dayOffset, hh - 8, mm)
}

function dayKey(ts) {
  const p = bjParts(ts)
  return p.y + '-' + String(p.m).padStart(2, '0') + '-' + String(p.d).padStart(2, '0')
}

function dayKeyOffset(baseKey, offset) {
  const [y, m, d] = baseKey.split('-').map(Number)
  const t = Date.UTC(y, m - 1, d + offset, 4, 0) // 北京时间 12:00，避开边界
  return dayKey(t)
}

/** 峰谷：工作日 9–12、14–18 是高峰；周末全天谷价（2026-08-23 起）。 */
function peakInfo(ts = Date.now()) {
  const p = bjParts(ts)
  const minutes = p.hh * 60 + p.mm
  const weekend = p.dow === 0 || p.dow === 6
  if (!weekend) {
    if (minutes >= 9 * 60 && minutes < 12 * 60) {
      return { peak: true, until: bjStamp(ts, 0, 12, 0), text: '高峰' }
    }
    if (minutes >= 14 * 60 && minutes < 18 * 60) {
      return { peak: true, until: bjStamp(ts, 0, 18, 0), text: '高峰' }
    }
  }
  for (let i = 0; i < 8; i += 1) {
    const probe = bjParts(bjStamp(ts, i, 12, 0))
    if (probe.dow === 0 || probe.dow === 6) continue
    for (const hour of [9, 14]) {
      const at = bjStamp(ts, i, hour, 0)
      if (at > ts) return { peak: false, until: at, text: '谷时' }
    }
  }
  return { peak: false, until: ts + 3600 * 1000, text: '谷时' }
}

function fmtSpan(ms) {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h <= 0) return m + ' 分钟'
  if (m === 0) return h + ' 小时'
  return h + ' 小时 ' + m + ' 分'
}

function ago(ts) {
  if (!ts) return ''
  const min = Math.round((Date.now() - ts) / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return min + ' 分钟前'
  const hour = Math.round(min / 60)
  if (hour < 24) return hour + ' 小时前'
  return Math.round(hour / 24) + ' 天前'
}

/* ────────────────────────── 鲸鱼 ────────────────────────── */

const WHALE_BIG = [
  jsx('defs', {
    children: jsxs('linearGradient', {
      id: 'dw-body',
      x1: '0',
      y1: '0',
      x2: '0',
      y2: '1',
      children: [
        jsx('stop', { offset: '0', stopColor: 'var(--ui-accent)' }),
        jsx('stop', { offset: '1', stopColor: 'color-mix(in oklab, var(--ui-accent) 55%, white)' })
      ]
    })
  }, 'defs'),
  jsx('path', {
    d: 'M10 18.6 2.4 15.2c-.5 2.4.1 4.8 1.7 6.8L10 20.4z',
    fill: 'color-mix(in oklab, var(--ui-accent) 70%, black)'
  }, 'tail'),
  jsx('path', {
    d: 'M29.8 17.9c0 4.7-4.8 8.5-10.7 8.5-4.2 0-7.8-2-9.5-4.9-1.6.5-3 1.5-4 2.9-.7-2.4-.3-4.7 1.1-6.6-1.2-1.2-1.9-2.7-2.1-4.3 2.3.4 4.3 1.6 5.7 3.4 1.8-2.2 4.8-3.6 8.3-3.6 6.2 0 11.2 3.8 11.2 4.6z',
    fill: 'url(#dw-body)'
  }, 'body'),
  jsx('path', {
    d: 'M11.4 20.1c1.9 2.5 5.1 4.1 8.7 4.1 3.6 0 6.7-1.6 8.5-4-2.3 1.1-5 1.7-8.2 1.7-3.3 0-6.5-.6-9-1.8z',
    fill: 'color-mix(in oklab, var(--ui-accent) 22%, white)',
    opacity: '.9'
  }, 'belly'),
  jsx('path', {
    d: 'M16.9 8.4c.2-1.6.9-3 2-4',
    stroke: 'var(--ui-accent)',
    strokeWidth: '1.6',
    strokeLinecap: 'round',
    fill: 'none',
    opacity: '.6'
  }, 'spout-stem'),
  jsx('circle', { cx: '15.9', cy: '5.6', r: '1.5', fill: 'var(--ui-accent)', opacity: '.5' }, 'drop1'),
  jsx('circle', { cx: '20.4', cy: '2.9', r: '1.1', fill: 'var(--ui-accent)', opacity: '.35' }, 'drop2'),
  jsx('circle', { cx: '22.6', cy: '16.9', r: '1.8', fill: 'var(--dw-eye, #101d2c)' }, 'eye'),
  jsx('circle', { cx: '23.2', cy: '16.2', r: '.55', fill: '#fff' }, 'glint'),
  jsx('ellipse', { cx: '26', cy: '20.2', rx: '1.4', ry: '.75', fill: '#ff8aa6', opacity: '.45' }, 'blush'),
  jsx('path', {
    d: 'M23.7 21.9c.8.6 1.8.8 2.7.6',
    stroke: 'color-mix(in oklab, var(--ui-accent) 70%, black)',
    strokeWidth: '.85',
    strokeLinecap: 'round',
    fill: 'none',
    opacity: '.55'
  }, 'smile')
]

const WHALE_TINY = [
  jsx('path', { d: 'M11 18.6 4.2 15.8c-.4 2 .1 4 1.4 5.6L11 20.2z', fill: 'color-mix(in oklab, var(--ui-accent) 70%, black)' }, 'tail'),
  jsx('path', {
    d: 'M29.6 17.9c0 4.7-4.8 8.5-10.7 8.5S8.2 22.6 8.2 17.9c0-4.9 5-8.6 11-8.6 6.1 0 10.4 3.9 10.4 8.6z',
    fill: 'var(--ui-accent)'
  }, 'body'),
  jsx('circle', { cx: '15.6', cy: '5.4', r: '1.7', fill: 'var(--ui-accent)', opacity: '.45' }, 'drop1'),
  jsx('circle', { cx: '20.2', cy: '2.6', r: '1.2', fill: 'var(--ui-accent)', opacity: '.3' }, 'drop2'),
  jsx('circle', { cx: '22.4', cy: '17.1', r: '2.1', fill: 'var(--dw-eye, #101d2c)' }, 'eye'),
  jsx('circle', { cx: '23.1', cy: '16.3', r: '.65', fill: '#fff' }, 'glint')
]

function Whale({ size = 16, dim = false, bob = false, className }) {
  const avatar = useValue(avatarAtom)
  const box = {
    width: size,
    height: size,
    opacity: dim ? 0.45 : 1,
    filter: dim ? 'saturate(.2)' : 'none'
  }
  if (avatar) {
    return jsx('span', {
      className: cn('inline-flex shrink-0 items-center justify-center overflow-hidden', bob && 'dw-bob', className),
      style: Object.assign({ borderRadius: Math.round(size * 0.3) }, box),
      children: jsx('img', {
        src: avatar,
        alt: '',
        draggable: false,
        style: { width: size, height: size, objectFit: 'cover', display: 'block' }
      })
    })
  }
  const parts = size >= 22 ? WHALE_BIG : WHALE_TINY
  return jsx('span', {
    className: cn('inline-flex shrink-0 items-center justify-center', bob && 'dw-bob', className),
    style: box,
    children: jsx('svg', {
      viewBox: '0 0 32 32',
      width: size,
      height: size,
      'aria-hidden': 'true',
      style: { display: 'block' },
      children: parts
    })
  })
}

/* ────────────────────────── 数字滚动 ────────────────────────── */

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']

/* 槽高按整像素取整：1.375rem=20.625px 这种小数 em 会让个别数字光栅化时低 1px（8 看着像下沉一块）。
   浏览器不支持 round() 时退回原来的 em 写法。 */
const ROUND_OK = typeof CSS !== 'undefined' && !!CSS.supports && CSS.supports('height', 'round(1em, 1px)')

function Digit({ value }) {
  return jsx('span', {
    className: 'dw-digit',
    children: jsx('span', {
      className: 'dw-digit-strip',
      style: {
        transform: ROUND_OK
          ? 'translateY(calc(' + -value + ' * round(1em, 1px)))'
          : 'translateY(' + -value + 'em)'
      },
      children: DIGITS.map((d, i) => jsx('span', { children: d }, i))
    })
  })
}

/** 余额滚动：数字位像老虎机一样上下滚，其余字符（¥ . ,）静态。 */
function Roll({ text, className }) {
  return jsx('span', {
    className: cn('inline-flex items-baseline', className),
    children: String(text)
      .split('')
      .map((ch, i) => (/[0-9]/.test(ch) ? jsx(Digit, { value: Number(ch) }, i) : jsx('span', { className: 'dw-static', children: ch }, i)))
  })
}

/* ────────────────────────── 取数 ────────────────────────── */

class BalanceError extends Error {
  constructor(code, message) {
    super(message || code)
    this.code = code
  }
}

/** 后端统一结构 → 前端用的结构。两家字段已经在后端对齐（total/cash/gift/frozen/credit*）。 */
function normalizeRow(row) {
  return {
    ok: row.ok !== false,
    provider: row.provider,
    label: row.label || tabLabel(row.provider),
    total: num(row.total),
    cash: num(row.cash),
    gift: num(row.gift),
    frozen: num(row.frozen),
    creditLimit: num(row.creditLimit),
    creditAvailable: num(row.creditAvailable),
    currency: row.currency || 'CNY',
    available: row.available !== false,
    keySource: row.keySource || '',
    error: row.error || '',
    message: row.message || '',
    fetchedAt: row.fetchedAt ? num(row.fetchedAt) * 1000 : Date.now()
  }
}

function normalizeDeepSeekBody(body, source) {
  const info = (body && body.balance_infos && body.balance_infos[0]) || {}
  return normalizeRow({
    provider: 'deepseek',
    label: 'DeepSeek',
    total: info.total_balance,
    cash: info.topped_up_balance,
    gift: info.granted_balance,
    currency: info.currency,
    available: body ? body.is_available !== false : true,
    keySource: source
  })
}

function normalizeXiaomiBody(body, source) {
  const info = (body && body.balance_infos && body.balance_infos[0]) || {}
  return normalizeRow({
    provider: 'xiaomi',
    label: '小米 MiMo',
    total: info.total_available || info.cash_balance,
    cash: info.cash_balance,
    gift: info.gift_balance,
    frozen: info.frozen_balance,
    creditLimit: info.credit_limit,
    creditAvailable: info.credit_available,
    available: body ? body.is_available !== false : true,
    keySource: source
  })
}

async function directRequest(url, key, provider) {
  let res
  try {
    res = await fetch(url, { headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' })
  } catch (err) {
    throw new BalanceError('network', '网络不通，' + tabLabel(provider) + '余额暂时取不到。')
  }
  if (res.status === 401 || res.status === 403) {
    throw new BalanceError('auth', '密钥无效或没有权限。')
  }
  if (!res.ok) throw new BalanceError('http', '接口返回 ' + res.status + '。')
  const body = await res.json()
  return provider === 'xiaomi' ? normalizeXiaomiBody(body, '设置里的密钥') : normalizeDeepSeekBody(body, '设置里的密钥')
}

/**
 * 一次取两家的余额。后端 /balances 一次全给；后端没挂上（网关没重启）时，
 * 退回设置里手填的密钥逐家直连，哪家没填就把错误挂在那一家上，不影响另一家。
 */
async function fetchBalances() {
  const settings = settingsAtom.get()
  const out = {}
  let backendError = null
  if (ctxRef && typeof ctxRef.rest === 'function') {
    try {
      const data = await ctxRef.rest('/balances', { timeoutMs: 20000 })
      if (data && data.ok === true && Array.isArray(data.providers)) {
        for (const row of data.providers) out[row.provider] = normalizeRow(row)
        return out
      }
      backendError = new BalanceError('backend', (data && data.message) || '后端取不到余额。')
    } catch (err) {
      backendError = new BalanceError('backend-off', '后端没有挂上：重启网关后才会读到密钥。')
    }
    // 旧后端（网关还没重启）只有 /balance，先把 DeepSeek 那一家顶上，别让整块面板空着
    if (!out.deepseek) {
      try {
        const legacy = await ctxRef.rest('/balance')
        if (legacy && legacy.ok === true && legacy.body) {
          out.deepseek = normalizeDeepSeekBody(legacy.body, 'Hermes .env')
        } else if (legacy && legacy.ok === true && legacy.balance) {
          out.deepseek = normalizeRow(Object.assign({ provider: 'deepseek' }, legacy.balance))
        }
      } catch (err) {
        /* 旧后端也没有就继续走下面的兜底 */
      }
    }
  } else {
    backendError = new BalanceError('backend-off', '插件后端不可用。')
  }
  const manual = { deepseek: settings.apiKey, xiaomi: settings.xiaomiKey }
  for (const id of TAB_IDS) {
    if (out[id]) continue
    const key = String(manual[id] || '').trim()
    if (!key) {
      const message =
        backendError.code === 'backend-off' && id === 'xiaomi'
          ? '小米余额要等网关重启后才会出来。'
          : backendError.message
      out[id] = normalizeRow({ provider: id, ok: false, error: backendError.code, message })
      continue
    }
    try {
      out[id] = await directRequest(id === 'xiaomi' ? XIAOMI_BALANCE_URL : BALANCE_URL, key, id)
    } catch (err) {
      out[id] = normalizeRow({ provider: id, ok: false, error: err.code || 'error', message: err.message })
    }
  }
  return out
}


/* ────────────────────────── 本会话花费取数 ────────────────────────── */

/**
 * 本会话（含派生出来的子代理）累计花了多少。
 * 后端只读 Hermes 的会话库；切会话时查询键跟着变，界面自动换。
 * 接口还没挂上（网关没重启）时返回 null，这一行先不显示。
 */
async function fetchSession(sessionId) {
  if (!sessionId) return null
  if (!ctxRef || typeof ctxRef.rest !== 'function') return null
  try {
    const data = await ctxRef.rest('/session?id=' + encodeURIComponent(sessionId), { timeoutMs: 6000 })
    return data && data.ok === true ? data : null
  } catch (err) {
    return null
  }
}

/* ────────────────────────── 服务状态取数 ────────────────────────── */

class StatusError extends Error {
  constructor(code, message) {
    super(message || code)
    this.code = code
  }
}

function normalizeStatus(raw) {
  const state = STATE_TEXT[raw.state] ? raw.state : 'operational'
  return {
    ok: true,
    state,
    active: Array.isArray(raw.active) ? raw.active : [],
    components: Array.isArray(raw.components) ? raw.components : [],
    sections: Array.isArray(raw.sections) ? raw.sections : [],
    recent: Array.isArray(raw.recent) ? raw.recent : [],
    uptimeDays: num(raw.uptimeDays) || 90,
    fetchedAt: num(raw.fetchedAt) ? num(raw.fetchedAt) * 1000 : Date.now(),
    stale: !!raw.stale,
    message: raw.message || ''
  }
}

const STATE_ORDER = { operational: 0, maintenance: 1, degraded: 2, partial_outage: 3, full_outage: 4 }

/**
 * 只看 API 侧：状态页里的「对话服务(Chat Service)」整组是网页对话用的，跟 API 无关，
 * 整组滤掉；标题状态与在发生的故障也按剩下的组件重算。
 *
 * 防御性取值：插件热重载后 React Query 会沿用上一次会话的缓存，缓存里可能是旧形状的
 * 数据（没有 sections / components），这里一律 `|| []`，不能指望 normalizeStatus 兜底。
 */
function apiView(status) {
  if (!status) return null
  const all = status.components || []
  const sectionNames = status.sections || []
  const chatSections = new Set(sectionNames.filter((s) => /对话|chat/i.test(s.name)).map((s) => s.id))
  // 拿不到分组名时，用组件名反推（「对话服务」所在的整组就是网页对话）
  all.forEach((c) => {
    if (c.section && /对话|chat/i.test(c.name || '')) chatSections.add(c.section)
  })
  const components = all.filter((c) => !c.section || !chatSections.has(c.section))
  const names = new Set(components.map((c) => c.name))
  const active = (status.active || []).filter(
    (a) => !(a.components || []).length || a.components.some((n) => names.has(n))
  )
  let state = 'operational'
  const bump = (s) => {
    if ((STATE_ORDER[s] || 0) > (STATE_ORDER[state] || 0)) state = s
  }
  components.forEach((c) => bump(c.status))
  active.forEach((a) => bump(a.impact))
  return Object.assign({}, status, { state, active, components })
}

function shortName(name) {
  return String(name || '')
    .replace(/^DeepSeek\s*/i, '')
    .replace(/\s*API服务$/, ' API')
    .trim()
}

async function fetchStatus() {
  if (!ctxRef || typeof ctxRef.rest !== 'function') {
    throw new StatusError('backend-off', '插件后端不可用。')
  }
  let data
  try {
    data = await ctxRef.rest('/status')
  } catch (err) {
    throw new StatusError('backend-off', '后端还没有 /status 路由。')
  }
  if (!data || data.ok !== true) {
    throw new StatusError((data && data.error) || 'status', (data && data.message) || '状态页取不到。')
  }
  return normalizeStatus(data)
}

function explainStatusError(err) {
  const map = {
    'backend-off': '服务状态要等网关重启后才有（后端新加了 /status 路由）。',
    network: '网络不通，状态页暂时取不到。',
    http: '状态页报错，多半是临时的。'
  }
  return map[err && err.code ? err.code : ''] || '取不到服务状态。'
}

function explainRow(row) {
  if (!row) return '正在取余额…'
  if (row.ok) return ''
  const code = row.error || 'unknown'
  const map = {
    'backend-off': '读不到密钥：插件后端没挂上，重启网关即可；也可以在下面填一个密钥先用着。',
    no_key: 'Hermes 的 .env 里没有这个平台的密钥。填一个密钥，或在 .env 里加上再重启网关。',
    auth: '密钥无效或没有权限，去平台看看这个 key 还在不在。',
    network: '网络不通，余额暂时取不到，稍后自动重试。',
    http: '接口报错，多半是临时的，稍后自动重试。'
  }
  return map[code] || '取不到余额：' + (row.message || '未知原因')
}

/* ────────────────────────── 记账 ────────────────────────── */

function loadLedger(provider) {
  let raw = null
  try {
    raw = ctxRef ? ctxRef.storage.get('ledger:' + provider, null) : null
  } catch (err) {
    raw = null
  }
  if (!raw && provider === 'deepseek') {
    // 老版本只有一本账（全是 DeepSeek）：直接接过来，历史天数不丢
    try {
      raw = ctxRef ? ctxRef.storage.get('ledger', null) : null
    } catch (err) {
      raw = null
    }
  }
  const base = EMPTY_LEDGER()
  if (!raw || typeof raw !== 'object') return base
  return {
    last: raw.last && Number.isFinite(num(raw.last.total)) ? raw.last : null,
    days: raw.days && typeof raw.days === 'object' ? raw.days : {},
    recent: Array.isArray(raw.recent) ? raw.recent.slice(-KEEP_SAMPLES) : [],
    alerts: raw.alerts && typeof raw.alerts === 'object' ? raw.alerts : {}
  }
}

function loadLedgers() {
  const out = {}
  for (const id of TAB_IDS) out[id] = loadLedger(id)
  return out
}

function saveLedger(provider, ledger) {
  try {
    if (ctxRef) ctxRef.storage.set('ledger:' + provider, ledger)
  } catch (err) {
    /* 写不进去就只活在本轮内存里 */
  }
}


function pruneDays(days, todayKey) {
  const oldest = dayKeyOffset(todayKey, -KEEP_DAYS)
  const out = {}
  for (const [key, value] of Object.entries(days)) {
    if (key >= oldest) out[key] = value
  }
  return out
}

function spendOfDay(ledger, key) {
  const bucket = ledger.days[key]
  return bucket ? num(bucket.spent) : 0
}

function spendOfLastDays(ledger, days) {
  const today = dayKey(Date.now())
  let sum = 0
  for (let i = 0; i < days; i += 1) sum += spendOfDay(ledger, dayKeyOffset(today, -i))
  return round6(sum)
}

/** 余额下降记消费、上升记充值（DSH 的口径：两条线分开，不互相冲销）。 */
function observe(provider, data) {
  const ts = data.fetchedAt || Date.now()
  const total = num(data.total)
  const prevAll = ledgersAtom.get()
  const prev = prevAll[provider] || EMPTY_LEDGER()
  const ledger = {
    last: { total, ts },
    days: { ...prev.days },
    recent: prev.recent.slice(-KEEP_SAMPLES + 1).concat([{ ts, total }]),
    alerts: { ...prev.alerts }
  }
  const key = dayKey(ts)
  const bucket = Object.assign({ spent: 0, topup: 0, n: 0 }, ledger.days[key] || {})
  bucket.n = num(bucket.n) + 1
  bucket.spent = num(bucket.spent)
  bucket.topup = num(bucket.topup)
  let delta = 0
  const gapMs = prev.last ? ts - num(prev.last.ts) : 0
  // 只把「连续观察」里的变化算进当日：隔了三小时以上（关过机、断网），
  // 中间差多少并不知道属于哪天，就不硬摊到今天。
  if (prev.last && Number.isFinite(num(prev.last.total)) && gapMs >= 0 && gapMs <= 3 * 3600 * 1000) {
    delta = round6(total - num(prev.last.total))
    if (delta < -1e-6) bucket.spent = round6(bucket.spent + -delta)
    else if (delta > 1e-6) bucket.topup = round6(bucket.topup + delta)
  }
  ledger.days[key] = bucket
  ledger.days = pruneDays(ledger.days, key)
  ledgersAtom.set(Object.assign({}, prevAll, { [provider]: ledger }))
  saveLedger(provider, ledger)
  return { ledger, delta }
}

/** 今天两家合计用了多少（预算按合计算，免得把一家的额度当成两家的）。 */
function combinedToday(ledgers, key) {
  let sum = 0
  for (const id of TAB_IDS) sum += spendOfDay(ledgers[id] || EMPTY_LEDGER(), key)
  return round6(sum)
}


/* ────────────────────────── 提醒与宠物 ────────────────────────── */

function petSay(text, id, tone) {
  const pet = ctxRef && ctxRef.pet
  if (!pet || typeof pet.say !== 'function') return false
  if (pet.visible && !pet.visible.get()) return false
  try {
    pet.say(text, { id: id || 'dw-balance', tone: tone || 'info', ttlMs: 8000 })
    return true
  } catch (err) {
    return false
  }
}

function notify(kind, message, id) {
  try {
    host.notify({ kind, message, id: id || ID + '-' + Date.now() })
  } catch (err) {
    /* 通知发不出去不影响主流程 */
  }
}

/** 余额过低（按平台）/ 预算超支（两家合计）：每个「自然日 + 事件」只提醒一次。 */
function checkAlerts(provider, ledger, total) {
  const settings = settingsAtom.get()
  const today = dayKey(Date.now())
  const alerts = Object.assign({}, ledger.alerts)
  let changed = false
  if (settings.warnBelow > 0 && total > 0 && total <= settings.warnBelow) {
    if (alerts.low !== today) {
      alerts.low = today
      changed = true
      notify('warning', tabLabel(provider) + ' 余额只剩 ' + money(total) + '，记得充值。', ID + '-low-' + provider + '-' + today)
    }
  } else if (total > settings.warnBelow) {
    if (alerts.low && alerts.low !== today) {
      alerts.low = null
      changed = true
    }
  }
  if (changed) {
    ledger.alerts = alerts
    ledgersAtom.set(Object.assign({}, ledgersAtom.get(), { [provider]: Object.assign({}, ledger) }))
    saveLedger(provider, ledger)
  }
  if (settings.budget > 0) {
    const spent = combinedToday(ledgersAtom.get(), today)
    let seen = ''
    try {
      seen = (ctxRef && ctxRef.storage.get('budgetDay', '')) || ''
    } catch (err) {
      seen = ''
    }
    if (spent >= settings.budget && seen !== today) {
      try {
        if (ctxRef) ctxRef.storage.set('budgetDay', today)
      } catch (err) {
        /* 存不下就只提醒这一次 */
      }
      notify(
        'warning',
        '今天两家合计已经用了 ' + money(spent) + '，超过你设的 ' + money(settings.budget) + '。',
        ID + '-budget-' + today
      )
    }
  }
}

/* ────────────────────────── 样式 ────────────────────────── */

const STYLE = `
.dw-bob{animation:dw-bob 3.6s ease-in-out infinite}
@keyframes dw-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-1.6px)}}
.dw-digit{display:inline-block;height:1em;height:round(1em,1px);overflow:hidden;vertical-align:-.08em}
.dw-digit-strip{display:flex;flex-direction:column;transition:transform 620ms cubic-bezier(.22,.9,.24,1)}
.dw-digit-strip>span{display:block;height:1em;height:round(1em,1px);line-height:1;line-height:round(1em,1px);text-align:center}
.dw-static{display:inline-block}
@media (prefers-reduced-motion: reduce){
  .dw-bob{animation:none}
  .dw-digit-strip{transition:none}
}
`

/* ────────────────────────── 面板小组件 ────────────────────────── */

function Row({ label, hint, children }) {
  return jsxs('div', {
    className: 'flex items-baseline justify-between gap-3 py-1',
    children: [
      jsxs('span', {
        className: 'flex shrink-0 items-baseline gap-1 text-[0.6875rem] text-(--ui-text-tertiary)',
        children: [
          label,
          hint ? jsx('span', { className: 'text-[0.625rem] text-(--ui-text-quaternary)', children: hint }) : null
        ]
      }),
      jsx('span', { className: 'text-right text-[0.6875rem] tabular-nums text-foreground', children })
    ]
  })
}

function Divider() {
  return jsx('div', { className: 'my-1 h-px w-full bg-(--ui-stroke-secondary)' })
}

function SettingLine({ label, children }) {
  return jsxs('div', {
    className: 'flex items-center justify-between gap-2 py-1',
    children: [
      jsx('span', { className: 'text-[0.6875rem] text-(--ui-text-secondary)', children: label }),
      children
    ]
  })
}

function NumberField({ value, onChange, suffix }) {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    setText(String(value))
  }, [value])
  const commit = () => {
    const n = Math.max(0, num(text))
    setText(String(n))
    if (n !== value) onChange(n)
  }
  return jsx(Input, {
    size: 'xs',
    value: text,
    inputMode: 'decimal',
    className: 'w-16 text-right tabular-nums',
    suffix: suffix ? jsx('span', { className: 'text-[0.625rem] text-(--ui-text-quaternary)', children: suffix }) : undefined,
    onChange: (e) => setText(e.target.value),
    onBlur: commit,
    onKeyDown: (e) => {
      if (e.key === 'Enter') {
        e.currentTarget.blur()
      }
    }
  })
}

/* ────────────────────────── 设置面板 ────────────────────────── */

function SettingsPanel({ settings, onChange }) {
  const intervals = [30, 60, 120, 300]
  return jsxs('div', {
    className: 'flex flex-col gap-0.5 border-t border-(--ui-stroke-secondary) pt-2',
    children: [
      SettingLine({
        label: '余额提醒（低于）',
        children: jsx(NumberField, { value: settings.warnBelow, suffix: '元', onChange: (v) => onChange('warnBelow', v) })
      }),
      SettingLine({
        label: '今日预算（两家合计）',
        children: jsx(NumberField, { value: settings.budget, suffix: '元', onChange: (v) => onChange('budget', v) })
      }),
      SettingLine({
        label: '自动刷新',
        children: jsx('div', {
          className: 'flex items-center gap-1',
          children: intervals.map((sec) =>
            jsx(
              'button',
              {
                type: 'button',
                className: cn(
                  'rounded px-1.5 py-0.5 text-[0.625rem] transition-colors',
                  settings.intervalSec === sec
                    ? 'bg-(--ui-accent) text-white'
                    : 'text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background)'
                ),
                onClick: () => onChange('intervalSec', sec),
                children: sec + ' 秒'
              },
              sec
            )
          )
        })
      }),
      SettingLine({
        label: '余额变化时冒泡',
        children: jsx(Switch, {
          size: 'xs',
          checked: !!settings.petBubbles,
          onCheckedChange: (v) => onChange('petBubbles', !!v)
        })
      }),
      SettingLine({
        label: '每轮消耗冒泡',
        children: jsx(Switch, {
          size: 'xs',
          checked: !!settings.turnBubbles,
          onCheckedChange: (v) => onChange('turnBubbles', !!v)
        })
      }),
      SettingLine({
        label: '服务故障时提醒',
        children: jsx(Switch, {
          size: 'xs',
          checked: !!settings.statusWatch,
          onCheckedChange: (v) => onChange('statusWatch', !!v)
        })
      }),
      SettingLine({
        label: '角色图',
        children: jsx('button', {
          type: 'button',
          className:
            'rounded px-1.5 py-0.5 text-[0.625rem] text-(--ui-text-tertiary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-foreground',
          onClick: () => {
            haptic('tap')
            void loadAvatar()
          },
          children: '重新载入 avatar.png'
        })
      }),
      jsx('div', {
        className: 'pt-1 text-[0.625rem] leading-relaxed text-(--ui-text-quaternary)',
        children: '密钥默认读 Hermes 的 .env；只有后端没挂上时才需要手填。'
      }),
      jsx(Input, {
        size: 'xs',
        type: 'password',
        value: settings.apiKey,
        placeholder: 'DeepSeek 密钥（可留空）',
        onChange: (e) => onChange('apiKey', e.target.value)
      }),
      jsx(Input, {
        size: 'xs',
        type: 'password',
        value: settings.xiaomiKey,
        placeholder: '小米密钥（可留空）',
        onChange: (e) => onChange('xiaomiKey', e.target.value)
      })
    ]
  })
}

/* ────────────────────────── 明细面板 ────────────────────────── */

/** 一行服务：状态点 + 名称 + 近 90 天可用性（出故障时改显示状态文字）。 */
function ComponentLine({ comp }) {
  const ok = !comp.status || comp.status === 'operational'
  const color = STATE_COLOR[comp.status] || 'var(--ui-text-quaternary)'
  const uptime = num(comp.uptime)
  return jsxs('div', {
    className: 'flex items-baseline justify-between gap-3 py-0.5',
    children: [
      jsxs('span', {
        className: 'flex min-w-0 items-baseline gap-1',
        children: [
          jsx('span', {
            className: 'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
            style: { background: color }
          }),
          jsx('span', {
            className: 'truncate text-[0.6875rem] text-(--ui-text-tertiary)',
            children: shortName(comp.name)
          })
        ]
      }),
      jsx('span', {
        className: 'shrink-0 text-[0.6875rem] tabular-nums',
        style: ok ? undefined : { color },
        children: ok ? (uptime > 0 ? uptime.toFixed(2) + '%' : '—') : STATE_TEXT[comp.status] || comp.status
      })
    ]
  })
}

/** 服务状态：一行结论 + 在发生的故障 + 各 API 服务可用性 + 最近一次事件。 */
function StatusLines({ status, error, now }) {
  const state = status ? status.state : null
  const color = error ? 'var(--ui-text-quaternary)' : STATE_COLOR[state] || 'var(--ui-text-quaternary)'
  const label = error ? '取不到' : state ? STATE_TEXT[state] || state : '…'
  const top = status && status.active.length ? status.active[0] : null
  const last = !top && status && status.recent.length ? status.recent[0] : null
  const rows = (status && status.components) || []
  const days = num(status && status.uptimeDays ? status.uptimeDays : 90)

  return jsxs('div', {
    className: 'flex flex-col gap-1',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-3 py-1',
        children: [
          jsxs('span', {
            className: 'flex shrink-0 items-baseline gap-1 text-[0.6875rem] text-(--ui-text-tertiary)',
            children: [
              '服务状态',
              jsx('span', {
                className: 'text-[0.625rem] text-(--ui-text-quaternary)',
                children: '近 ' + days + ' 天可用性'
              })
            ]
          }),
          jsxs('span', {
            className: 'flex items-center gap-1 text-right text-[0.6875rem]',
            children: [
              jsx('span', { className: 'inline-block h-1.5 w-1.5 rounded-full', style: { background: color } }),
              jsx('span', { className: error ? 'text-(--ui-text-quaternary)' : 'text-foreground', children: label })
            ]
          })
        ]
      }),
      top
        ? jsxs('div', {
            className:
              'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-control-hover-background) px-2 py-1',
            children: [
              jsx('div', {
                className: 'text-[0.625rem] leading-relaxed text-(--ui-text-secondary)',
                children: top.title
              }),
              jsx('div', {
                className: 'text-[0.625rem] leading-relaxed text-(--ui-text-quaternary)',
                children:
                  '已持续 ' +
                  fmtSpan(now - top.startedAt * 1000) +
                  (top.components.length ? ' · ' + top.components.join('、') : '') +
                  (top.latest ? ' · ' + top.latest : '')
              })
            ]
          })
        : null,
      rows.map((c) => jsx(ComponentLine, { comp: c }, c.id || c.name)),
      !top && last
        ? jsx('div', {
            className: 'truncate text-[0.625rem] text-(--ui-text-quaternary)',
            title: last.title,
            children: '最近事件：' + last.title + ' · ' + ago(last.startedAt * 1000)
          })
        : null,
      error
        ? jsx('div', {
            className: 'text-[0.625rem] leading-relaxed text-(--ui-text-quaternary)',
            children: explainStatusError(error)
          })
        : null,
      status && status.stale
        ? jsx('div', {
            className: 'text-[0.625rem] leading-relaxed text-(--ui-text-quaternary)',
            children: status.message || '状态页暂时取不到，这是上一次的数据。'
          })
        : null
    ]
  })
}

/** 顶部标签：DeepSeek / 小米 MiMo，点了整个面板都跟着换。 */
function TabBar({ active, onChange }) {
  return jsx('div', {
    className: 'flex gap-1 rounded-lg bg-(--ui-control-hover-background) p-0.5',
    children: TABS.map((t) =>
      jsx(
        'button',
        {
          type: 'button',
          className: cn(
            'flex-1 rounded-md px-2 py-1 text-[0.6875rem] transition-colors',
            active === t.id
              ? 'bg-(--ui-accent) text-white'
              : 'text-(--ui-text-tertiary) hover:text-foreground'
          ),
          onClick: () => {
            haptic('tap')
            onChange('activeTab', t.id)
          },
          children: t.label
        },
        t.id
      )
    )
  })
}

const PRICE_LABEL = { log: '精确', mixed: '部分估算', estimate: '估算', actual: '实价' }

/** 老后端没给 byProvider 时，按会话的模型名猜它属于哪一家。 */
function guessProvider(model) {
  const name = String(model || '').toLowerCase()
  if (name.indexOf('mimo') === 0) return 'xiaomi'
  if (name.indexOf('deepseek') === 0) return 'deepseek'
  return ''
}

/** 这个会话用过的模型名，最多列两个，多了写「等 N 个」。 */
function modelLabel(models) {
  const list = (models || []).map((m) => m.model).filter(Boolean)
  if (!list.length) return ''
  if (list.length <= 2) return list.join('、')
  return list.slice(0, 2).join('、') + ' 等 ' + list.length + ' 个模型'
}

function Detail({ rows, ledgers, settings, onChange, onRefresh, refreshing, status, statusError }) {
  const [showSettings, setShowSettings] = useState(false)
  const [now, setNow] = useState(Date.now())
  const activeTab =
    settings.activeTab && TAB_IDS.indexOf(settings.activeTab) >= 0 ? settings.activeTab : 'deepseek'
  const row = rows ? rows[activeTab] : null
  const ledger = (ledgers && ledgers[activeTab]) || EMPTY_LEDGER()
  const isDeepSeek = activeTab === 'deepseek'
  // 当前聚焦的会话：切会话时这个原子变，查询键跟着变，本会话花费自动换
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const sessionQuery = useQuery({
    queryKey: [ID, 'session', 2, sessionId],
    queryFn: () => fetchSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: 5000,
    staleTime: 2000,
    retry: 0,
    refetchOnWindowFocus: false
  })

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const total = row && row.ok ? num(row.total) : null
  const todayKey = dayKey(now)
  const today = spendOfDay(ledger, todayKey)
  const week = spendOfLastDays(ledger, 7)
  const ofBoth = combinedToday(ledgers || {}, todayKey)
  const peak = peakInfo(now)
  const sessData =
    sessionQuery.data && sessionQuery.data.session && sessionQuery.data.session.id === sessionId
      ? sessionQuery.data
      : null
  const byProvider = (sessData && sessData.byProvider) || []
  let share = byProvider.find((p) => p.provider === activeTab) || null
  if (!share && sessData && !byProvider.length) {
    // 老后端（网关还没重启）只给整会话，不分平台：按模型名猜，先显示着
    const guessed = guessProvider(sessData.session.model)
    if (guessed === activeTab) {
      share = {
        provider: guessed,
        costCny: sessData.total.costCny,
        costCnyToday: sessData.total.costCnyToday,
        calls: sessData.total.calls,
        tokens: sessData.total.tokens,
        models: [
          {
            model: sessData.session.model,
            costCny: sessData.total.costCny,
            calls: sessData.session.calls
          }
        ]
      }
    }
  }
  const sessionCost = share ? num(share.costCny) : 0
  const sessionTokens = share ? num(share.tokens) : 0
  const sessionModels = (share && share.models) || []
  const sessionToday = share && share.costCnyToday != null ? num(share.costCnyToday) : null
  const sessionBefore = sessionToday != null ? Math.max(0, sessionCost - sessionToday) : null
  const sessionTotal = sessData ? num(sessData.total.costCny) : 0
  const priceLabel = sessData ? PRICE_LABEL[sessData.priceSource] || '估算' : ''
  // 这个会话是不是两家都用过（决定要不要多显示一行合计）
  const otherTab = activeTab === 'deepseek' ? 'xiaomi' : 'deepseek'
  const usedBoth = byProvider.some((p) => p.provider === otherTab)
  const low = settings.warnBelow > 0 && total != null && total > 0 && total <= settings.warnBelow
  const overBudget = settings.budget > 0 && ofBoth >= settings.budget
  const sessionHint = share
    ? [
        priceLabel,
        modelLabel(sessionModels),
        sessData && sessData.subagents.count ? '含 ' + sessData.subagents.count + ' 个子代理' : ''
      ]
        .filter(Boolean)
        .join(' · ')
    : '这个会话没用' + tabLabel(activeTab)

  return jsxs('div', {
    className: 'flex w-80 flex-col gap-1.5 p-3',
    children: [
      jsx(TabBar, { active: activeTab, onChange }),

      // 头部：鲸鱼 + 当前平台的余额大数字
      jsxs('div', {
        className: 'flex items-start gap-3 pt-1',
        children: [
          jsx(Whale, { size: 44, dim: !(row && row.ok), bob: !!(row && row.ok) }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col',
            children: [
              jsxs('div', {
                className: 'flex items-baseline justify-between gap-2',
                children: [
                  jsx('span', {
                    className: 'text-[0.6875rem] text-(--ui-text-tertiary)',
                    children: (row ? row.label : tabLabel(activeTab)) + ' 余额'
                  }),
                  row && row.ok
                    ? jsx('span', {
                        className: cn(
                          'text-[0.625rem]',
                          low ? 'text-(--ui-yellow)' : 'text-(--ui-text-quaternary)'
                        ),
                        children: low ? '偏低了' : row.available ? '可用' : '已停用'
                      })
                    : null
                ]
              }),
              total != null
                ? jsx(Roll, {
                    className: 'text-[1.375rem] font-semibold leading-tight tabular-nums',
                    text: total.toFixed(2)
                  })
                : jsx('span', {
                    className: 'text-[1.375rem] font-semibold leading-tight text-(--ui-text-quaternary)',
                    children: row ? '取不到' : '…'
                  }),
              row && row.ok
                ? jsx('div', {
                    className: 'text-[0.625rem] text-(--ui-text-quaternary)',
                    children:
                      (isDeepSeek ? '充值 ' : '现金 ') + money(row.cash) + ' · 赠金 ' + money(row.gift)
                  })
                : jsx('div', {
                    className: 'text-[0.625rem] leading-snug text-(--ui-text-quaternary)',
                    children: row ? explainRow(row) : '正在取余额…'
                  })
            ]
          })
        ]
      }),

      !isDeepSeek && row && row.ok && (row.frozen > 0 || row.creditLimit > 0 || row.creditAvailable > 0)
        ? jsx('div', {
            className: 'text-[0.625rem] text-(--ui-text-quaternary)',
            children:
              '冻结 ' +
              money(row.frozen) +
              ' · 授信 ' +
              money(row.creditLimit) +
              '（可用 ' +
              money(row.creditAvailable) +
              '）'
          })
        : null,

      low || overBudget
        ? jsx('div', {
            className:
              'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-control-hover-background) px-2 py-1 text-[0.625rem] leading-relaxed text-(--ui-text-secondary)',
            children: low
              ? tabLabel(activeTab) + ' 余额低于 ' + money(settings.warnBelow) + '，记得充值。'
              : '今天两家合计已用 ' + money(ofBoth) + '，超过预算 ' + money(settings.budget) + '。'
          })
        : null,

      Divider(),

      Row({
        label: '今日已用',
        hint: ofBoth > today ? '按余额下降观测 · 两家合计 ' + money(ofBoth) : '按余额下降观测',
        children: money(today)
      }),
      sessData
        ? jsxs('div', {
            className: 'flex flex-col gap-0.5 py-1',
            children: [
              jsxs('div', {
                className: 'flex items-baseline justify-between gap-3',
                children: [
                  jsx('span', {
                    className: 'shrink-0 text-[0.6875rem] text-(--ui-text-tertiary)',
                    children: '本会话'
                  }),
                  jsxs('span', {
                    className: 'text-right text-[0.6875rem] tabular-nums text-foreground',
                    children: [
                      share ? yuan(sessionCost) : '—',
                      sessionTokens > 0
                        ? jsx('span', {
                            className: 'ml-1 text-[0.625rem] text-(--ui-text-quaternary)',
                            children: tokens(sessionTokens) + ' token'
                          })
                        : null
                    ]
                  })
                ]
              }),
              jsx('div', {
                className: 'text-[0.625rem] leading-snug text-(--ui-text-quaternary)',
                children: sessionHint
              })
            ]
          })
        : null,
      share && sessionToday != null && sessionCost > 0
        ? jsx('div', {
            className:
              'flex justify-end pr-0.5 pb-1 -mt-1 text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
            children: '今天 ' + yuan(sessionToday) + ' · 此前 ' + yuan(sessionBefore)
          })
        : null,
      usedBoth
        ? Row({
            label: '会话合计',
            hint: '两家分开记',
            children: yuan(sessionTotal)
          })
        : null,
      Row({ label: '近 7 天', children: money(week) }),
      isDeepSeek
        ? Row({
            label: '峰谷',
            children: jsxs('span', {
              children: [
                jsx('span', {
                  className: peak.peak ? 'text-(--ui-yellow)' : 'text-(--ui-green)',
                  children: peak.text
                }),
                jsx('span', {
                  className: 'ml-1 text-(--ui-text-quaternary)',
                  children: fmtSpan(peak.until - now) + '后转' + (peak.peak ? '谷' : '峰')
                })
              ]
            })
          })
        : null,

      isDeepSeek ? Divider() : null,

      isDeepSeek ? jsx(StatusLines, { status, error: statusError, now }) : null,

      Divider(),

      jsxs('div', {
        className: 'flex items-center gap-1',
        children: [
          jsx('button', {
            type: 'button',
            className:
              'flex min-w-0 flex-1 items-center gap-1 text-left text-[0.625rem] text-(--ui-text-quaternary) hover:text-(--ui-text-secondary)',
            title: row
              ? '数据来自' + row.label + '账户接口，' + (row.keySource || '')
              : '还没取到数据',
            onClick: () => setShowSettings((v) => !v),
            children: jsxs(Fragment, {
              children: [
                jsx('span', {
                  className: 'truncate',
                  children: row && row.ok
                    ? ago(row.fetchedAt) + '更新'
                    : row
                      ? '更新失败'
                      : '等待更新'
                }),
                jsx('span', { className: 'shrink-0', children: showSettings ? '· 收起设置' : '· 设置' })
              ]
            })
          }),
          jsx(Button, {
            size: 'sm',
            variant: 'ghost',
            className: 'h-6 px-2 text-[0.625rem]',
            disabled: refreshing,
            onClick: onRefresh,
            children: refreshing ? '刷新中' : '刷新'
          })
        ]
      }),

      showSettings ? jsx(SettingsPanel, { settings, onChange }) : null
    ]
  })
}

/* ────────────────────────── 每轮消耗监听 ────────────────────────── */

function TurnWatcher() {
  const settings = useValue(settingsAtom)
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const query = useQuery({
    queryKey: [ID, 'session', 2, sessionId],
    queryFn: () => fetchSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: 5000,
    staleTime: 2000,
    retry: 0,
    refetchOnWindowFocus: false
  })
  const last = useRef({ sid: null, total: null, by: null })
  const acc = useRef({})
  const timer = useRef(null)

  const sess =
    query.data && query.data.session && query.data.session.id === sessionId ? query.data : null
  const by = {}
  for (const p of (sess && sess.byProvider) || []) by[p.provider] = num(p.costCny)
  const byKey = TAB_IDS.map((id) => id + ':' + (by[id] || 0)).join(',')
  const total = sess
    ? Number(sess.total.costCny != null ? sess.total.costCny : sess.total.costUsd * CNY_PER_USD)
    : null

  useEffect(() => {
    const prev = last.current
    // 切了会话：基线跟着换，别把另一个会话的累计额当成这一轮
    if (prev.sid !== sessionId) {
      last.current = { sid: sessionId, total, by }
      acc.current = {}
      return
    }
    if (total == null) return
    const before = prev
    last.current = { sid: sessionId, total, by }
    if (before.total == null) return
    const delta = total - before.total
    if (delta <= 0.003) return
    // 这一轮的增量按平台分摊：界面切到哪一家，这条气泡里的数字都能对上
    for (const id of TAB_IDS) {
      const now = by[id] || 0
      const was = before.by ? before.by[id] || 0 : now
      const d = Math.max(0, now - was)
      if (d > 0.0005) acc.current[id] = (acc.current[id] || 0) + d
    }
    if (!settings.turnBubbles) {
      acc.current = {}
      return
    }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const parts = TAB_IDS.map((id) => [id, acc.current[id] || 0]).filter((pair) => pair[1] > 0)
      acc.current = {}
      const sum = parts.reduce((s, pair) => s + pair[1], 0)
      if (sum <= 0) return
      const text =
        parts.length > 1
          ? '这一轮约 ' +
            yuan(sum) +
            '（' +
            parts.map((pair) => tabLabel(pair[0]) + ' ' + yuan(pair[1])).join(' · ') +
            '）'
          : parts[0][0] === 'xiaomi'
            ? '小米这一轮约 ' + yuan(sum)
            : '这一轮约 ' + yuan(sum)
      petSay(text, 'dw-turn', 'info')
    }, 2500)
  }, [sessionId, total, byKey, settings.turnBubbles])

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  return null
}

/* ────────────────────────── 状态栏芯片 ────────────────────────── */

function Chip() {
  const settings = useValue(settingsAtom)
  const ledgers = useValue(ledgersAtom)
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const previous = useRef({ deepseek: null, xiaomi: null })
  // 本会话花费：和弹层共用同一个查询键，切会话自动换、不会重复请求
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const sessionQuery = useQuery({
    queryKey: [ID, 'session', 2, sessionId],
    queryFn: () => fetchSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: 5000,
    staleTime: 2000,
    retry: 0,
    refetchOnWindowFocus: false
  })
  const sess =
    sessionQuery.data && sessionQuery.data.session && sessionQuery.data.session.id === sessionId
      ? sessionQuery.data
      : null
  const sessionYuan = sess
    ? Number(sess.total.costCny != null ? sess.total.costCny : sess.total.costUsd * CNY_PER_USD)
    : null

  const query = useQuery({
    // 键带版本号：插件热重载后 React Query 会沿用旧形状的缓存（单家余额），升版即丢弃
    queryKey: [ID, 'balances', 2],
    queryFn: fetchBalances,
    refetchInterval: Math.max(15, settings.intervalSec) * 1000,
    staleTime: 10000,
    retry: 0,
    refetchOnWindowFocus: false
  })

  const statusQuery = useQuery({
    // 键带上版本号：插件热重载后缓存会留着旧形状的数据（v1 没有 sections），升版即丢弃
    queryKey: [ID, 'status', 2],
    queryFn: fetchStatus,
    refetchInterval: 120000,
    staleTime: 60000,
    retry: 0,
    refetchOnWindowFocus: false
  })

  const rows = query.data || null
  const activeTab =
    settings.activeTab && TAB_IDS.indexOf(settings.activeTab) >= 0 ? settings.activeTab : 'deepseek'
  const row = rows ? rows[activeTab] : null
  const otherTab = activeTab === 'deepseek' ? 'xiaomi' : 'deepseek'
  const other = rows ? rows[otherTab] : null
  const status = statusQuery.data || null
  const statusError = statusQuery.error
  const view = status ? apiView(status) : null
  const topIncident = view && view.active.length ? view.active[0] : null
  const incidentId = topIncident ? topIncident.id : ''
  const viewState = view ? view.state : null

  useEffect(() => {
    statusRef = view
  }, [view])

  // 新故障弹一次提醒（同一个事件只提醒一次，恢复后清掉记录）
  useEffect(() => {
    if (!view || !settings.statusWatch) return
    let seen = ''
    try {
      seen = (ctxRef && ctxRef.storage.get('seenIncident', '')) || ''
    } catch (err) {
      seen = ''
    }
    if (topIncident && incidentId && incidentId !== seen) {
      try {
        if (ctxRef) ctxRef.storage.set('seenIncident', incidentId)
      } catch (err) {
        /* 存不下就只提醒这一次 */
      }
      const kind = viewState === 'full_outage' || viewState === 'partial_outage' ? 'error' : 'warning'
      notify(
        kind,
        'DeepSeek ' +
          (STATE_TEXT[viewState] || '出故障') +
          '：' +
          topIncident.title +
          (topIncident.latest ? '（' + topIncident.latest + '）' : ''),
        ID + '-inc-' + incidentId
      )
    } else if (!topIncident && seen) {
      try {
        if (ctxRef) ctxRef.storage.set('seenIncident', '')
      } catch (err) {
        /* 忽略 */
      }
    }
  }, [incidentId, viewState, settings.statusWatch])

  useEffect(() => {
    refreshRef = () => {
      queryClient.invalidateQueries({ queryKey: [ID, 'balances'] })
      queryClient.invalidateQueries({ queryKey: [ID, 'status'] })
    }
    return () => {
      refreshRef = null
    }
  }, [queryClient])

  // 每次拿到新余额：两家各自记账 + 预警 + 宠物冒泡
  useEffect(() => {
    if (!rows) return
    const today = dayKey(Date.now())
    for (const id of TAB_IDS) {
      const item = rows[id]
      if (!item || !item.ok) continue
      const { ledger: next, delta } = observe(id, item)
      checkAlerts(id, next, num(item.total))
      const prevTotal = previous.current[id]
      previous.current[id] = num(item.total)
      if (prevTotal != null && Math.abs(delta) >= 0.005 && settings.petBubbles) {
        const todaySpent = spendOfDay(next, today)
        petSay(
          delta < 0
            ? tabLabel(id) + ' 余额 ' + money(num(item.total)) + '，今天用了 ' + money(todaySpent)
            : tabLabel(id) + ' 余额涨了 ' + money(delta) + '，现在 ' + money(num(item.total)),
          'dw-balance-' + id,
          'info'
        )
      }
    }
  }, [rows])

  const total = row && row.ok ? num(row.total) : null
  const today = spendOfDay(ledgers[activeTab] || EMPTY_LEDGER(), dayKey(Date.now()))
  const low = settings.warnBelow > 0 && total != null && total <= settings.warnBelow

  const state = viewState
  const trouble = !!state && state !== 'operational'
  const tone = row && !row.ok ? 'muted' : low ? 'warn' : 'ok'
  const tip = [
    row && row.ok
      ? tabLabel(activeTab) + ' 余额 ' + money(total) + ' · 今日已用 ' + money(today)
      : row
        ? tabLabel(activeTab) + ' 取不到：' + explainRow(row)
        : '正在取余额…',
    other && other.ok ? '另一家 ' + tabLabel(otherTab) + ' ' + money(other.total) : '',
    sessionYuan != null ? '本会话约 ' + yuan(sessionYuan) : '',
    view ? '服务 ' + (STATE_TEXT[state] || state) : statusError ? '服务状态没取到' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const refresh = () => {
    haptic('tap')
    queryClient.invalidateQueries({ queryKey: [ID, 'balances'] })
    queryClient.invalidateQueries({ queryKey: [ID, 'status'] })
  }

  const chipLabel = total != null ? money(total) : row ? '余额 —' : '…'

  return jsxs(Fragment, {
    children: [
      jsx('style', { children: STYLE }),
      jsx(TurnWatcher, {}),
      jsxs(Popover, {
        open,
        onOpenChange: setOpen,
        children: [
          jsx(PopoverTrigger, {
            asChild: true,
            children: jsxs('button', {
              type: 'button',
              title: tip,
              className: cn(
                'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] transition-colors',
                'hover:bg-(--chrome-action-hover) hover:text-foreground',
                row && !row.ok ? 'text-(--ui-text-quaternary)' : 'text-(--ui-text-tertiary)'
              ),
              onClick: () => haptic('tap'),
              children: [
                jsx(Whale, { size: 15, dim: !(row && row.ok) }),
                jsx('span', { className: 'tabular-nums', children: chipLabel }),
                trouble || low
                  ? jsx('span', {
                      className: 'h-1.5 w-1.5 rounded-full',
                      style: { background: trouble ? STATE_COLOR[state] : 'var(--ui-yellow)' }
                    })
                  : null
              ]
            })
          }),
          jsx(PopoverContent, {
            align: 'end',
            className: 'w-auto p-0',
            children: jsx(Detail, {
              rows,
              ledgers,
              settings,
              onChange,
              refreshing: query.isFetching && !rows,
              onRefresh: refresh,
              status: view,
              statusError
            })
          })
        ]
      })
    ]
  })
}

function onChange(key, value) {
  const next = Object.assign({}, settingsAtom.get(), { [key]: value })
  settingsAtom.set(next)
  try {
    if (ctxRef) ctxRef.storage.set('settings', next)
  } catch (err) {
    /* 存不下就只活在本轮 */
  }
}

/** 从插件自己的数据文件夹里读角色图（avatar.png），没有就用内置手绘鲸鱼。 */
async function loadAvatar() {
  const files = ctxRef && ctxRef.files
  if (!files || typeof files.readDataUrl !== 'function') return
  try {
    const res = await files.readDataUrl('data', 'avatar.png')
    if (res && res.ok && res.url) avatarAtom.set(res.url)
    else if (res && res.ok === false && res.error === 'not-found') avatarAtom.set('')
  } catch (err) {
    /* 读不到就用内置图形 */
  }
}

/** Chip 挂载时把刷新函数挂过来，⌘K 命令也能触发重取。 */
let refreshRef = null
/** 最近一次的服务状态，给 ⌘K 命令读（组件外拿不到 query 数据）。 */
let statusRef = null

/* ────────────────────────── 插件入口 ────────────────────────── */

export default {
  id: ID,
  name: NAME,
  register(ctx) {
    ctxRef = ctx

    // 设置与账本从插件自己的存储里读回来
    let stored = {}
    try {
      stored = ctx.storage.get('settings', {}) || {}
    } catch (err) {
      stored = {}
    }
    settingsAtom.set(Object.assign({}, DEFAULTS, stored))
    ledgersAtom.set(loadLedgers())
    void loadAvatar()

    ctx.register({
      id: 'dw-chip',
      area: 'statusBar.right',
      order: 110,
      render: () => jsx(Chip, {})
    })

    // ⌘K 命令
    ctx.register({
      id: 'dw-refresh',
      area: PALETTE_AREA,
      data: {
        id: 'deepseek-whale-refresh',
        label: '刷新余额（DeepSeek / 小米）',
        keywords: ['deepseek', 'xiaomi', 'mimo', '余额', 'balance'],
        run: () => {
          haptic('tap')
          if (refreshRef) refreshRef()
        }
      }
    })

    ctx.register({
      id: 'dw-speak',
      area: PALETTE_AREA,
      data: {
        id: 'deepseek-whale-speak',
        label: '报一下两家余额',
        keywords: ['deepseek', 'xiaomi', 'mimo', '余额', 'balance', '鲸鱼'],
        run: () => {
          const ledgers = ledgersAtom.get()
          const today = dayKey(Date.now())
          const parts = TAB_IDS.filter((id) => ledgers[id] && ledgers[id].last).map(
            (id) =>
              tabLabel(id) +
              ' ' +
              money(num(ledgers[id].last.total)) +
              '（今天用了 ' +
              money(spendOfDay(ledgers[id], today)) +
              '）'
          )
          if (!parts.length) {
            notify('info', '还没有取到余额，点一下状态栏的鲸鱼试试。')
            return
          }
          const text = parts.join('；')
          if (!petSay(text, 'dw-balance')) notify('info', text)
        }
      }
    })

    ctx.register({
      id: 'dw-status',
      area: PALETTE_AREA,
      data: {
        id: 'deepseek-whale-status',
        label: '查 DeepSeek 服务状态',
        keywords: ['deepseek', '状态', 'status', '故障', '可用性'],
        run: () => {
          const status = statusRef
          if (!status) {
            notify('info', '还没有取到服务状态，点一下状态栏的鲸鱼再试。')
            return
          }
          const top = status.active.length ? status.active[0] : null
          const head = 'DeepSeek ' + (STATE_TEXT[status.state] || status.state)
          if (!top) {
            const parts = status.components
              .filter((c) => num(c.uptime) > 0)
              .map((c) => shortName(c.name) + ' ' + num(c.uptime).toFixed(2) + '%')
            notify(
              'info',
              head +
                '。' +
                (parts.length ? '近 ' + num(status.uptimeDays || 90) + ' 天：' + parts.join('、') + '。' : '')
            )
            return
          }
          const kind = status.state === 'partial_outage' || status.state === 'full_outage' ? 'error' : 'warning'
          notify(kind, head + '：' + top.title + '（已持续 ' + fmtSpan(Date.now() - top.startedAt * 1000) + '）')
        }
      }
    })
  }
}
