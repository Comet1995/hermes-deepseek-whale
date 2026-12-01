/**
 * DeepSeek 余额鲸 —— Hermes 桌面插件
 *
 * 把 DSH 上那只「住在界面右下角的小鲸鱼」搬到 Hermes：
 * - 状态栏右侧一只小鲸鱼 + 余额，60 秒自动刷新，点开是明细面板
 * - 余额（总余额 / 充值 / 赠金）、今日已用、近 7 天、峰谷时段、本会话费用
 * - 余额变化 / 每一轮消耗时，让核心宠物替它冒个泡（ctx.pet.say）
 * - 余额过低、今日预算超了，弹一次提醒
 *
 * 取数：优先走后端 /api/plugins/deepseek-whale/balance（密钥从 Hermes 的 .env 读，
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
const NAME = 'DeepSeek 余额鲸'
const BALANCE_URL = 'https://api.deepseek.com/user/balance'
const BJ_OFFSET = 8 * 3600 * 1000
const KEEP_DAYS = 120
const KEEP_SAMPLES = 400

const DEFAULTS = {
  warnBelow: 5, // 余额低于这个数提醒（0 = 不提醒）
  budget: 0, // 今日已用超过这个数提醒（0 = 不提醒）
  intervalSec: 60, // 自动刷新间隔
  petBubbles: true, // 余额变化时让宠物冒泡
  turnBubbles: true, // 每轮消耗冒泡
  statusWatch: true, // 服务出故障时弹一次提醒
  apiKey: '' // 后端不可用时的兜底密钥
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
/** 账本（响应式）：采样、按日累计。 */
const ledgerAtom = atom({ last: null, days: {}, recent: [], alerts: {} })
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

function normalize(body, source) {
  const info = (body && body.balance_infos && body.balance_infos[0]) || {}
  return {
    ok: true,
    total: num(info.total_balance),
    granted: num(info.granted_balance),
    toppedUp: num(info.topped_up_balance),
    currency: info.currency || 'CNY',
    available: body ? body.is_available !== false : true,
    fetchedAt: Date.now(),
    source: source || ''
  }
}

async function fetchDirect(key) {
  let res
  try {
    res = await fetch(BALANCE_URL, {
      headers: { Authorization: 'Bearer ' + key },
      cache: 'no-store'
    })
  } catch (err) {
    throw new BalanceError('network', '网络不通，余额暂时取不到。')
  }
  if (res.status === 401 || res.status === 403) {
    throw new BalanceError('auth', '密钥无效或没有权限。')
  }
  if (!res.ok) throw new BalanceError('http', '接口返回 ' + res.status + '。')
  return normalize(await res.json(), '设置里的密钥')
}

async function fetchBalance() {
  const settings = settingsAtom.get()
  if (settings.apiKey) return fetchDirect(settings.apiKey.trim())
  if (!ctxRef || typeof ctxRef.rest !== 'function') {
    throw new BalanceError('backend-off', '插件后端不可用。')
  }
  let data
  try {
    data = await ctxRef.rest('/balance')
  } catch (err) {
    throw new BalanceError('backend-off', '后端没有挂上：重启网关后才会读到密钥。')
  }
  if (!data || data.ok !== true) {
    throw new BalanceError((data && data.error) || 'backend', (data && data.message) || '后端取不到余额。')
  }
  return normalize(data.body || data, data.key_source ? 'Hermes .env（' + data.key_source + '）' : 'Hermes .env')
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

function explainError(err) {
  const code = err && err.code ? err.code : 'unknown'
  const map = {
    'backend-off': '读不到密钥：插件后端没挂上，重启网关即可；也可以在下面填一个密钥先用着。',
    no_key: 'Hermes 的 .env 里没有 DEEPSEEK_API_KEY。填一个密钥，或在 .env 里加上再重启网关。',
    auth: '密钥无效或没有权限，去 DeepSeek 平台看看这个 key 还在不在。',
    network: '网络不通，余额暂时取不到，稍后自动重试。',
    http: 'DeepSeek 接口报错，多半是临时的，稍后自动重试。'
  }
  return map[code] || '取不到余额：' + (err && err.message ? err.message : '未知原因')
}

/* ────────────────────────── 记账 ────────────────────────── */

function loadLedger() {
  let raw = null
  try {
    raw = ctxRef ? ctxRef.storage.get('ledger', null) : null
  } catch (err) {
    raw = null
  }
  const base = { last: null, days: {}, recent: [], alerts: {} }
  if (!raw || typeof raw !== 'object') return base
  return {
    last: raw.last && Number.isFinite(num(raw.last.total)) ? raw.last : null,
    days: raw.days && typeof raw.days === 'object' ? raw.days : {},
    recent: Array.isArray(raw.recent) ? raw.recent.slice(-KEEP_SAMPLES) : [],
    alerts: raw.alerts && typeof raw.alerts === 'object' ? raw.alerts : {}
  }
}

function saveLedger(ledger) {
  try {
    if (ctxRef) ctxRef.storage.set('ledger', ledger)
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
function observe(data) {
  const ts = data.fetchedAt
  const total = num(data.total)
  const prev = ledgerAtom.get()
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
  ledgerAtom.set(ledger)
  saveLedger(ledger)
  return { ledger, delta }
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

/** 余额过低 / 预算超支：每个「自然日 + 事件」只提醒一次。 */
function checkAlerts(ledger, total) {
  const settings = settingsAtom.get()
  const today = dayKey(Date.now())
  const alerts = Object.assign({}, ledger.alerts)
  let changed = false
  if (settings.warnBelow > 0 && total > 0 && total <= settings.warnBelow) {
    if (alerts.low !== today) {
      alerts.low = today
      changed = true
      notify('warning', 'DeepSeek 余额只剩 ' + money(total) + '，记得充值。', ID + '-low-' + today)
    }
  } else if (total > settings.warnBelow) {
    if (alerts.low && alerts.low !== today) {
      alerts.low = null
      changed = true
    }
  }
  if (settings.budget > 0) {
    const spent = spendOfDay(ledger, today)
    if (spent >= settings.budget && alerts.budget !== today) {
      alerts.budget = today
      changed = true
      notify('warning', '今天 DeepSeek 已经用了 ' + money(spent) + '，超过你设的 ' + money(settings.budget) + '。', ID + '-budget-' + today)
    }
  }
  if (changed) {
    ledger.alerts = alerts
    ledgerAtom.set(Object.assign({}, ledger))
    saveLedger(ledger)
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
        label: '今日预算（0 = 不提醒）',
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
        placeholder: 'sk-...（可留空）',
        onChange: (e) => onChange('apiKey', e.target.value)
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

function Detail({ data, error, ledger, settings, onChange, onRefresh, refreshing, status, statusError }) {
  const [showSettings, setShowSettings] = useState(false)
  const [now, setNow] = useState(Date.now())
  // 当前聚焦的会话：切会话时这个原子变，查询键跟着变，本会话花费自动换
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const sessionQuery = useQuery({
    queryKey: [ID, 'session', 1, sessionId],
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

  const total = data ? num(data.total) : 0
  const todayKey = dayKey(now)
  const today = spendOfDay(ledger, todayKey)
  const week = spendOfLastDays(ledger, 7)
  const peak = peakInfo(now)
  const sessData =
    sessionQuery.data && sessionQuery.data.session && sessionQuery.data.session.id === sessionId
      ? sessionQuery.data
      : null
  const sessionCost = sessData
    ? Number(sessData.total.costCny != null ? sessData.total.costCny : sessData.total.costUsd * CNY_PER_USD)
    : 0
  // 后端能逐次对账（agent.log）时标「精确」，只能按会话聚合估时标「估算」
  const priceLabel = sessData && sessData.priceSource === 'log' ? '精确' : '估算'
  const sessionTokens = sessData ? Number(sessData.total.tokens || 0) : 0
  const sessionSubs = sessData ? Number(sessData.subagents.count || 0) : 0
  const low = settings.warnBelow > 0 && total > 0 && total <= settings.warnBelow
  const overBudget = settings.budget > 0 && today >= settings.budget

  return jsxs('div', {
    className: 'flex w-80 flex-col gap-1.5 p-3',
    children: [
      // 头部：鲸鱼 + 大数字
      jsxs('div', {
        className: 'flex items-start gap-3',
        children: [
          jsx(Whale, { size: 44, dim: !data, bob: !!data }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col',
            children: [
              jsxs('div', {
                className: 'flex items-baseline justify-between gap-2',
                children: [
                  jsx('span', { className: 'text-[0.6875rem] text-(--ui-text-tertiary)', children: 'DeepSeek 余额' }),
                  data
                    ? jsx('span', {
                        className: cn(
                          'text-[0.625rem]',
                          low ? 'text-(--ui-yellow)' : 'text-(--ui-text-quaternary)'
                        ),
                        children: low ? '偏低了' : data.available ? '可用' : '已停用'
                      })
                    : null
                ]
              }),
              data
                ? jsx(Roll, {
                    className: 'text-[1.375rem] font-semibold leading-tight tabular-nums',
                    text: total.toFixed(2)
                  })
                : jsx('span', {
                    className: 'text-[1.375rem] font-semibold leading-tight text-(--ui-text-quaternary)',
                    children: error ? '取不到' : '…'
                  }),
              data
                ? jsxs('div', {
                    className: 'text-[0.625rem] text-(--ui-text-quaternary)',
                    children: ['充值 ' + money(data.toppedUp) + ' · 赠金 ' + money(data.granted)]
                  })
                : jsx('div', {
                    className: 'text-[0.625rem] leading-snug text-(--ui-text-quaternary)',
                    children: error ? explainError(error) : '正在取余额…'
                  })
            ]
          })
        ]
      }),

      low || overBudget
        ? jsx('div', {
            className:
              'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-control-hover-background) px-2 py-1 text-[0.625rem] leading-relaxed text-(--ui-text-secondary)',
            children: low
              ? '余额低于 ' + money(settings.warnBelow) + '，记得充值。'
              : '今天已用 ' + money(today) + '，超过预算 ' + money(settings.budget) + '。'
          })
        : null,

      Divider(),

      Row({ label: '今日已用', hint: '按余额下降观测', children: money(today) }),
      sessionCost > 0 || sessionTokens > 0
        ? Row({
            label: '本会话',
            hint: priceLabel + (sessionSubs ? ' · 含 ' + sessionSubs + ' 个子代理' : ''),
            children: jsxs('span', {
              children: [
                yuan(sessionCost),
                jsx('span', {
                  className: 'ml-1 text-[0.625rem] text-(--ui-text-quaternary)',
                  children: tokens(sessionTokens) + ' token'
                })
              ]
            })
          })
        : null,
      Row({ label: '近 7 天', children: money(week) }),
      Row({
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
      }),

      Divider(),

      jsx(StatusLines, { status, error: statusError, now }),

      Divider(),

      jsxs('div', {
        className: 'flex items-center gap-1',
        children: [
          jsx('button', {
            type: 'button',
            className:
              'flex min-w-0 flex-1 items-center gap-1 text-left text-[0.625rem] text-(--ui-text-quaternary) hover:text-(--ui-text-secondary)',
            title: data ? '数据来自 DeepSeek 账户接口，' + (data.source || '') : '还没取到数据',
            onClick: () => setShowSettings((v) => !v),
            children: jsxs(Fragment, {
              children: [
                jsx('span', {
                  className: 'truncate',
                  children: error ? '更新失败' : data ? ago(data.fetchedAt) + '更新' : '等待更新'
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

      showSettings
        ? jsx(SettingsPanel, { settings, onChange })
        : null
    ]
  })
}

/* ────────────────────────── 每轮消耗监听 ────────────────────────── */

function TurnWatcher() {
  const settings = useValue(settingsAtom)
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const query = useQuery({
    queryKey: [ID, 'session', 1, sessionId],
    queryFn: () => fetchSession(sessionId),
    enabled: !!sessionId,
    refetchInterval: 5000,
    staleTime: 2000,
    retry: 0,
    refetchOnWindowFocus: false
  })
  const last = useRef({ sid: null, cost: null })
  const acc = useRef(0)
  const timer = useRef(null)

  const sess =
    query.data && query.data.session && query.data.session.id === sessionId ? query.data : null
  const cost = sess
    ? Number(sess.total.costCny != null ? sess.total.costCny : sess.total.costUsd * CNY_PER_USD)
    : null

  useEffect(() => {
    const prev = last.current
    // 切了会话：基线跟着换，别把另一个会话的累计额当成这一轮
    if (prev.sid !== sessionId) {
      last.current = { sid: sessionId, cost }
      acc.current = 0
      return
    }
    if (cost == null) return
    last.current = { sid: sessionId, cost }
    if (prev.cost == null) return
    const delta = cost - prev.cost
    if (delta <= 0.003) return
    acc.current += delta
    if (!settings.turnBubbles) {
      acc.current = 0
      return
    }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const sum = acc.current
      acc.current = 0
      if (sum > 0) petSay('这一轮约 ' + yuan(sum), 'dw-turn', 'info')
    }, 2500)
  }, [sessionId, cost, settings.turnBubbles])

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
  const ledger = useValue(ledgerAtom)
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const previous = useRef(null)
  // 本会话花费：和弹层共用同一个查询键，切会话自动换、不会重复请求
  const sessionId = useValue(host.state.focusedStoredSessionId)
  const sessionQuery = useQuery({
    queryKey: [ID, 'session', 1, sessionId],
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
    queryKey: [ID, 'balance'],
    queryFn: fetchBalance,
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

  const data = query.data && query.data.ok ? query.data : null
  const error = query.error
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
      queryClient.invalidateQueries({ queryKey: [ID, 'balance'] })
      queryClient.invalidateQueries({ queryKey: [ID, 'status'] })
    }
    return () => {
      refreshRef = null
    }
  }, [queryClient])

  // 每次拿到新余额：记账 + 预警 + 宠物冒泡
  useEffect(() => {
    if (!data) return
    const { ledger: next, delta } = observe(data)
    checkAlerts(next, num(data.total))
    const prevTotal = previous.current
    previous.current = num(data.total)
    if (prevTotal != null && Math.abs(delta) >= 0.005 && settings.petBubbles) {
      const today = spendOfDay(next, dayKey(Date.now()))
      petSay(
        delta < 0
          ? '余额 ' + money(num(data.total)) + '，今天用了 ' + money(today)
          : '余额涨了 ' + money(delta) + '，现在 ' + money(num(data.total)),
        'dw-balance',
        'info'
      )
    }
  }, [data])

  const total = data ? num(data.total) : null
  const today = spendOfDay(ledger, dayKey(Date.now()))
  const low = settings.warnBelow > 0 && total != null && total <= settings.warnBelow

  const state = viewState
  const trouble = !!state && state !== 'operational'
  const tone = error ? 'muted' : low ? 'warn' : 'ok'
  const tip = [
    error
      ? '取不到 DeepSeek 余额：' + explainError(error)
      : total == null
        ? '正在取 DeepSeek 余额…'
        : 'DeepSeek 余额 ' + money(total) + ' · 今日已用 ' + money(today),
    sessionYuan != null ? '本会话约 ' + yuan(sessionYuan) : '',
    view
      ? '服务 ' + (STATE_TEXT[state] || state)
      : statusError
        ? '服务状态没取到'
        : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const refresh = () => {
    haptic('tap')
    queryClient.invalidateQueries({ queryKey: [ID, 'balance'] })
    queryClient.invalidateQueries({ queryKey: [ID, 'status'] })
  }

  const chipLabel = data ? money(total) : error ? '余额 —' : '…'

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
                error ? 'text-(--ui-text-quaternary)' : 'text-(--ui-text-tertiary)'
              ),
              onClick: () => haptic('tap'),
              children: [
                jsx(Whale, { size: 15, dim: !data }),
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
              data,
              error,
              ledger,
              settings,
              onChange,
              refreshing: query.isFetching && !data,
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
    ledgerAtom.set(loadLedger())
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
        label: '刷新 DeepSeek 余额',
        keywords: ['deepseek', '余额', 'balance'],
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
        label: '报一下 DeepSeek 余额',
        keywords: ['deepseek', '余额', 'balance', '鲸鱼'],
        run: () => {
          const ledger = ledgerAtom.get()
          const last = ledger.last
          if (!last) {
            notify('info', '还没有取到余额，点一下状态栏的鲸鱼试试。')
            return
          }
          const text = '余额 ' + money(num(last.total)) + '，今天用了 ' + money(spendOfDay(ledger, dayKey(Date.now())))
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
