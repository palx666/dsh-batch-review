---
name: batch-review-table
description: Use whenever the user owes a decision — anything where they must confirm, choose, approve, reject, rate, or comment, on one item or many. Skip only when the user owes no decision (pure information, authoring, or explanation requests).
---

# 批阅表格

把［需要用户表态］变成可点界面：**能点鼠标就不打字**。

> 本技能随 `dsh-batch-review` 插件内置安装，不需要手动复制到 `~/.dsh/skills/`。
> English version: [SKILL.en.md](SKILL.en.md).

## 何时用

任何需要用户表态的请求：确认、选择、批准、驳回、评分、评论——一条或多条。

## 何时不用

用户不欠你决定时：纯信息查询、写文档、解释代码、总结内容。

## 通道分工

**前提：凡是要用户表态，都必须给可点界面，不许用文字问［要不要 / 行不行］。** 下面的分工只是为了选更轻的形态，不是［轻的场景可以打字］。

| 判据 | `ask_user_question` | `batch_review` |
|---|---|---|
| 适用场景 | 计划批准（plan-review）与宿主审批类——只有原生接口能发出这两种 intent | 其余一切需要用户表态的场景：确认、选择、批准、驳回、评分、评论（**单条或多条**） |
| 条数 | 1 条 | 1 条及以上（默认面板阈值 1 = 单条也走面板） |
| 条目关系 | 选一个/几个（并列或互斥选项） | 每条要**独立结论** |
| 结论形态 | `selected[]` | 通过 / 不通过 / 待定 + 备注 |
| 多选 | ✅ 支持 | ✅ 支持（条目设 `multiSelect: true`） |
| 计划批准（plan-review） | ✅ 支持（唯一入口） | ❌ 不支持（items 契约没有 intent / plan 载荷） |
| 汇总文本 | ❌ 无 | ✅ `report_text` |
| 结果契约 | `answers[]` | `items[].filled/verdict/note` |

判定顺序（先命中先用）：

```
1. 计划批准（plan-review）或宿主审批类  → ask_user_question
2. 其余需要用户表态的（含普通单条询问、2+ 条独立结论）→ batch_review
3. 条目很多（十几条以上）、要一屏总览、要留档 → HTML 批阅页（见［回退］）
4. 以上都不适合                          → 见［都不适合时］
```

两个工具在 Web UI 上走同一套原生卡片组件（`batch_review` 底层也走 `userQuestions.ask`），差别只在数据契约。**默认阈值是 1**：普通请求一律 `batch_review`，走一屏面板，不再用原生卡片。

**注意卡片的真实形态**：只有面板不在线时才退到原生卡片，而卡片**一次只显示一道题**，靠［上一题 / 下一题］逐页作答；条目越多翻页越久。默认阈值下应当走一屏面板（见下）。

**默认面板阈值是 1：单条也走一屏面板**：`dsh-batch-review` 装好后，输入框上方会有一个批阅面板；`panelThreshold` 默认 1，即使只有一条条目，`batch_review` 也走面板（一屏列全部条目、逐条点结论 + 备注、提交即回传），你**不需要**为此换工具或加参数。只在两种情况下退回原生卡片：① 面板不在线（用户不在会话页 / 客户端未加载 / 宿主没有 webServer）；② 用户手动把 `panelThreshold` 调高到超过本次条目数。返回里的 `surface` 字段会写明这次走的是 `panel` 还是 `cards`。

**原生卡片是降级路径，而且没有分片/续等**：默认阈值下不要主动往原生卡片上靠。卡片路径被宿主执行预算（例如 `run_code` 默认 2 分钟）掐断时没有 `review_id` 可续，只能重新发起。要稳定长等待，就保持阈值 1 并确保面板在线；面板确实不在线时，宁可先告知用户、等面板可用再发，也不要在卡片上发大清单。

## `batch_review` 用法

一次调用传全部条目：

```json
{
  "title": "验收：link-test 复制/下载按钮",
  "items": [
    { "id": 1, "type": "confirm", "op": "重启 DSH、刷新页面", "expect": "界面正常，不白屏" },
    { "id": 2, "type": "choice", "label": "接入方式", "options": [{ "v": "A", "t": "直连 18080" }, { "v": "B", "t": "走 DSH subagent" }] },
    { "id": 3, "type": "bool", "label": "网关计划任务常驻", "boolDesc": "接受" }
  ],
  "persist": "review/acceptance.json"
}
```

- `type`: `confirm`（通过/不通过/待定）、`choice`、`bool`、`text`、`scale`；
- `choice` 的选项按**重要度**排序：**推荐项固定放第一位**（面板按数组顺序自动编号，所以它就是 A），其余依次 B、C…；选项文字（`t`/`label`）里**不要**写字母或数字编号，**也不要写“A+B”这类组合引用**（要表达组合就写“两者都做”）；结果里的 `verdict` 是选项文字本身，别让它和面板编号打架。正文引用时按界面字母说“A（推荐）/B/C”。面板对调用方自己写的编号（`B …`、`1. …`、`2、…`）会原样沿用、不再重复编号，但那只是兼容，不是推荐写法；
- **选项可组合时必须用多选，不要造“组合选项”**：当各方案可以同时采用（例如同时改宿主配置 + 改插件），给条目设 `"multiSelect": true`，把每个可独立勾选的方案各写一条，再加一条“都不做”；用户勾 A+B 就是组合。**禁止**把组合写成单个选项（如“A+B 都做”），也不要给选项写字母编号——面板按数组顺序编号，组合文字会和编号打架。结果 `verdict` 用［、］拼接、`selected[]` 保留数组。**“都不做”这类互斥项**要标 `"exclusive": true`（标签写成“都不做”/“无”/“none”也会被自动识别）：勾它会清空其他选项，勾其他会清空它；服务端还会拒绝“互斥项 + 其他项”同时提交。
- `id` 必须唯一：答案按 id 回填，重复的 id 会被工具直接拒绝；
- `persist`（可选）：把结果另存为 UTF-8 JSON，会话结束后仍可查；返回里 `persisted` 是实际写入的绝对路径，写失败时 `persist_error` 有原因（不影响批阅结果本身）；
- 工具会挂起等用户点，**不要重复调用**，一次传完所有条目；
- 返回 `pending: true`：面板还开着，只是这次调用等到的**分片**用完了（默认 110 秒，可在 Settings → 批阅面板 → 高级设置「单次等待切片」里改）。这不是失败，也不是通过；已经输入的内容不会丢。**必须**先把 `review_id` 记下来（存进程序变量、写进下一轮参数或文件，保证之后的调用还能取到），再用同一个 id 续等：`batch_review({ "review_id": "<记下的 review_id>" })`（不重复传 items），直到 `pending` 为 `false`。**不要重新发同一批 items**：重发不是续等——面板把同 title + 同 items 的重发当成续等复用只是兜底，正确做法始终是用 `review_id` 续等；
- **切片 ≠ 总等待**：不传 `wait_ms` 时单次调用等「单次等待切片」（默认 **110 秒**，Settings → 批阅面板 → 高级设置可改），然后返回 `pending` 再续等。切片上限 = max(300 秒, review 总等待)，超了会被截断、`pending` 报告会写请求值与实际值。插件读不到宿主 `run_code` 预算：切片超过程序预算时程序会先被中止，所以别传超过你预算的值（例如 2 分钟预算就传 **60000**）；
- 等待总上限在设置页以**分钟**调整（默认 15 分钟），**填 0 = 无上限**，此时 review 不会自动超时，可无限期续等；直连（不在 `run_code` 内）想一次等满整次 review，把 `wait_ms` 设到 review 总等待即可；
- **一次提交多份批阅**：传 `reviews: [{ title, items }, ...]` 可一次发起多份不同批阅；需要面板在线，不能与 `items`、`review_id`、`persist` 同用。返回 `batch: true`、`review_ids` 和每份的 `review_id` / `queued` / `queue_ahead`；同会话按先后排队，不同会话互不等待。再逐份用 `{ "review_id": "..." }` 续等——不要传 `items`，也不要重发 `reviews`。容量不够会整批拒绝（`QUEUE_FULL`），不会创建其中任何一份；
- **同会话排队**：同会话已有批阅时，新批阅会排队并直接返回 `pending: true, queued: true, queue_ahead`。先看报告头一句：确认是不是重复或误发的批阅；确实要排队就保留 `review_id`，稍后用 `{ "review_id": "..." }` 续等（不要重发 items）。队列上限是设置项 `maxQueue`（默认 10，范围 0–100）；满了直接报 `QUEUE_FULL`，不改用原生卡片。面板被同会话批阅占用时，报告会给出它的 `review_id`，直接续等它；
- **子代理不能调用**：子代理调用会收到 `DELEGATED_CALLER`；把需要用户决定的问题写进最终结果，交给父代理去问。
- 返回 `items[].filled`：`false` = 用户没表态，**必须追问，不能当通过**；
- 返回 `cancelled: true`：会话中断/取消，**没有任何结论**，必须重新发起。

## 都不适合时

| 情况 | 做法 |
|---|---|
| 用户要写长文本（描述现象、提需求） | 直接对话，但先给一份可参照的结构（列表/模板） |
| 需要用户操作外部程序（重启、点浏览器） | 文字说明 + 用 `batch_review` 一条 confirm 收确认 |
| 需要上传文件/截图 | 走附件，不要塞进选项 |
| 需要用户看长文档后再表态 | 先给文档/路径，再用 `batch_review` 收结论 |

## 铁律

1. **先想界面，再想措辞**：凡是需要用户表态，先给可点控件，不得用文字问［要不要 / 行不行］。
2. **确认必须点击**：勾选框、按钮、选项。自由文本只用于文字反馈。
3. **未表态 ≠ 通过**：没点过的一律视为未知，必须追问。
4. **不替用户表态**：用户没回应就不要往下推进，也不要用［应该没问题］代替确认。
5. **顺序清单有依赖**：从中间开始时提醒；跳过的步骤要在回执里注明。
6. **先写正文，再弹面板**：调用或续等 `batch_review` 前，同一轮先输出正文——说明在批阅什么、为什么、重点看哪几条。界面只显示面板，没有正文时这一轮是空白的。新建批阅（含 `reviews`）时工具会检查发起本次调用的那条 assistant 消息（第一个 tool-call 之前）里有没有非空白可见正文，没有就以 `PROSE_REQUIRED` 拒绝且不创建批阅；用 `review_id` 续等不受此检查影响。
7. **pending 必须续等、不得收尾**：返回 `pending: true` 时先保存 `review_id`，再用同一个 id 续等；不要重新发同一批 items（重发不是续等）。**不得在 `pending` 后结束本轮对话**——继续续等直到拿到答案或用户明确取消；等待期间不插入别的工具调用（写文件、查数据都等答案到手后做）；`run_code` 预算耗尽时立刻再发一次续等调用，不要在两次调用之间结束回合。
8. **子代理不要调用 `batch_review`**：会被 `DELEGATED_CALLER` 拒绝；把需要用户决定的问题交给父代理。

## 回退：HTML 批阅页

以下任一情况走 HTML，不要硬塞进原生卡片：

- `batch_review` 不在工具列表里、调用失败或面板超时（`PANEL_TIMEOUT`）；
- 条目很多且面板不可用（客户端未加载 / 用户不在会话页）；
- 需要把结果落盘留档（JSON / xlsx / CSV）。

```sh
python scripts/build_review.py --data items.json --out review/<slug>.html
# 把 build 打印的 TOKEN_FILE 传给收集器（或让 REVIEW_OUT 与页面同目录）
REVIEW_TOKEN_FILE=review/review-l2-token python scripts/collect_server.py
```

告诉用户用浏览器打开；提交失败就用［复制结果］把 JSON 贴回。回传通道用挑战-应答验证（探测不带令牌），并核对页面与收集器的协议版本一致，提交前会再复验一次；页面**不会盲提交**：状态栏出现「未验证」/「校验失败」/「版本不匹配」或「浏览器不支持校验」时，让用户启动配套的 collect_server.py（必要时用同一套脚本重新生成页面）或改用［复制结果］。

> 详细的生命周期警告、回传协议、结果契约、xlsx/csv 导出见
> [references/html-fallback.md](references/html-fallback.md)，需要排错时再读。

## 结果怎么用

| 状态 | 处理 |
|---|---|
| 通过 / 已填 | 照做 |
| 不通过 | 当缺陷修；有备注按备注 |
| 被阻塞 | 等前一条修好再验，不要追问 |
| 待定 | 问一句怎么验 |
| 未表态 | **必须追问，不能默认通过** |
| cancelled | **没有任何结论，重新发起** |

## 开工前自检

- 先看工具列表：有 `batch_review` 走批阅通道（**含单条**，默认阈值 1）；只有计划批准 / 宿主审批类才用 `ask_user_question`，两者都没有就退回 HTML；
- 面板不在线 / 需要落盘留档 / 条目数超过 `maxItems` → 直接走 HTML，不要硬塞卡片；
- HTML 路径需要四个文件齐全：`SKILL.md`、`assets/review.html`、`scripts/build_review.py`、`scripts/collect_server.py`。
