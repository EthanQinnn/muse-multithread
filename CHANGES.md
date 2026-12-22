# CHANGES — 基于上游的二次开发改动

上游：ldjx7/multi-agent-account-manager v0.9.11（Apache-2.0）。
本仓库为自用修改版，产品名「MUSE多线程」，只构建 Windows。

## v0.9.12「八核十六线程」（2026-12-22）
- 删除左侧栏 Instinct 灰色占位入口；Grok Bot 入口保留并放开
  （原作者标「暂未支持」，现可点，网页登录 x.com/i/chat）。
- Gemini 自动吸取 Cookie：浏览器开着时锁住数据库复制必失败，
  改为非致命等待继续轮询，不再弹原始报错；正道是「手动粘贴
  Cookie」（DevTools Network 里复制整段 cookie 请求头）。
- 界面名/窗口标题改为「八核十六线程」（安装包名暂不变，避免重复安装）。

## 品牌
- 应用名/窗口标题/托盘/安装包名改为「MUSE多线程」，
  bundle identifier 改为 `com.ethanqinnn.muse-multithread`，
  package/Cargo 名改为 `muse-multithread`，homepage 去作者域名。
- LICENSE 原文保留，新增 NOTICE / 本文件。图标暂沿用上游。

## 遥测与作者服务（拆除，非默认关）
- `observability.rs`：遥测开关强制 false，`flush_telemetry_once` 与
  诊断日志上报函数直接返回、不发网络请求；本地诊断日志保留。
- 作者服务器/中转/Pro 公钥的构建时注入常量全部硬编码为空
  （updater / self_hosted_sync / site_adapters / sync_bundle / welfare）。
- `updater.rs`：检查更新恒返回无更新，应用内更新禁用；
  社区二维码/赞助名单不再拉取，作者联系方式清空。

## 入口斩杀（UI 隐藏，底层代码休眠保留以便合并上游）
- 平台：Hark / Cue · Manus / 小豆 · 豆包在 providers.rs 置 `enabled: false`。
- 内置大脑/电脑控制/API 网关：弹窗只留 MCP tab；电脑控制设置保存时
  强制 `enabled=false, allow_remote_control=false`。
- API 外部模型：成员弹窗只留本地 CLI，预设行隐藏。
- 设置页：一键群发、扩展与通道（浏览器伴侣扩展 + 微信/QQ）两个 tab 移除；
  翻译引擎、自动审批、抓包诊断、遥测开关、日志上报区块隐藏；
  自动审批在保存路径强制 false。
- 福利/抽奖/赞助/社区：刷新函数短路，横幅/侧栏/顶栏/移动端入口渲染为空，
  侧栏与设置页按钮、顶栏云端刷新、作者账号登录入口、命令面板相关项移除。
- 同步：云端自动同步 tab 与官网中转开关隐藏，只留扫码/局域网与
  .maam 加密备份文件。
- Gemini：从前端 unsupported 名单放开，Cookie 导入入口可用（待实机验收）。

## 默认值
- 遥测默认关（且强制关）；自动审批、电脑控制、本地 MCP、
  笔记本 AI 读写、代理池均默认关。

## 构建与仓库
- `.github/workflows/release.yml` 重写为只构建 Windows x64 NSIS，
  workflow_dispatch + `v*` tag 触发，artifact 上传；删除 Pro overlay
  注入、作者 secrets、macOS/Android/iOS job 与 publish job。
- 删除 sync-server-docker / sync-sponsors-readme 两个 workflow。
- 删除 website/、browser-extension/（嵌入引用已改空占位）、
  sync-server/、sync-server-cf/、relay-worker/、community.json、
  thanks.json、README.en.md、docs/ 与作者社区/赞助图片。
- README 换为自用说明。
