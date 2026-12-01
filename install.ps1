# 安装 / 更新 DeepSeek 余额鲸到本机 Hermes
#
# 用法：在 PowerShell 7 里跑
#   pwsh -File .\install.ps1
#
# 做四件事：
#   1. 后端  backend\*  → %LOCALAPPDATA%\hermes\plugins\deepseek-whale\
#   2. 前端  desktop\plugin.js → %LOCALAPPDATA%\hermes\desktop-plugins\deepseek-whale\plugin.js
#   3. 角色图 assets\avatar.png → %APPDATA%\Hermes\plugin-files\data\deepseek-whale\avatar.png
#   4. 把 deepseek-whale 加进 config.yaml 的 plugins.enabled（后端路由要这个白名单）
#
# 前端热重载，几秒内生效；后端路由首次请求时热挂载。
# 注意：后端一旦挂载过，再改 plugin_api.py 必须重启网关才生效（模块已在网关进程里）。

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$hermes = Join-Path $env:LOCALAPPDATA 'hermes'
$pluginRoot = Join-Path $hermes 'plugins\deepseek-whale'
$desktopRoot = Join-Path $hermes 'desktop-plugins\deepseek-whale'
$dataRoot = Join-Path $env:APPDATA 'Hermes\plugin-files\data\deepseek-whale'

Write-Host '安装 DeepSeek 余额鲸' -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path (Join-Path $pluginRoot 'dashboard') | Out-Null
New-Item -ItemType Directory -Force -Path $desktopRoot | Out-Null
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null

Copy-Item (Join-Path $here 'plugin.yaml') (Join-Path $pluginRoot 'plugin.yaml') -Force
Copy-Item (Join-Path $here 'backend\plugin_api.py') (Join-Path $pluginRoot 'dashboard\plugin_api.py') -Force
Copy-Item (Join-Path $here 'backend\manifest.json') (Join-Path $pluginRoot 'dashboard\manifest.json') -Force
Copy-Item (Join-Path $here 'desktop\plugin.js') (Join-Path $desktopRoot 'plugin.js') -Force
if (Test-Path (Join-Path $here 'assets\avatar.png')) {
  Copy-Item (Join-Path $here 'assets\avatar.png') (Join-Path $dataRoot 'avatar.png') -Force
}

Write-Host '  后端 / 前端 / 角色图 已就位' -ForegroundColor Green

# 加进 plugins.enabled（幂等）
$configPath = Join-Path $hermes 'config.yaml'
$config = Get-Content $configPath -Raw -Encoding UTF8
if ($config -notmatch '(?m)^\s*-\s*deepseek-whale\s*$') {
  & (Join-Path $hermes 'bin\hermes.exe') plugins enable deepseek-whale | Out-Host
} else {
  Write-Host '  plugins.enabled 里已经有 deepseek-whale' -ForegroundColor DarkGray
}

Write-Host ''
Write-Host '完成。前端几秒内热加载；状态栏右侧应出现小鲸鱼。' -ForegroundColor Cyan
Write-Host '没出现就在命令面板跑一次 Reload desktop plugins。' -ForegroundColor DarkGray
