# MUSE多线程（自用版）

多 AI 账号隔离 + 额度看板 + 群聊协作的 Windows 桌面工具，自用，不对外分发。

基于开源项目 [multi-agent-account-manager](https://github.com/ldjx7/multi-agent-account-manager)
（「叠号」，Apache-2.0）二次开发，原版权与许可证声明见 `LICENSE` / `NOTICE`，
改动清单见 `CHANGES.md`。

## 保留

- Muse 多账号隔离容器 + 额度/重置时间看板，轻量协议直连与网页窗口双模式
- ChatGPT · Dot 会员 OAuth 登录；Gemini Cookie 导入；自定义 AI 站点隔离窗口
- 多 AI 群聊：并行讨论 / 评审流 / A2A 接力 / 指挥官派活，@成员 / @渠道
- 本地 CLI 成员（如 Codex，登录会员额度）；PDF / Word / Excel 文档提取
- .maam 本地加密备份、局域网扫码同步（默认关）
- 代理池（sing-box）、本地 MCP、AI 笔记本：留代码，默认关闭

## 已斩

遥测上报、作者服务器/中转/更新源、抽奖福利与赞助、社区入口、Pro 入口、
Hark / Cue · Manus / 小豆 · 豆包平台、内置大脑与 API 模型入口、电脑控制与
手机远程、浏览器伴侣扩展、微信 / QQ 通道、一键群发、自动审批、翻译引擎
设置、抓包诊断、实时云同步（WebDAV / 自建 / 官网中转）、macOS / Android /
iOS 构建。

## 构建

GitHub Actions 手动触发（workflow_dispatch）或打 `v*` tag，只构建 Windows
x64 NSIS 安装包，产物在 workflow artifact 里下载。自动更新已禁用，
新版手动下载覆盖安装（账号数据不丢）。
