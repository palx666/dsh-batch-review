# dsh-batch-review

[![ci](https://img.shields.io/github/actions/workflow/status/palx666/dsh-batch-review/ci.yml?branch=main&label=ci&style=flat-square)](https://github.com/palx666/dsh-batch-review/actions/workflows/ci.yml) [![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[English](README.en.md) | [中文](README.md)

## 简介

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的多条批阅工具：DSH 自带提问卡片的“升级版”，旨在优化 Agent 在向用户询问、确认或申请批复多个问题时的交互。批阅面板可同时包含多组/多个问题，用户通过简单的点击选项或者输入文本批量或逐条作答，结论会以结构化数据回到 Agent，不打断工作流。

## 硬规则：凡需用户表态，一律调用 `batch_review`

**这条规则随插件自动注入，不需要额外配置**：插件在 system prompt 注册 `dsh-batch-review:routing` 段（每次请求生效），并内置 `batch-review-table` 技能覆盖同一套判据。

- **凡需要用户给出反馈**——确认、选择、批准、驳回、评分、评论——就给可点界面，不要用文字问［要不要 / 行不行］。
- **凡需要用户表态 → `batch_review`**——单条也走面板（默认阈值 1）；**只有计划批准 / DSH 审批类** → `ask_user_question`（只有原生接口能发出这两种 intent，`batch_review` 渲染不了）。
- **未表态 ≠ 通过**：`filled: false` 必须追问，不能当成已通过。

**不想自动注入？** 设置 → 左侧导航［批阅面板］→ 高级设置，取消［注入路由规则到 system prompt］（等价于配置 `injectRoutingRule: false`），**重启 DSH 后生效**。关闭后插件不再往 system prompt 写任何东西；此时**推荐自己维护规则**：在你的 `AGENTS.md` 里写清楚**什么时候该调用 `batch_review`**（普通表态场景都用它；只有计划批准 / 审批类才用 `ask_user_question`），否则 Agent 不会主动想到它（工具还在，但只能靠你点名）。

## 它做什么

Agent 调一次 `batch_review` 把清单交给面板，用户逐条表态后返回一份结构化结果：每条一个结论 + 备注，外加一段可直接贴进回复的 `report_text`。面板由 DSH 自带的 web server 提供，**无需另开应用、不占额外端口**。

```text
Agent → batch_review({ title, items: [6 条] })
      → 一屏面板（默认阈值 1，面板在线）或 DSH 自带的提问卡片（降级）
      → { items:[{verdict,note,filled}], summary, report_text }
```

- **默认走面板**：默认阈值 1，单条也走面板。面板不在线时（你不在对话页面、客户端没加载、DSH 没提供网页界面）自动改用 DSH 自带的提问卡片，不会卡住；返回里的 `surface` 写明这次是 `panel` 还是 `cards`。想让少量条目走提问卡片，可在设置里调高面板阈值。
- **两种界面同一份契约**：`items[].{verdict,note,filled}`、`summary`、`report_text`，所以技能和 Agent 都不用关心走的是哪一种。
- **未填 = 未通过**：跳过或留空的条目返回 `filled: false`，报告里单列［未填：…（没填不代表通过，需要单独追问）］。会话中断则返回 `cancelled: true`，不会静默通过。
- **五种条目类型**：`confirm`（通过 / 不通过 / 待定）、`bool`、`choice`、`text`、`scale`。条目设 `multiSelect: true` 可多选，结果里 `verdict` 用顿号拼接（英文界面为逗号），同时 `selected[]` 保留完整选择。
- **多会话并行、同会话排队**：不同会话的批阅各自显示、互不等待；同一会话里新发起的批阅会排队（排队上限默认 10，可在设置里调）。面板会提示排队中的批阅和其他会话的待批阅：点［前往处理］可以跳过去，其他会话的提醒也可以［忽略］。
- **进度与草稿**：面板顶部显示已答 / 总数和进度条；草稿按批阅分别保存，切换批阅、切换会话或刷新页面后会恢复（同一标签页最多保留最近 max(20, 同会话排队上限 + 1) 份草稿，调高排队上限时草稿上限同步增加；浏览器禁用存储时仅在当前页面会话内保留）。
- **先写正文，再弹面板**：调用 `batch_review` 发起新批阅前，发起本次调用的那条 assistant 消息里必须先有可见正文（写在第一个 tool-call 之前），否则不会创建批阅（`PROSE_REQUIRED`）。用 `review_id` 续等不受影响。
- **一次提交多份批阅**：`reviews: [{ title, items }, ...]` 一次发起多份批阅，立刻返回每份的 `review_id` 和排队位置，再逐份续等。需要面板在线；不能与 `items`、`review_id`、`persist` 同用（`persist` 在续等单份时再传）。
- **面板高度可拖动顶边调整，右上角可收起 / 展开**：条目多时不必只靠滚动条，暂时不用时也能收起来。
- **内置技能**：装插件即装 `batch-review-table` 技能（决策通道路由 + HTML 回退）。

## 设置说明

设置 → 左侧导航［批阅面板］里有 4 项基本设置：

| 设置 | 默认 | 范围 | 作用 |
|---|---|---|---|
| Panel threshold（面板阈值） | 1 | 1–100 | 多少条起走面板；默认 1 = 全部走面板，设回 2+ 才让低于阈值的批次走 DSH 自带的提问卡片 |
| Same-session queue limit（同会话排队上限） | 10 | 0–100 | 同一会话里，除正在显示的那条外最多还能排几条；满了直接拒绝，不回退到原生提问卡片 |
| Item cap（条目上限） | 100 | 1–500 | 一次批阅最多几条；超过直接驳回并提示拆批，不渲染 |
| Timeout (minutes)（等待上限） | 15 分钟 | 0–1440 分钟 | 一次批阅在面板上的**总等待基准**（从批阅创建时起计，排队等待也占用同一等待预算）；**0 = 无上限**（不自动超时，可无限期续等）。非 0 时实际等待 = 设置值与「每条 1 分钟」取较大值（默认 15 分钟、100 条时约 100 分钟），没有单独的硬顶。超时按取消返回（不会变成通过）。**切片 ≠ 总等待**：单次工具调用默认只等 110 秒（高级设置［单次等待切片］可调），然后返回 `pending: true` + `review_id`，再调一次续等；`wait_ms` 只能在其上限内放大。插件读不到宿主的 `run_code` 预算，切片超过程序预算时程序会先被中止，所以调大切片前要先把 profile 里 `ptc-runtime` 的 `timeoutMs` / `maxTimeoutMs` 调大 |

［高级设置］里另有：`waitSliceMs`（单次等待切片，默认 110000 毫秒）、`virtualThreshold`（虚拟滚动阈值）、`maxBodyBytes`（请求体上限）、`allowExternalPersist`（允许持久化到工作目录外）、`injectRoutingRule`（是否把路由规则注入 system prompt）。这些**一般不需要改**，调整前请确认影响；`waitSliceMs` 超过宿主 `run_code` 预算时程序会先被中止，生效不了。

## 安装

**要求**：DeepSeek Harness `>=0.2.1-rc.3 <0.2.2 || >=0.2.2-rc.1 <=0.2.2 || >=0.2.3-alpha.1 <0.2.4 || >=0.3.0-alpha.1 <=0.3.0 || >=0.4.0-alpha.1 <0.5.0-0`、Node.js `>=20`。零运行时依赖、无构建步骤（纯 ESM）。

> 注：`engines.dsh` 虽收录 `0.2.3-alpha.1`–`0.2.3-alpha.3`，但这三个预览版**未实测**（该预发布线只验证过 `0.2.3-alpha.4`）。

> 注：DSH 0.4 线已在 `0.4.0-alpha.2` 上实测插件加载、面板接口与客户端脚本加载；`0.4.0-rc.1` 真机已确认新版插件页的「批阅面板」设置入口。其余 0.4.x 版本虽在 `engines.dsh` 范围内，但**未逐一实测**。

```sh
# 装当前发布版（推荐，可复现；tag 指向与本地一致的提交）
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.2.0

# 或钉住 tarball
dsh plugin --profile <profile> add https://github.com/palx666/dsh-batch-review/archive/refs/tags/v1.2.0.tar.gz
```

> `main` 分支可能落后于 tag（发布流程是先提交、再打 tag）；直接写 `github:palx666/dsh-batch-review` 装到的是 `main` 的现状，不保证是最新发布。市场条目若用 tarball，以 Release 附件为准。

重启 DSH（`dsh web` 或桌面端）让插件加载。验证：Agent 的工具列表里应出现 `batch_review`。

## 用法

```json
{
  "title": "验收：文件复制 / 下载按钮",
  "persist": "review/acceptance.json",
  "items": [
    { "id": 1, "type": "confirm", "op": "重启 DSH、刷新页面", "expect": "界面正常，不白屏" },
    { "id": 2, "type": "choice", "label": "接入方式", "options": [{ "v": "A", "t": "直连 18080" }, { "v": "B", "t": "走 DSH subagent" }] },
    { "id": 3, "type": "bool", "label": "网关计划任务常驻", "boolDesc": "接受" },
    { "id": 4, "type": "scale", "label": "整体评分", "min": 1, "max": 5 },
    { "id": 5, "type": "text", "label": "有没有看着不对的地方" }
  ]
}
```

`persist` 用相对路径时，按**Agent 的工作区**解析（DSH 没有暴露工作区时退回进程 cwd）；默认只允许写工作区 / 进程 cwd 子树，要写到别处需在设置里打开 `allowExternalPersist`。

返回（截断）：

```json
{
  "cancelled": false,
  "items": [
    { "id": "1", "type": "confirm", "verdict": "通过", "note": "", "filled": true },
    { "id": "3", "type": "bool", "verdict": "", "note": "", "filled": false }
  ],
  "summary": { "total": 5, "filled": 4 },
  "persisted": "/abs/path/review/acceptance.json",
  "report_text": "【批阅】验收：文件复制 / 下载按钮\n共 5 条 · 已填 4 条 · 未填 1 条\n…\n未填：3（没填不代表通过，需要单独追问）"
}
```

工具对模型的硬约束：

- `items` 必须非空，`id` 必须唯一——答案按 id 回填，重复 id 会被直接拒绝，不会互相覆盖；
- `persist`（可选）把结果另存为 UTF-8 JSON，会话结束后仍可查；返回的 `persisted` 是实际绝对路径，写失败时 `persist_error` 有原因（不影响批阅结果）；
- 工具会挂起等用户作答，同一批**不要调两次**；
- `filled: false` 必须追问，不能当通过；
- `cancelled: true` 表示没有任何结论，必须重新发起。

## 大数量批阅

三个通道各管一段：**面板 → HTML 批阅页 → Excel 表**，条数越多越往后。

- 面板按 `group`（缺省用 `header`）把**连续**条目分组，每个组头带［清空］；组内是 confirm 条目时还会带［全通过 / 全不通过 / 全待定］的批量按钮（只出现该组实际提供的结论类型，bool/choice/scale 组不显示这类按钮）。100 条只要 Agent 先按 `group` 分类，面板仍能逐组处理；一次性平铺 100 条则不适合。
- **50 条及以上**时面板顶部提示改用 Excel 表。`build_review.py --format xlsx` 生成的表自带［状态］列下拉（通过 / 不通过 / 待定 / 跳过），适合几十到上千条——逐条点选在 HTML 页里要点上千次，Excel 里可以下拉 + 拖动批量填。
- xlsx 需要 `openpyxl`；没装时脚本会提示并**自动降级为 csv**（同样能填，只是没有下拉）。
- `group` 是可选自由文本，分几类由 Agent 决定。

## 语言

支持中文和英文，默认跟随 GUI 语言，切换立即生效、无需刷新。技能同时提供 `SKILL.md`（中文）与 `SKILL.en.md`（英文）。

## 已知限制

- **批阅面板只在对话页面里有效**：面板挂在输入框上方，只有你正开着对话页面时它才在。你切到别的页面、DSH 客户端还没加载完、或者 DSH 这边没提供网页界面时，这次批阅就改用 DSH 自带的提问卡片，不会一直干等。
- **DSH 自带的提问卡片不能续等**：它只等一阵子，到点你还没答完，这次提问就作废了（DSH 默认模式下如此；开启可后答的模式时卡片能稍后再答）。批阅面板可以续上——等你答完再接着来，所以现在默认都走面板。
- **批阅结果默认不保存**：想让结论留档，得在发起批阅时指定存放位置——直接告诉 AI 存到哪儿就行，存好后会告诉你完整路径。不指定的话，会话中途结束这批就白问了，得重新来一遍。默认只能存在 AI 的工作目录（或 DSH 进程的当前目录）里，想存到别处要在设置里打开「允许把结果存到工作目录之外」。
- **子任务不能发起批阅**：子代理调用 `batch_review` 会被直接拒绝（`DELEGATED_CALLER`）；需要子任务向你提问时，让它把问题带回主对话，再由主对话发起。

## 安全边界

- **session id 是界面隔离，不是用户认证**：批阅只显示给发起它的会话；它不构成跨用户权限控制，同一 DSH 用户的其他会话/页面仍可能读到本机路由的返回。
- **只服务本机**：面板只能从本机访问（`127.0.0.1` / `::1`）。把 GUI 放在反代或隧道后面，面板不会出现。
- **先过 DSH 准入**：DSH 提供统一准入检查时，没有浏览器登录态的请求会被直接拒绝（401 / 403）。旧版本 DSH 没有这层，只剩插件自己的本机 / Host / 来源检查。
- **这不是跨用户隔离**：本机其他程序只要能拿到你的浏览器会话（Cookie），仍能调用面板接口。需要远程批阅请另配带网络认证的方案，不要依赖 Host 头。
- **HTML 回传只信任本机生成的页面**：`collect_server.py` 用页面内嵌的一次性 token 认证提交；不要把回传端口暴露到局域网，也不要把生成的页面交给不受信任的人。
- **设置文件**：`$DSH_HOME/dsh-batch-review.config.json`（默认 `~/.dsh/dsh-batch-review.config.json`）。卸载插件不会删除该文件，也不会删除你用 `persist` 主动写出的结果。
- **路由规则注入默认开启**：`injectRoutingRule` 默认把「需要用户表态时用 batch_review」写进 system prompt；纯文字用户可以关掉它，或在本机修改 `lib/prompt.js` 的注入文本以收窄触发条件。

## 开发

```sh
node --test     # 映射、折叠、报告、插件注册（Node 20/22/24）
python -m unittest discover -s skills/batch-review-table/scripts -p 'test_review_collect.py' -v   # 回传服务
```

HTML 回退有自己的冒烟路径：

```sh
python skills/batch-review-table/scripts/build_review.py --data examples/items.json --out review/demo.html
python skills/batch-review-table/scripts/build_review.py --data examples/items.json --format xlsx --out review/demo.xlsx
python skills/batch-review-table/scripts/collect_server.py   # 然后用浏览器打开 review/demo.html
```

## 升级与卸载

```sh
# 升级：装新 tag（先看 CHANGELOG）
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.2.0

# 卸载
dsh plugin --profile <profile> remove dsh-batch-review
```

卸载不会删除 `$DSH_HOME/dsh-batch-review.config.json`，也不会删除你用 `persist` 写出的结果；重置设置可在设置页点「重置」，或删除该配置文件后重启。

## 许可

MIT，见 [LICENSE](LICENSE)。

## 制作

使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）制作：工具、面板与技能均基于其 API 编写。
