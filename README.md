<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  <img src="public/domi-icon.png" width="96" alt="domi 图标">
</p>

<h1 align="center">domi</h1>

<p align="center">
  <strong>第一次用 domi，推荐先用 Codex 插件</strong><br>
  如果你已经能在电脑上用 Codex 聊天，装好 domi 插件就能在对话里完成大部分日常投研工作。
</p>

<p align="center">
  <a href="https://github.com/1DeepSheep/domi-plugin#新手从这里开始"><strong>从 Codex 插件开始</strong></a>
  ·
  <a href="#安装">安装 Mac 工作台（可选）</a>
  ·
  <a href="https://github.com/1DeepSheep/domi/issues">反馈问题</a>
</p>

## 第一次使用 domi

1. **打开[插件入门指南](https://github.com/1DeepSheep/domi-plugin#新手从这里开始)**，复制第一段话发给 Codex，让它检查并按需安装 domi。已启用插件就直接开始。
2. **新建一个 Codex 对话**，拖入商业计划书（BP）或粘贴会议文字稿，像平时聊天一样说出需求。还没有材料时，可以用指南里的虚构项目试一遍。

> 用 domi 读这份 BP，告诉我公司做什么、收入来自哪里、下次见创始人最该问哪三个问题。先不入库。

**什么时候用 Mac 工作台？** 喜欢点按钮、看录音列表、编辑文档，或者第一次要建立本地资料库时，可以按下方[安装步骤](#安装)操作。已有资料库请沿用原工作区。配置好后，关掉工作台也能在 Codex 里查项目、看人脉、整理待办。

需要从微信发任务或接收重要提醒时，请另行[连接微信](https://github.com/1DeepSheep/domi-plugin/blob/main/scripts/wechat-bridge/README.md)。主动推送需单独授权。外部写入仍需你明确提出。

## domi 最有价值的地方

### 1. 像分析师一样推进端到端工作流

在同一个任务里读取材料、调用工具、形成判断、写入资料库并给出下一步。任务保留上下文、附件、执行时间线和结果，不需要在人和多个工具之间反复复制粘贴。

### 2. 内置投研工作流

客户端自动安装匹配版本的 [domi 插件](https://github.com/1DeepSheep/domi-plugin)，提供项目研究、人物研究、投资快评、IC 报告、基本面与财务分析、行业扫描、会议纪要、项目入库和待办维护等投资工作流。

### 3. 能把零散信息变成可积累的机构记忆

项目、人脉、行业动态、纪要和待办事项以结构化索引与 Markdown 文档持续沉淀。domi 可以在用户选定的本地资料范围内查找已有材料，把新研究和历史信息关联起来，而不是每次从空白对话开始。

### 4. 本地优先，数据归用户

SQLite + Markdown 是唯一权威资料库，文档、图片和附件保存在用户选择的本地工作区。应用更新只替换客户端，不删除用户任务、信源清单、历史内容或连接设置；数据库升级前会保留备份。

### 5. 飞书是知识外挂和发布平台，不是管理前提

不连接飞书也能使用 domi 的本地资料库、文档库、行业动态和研究能力。连接自己的飞书账号后，可以按明确指令搜索 Base／Wiki／Docs／Drive、创建或编辑文档、发布本地 Markdown 副本或发送消息；飞书内容不会自动覆盖本地主库。

### 6. 从单个项目扩展到一个领域的信息规模

行业雷达可以维护新闻源、RSS、重点公众号和公开播客，按领域持续整理新闻、融资、技术、政策、市场与公司动态。研究任务也可以围绕某个赛道梳理项目、团队和关系线索，并把值得继续跟进的对象转成待办事项。

## 可以直接交给 domi 的工作

| 交给 domi 的输入 | 可以继续完成的工作 |
| --- | --- |
| 一段录音、音频或文字稿 | 生成文字稿或精修记录、结构化纪要、核心观点和跟进事项；项目类交流可继续做初评和入库 |
| 公司名、链接、BP、截图或 Datapack | 桌面研究、材料核验、项目画像、基本面／财务分析、投资评级和项目资料归档 |
| 一个赛道或研究问题 | Mapping 项目与人物、梳理技术和产业链、发现信息缺口、形成结构化研究或 slides |
| 招股书、财务报表或项目材料 | 提取经营与财务指标、分析商业模式和关键风险、形成可追溯的判断 |
| 一个待决策项目 | 投资快评、推进建议、IC 材料和交易谈判准备 |
| 一组关注领域和信源 | 行业动态扫描、事件归一和去重、重要性判断、融资与公司动态追踪 |
| 本地 Markdown 文档 | 在本地继续编辑、关联到项目；按明确指令发布为经过回读校验的飞书文档副本 |
| 会面主题、时间、地点和参会人 | 通过可选 Outlook 连接向明确选择的参会人发送日程邀请 |

大部分工作也可以在 Codex 中直接使用 [domi 插件](https://github.com/1DeepSheep/domi-plugin#新手从这里开始)完成。涉及资料库、PLAUD、飞书或 Outlook 时，先配置相应连接。

## 典型使用方式

```text
把这段创始人交流录音整理成纪要，给出核心判断和跟进事项，并归档到对应项目。

研究这家公司：核验公开信息和已有材料，分析商业模式与财务表现，判断是否值得继续推进。

Mapping 具身智能赛道的项目和关键人物，标出值得优先认识的人，并形成研究文档。

追踪 AI4S 最近一周的重要行业动态，去重后只保留会影响投资判断的事件。

基于 BP、Datapack 和历史交流写一份 IC 报告；所有结论标明证据和仍需核验的问题。

把这篇本地 Markdown 发布到我的飞书知识库，并在发布后核对标题、列表、表格、链接和图片。
```

## 工作台包含什么

- **连续任务**：流式执行、停止、恢复上下文、附件、排队与操作时间线；消息固定留在发送时的任务中。
- **资料库**：直接查看和编辑项目、人脉及行业动态的结构化字段，自动保存到本地 SQLite 和 Markdown。
- **文档库**：浏览、搜索和编辑本地 Markdown，预览 PDF，管理图片和附件。
- **行业雷达**：按领域查看最新动态，维护新闻源、重点公众号和播客信源，支持重点公众号文本或 List 文件批量导入。
- **待办事项**：每天本地时间 09:00 自动更新；软件关闭或电脑休眠时，下次打开补更，正在运行任务时等待空闲。顶部列出最多 3 件优先事项、判断依据和下一步动作；四类待办继续保存在本地 `0.待办事项.md`。手动更新计入当天，失败保留原列表并有限重试。
- **可选 PLAUD**：读取用户自己的 PLAUD 录音队列，转写后继续完成纪要、判断、归档与待办。
- **可选飞书**：把飞书作为外部参考资料库和发布平台，保留完整的 Base、Wiki、Docs、Drive、IM 和 Contact 能力。
- **可选 Outlook**：向用户指定的一个或多个参会人发送日程邀请。
- **可选微信桥接**：从自己的微信远程布置相互隔离的 Codex 任务，接收阶段进度、长结果与真实文件附件；Mac 保持在线即可，不要求另建云端任务服务。
- **安全更新**：发现新版本后在客户端下载；等待运行中的任务结束并完成安全落盘后，再重启安装。

## 本地主库与外部连接

domi 只有一套权威资料库：SQLite 保存项目、人脉、行业动态、待办和运行状态；Markdown、图片及附件统一放在用户选择的 `domi工作区`。飞书、PLAUD 和 Outlook 都是可选连接。

用户明确要求把某篇本地 Markdown 发布到飞书时，domi 会在写入前检查支持的内容和本地资源，上传图片，并在写入后回读校验文本与结构。无法证明兼容的内容会停止发布，不会静默丢失；远端副本也不会替代本地原件。

从旧版飞书主库升级的用户，在完成显式、安全并逐条验证的本地导入前，旧 Base、Wiki 和本地材料会继续按原模式运行。domi 不会静默切换到空的本地库，也不会自动删除或覆盖旧飞书内容。

## 安装

以下步骤只适用于 Mac 工作台。使用 Codex 插件读材料、写纪要，可以跳过本节。

> 工作台公开版支持 Apple Silicon（arm64）和 Intel（x64）Mac，要求 macOS 12 Monterey 或更高版本。安装包已经 Developer ID 签名、Apple 公证并附加公证票据。

### 1. 下载适合这台 Mac 的版本

1. 打开 [domi Releases](https://github.com/1DeepSheep/domi/releases/latest)。
2. M 系列芯片下载名称以 `arm64.dmg` 结尾的安装包；Intel 芯片下载名称以 `x64.dmg` 结尾的安装包。
3. 打开 DMG，把「domi」拖入“应用程序”文件夹，然后启动。也可以直接打开 DMG 内的 domi，在首次出现的引导中选择“安装并打开”。

从下载目录等其他位置启动正式版时，也会提供同样的一次性引导；选择“继续使用”后不会在每次启动时重复询问。安装需要的权限由 macOS 确认。若“应用程序”中已有 domi，引导会保留已有版本；请打开该版本并通过应用内软件更新升级，避免覆盖正在执行的任务。安装取消或失败时仍可继续使用，也可以稍后通过访达完成拖拽安装。

arm64 与 x64 继续分别提供，安装引导使用 Electron 内置能力，无需额外下载安装器。

### 2. 确认现有连接，开始使用

首次启动时，domi 优先复用本机已有的 Codex Runtime、登录状态和已配置的服务提供方，无需重新填写连接信息。缺少可用 Runtime 时，会校验并解压安装包内置的 OpenAI 官方独立发行版，无需打开终端或临时从 GitHub 下载。没有可用身份时，点击“登录并继续”，在官方登录页面完成登录后，domi 会自动确认状态。

点击“开始使用”后，工作台会检查任务所需的模型和工具，并通过一次不保存历史的临时任务验证模型响应和工具调用。程序还会检查本地文件写入与回读。验证通过后完成首次设置，缺少所需能力时会提示处理，不自动降低任务配置。

需要更改连接方式、使用 Responses 中转站或指定 Codex 路径时，再展开“高级设置”。中转站需要支持 OpenAI Responses API 及任务所需的模型和工具；密钥保存在 macOS 钥匙串。配置说明见 [Codex CLI 官方文档](https://developers.openai.com/codex/cli) 和 [Codex 配置参考](https://developers.openai.com/codex/config-reference)。

使用 VPN 或代理时，domi 会尝试将 macOS 为相关服务解析出的代理规则应用于 Codex；已有代理环境设置优先保留。复杂 PAC 分流或需要多个代理的规则可能无法自动对应，此时请在 VPN 中启用覆盖所有应用的连接方式，再重新检查。是否可连接仍取决于当前网络和代理规则，不保证某个 VPN 品牌或模式一定可用。

### 3. 使用默认资料位置，按需连接其他服务

新用户默认使用“文稿”目录中的 `domi工作区`，无需额外配置。首次设置完成时会创建或复用资料目录、初始化本地索引及 `0.待办事项.md`；已有资料位置继续沿用。需要其他保存位置时，可以在引导页点击“更改位置”。

飞书、PLAUD 和 Outlook 都是可选连接，进入应用后可在设置中按需配置；首次使用不要求填写 Base Token、Table ID 或 Wiki Space ID，也不会自动启用 PLAUD。domi 会自动准备与当前客户端匹配的 domi 插件，无需单独安装 Skills 或插件。

在右侧 PLAUD 列表点击“生成纪要并入库”后，对话中会立即显示会议背景卡片。卡片先展示已有文字稿的原文线索，后台补充简短的回忆提示；填写期间无需等待完整纪要工作流启动。确认会议类型、项目简称和已知参会者后即可生成，也可以选择“直接处理”。草稿和已确认信息会保留，重启或重试无需重复填写；回忆提示按录音账号及文字稿版本缓存。正式纪要仍读取完整文字稿并执行信息覆盖、证据、格式和归档核验。

## 资料保存在哪里

正式版默认数据目录与应用程序分离：

```text
~/Library/Application Support/domi/domi.sqlite3
~/Library/Application Support/domi/backups/
~/Documents/domi/
```

用户也可以在首次设置时选择其他本地工作区位置。覆盖安装和自动更新只替换应用程序，不会删除用户的任务、目录映射、信源清单、历史内容或连接设置。源码开发版使用 `~/Library/Application Support/domi-dev/`，与正式版数据隔离。

## 隐私与安全边界

- 仓库和安装包不包含维护者或用户的历史任务、录音、项目材料、飞书标识或连接凭据。
- ChatGPT／Codex 登录由本机 Codex 管理；中转站 API Key 只保存在 macOS 钥匙串。
- 飞书令牌由本机飞书工具和 macOS 钥匙串管理；PLAUD 只使用 domi 专用浏览器 Profile，不读取日常浏览器 Profile。
- 未连接 PLAUD 时，domi 不会读取录音队列；未收到明确指令时，不会把本地资料发布到飞书或发送消息。
- 应用更新会等待任务空闲并安全落盘；数据库 schema 变更前自动保留最近三份备份。
- Keychain、SQLite、工作区和 Codex App Server 可在“系统诊断”中进行脱敏检查。

更多说明见 [PRIVACY.md](PRIVACY.md) 和 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 更新

发现 GitHub Release 新版本后，domi 会在左下角显示更新入口。用户点击后下载更新；运行中的任务会继续完成，任务和数据安全落盘后客户端才重启安装。Codex Runtime 可以在“设置 → 软件更新”中单独检查和更新，失败时继续使用当前版本。

也可以随时前往 [domi Releases](https://github.com/1DeepSheep/domi/releases/latest) 手动下载安装。

## 从源码运行

```bash
git clone https://github.com/1DeepSheep/domi.git
cd domi
npm install
npm run dev
```

使用 Codex 插件的用户请按[插件微信指南](https://github.com/1DeepSheep/domi-plugin/blob/main/scripts/wechat-bridge/README.md)操作，避免重复安装。仅从工作台源码启用微信桥接时使用以下命令。

```bash
npm run wechat:login
npm run wechat:install
```

凭证、任务和附件保存在 `~/Library/Application Support/domi/wechat-bridge/`，不会写入仓库。详细说明见 [services/wechat-bridge/README.md](services/wechat-bridge/README.md)。

`npm run dev` 默认从 `~/plugins/domi` 读取 domi 插件源码。也可以通过 `DOMI_PLUGIN_SOURCE=/absolute/path npm run dev` 指定其他插件目录。

提交或打包前运行：

```bash
npm run privacy:check
npm run privacy:history
npm run check
```

构建、签名、公证和发布流程见 [docs/RELEASE.md](docs/RELEASE.md)。

## 相关仓库

- [domi-plugin](https://github.com/1DeepSheep/domi-plugin#新手从这里开始) 提供 Codex 插件、投研工作流、资料库看板、定时任务和可选微信组件。
- [domi](https://github.com/1DeepSheep/domi) 提供 Mac 工作台源码、问题反馈与签名公证后的安装包。

## License

[Apache License 2.0](LICENSE)
