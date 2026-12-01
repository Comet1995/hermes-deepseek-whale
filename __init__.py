"""DeepSeek 余额鲸 —— agent 侧只有一个空壳。

这个插件干活的是两半：
- desktop/plugin.js（装到 desktop-plugins/）—— 状态栏小鲸鱼、明细面板、宠物冒泡；
- dashboard/plugin_api.py —— 读密钥、调 DeepSeek 余额接口。

agent 这边没有工具、没有钩子，register() 什么都不注册。
"""


def register(ctx):  # noqa: ARG001 - 契约要求有 register()，这里是空实现
    return None
