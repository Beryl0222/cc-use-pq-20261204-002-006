# 字幕校审台

供短剧译制编辑整理单集、单目标语种的字幕。导入带时间的剧本、SRT 和市场规格后，可以检查台词覆盖、译名和字幕可读性，保存审核决定，并以随附清单的 SRT 或 WebVTT 交付。

## 运行

需要 Node.js 22。依赖版本由锁文件固定。

```sh
npm ci
npm run build
npm test
npm run acceptance
npm run bilingual
```

`npm run acceptance` 使用本地合成剧本，实际导入待修改的字幕、核对修订和放行、导出交付并在接收端复核。
`npm run bilingual` 是双语场次的端到端演练：先把中文、英文两条单语轨分别审核签发，再建立双语场次、报告一条对多条与预留空间冲突、用不改动源版本的调整改善同屏、放行核对结论、导出并复核双语包，最后演示一侧换稿后的重核对。

查看 `node dist/cli.js --help` 可获得命令用法。输入与输出均采用 UTF-8。照 `fixtures/river-04.json` 的结构提供剧本、单一语言字幕轨、发行配置和可选的人工锚点。时间范围使用毫秒，始点包含在区间内，终点属于下一段。轨道的 `timeOffset` 会作用到全部字幕。人工锚点以剧本台词标识和 SRT 编号配对，矫正后的时间仍须落在配置的偏差以内。

## 双语场次（两个已核对版本的同屏审核）

双语字幕把同一集两个语种的**已签发单语轨道版本**在同一屏配对，供语言学习观众同时看到原语言台词与译文。双语能力是叠加在单语校审台之上的独立场次工作区，不改变任何单语命令、版本或交付物；单语发行流程继续可用。

一个双语场次固定两个版本钉（`selection.left` / `selection.right`，各含 `locale` 与完整 `revision` SHA-256）。这两个 revision 必须分别存在于 `ROOT/EPISODE/<locale>/` 单语工作区，并且各自已有通过审核的 `deliver` 签发记录；未核对、不存在、同语种或同一版本都会被拒绝。

```sh
node dist/cli.js bi-versions ROOT EPISODE
node dist/cli.js bi-inspect SESSION-SPEC.json
node dist/cli.js bi-apply ROOT EPISODE SESSION REQUEST.json
node dist/cli.js bi-status ROOT EPISODE SESSION
node dist/cli.js bi-screen ROOT EPISODE SESSION
node dist/cli.js bi-review ROOT EPISODE SESSION [FILTER.json]
node dist/cli.js bi-suggest ROOT EPISODE SESSION PAIR_ID
node dist/cli.js bi-recheck ROOT EPISODE SESSION
node dist/cli.js bi-export ROOT EPISODE SESSION DELIVERY_ID OUTPUT_DIR
node dist/cli.js bi-verify OUTPUT_DIR [MANIFEST_SHA256]
```

`bilingual <子命令>` 与 `pair <子命令>` 是同一组命令的命名空间别名（如 `bilingual apply …`）。

`bi-inspect` 的材料文件形如：

```json
{
  "root": "/path/to/workspace",
  "episode": "river-04",
  "selection": {
    "left":  { "locale": "zh-CN", "revision": "……64 位 SHA-256……" },
    "right": { "locale": "en",    "revision": "……64 位 SHA-256……" }
  },
  "requirements": {
    "minOverlapMs": 200,
    "maxTotalLines": 4,
    "maxColumns": 42,
    "maxHangMs": 600,
    "maxRetimeMs": 2000,
    "reserved": [
      { "id": "venue-logo", "start": 8300, "end": 8900, "reason": "现场标识需留白" }
    ]
  }
}
```

场次要求的默认值即上面的数值；`reserved` 是现场需要留出空间的时段（可多条，不得重叠）。

### 同屏审核与报告

配对以两份单语审核各自的剧本对齐为桥梁：两侧字幕通过共享的剧本台词标识组成对句（`pair`），时间上正重叠的跨侧字幕另组成真正同屏的 `screen` 簇。每条报告都带具体台词标识、原文文本、说话人、场景与毫秒时间，以及两侧字幕编号和文本。问题代码包括：

- `bi_one_to_many`（review）：一条对多条 / 多条对一条 / 多对多，给出两侧字幕编号、计数与时间窗；
- `bi_identity_one_side`（review）：同屏内容只有一侧能借剧本确认是哪句，给出已确认侧的具体台词与时间；
- `bi_unmatched_cue`（review）：一侧字幕找不到任何可确认的对应台词；
- `bi_short_overlap`（review）：两侧真正同时显示的时间低于要求；
- `bi_hanging_translation`（review）：成片译文在对应台词结束后仍挂屏超过 `maxHangMs`；
- `bi_line_overflow` / `bi_width_overflow` / `bi_reserved_space` / `bi_schedule_overlap`（block）：合计行数、行宽、占用预留时段、成片轨道重叠；
- `bi_integrity`：配对完整性异常。

`bi-review` 支持按 `pair`、`codes`、`levels`、`statuses` 筛选和 `offset`/`limit` 分页，条目同时返回问题、处理状态、决定、两侧字幕文本与台词。

### 调整与放行的边界

`bi-apply` 沿用单语的 `{ request, expected, operation }` 回执协议（首次 `expected: null`，之后用返回的 `generation`；同一 `request` 原样重提返回同一回执）。动作有四种：

- `{ "kind": "open", "selection": …, "requirements": … }`：建立场次并计算首轮同屏结果；
- `{ "kind": "decide", "decision": { "finding", "outcome": "waive"|"reopen", "reviewer", "reason" } }`：只允许放行 review 级问题；block 级必须靠调整或改选版本消除；
- `{ "kind": "adjust", "adjustment": { …, "editor", "reason" } }`：对**双语成片的派生编排**做合理调整，源单语版本的字节与指纹永不被修改；
- `{ "kind": "deliver", "format": "srt"|"vtt" }`：所有 block 消除且所有 review 均已放行后才签发双语交付标识。

调整有两种，均由服务端校验：

- `retime`：只改某一对句成片窗口的起止；边界相对默认窗口移动不得超过 `maxRetimeMs`，且新窗口必须仍与该对句的台词时间重合——时间调整不能把译文移到别的台词；
- `split`：把一条覆盖多句的成片块按台词拆成有序片段，每片显式列出 `utterances` 与 `lines`；所有台词标识必须恰好覆盖该对句、不得跨对句引用，且全部文本行与已核对的源行**多重集合逐字一致**（不得改写、增删或把上一句译文配给下一句）。`bi-suggest PAIR` 会按对齐组的台词与字幕行顺序给出可直接提交的 `splitProposal`。

调整后会基于固定版本与全部调整记录重算同屏结果；历史调整保留在场次记录中，每个对句以最后一次调整为准。

### 双语包、复核与换稿追踪

`bi-export` 把签发物物化到 `<OUTPUT>/<deliveryId>/`，包含：

- `bilingual.srt` 或 `bilingual.vtt`：按调整后编排渲染的双语成片（顺序编号、时间不重叠）；
- `bilingual-report.json`：场次钉、要求、完整同屏审核、决定、调整与交付指纹；
- `source-left-<locale>.srt` / `source-right-<locale>.srt`：包所固定的两个单语轨道的原始渲染；
- `source-<role>-<locale>.revision.json`：两个固定审核版本的完整不可变记录（含输入、检查结果与版本指纹）；
- `manifest.json`（`schema: 2, kind: "bilingual"`）：全部文件的 SHA-256 与字节数、两个版本钉和交付标识，采用与单语清单相同的标准编码。

`bi-verify OUTPUT [MANIFEST_SHA256]` 重新校验目录集合与每个文件指纹、清单标准编码、交付标识派生，并从包内两个 revision 重建同屏结果、重渲染双语文件逐字节比对、解析成片字幕。发行方因此可以独立复核原双语包使用的两个版本，即使之后某一侧换稿，旧包仍可验证。

`bi-recheck ROOT EPISODE SESSION` 读取两个单语工作区的当前版本，与场次固定的 revision 比对：报告每一侧是否换稿、字幕/台词差异、术语与时间偏移变化、对齐移动，以及受影响的具体对句（带台词标识、文本、时间和原因），并给出 `needsRereview` 结论。编辑据此判断原双语审核基于哪两版、哪些位置必须重新核对；需要更换版本时用新的 `SESSION` 标识建立新场次，历史场次与已签发双语包保持不动。

## 编辑与发行

- `inspect` 计算对齐、问题和数量，无须创建工作区。场景或角色变更会切断多句共用字幕的配对。场景术语优先于用词相同的全局术语。
- `apply` 接收 `request`、`expected`、`operation` 三项。首次使用 `expected: null`，后续用命令返回的 `generation`。原样重提同一请求会得到原回执。工作区应位于支持硬链接和原子重命名的本地 Linux 文件系统。
- 传入 `{ "kind": "replace", "data": … }` 导入一份输入文件结构的材料。材料改变后建立新版本并重新开始审核。用 `compare` 比对两个版本。
- `worklist` 列出审核问题，支持按场景、字幕、问题代码、级别和处理状态筛选，可用 `offset`、`limit` 翻页。 `timeline` 可看字幕落在哪些台词上。 `suggest` 会在适用时给普通文本提供断行建议。
- 传入 `{ "kind": "decide", "decision": … }` 保存人工决定。决定含问题 ID `finding`、`outcome`（`waive` 或 `reopen`）、`reviewer` 和 `reason`。硬性阻断需要修订材料。
- 传入 `{ "kind": "deliver", "format": "vtt" }` 签发已完成审核的版本。使用返回的 `delivery` 标识执行 `export`。后续修改不会覆盖历史签发物。接收方使用 `verify` 检查文件和清单，也可以提供从独立可信渠道拿到的清单 SHA-256。
