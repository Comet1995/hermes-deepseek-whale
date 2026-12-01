# DeepSeek 余额鲸 · Hermes 桌面插件

把 [DSH 的小鲸鱼余额挂件](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)搬到 Hermes 桌面：状态栏右侧一只小鲸鱼，盯着 DeepSeek 账户余额，点开是明细面板。

![面板预览](preview/screenshot.png)

> 上图由 `preview/popover.html` 静态走查页渲染，浅色/深色两种主题，含「部分降级 + 故障卡片」形态。

## 功能

状态栏芯片显示 `[头像] ¥45.87`，默认 60 秒刷新；余额低于预警线时数字旁多一个黄点，DeepSeek 服务出故障时黄点换成状态色（降级黄、部分中断橙、大面积中断红）。

点开面板（320px）：

| 行 | 含义 |
|---|---|
| DeepSeek 余额 | 大号数字，变化时上下滚动；下面一行是「充值 ¥x · 赠金 ¥y」 |
| 今日已用 | 按**余额下降**观测累计，不受充值与赠金干扰 |
| 本会话 | 按 token 与峰谷估算的本次会话花费（含派生出的子代理），切会话自动跟随 |
| 近 7 天 | 最近 7 个自然日的观测消费合计 |
| 峰谷 | 工作日 9–12、14–18 高峰，其余谷时；周末全天谷价；带倒计时 |
| 服务状态 | `status.deepseek.com` 的当前状态；有故障时多一张卡片（标题、持续时长、影响组件、最近进展） |
| API 服务可用性 | 四个 API 服务各一行，右侧为近 90 天可用率；出故障的那行换成状态文字并变色 |
| 最近事件 | 没有正在发生的故障时，显示最近一次事件的标题与「N 天前」 |

设置里可改：余额提醒线、今日预算、刷新间隔（30/60/120/300 秒）、两条宠物气泡开关、服务故障提醒，以及**后端不可用时的兜底 API Key**。

提醒按「自然日 + 事件」去重，走应用内通知：余额 ≤ 预警线（默认 5 元）、今日已用 ≥ 预算（默认关）、DeepSeek 服务故障（默认开）。

宠物气泡：余额变化 ≥ 0.01 时让 Hermes 核心宠物说一句「余额 ¥x，今天用了 ¥y」；每个回合结束（会话估算费用上涨）再报一次「这一轮约 ¥0.0x」。没养宠物就没有气泡，不影响芯片。

命令面板（⌘K / Ctrl+K）：`刷新 DeepSeek 余额`、`报一下 DeepSeek 余额`、`查 DeepSeek 服务状态`。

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

装完前端几秒内热加载；没出现就在命令面板跑一次「Reload desktop plugins」。后端路由首次被请求时热挂载，不需要重启网关。

**密钥**：后端先读环境变量 `DEEPSEEK_API_KEY`，没有再读 `<hermes home>\.env` 里的同名项。两者都没有时面板会提示，也可以在插件设置里填一个兜底 Key（只用于窗口直连）。

## 本会话花费怎么算

| 问题 | 做法 |
|---|---|
| 数据从哪来 | 后端只读打开 `%LOCALAPPDATA%\hermes\state.db`：`sessions` 取会话行，`session_model_usage` 取每段调用的时间与费用 |
| 为什么不用 focusedUsage | 桌面端推送的 usage 帧里没有 `cost_usd`，只有 token 与上下文 |
| 口径 | `sessions.estimated_cost_usd`（Hermes 按官方价目算）再按每段调用的时间补峰谷：工作日 9–12、14–18 的高峰价是谷价的 2 倍，定价表只存谷价。峰时占比优先用 `messages` 表里 assistant 消息的实际时间（每条≈一次调用），辅助行（cache_warm / title_generation）才回退到 usage 行区间均匀 |
| 单位 | **后端直接给人民币**：按 DeepSeek 官方人民币价目与美元价目的实际比值折算（flash 0.02/0.003、1/0.15、4/0.6 → 6.67；v4-pro → 6.82），不是外汇牌价（7.1 会高估约 6%）；接口同时保留 `costUsd` 便于对照 |
| 子代理 | `delegate_task` 派生的子会话各自一行（`source='subagent'`），按 `parent_session_id` 递归汇总，每行各自算峰谷 |
| 精确模式 | 后端增量解析 `logs/agent.log` 里每次调用的 `API call #` 行（带 session id、时间、in/out、cache 命中数），逐次按官方价目 + 峰谷计价；没有日志的老会话回退到 `sessions` 聚合估算，面板在「本会话」左侧标「精确」或「估算」 |
| 偏差 | 日志口径与余额账本实测差 0.6%（2026-12-01：¥5.23 vs ¥5.26，差的是起标题、缓存预热、后台评审这类不进 `API call #` 行的辅助调用）。日志只覆盖当前 `agent.log`（约两周）；更老的会话回退估算。余额接口本身有几分钟的批量延迟 |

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
│  └─ plugin_api.py         /ping、/balance、/status、/session
├─ desktop/
│  └─ plugin.js             桌面插件本体（约 1400 行，纯 ESM，无 JSX 语法）
├─ assets/
│  ├─ avatar-placeholder.svg  自绘占位鲸鱼（无头像时用内置 SVG）
│  └─ avatar.png            角色图，不入库（见 NOTICE）
├─ preview/
│  ├─ popover.html          面板排版的静态走查页
│  ├─ screenshot.png        走查页渲染图
│  └─ digits-alignment.png  数字滚动对齐的细节对比
└─ install.ps1              一键装到本机
```

后端接口前缀 `/api/plugins/deepseek-whale`：`GET /ping`、`GET /balance`、`GET /status`、`GET /session?id=<会话id>`。

## 开发

- **前端热重载**：改 `desktop/plugin.js` 存盘几秒内生效；不生效就跑一次命令面板的「Reload desktop plugins」。插件以 blob URL 加载，不能引用相对路径的图片，角色图要走 `ctx.files.readDataUrl('data', 'avatar.png')`。
- **后端要重启**：`plugin_api.py` 只在首次请求时被 import 进网关进程，改完必须重启网关（桌面端状态弹层右上角 ⏻）。
- **不动网关验证后端**：用 Hermes 的 venv python 直接 import：

```powershell
& "$env:LOCALAPPDATA\hermes\hermes-agent\venv\Scripts\python.exe" -c "import sys, json; sys.path.insert(0, r'$env:LOCALAPPDATA\hermes\plugins\deepseek-whale\dashboard'); import plugin_api; print(plugin_api.balance()); print(json.dumps(plugin_api.status(), ensure_ascii=False)[:600])"
```

- **看加载错误**：`%LOCALAPPDATA%\hermes\logs\errors.log` 里搜 `deepseek-whale`。
- **面板排版走查**：直接打开 `preview/popover.html`。

## 已知限制

- 只移植了「余额 + 今日已用 + 峰谷 + 本会话 + 服务状态 + 气泡提醒」这条主线。原挂件的拖拽吸附、镜像翻转、泡泡编辑器、音效、多厂商模板、逐轮明细窗口都没有，Hermes 插件也不能自建浮动窗口。
- 峰谷按北京时间的固定时段判断，DeepSeek 调整价格时段时需要改 `desktop/plugin.js` 与 `backend/plugin_api.py` 两处常量。
- 「本会话花费」依赖 `state.db` 的表结构，Hermes 改 schema 时 `/session` 会失效（其余功能不受影响）。

## 许可与致谢

- 本项目 MIT，见 `LICENSE`。
- 记账口径与产品形态参考 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)（MIT）；上游美术素材不在 MIT 范围内，本仓库不包含，只带自绘占位图。
- 「DeepSeek」为深度求索公司商标，本项目与其无隶属关系，仅调用公开 API。

细节与第三方声明见 `NOTICE.md`。
