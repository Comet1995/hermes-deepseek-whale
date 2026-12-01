# 来源与许可

## 1. 本项目

- 代码：MIT，版权归 `Comet1995`。见 `LICENSE`。
- 这是一个 **Hermes 桌面端插件**，不是独立程序；依赖 Hermes 的插件 SDK 与网关插件 API。

## 2. 上游灵感与口径来源

- [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)（MIT）：DSH 的小鲸鱼余额挂件。
- 本项目移植了它的「余额下降记账」口径（余额下降记消费、上升记充值、两次采样间隔过长不记账）、峰谷时段的判断方式，以及面板信息的组织思路；代码是为 Hermes 插件体系重写的，不是上游代码的复制。
- 上游 `assets/` 下的美术素材**不在 MIT 覆盖范围内**，只随原插件分发。本仓库**不包含**该角色图，只带一枚自绘的 `assets/avatar-placeholder.svg` 占位鲸鱼；想用角色图请自备并确认使用权。

## 3. 第三方接口与商标

- DeepSeek 余额接口 `https://api.deepseek.com/user/balance`，服务状态页 `status.deepseek.com`（Flashcat 托管）的公开数据接口。
- 「DeepSeek」为深度求索公司的商标，本项目与深度求索无隶属关系，仅调用其公开 API。
- 状态页的页面 id（`6410630422455`）写死在其前端 bundle 中，接口若变更需要同步修改 `backend/plugin_api.py`。

## 4. 数据与隐私

- 插件不收集、不上传任何本地数据；除余额与服务状态请求外不发网络请求。
- API Key 只在网关进程内使用（环境变量或 `<hermes home>/.env`），不进入渲染进程的 DOM 与日志；插件设置里的「兜底 Key」只存在本机插件存储中。
- 「本会话花费」只读打开 `<hermes home>/state.db`，读取会话标题、模型与费用字段，不外发。
