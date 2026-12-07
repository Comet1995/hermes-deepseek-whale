# 余额鲸 · Hermes 桌面插件（DeepSeek + 小米 MiMo）

把 [DSH 的小鲸鱼余额挂件](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)搬到 Hermes 桌面：状态栏右侧一只小鲸鱼，盯着 **DeepSeek 与小米 MiMo** 两家账户余额，点开是带标签切换的明细面板。

![面板预览](preview/screenshot.png)

> 面板排版见 `preview/tabs.html`（浅色 DeepSeek / 浅色小米 / 深色取不到三态）。

## 功能

状态栏芯片显示当前标签那一家的余额（默认 DeepSeek，切标签跟着换），60 秒刷新；余额低于预警线时数字旁多一个黄点，DeepSeek 服务出故障时黄点换成状态色。

点开面板（320px），顶部两个标签 **DeepSeek / 小米 MiMo**，整个面板跟着切换：

| 行 | 含义 |
|---|---|
| 余额 | 当前平台的大号数字（变化时上下滚动）；下面一行 DeepSeek 是「充值 · 赠金」，小米是「现金 · 赠金」，有冻结/授信时再加一行 |
| 今日已用 | 当前平台按**余额下降**观测累计；两家都有数时提示里带「两家合计」 |
| 本会话 | 当前平台在这个会话上的花费；下面小字给出「精确/估算 · 模型名 · 子代理数」。模型是后端从 `agent.log` 与 `session_model_usage` 自动识别的（`deepseek-flash`、`mimo-v2.6-pro` …），同一会话换过模型会列出来 |
| 会话合计 | 这个会话跨两家一共花了多少（只有用过两家时才出现） |
| 近 7 天 | 当前平台最近 7 个自然日的观测消费 |
| 峰谷 | 只对 DeepSeek 显示（小米没有峰谷，全天一个价） |
| 服务状态 | 只在 DeepSeek 标签显示：`status.deepseek.com` 当前状态、在发生的故障、各 API 近 90 天可用率、最近事件 |

设置里可改：余额提醒线（两家各自判断）、今日预算（两家合计）、刷新间隔（30/60/120/300 秒）、两条宠物气泡开关、服务故障提醒，以及**后端不可用时的兜底密钥**（DeepSeek / 小米各一个）。

提醒按「自然日 + 事件」去重，走应用内通知：某家余额 ≤ 预警线（默认 5 元）、两家今日合计 ≥ 预算（默认关）、DeepSeek 服务故障（默认开）。

宠物气泡：余额变化 ≥ 0.005 时说明是哪一家、余额多少、今天用了多少；每个回合结束按平台拆开报「这一轮约 ¥0.0x」或「这一轮约 ¥0.05（DeepSeek ¥0.02 · 小米 MiMo ¥0.03）」。

命令面板（⌘K / Ctrl+K）：`刷新余额（DeepSeek / 小米）`、`报一下两家余额`、`查 DeepSeek 服务状态`。

## 安装

前提：Windows 上的 Hermes 桌面端（带插件 SDK 与网关插件 API），PowerShell 7。

```powershell
git clone https://github.com/Comet1995/hermes-deepseek-whale.git
cd hermes-deepseek-whale
pwsh -File .\install.ps1
```

脚本做四件事（都是覆盖式、可重复执行）：

1. `backend\*` → `%LOCALAPPDATA%\hermes\plugins\deepseek-whale\`
2. `desktop\plugin.js` → `%LOCALAPPDATA%\hermes\desktop-plugins\deepseek-whale\plugin.js`
3. `assets\avatar.png`（若存在）→ `%APPDATA%\Hermes\plugin-files\data\deepseek-whale\avatar.png`
4. 把 `deepseek-whale` 加进 `config.yaml` 的 `plugins.enabled`

装完前端几秒内热加载；没出现就在命令面板跑一次「Reload desktop plugins」。后端路由首次被请求时热挂载；**网关里已经加载过旧版后端时**，要让 `/balances` 生效必须重启一次网关（状态弹层右上角 ⏻）。

**密钥**：DeepSeek 读 `DEEPSEEK_API_KEY`，小米读 `XIAOMI_API_KEY`（也认 `MIMO_API_KEY`）；先环境变量，再 `<hermes home>\.env`。缺哪家就在那一家标签里提示，也可以在插件设置里填兜底密钥（只用于窗口直连）。

## 本会话花费怎么算

| 问题 | 做法 |
|---|---|
| 数据从哪来 | 后端只读打开 `%LOCALAPPDATA%\hermes\state.db`：`sessions` 取会话行，`session_model_usage` 按「平台 + 模型」分行取 token，`messages` 取调用时间分布 |
| 平台与模型怎么认 | 精确模式看 `agent.log` 每行的 `provider=` 与 `model=`（如 `provider=xiaomi model=mimo-v2.6-pro`）；没有日志的老会话看 `session_model_usage.billing_provider` 与 `model`。两者都按模型名兜底（`deepseek*` → DeepSeek，`mimo*` → 小米） |
| 精确模式 | 后端增量解析 `logs/agent.log` 里每次调用的 `API call #` 行（带 session id、时间、in/out、cache 命中数），逐次按各家人民币价目计价；DeepSeek 再按峰谷 ×2，小米不乘 |
| 人民币价目 | 内置两家官方价目（元/百万 token）：DeepSeek flash 0.02/1/4、v4-pro 0.15/4.5/13.5（峰时 ×2）；小米 `mimo-v2.6-pro` 0.025/3/6、`mimo-v2.6-flash` 0.02/1/2、`mimo-v2.6-pro-ultraspeed` 0.25/30/60（v2.5 同价，无峰谷） |
| 按平台拆开 | `/session` 返回 `byProvider`：每家一段 `costCny`、`costCnyToday`、`calls`、`tokens`、`models[]`。面板每个标签只取自己那一段，另给一行「会话合计」 |
| 单位 | 全程人民币；只有价目表查不到的模型才退回 `estimated_cost_usd` × 比值，面板标「估算」 |
| 子代理 | `delegate_task` 派生的子会话各自一行（`source='subagent'`），按 `parent_session_id` 递归汇总，每行各自算峰谷、各自分平台 |
| 重启/轮转 | 日志满 5 MB 会轮转。网关重启时把 `agent.log.3/.2/.1` 按旧→新整份补读，再读当前文件；运行中碰上轮转，就从上次 offset 补读 `agent.log.1` 的尾巴 |
| 跨天拆分 | 日志按北京时间的日期分组，同一会话跨天继续聊时按平台各自返回「今天」与「此前」；面板在「本会话」下面显示「今天 ¥x · 此前 ¥y」 |
| 偏差 | 日志口径与余额账本实测差 0.6%（2026-12-01：¥5.23 vs ¥5.26，差的是起标题、缓存预热、后台评审这类不进 `API call #` 行的辅助调用）。日志覆盖当前 `agent.log` 与轮转备份（约 20 MB）；更老的会话回退估算。余额接口本身有几分钟的批量延迟 |

## 服务状态是怎么取的

`status.deepseek.com` 是 Flashcat 托管的 Next.js 状态页，不是 Atlassian Statuspage（`/api/v2/status.json` 那套一律 404）。它自己的接口：

| 用途 | 接口 |
|---|---|
| 在线状态 + 组件 + 在发生的事件 | `GET /api/status-page/6410630422455/summary/active` |
| 近 N 天可用性（按组件） | `GET /api/status-page/6410630422455/summary/structure?start_at_from_seconds=&start_at_to_seconds=` |
| 事件历史 | `GET /api/status-page/6410630422455/change/list?start_at_seconds=&end_at_seconds=` |

`6410630422455` 是 DeepSeek 状态页的 id，写死在它的前端 bundle 里。接口不带 CORS 头，所以必须走 Python 后端，不能在渲染进程直接 fetch。

拼装规则：

- 状态取「在发生的事件里最严重的那个影响」：`full_outage > partial_outage > degraded > maintenance > operational`；没有在发生的事件就是 `operational`。
- 组件状态按事件里的 `affected_components[].status` 覆盖；标题中英双语，只留中文那半句。
- 面板只显示 API 侧：状态页里「对话服务」那一组（对话 / 上传文件 / 搜索）整组滤掉，故障卡片也按剩下四个 API 服务重算——网页对话挂了不会把鲸鱼点成黄的。
- 在线状态缓存 90 秒，最近事件缓存 10 分钟；取不到时返回上次数据并标 `stale`，不显示成「故障」。

## 隐私

- 除余额与服务状态请求外不发任何网络请求，不收集、不上传本地数据。
- API Key 只在网关进程里使用，不进入渲染进程的 DOM 与日志；设置里的兜底 Key 只存在本机插件存储。
- 「本会话花费」只读打开 `state.db`，读取会话标题、模型与费用字段，仅在本机面板展示。

## 目录结构

```
hermes-deepseek-whale/
├─ __init__.py              agent 侧空壳（契约要求 register()）
├─ plugin.yaml              插件清单（optional_env 写在这里）
├─ backend/
│  ├─ manifest.json         dashboard 后端声明
│  └─ plugin_api.py         /ping、/balances、/balance、/status、/session
├─ desktop/
│  └─ plugin.js             桌面插件本体（约 1800 行，纯 ESM，无 JSX 语法）
├─ assets/
│  ├─ avatar-placeholder.svg  自绘占位鲸鱼（无头像时用内置 SVG）
│  └─ avatar.png            角色图，不入库（见 NOTICE）
├─ preview/
│  ├─ popover.html          旧版面板静态走查页（单平台）
│  ├─ tabs.html             标签切换面板走查页（DeepSeek / 小米 / 取不到）
│  ├─ screenshot.png        走查页渲染图
│  └─ digits-alignment.png  数字滚动对齐的细节对比
└─ install.ps1              一键装到本机
```

后端接口前缀 `/api/plugins/deepseek-whale`：`GET /ping`、`GET /balances`、`GET /balance?provider=deepseek|xiaomi`、`GET /status`、`GET /session?id=<会话id>`（返回 `byProvider` 分平台、分模型）。

## 开发

- **前端热重载**：改 `desktop/plugin.js` 存盘几秒内生效；不生效就跑一次命令面板的「Reload desktop plugins」。插件以 blob URL 加载，不能引用相对路径的图片，角色图要走 `ctx.files.readDataUrl('data', 'avatar.png')`。
- **后端要重启**：`plugin_api.py` 只在首次请求时被 import 进网关进程，改完必须重启网关（桌面端状态弹层右上角 ⏻）。
- **不动网关验证后端**：用 Hermes 的 venv python 直接 import：

```powershell
& "$env:LOCALAPPDATA\hermes\hermes-agent\venv\Scripts\python.exe" -c "import sys, json; sys.path.insert(0, r'$env:LOCALAPPDATA\hermes\plugins\deepseek-whale\dashboard'); import plugin_api; print(plugin_api.balance()); print(json.dumps(plugin_api.status(), ensure_ascii=False)[:600])"
```

- **看加载错误**：`%LOCALAPPDATA%\hermes\logs\errors.log` 里搜 `deepseek-whale`。
- **面板排版走查**：直接打开 `preview/tabs.html`。

## 已知限制

- 小米只有**余额**接口：没有服务状态页，也没有套餐额度/剩余用量的公开接口（`/v1/platform/` 下 `plan`、`subscription`、`usage`、`quota` 全 404），所以小米标签不显示「服务状态」，Token Plan 额度仍要看网页控制台。
- 小米价目表按官方 2026-11-18 版（元/百万 token）写在后端 `_XIAOMI_RATES`；官方调价或出新模型要改这一处。`mimo-v2-pro` / `mimo-v2-omni` 现价目表已不列，按 pro 同价兜底并标「估算」。
- 峰谷按北京时间的固定时段判断，DeepSeek 调整价格时段时需要改 `desktop/plugin.js` 与 `backend/plugin_api.py` 两处常量；小米没有峰谷。
- 「本会话花费」依赖 `state.db` 的表结构，Hermes 改 schema 时 `/session` 会失效（其余功能不受影响）。
- 只移植了「余额 + 今日已用 + 峰谷 + 本会话 + 服务状态 + 气泡提醒」这条主线。原挂件的拖拽吸附、镜像翻转、泡泡编辑器、音效、多厂商模板、逐轮明细窗口都没有，Hermes 插件也不能自建浮动窗口。

## 许可与致谢

- 本项目 MIT，见 `LICENSE`。
- 记账口径与产品形态参考 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)（MIT）；上游美术素材不在 MIT 范围内，本仓库不包含，只带自绘占位图。
- 「DeepSeek」为深度求索公司商标，本项目与其无隶属关系，仅调用公开 API。

细节与第三方声明见 `NOTICE.md`。
