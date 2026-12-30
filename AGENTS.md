# DragonBot 项目维护手册

供维护本仓库的开发者和 AI 助手使用。读者首次安装请看 [README](README.md#第一次启动)。需要调用路径时查 [开发指南](docs/开发指南.md)，修改用户行为时同步 [使用说明](docs/使用说明.md) 和相应的组件或更新文档。

## 先确认修改对象

- 在仓库根目录执行 `git status --short --branch` 和 `git remote -v`，区分开发工作区、用户实际运行的安装目录和用来测试的干净副本。不要把包含凭据的远端地址贴进日志或回复。
- 本分支的发布目标是 `bravhgq/dragonbot` 的 `main`。上游项目是 `Silverdragon003/dragonbot`。另建 Fork 时同时调整 `package.json` 的 `repository`、`scripts/update/github.mjs`、更新测试和文档中的下载链接。
- 默认用简体中文沟通、编写界面文案和新增注释。命令、报错和 API 标识符保留原文。查证版本、模型能力、安装包来源时优先使用项目锁文件及官方文档，不把用户数据提交到检索服务。

## 让新安装可以独立运行

以 Windows x64、Windows PowerShell 5.1 和 Node.js 22 以上为目标。源码用户应当能通过 `安装环境.cmd`、`启动 DragonBot.cmd` 和图形面板完成配置。新增功能提供可见入口、默认行为、缺少凭据或组件时的提示，以及保存后重新启动的测试。

- 路径取自启动器、`src/paths.mjs` 和 `desktop/panel.ps1`。保留中文、空格路径及便携版支持。不要硬编码维护者的盘符、用户目录、代理端口、伙伴 ID、固定域名或硬件。避免依赖仓库外的脚本、人工创建的标记文件或对程序进程的临时修改。
- 设置按作用域存放。模型、密钥来源和搜索授权按伙伴保存。通话偏好和聊天记忆跟随绑定身份。代理与检索预算由同一数据目录共享。旧版升级需要补齐缺失字段并保留用户已经选择的值。
- 新选项要从 XAML 经过 PowerShell 的读取、脏状态、保存、后端验证，直到运行路径与状态回显。只修改界面默认值不能证明设置已生效。更换聊天或通话模型时保留伙伴和记忆身份，拒绝混用其他伙伴或服务的密钥。
- 个人数据使用应用现有的本机加密接口处理。普通版数据在 `%LOCALAPPDATA%\AstraQQ`，绿色版在 `用户数据`。真实令牌、密钥、登录状态、通话邀请、聊天、模型、录音和本机配置都不进 Git。诊断输出只包含需要的状态、错误类别和耗时。

## 修改入口和回归重点

| 范围 | 入口 | 至少核对 |
| --- | --- | --- |
| 伙伴和模型 | `desktop/companions.ps1`、`desktop/companion-editor.ps1`、`src/bridge.mjs`、`src/chat/provider.mjs` | 新建非默认伙伴、切换预设再还原、聊天模型不被预设覆盖、凭据按角色隔离 |
| 通话与字幕 | `desktop/call-center.ps1`、`src/calls/call-options.mjs`、`live.mjs`、`live-hybrid.mjs`、`web/call/` | 中文和日语切换、跟随识别、缺少模型、原文字幕、打断、静音、挂断后资源释放 |
| 流式回答 | `src/chat/voice-stream.mjs`、`model.mjs`、`src/calls/live-hybrid.mjs` | 截断与取消、工具请求不抢播、仅给本地识别的 DeepSeek 对答传草稿，中文等可读分句、日语等完整日文，最终台词和语气一致才复用，仅记录已确认播放的回答 |
| 搜索 | `src/search/web.mjs`、`search.mjs`、`budget.mjs`、`src/bilibili/` | 未授权、仅 Exa、关闭联网、检索词脱敏、限额与回退、视频链接校验 |
| 代理和订阅 | `desktop/subscription-proxy.ps1`、`src/subscription/` | 严格模式禁止绕过代理、不重复提交状态不明的请求、程序更新后重新校验 |
| 手机接听 | `src/calls/phone-tunnel.mjs`、`ngrok.mjs`、`live-tunnel.mjs` | 验证失败保留原线路、令牌不进入界面回显或参数、每通独立邀请、上行漏包与丢确认、二进制下行回退、端口占用和超时清理 |

性能测试区分冷启动与预热、合成语音与设备实拨、电脑端首包与手机实际出声。机器空闲时在安装菜单单独输入 `ZH` 或 `JA`，或用 `npm.cmd run bench:voice -- --zh --asr` 或 `--ja --asr` 检查标准安装的离线语音引擎。安装菜单应兼容便携 Node，自检前不得静态导入会加载个人配置的模块。验证自动断句时覆盖旧档案、手动 600 毫秒和重新开启自动三种状态。记录断句、识别、等候画面、模型、合成和播放各阶段。并行阶段不能简单相加。复制计时摘要与导出 CSV 只允许预定义的时长和计数，剪贴板拒绝时提供手动复制。测试用合成素材和隔离档案，避免发送真实 QQ 消息或改写用户记忆。

## 验证和交付

在干净检出的根目录使用 PowerShell。脚本执行策略限制 npm 时可使用 `npm.cmd`。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run doctor
npm.cmd run check
```

未安装可选 BGE 模型时部分测试会跳过。需要完整记忆回归时，再运行以下命令。

```powershell
npm.cmd run setup:memory
npm.cmd run test:full
git diff --check
npm.cmd run pack:source
```

1. 先跑改动相关测试，再跑全套。WPF 测试通过 `tests/support/` 的合成档案验证实际控件及保存事件。仅在需要验证真实鼠标命中且桌面可用时运行 `npm.cmd run test:mouse`。
2. 新增、移动或删除源码后同步 `scripts/source-files.json`。源码发布与更新 ZIP 都有白名单。运行 `node scripts/source.mjs`，检查 Git 跟踪的文件、待推送提交历史和实际 ZIP。保留原作者署名、资源许可和改动说明。
3. 在不含开发机 `local/`、用户档案和已有依赖的目录验证源码安装。记录未实测的设备、付费服务或端到端路径。需要部署时先确认程序空闲并备份，勿覆盖个人数据。
4. 获得发布授权后检查远端提交、分支和快进关系，推送明确的目标分支，回读远端提交号及源码下载包。遇到分叉先核对差异，避免强推覆盖他人工作。
