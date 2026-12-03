# Stride 搜索：浏览器继续 WASM，Electron 改走 Node，并给外部 Agent 一个检索接口

| | |
|---|---|
| Author | （待填） |
| Date | 2026-11-24 |
| Status | Draft |
| Scope | Stride 桌面 / 浏览器搜索宿主。不改 Vane 引擎语义，不做 Vane 侧车。 |

## Overview

Stride 今天无论 `pnpm dev` 还是 Electron，都用 `@vane-rs/web` 的 memory VFS。打开 vault 时把 `.stride/search/v1/snapshots/*.vane` 整段解进页面里的 `MemoryVfs`（`HashMap<String, Vec<u8>>`）。索引文本、倒排、原文和向量因此都住在渲染进程的 WASM 线性内存里。上百篇长文的 vault 让这个快照成为页面常驻成本。用户要去掉的是这一份常驻，不是要另起一个检索守护进程。

本设计把正式桌面端的 Vane 引擎挪到 Electron 主进程，用 `@vane-rs/node` 的 `StdFsVfs` 把段文件留在 `.stride/vane/<signature>/`。渲染进程仍负责「哪些笔记要进索引、何时 embed、查询向量从哪来」，并通过现有的 `SearchBackend` 契约经 IPC 调用主进程。纯浏览器继续走现在的 WASM，只给 agent 开发调试用。外部 coding agent 不扫盘、不自建索引；它们打本机 `127.0.0.1` 上一个只读检索口，这个口挂在正在运行的 Electron 进程上，进程退出即消失。

## Background & Motivation

### 现行链路

业务编排在渲染进程，这是 `docs/TASKS.md` 的 AD-1：`packages/core` 和 `apps/desktop/src` 禁止 `node:fs` / `node:child_process`。搜索端口是 `@stride/platform` 的 `SearchBackend`（`upsert` / `remove` / `search` / `close`）。唯一的持久实现是 `packages/search-web` 的 `vaneWebSearchOpener`。

`vaneWebSearchOpener`（`packages/search-web/src/search.ts`）固定 `vfs: 'memory'`。注释写明不用 OPFS / IDB：OPFS 初始化失败会让打开 vault 失败。`VANE_SNAPSHOT_RESTORE` 为 true。快照 magic 是 `VANE_SNAP`，版本字段在偏移 9、小端 u32 必须为 1（`packages/core/src/search-cache.ts` 的 `isVaneSnapshot`）。Vane 侧 `crates/vane-wasm/src/worker.rs` 的 `open_sync` 只在 `VfsKind::Memory` 上解包 snapshot；其它 VFS 返回 `E_INVALID_ARG`（`"snapshot is only supported when vfs is memory"`）。`@vane-rs/node` 的 `parse_open_opts`（`crates/vane-node/src/convert.rs`）没有 `snapshot` 字段。Node **不能**把现有快照原样打开。

引擎本身（`vane-core` 的 `SegmentReader::open`，`crates/vane-core/src/segment/mod.rs`）打开时只读段头和 `id_map`。`vectors.bin` 要到第一次向量检索才由 `load_vectors` → `read_all` 进 `OnceLock<Vec<f32>>`。`stored.bin` 同样懒加载。Node 与 WASM 这一步相同。Node 的差别是文件留在 `StdFsVfs` 磁盘上、没有 WASM 线性内存上限、native 可以用 rayon。页缓存默认 32MB（`OpenOptions.page_cache_mb`，Node 与 WASM 的解析都是 `pageCacheMb` 缺省 32）。

### 索引编排现在在哪

`apps/desktop/src/services/vault/vault-open.ts` 的 `openBackendBody` 在 dedicated vault 上打开 `SearchDiskCache`（`.stride/search/v1/`），再 `openSearchSession`。`openSearchSession`（`vault-search-session.ts`）要么 `memorySearchOpener()`（内存夹具），要么动态 `import('@stride/search-web')`。

写入路径：

- 正文：`indexText(note)` = `title + "\n" + plainText(doc)`（`packages/core/src/search-cache.ts`）。`plainText` 走 TipTap 节点，不把文档压平存回笔记。
- 向量：渲染进程的 `EmbeddingClient`（`packages/core/src/embeddings.ts`）只发一次 OpenAI 兼容 `POST {endpoint}/embeddings`。分批和重试不在这个类里：`apps/desktop/src/services/vault/vault-search-session.ts` 的 `embedGroups` 用 `EMBED_BATCH = 16`、`EMBED_ATTEMPTS = 3`，429 / 5xx 可重试。失败的批次没有向量。密钥来自 `SettingsService` / `SecretsStore`，不进 vault。
- 向量缓存：SEMB 分片，目录 `.stride/search/v1/vectors/<signature>/`。`embeddingSignature` 是 `v1`、`INDEX_TEXT_ALGO`、规范化 endpoint、model、dim 的 SHA-256。
- 引擎：`VaneSearchBackend.upsert` 先 `delete` 再 `add` 再 `flush`。collection 名 `notes`，字段 `text`，向量字段 `vec`、cosine。`dim === 0` 时用宽度 1 的占位向量，因为 Vane 拒绝纯 text schema。`autoCommit: 'off'`，可见性边界是 `flush`。
- 重建：`noteRebuilder` 每批 50（`REBUILD_BATCH`）。保存、新建、重命名走 `upsertIndexed` / `syncMovedIds`。

查询有两条，都要保持：

- 搜索面板和内置 `search_vault` 走 `queryRanked`：`searchIndex` 取 top 30，再 `rankSearch` 做标题子串加权（命中标题的分数是 `1_000_000 +` 引擎分）。面板在 `SearchPanelService.refresh`。工具在 `chatVaultHost.searchVault`，只把 `{id, title, snippet}` 交给模型。展示用片段来自 `rankSearch`（`packages/core/src/search-rank.ts`）：笔记的 `indexText` 非空时用 `snippetAt`，只有这段文本为空才用 `hit.snippet`。
- 笔记列表过滤走 `VaultService.runSearch` → `searchIndex(..., topK = 8)`，结果放在 `vault.searchHits`。

`searchIndex`（`packages/core/src/search.ts`）在 `vectorGap > 0`、没有 key、查询向量超时（10s）或维度不符时退回 `mode: 'text'`，并置 `degraded`。`publishGap` 把 `vault.searchDegraded` 设为「用户打算用向量，但没激活、维度不一致、还有缺口、或这次查询降级了」。文案是现成的 `search.degraded`：英文 `Fell back to BM25`，中文 `已降级为 BM25`。面板 `data-testid="search-degraded"` 只读这个布尔值。

换 embedding endpoint / model / dim 时，`SettingsService.syncVault` 用 `sameIndexSignature` 比较四元组 `(endpoint, model, dim, active)`。不等就 `vault.reopenForSettings()` → 再次 `openBackend`。这个谓词和重开入口保持不动。

### 外部 Agent 现在够不着这份索引

内置 Safe / Power 才挂 `search_vault`（`packages/core/src/vault-tools.ts`）。`grok` / `claude` / `codex` 走 `ChatService.sendExternal`，不注入这个工具。主进程 `acceptedAgentArgv`（`packages/platform/src/agent-process.ts`）要求 argv 与 canonical 列表逐项相等；Claude 只能多出 `--append-system-prompt`、与 `VAULT_CLI_RULES` **完全相等**的字符串，以及可选的 `--resume` 句柄。cwd 是 vault 根。规则常量现在约 402 字符，测试要求 400–700，且不得含 `~`、`sk-`、`api key` 或 `/`。

`apps/desktop/inspect/daemon.ts` 是开发用的页面驱动口（默认 `127.0.0.1:14388`，带 `access-control-allow-origin: *`）。它不是检索口，不能复用。

### 版本差

| 构件 | 版本 | 位置 |
|---|---|---|
| Stride 正在用的 WASM | `@vane-rs/web` **0.4.5** | `packages/search-web/package.json` → `vendor/vane-rs-web-0.4.5.tgz` |
| Vane workspace / `@vane-rs/node` package.json | **0.4.3** | `vane/Cargo.toml` 的 `[workspace.package]`，`crates/vane-node/package.json` |
| Node 支持矩阵 | 下表六档 | `@vane-rs/node@0.4.3` 的 `optionalDependencies`，与 `napi.targets`、`release.yml` 的 build job 一致 |
| 词典包（WASM 侧） | `@vane-rs/dict-zh` **2026.8.0** | `packages/search-web/package.json` |
| Node 词典 | crate `vane-dict-zh`，`Db::open` 自动加载；`dictVersion()` 可核对 | `crates/vane-node` |

`@vane-rs/node@0.4.3` 的 `optionalDependencies` 指向下面六个同版本平台包，和 `crates/vane-node/package.json` 的 `napi.targets`、`.github/workflows/release.yml` 的 build job 一致。0.4.1 只有前四档；Linux ARM 与 Windows ARM 是 0.4.3 加上的。macOS arm64 从 0.4.1 起就有 `@vane-rs/node-darwin-arm64`，不是缺包平台。

| 平台 | 包 | 二进制 | Rust target | CI runner |
|---|---|---|---|---|
| Linux x64 glibc | `@vane-rs/node-linux-x64-gnu` | `vane.linux-x64-gnu.node` | `x86_64-unknown-linux-gnu` | ubuntu-latest |
| Linux ARM64 glibc | `@vane-rs/node-linux-arm64-gnu` | `vane.linux-arm64-gnu.node`（约 5.9 MB） | `aarch64-unknown-linux-gnu` | ubuntu-24.04-arm |
| macOS arm64 | `@vane-rs/node-darwin-arm64` | `vane.darwin-arm64.node` | `aarch64-apple-darwin` | macos-15 |
| macOS x64 | `@vane-rs/node-darwin-x64` | `vane.darwin-x64.node` | `x86_64-apple-darwin` | macos-15-intel |
| Windows x64 | `@vane-rs/node-win32-x64-msvc` | `vane.win32-x64-msvc.node` | `x86_64-pc-windows-msvc` | windows-latest |
| Windows ARM64 | `@vane-rs/node-win32-arm64-msvc` | `vane.win32-arm64-msvc.node`（约 4.9 MB） | `aarch64-pc-windows-msvc` | windows-11-arm |

这六档都是 Electron 的 Node 目标。体积只记下用户量过的两份新二进制，不作为门禁。musl 不在矩阵里。

这张表定的是目标平台，不是「从 registry 安装 0.4.3 就和页面里的 WASM 对齐」。Stride 仍钉着 `@vane-rs/web` **0.4.5**（`packages/search-web/vendor/vane-rs-web-0.4.5.tgz`）。当前 Vane 工作区的 `bindings/web/package.json` 是 0.4.3。二进制仍按 Key Decision 3，从与这份 0.4.5 tarball 字节对齐的 SHA 编译，打成上面六个包。

0.4.5、0.4.3、0.4.1 不是同一个发布号。tarball 的 `package.json` 没有 git SHA。Electron 不得假设 registry 上的 `@vane-rs/node@0.4.3` 与这份 WASM 是同一次 `vane-core`。对齐方式见 Key Decision 3：先用 wasm 字节对上 SHA，再编译 Node。下面两处 API 要在对上的那次提交上再核对一次：

- `Hit.fields` 来自 `stored_json`（段阅读器写明原文走 `text()`，不进 fields）。`collection.search` 不把 `SegmentReader::text()` 抄进 hit。`@vane-rs/node` 的 `hits_to_json` 只序列化 `{id, score, fields}`。Stride 的 `toDocs` 只送 `{id, text, vector}`，没有 `meta`，因此 `fields` 为空。页面上的 snippet 来自 `VaneSearchBackend` 自己的 `texts` Map（`packages/search-web/src/search.ts`），不是来自引擎字段。
- `crates/vane-node/index.d.ts` 的 `VaneCollection` 只有 `add`、`flush`、`search`、`delete`、`reindex`、`setUserDict`、`dictState`。没有 `compact`。`Collection::compact` 在 `vane-core` 和 WASM worker 上，不在 Node 绑定上。

### 痛点

1. 正式用户的整库快照进页面 WASM 线性内存，另外 `VaneSearchBackend` 还有一份 `Map<id, text>` 放在 JS 堆上。
2. 外部 CLI 的 cwd 是 vault，但它们没有 `search_vault`，规则又禁止它们把 `*.stride.json` 当纯文本改写。若它们自己扫盘做另一份索引，会和 Stride 的 TipTap 抽取、SEMB、embedding 配置分叉。
3. Vane CLI 侧车（`crates/vane` 的 watch / chunk / 自有 embedding / `~/.vane` / Unix socket MCP）解决的是另一个产品，本设计明确不做。

## Goals & Non-Goals

### Goals（2026-11-24 已拍板，不再做成可选项）

1. 纯浏览器（`pnpm dev`）继续用 `@vane-rs/web` WASM 和 memory VFS。用途是 agent 开发调试。正式用户不走浏览器版。
2. Electron 用 `@vane-rs/node` 加载同一套 Vane 引擎。索引落在磁盘上，不把整库快照常驻在页面的 WASM 线性内存里。
3. 给外部 Agent 一个检索接口，查的是当前打开的这份索引。不做 Vane 侧车守护进程。
4. 建索引仍是 Stride 的事。笔记是 `*.stride.json`，索引用标题加 TipTap 正文纯文本（现有 `indexText`）。Embedding 仍是用户在设置里配的 OpenAI 兼容 HTTP。外部 agent 不扫盘重建另一份索引。

Electron 的 Node 支持矩阵就是版本差里的六档：Linux x64、Linux ARM64、macOS arm64、macOS x64、Windows x64、Windows ARM64。这六台上稳态只有 Node 磁盘索引，不把整库快照放进页面。

仍会把快照放进页面 WASM 线性内存的路径只有下面两条，都不是这六台的默认：

1. 纯浏览器 `pnpm dev`。这是第 1 点，不是 Electron。
2. 环境变量 `STRIDE_SEARCH_NATIVE=0`。这是操作者的回滚开关，不是默认，也不是故障退路。置上之后这一次会话故意回到页内 WASM；关掉之后下一次打开仍用磁盘上的 `.stride/vane/`，不删除该目录。

下面这些 Electron 情况**不**加载 `@vane-rs/web`，因此不把快照放回页面：原生模块加载失败、Db 打开失败（非 Busy）、非 dedicated vault、`E_BUSY`。它们用 `memorySearchOpener`。独立文案见第 8 节，不占用 `search.degraded`。六档里的任何一档如果 `.node` 没打进包，同样走这条通用故障，不为某一档单开页内 WASM。

由此推出、同样不作为开放问题的实现约束：

- `packages/core` 不依赖 Node，也不依赖 `@vane-rs/node` / `@vane-rs/web`。
- `SearchBackend` 的方法集合和 `SearchHit` 的 `{id, score, snippet?}` 不变。`snippet` 继续可选。面板、`search_vault`、列表过滤、增量 upsert 在 Electron 上只换后端，不换编排。
- 密钥仍只在 `SecretsStore`。索引目录、HTTP 响应、argv、规则字符串里不出现 API key。

### Non-Goals

- 不改 TipTap 文档结构，不把笔记正文写进索引目录以外的新格式。
- 不做完整 vault MCP：没有 `read_note`、`list_notes`、写入、Git、shell。
- 不让主进程去调 embedding HTTP，不把 key 复制进主进程设置副本。
- 不把 `.stride/search/v1/` 的 VANE_SNAP 迁移成 Node 能打开的库（Node 没有这个入口）。首次 Electron 打开用笔记 + SEMB 重建段文件。
- 不改 `sameIndexSignature` 的四元组，不改 `reopenForSettings` 的触发条件。
- 不改 `acceptedAgentArgv` 的旗标白名单（不新增 `--model` 或搜索旗标）。规则**正文**会加一句，比较仍然是全文字符串相等。
- 不复用 inspect daemon，不监听 `0.0.0.0`，不做 Unix socket，不做 `~/.vane`。
- 不在本设计里改 Vane 的段格式、锁、snapshot API，也不给 `@vane-rs/node` 加方法。不调用 `compact`（Node 的 `VaneCollection` 没有这个方法；缺方法不是「失败可忽略」）。多段 `Vec<f32>` 的成本接受，见第 9 节。
- 不改 Vane 让 hit 带回正文。Native 的 `SearchHit.snippet` 允许为空。展示和 HTTP 的片段来自页面里的 `rankSearch`。
- 不承诺 Node 能消掉首次向量检索时 `vectors.bin` 的进程内 `Vec<f32>`。见「Node 消不掉的内存」。

## Key Decisions

1. **引擎在主进程，编排留在渲染进程。** `@vane-rs/node` 只被 `apps/desktop/electron/search.ts` 引用。渲染进程新增 IPC 客户端 `@stride/search-electron`，实现现有 `SearchBackend`。浏览器仍 `import('@stride/search-web')`。这和 `fs-electron` / `git-electron` 的分工相同，AD-1 的「Node 只在主进程」不用打破。
2. **Native 库放 `.stride/vane/<embeddingSignature>/`，不放进快照文件。** 这个目录和 `.stride/search/` 已经在 `VAULT_GITIGNORE_ENTRIES` / `VAULT_GITIGNORE` 里。`.stride/vane-dim` 继续闲置，不复活。SEMB 向量缓存仍在 `.stride/search/v1/`。Electron 提交 SEMB 时**保留**已有 `manifest.snapshot`，避免把浏览器的 VANE_SNAP 指针写没。
3. **Node 绑定跟 vendored WASM 的字节对齐，而不是跟一个文档里写不出的「产出 tarball 的 commit」对齐。** registry 上的 `@vane-rs/node@0.4.3` 提供六档平台包，但不能假定它和 Stride 钉着的 WASM 0.4.5 是同一次 `vane-core`。PR1 的门禁是：候选 SHA 干净编出来的 `bindings/web` wasm，与 `packages/search-web/vendor/vane-rs-web-0.4.5.tgz` 里每个 `*.wasm` 的 SHA-256 一致，且包版本是 `0.4.5`。对上之后才把该 SHA 写进 `apps/desktop/vendor/VANE_SOURCE.txt`，并编译上面六档 Node。对不上就停，不改用别的提交凑一个二进制。`dictVersion()` 记这一次 Node 构建的返回值，不和 npm 的 `2026.8.0` 做字符串相等（日历格式不一定相同）。`stride.json` 的 `engine` 是编进主进程的那个 SHA 字符串，因为原生模块今天不导出 core commit。
4. **向量从渲染进程过 IPC 进来，以 `number[]` 的形式，key 不过界。** 查询向量也在渲染进程算，和今天的 `searchIndex` → `queryVector` 一样。429 和维度不符在进引擎之前就退化成文本查询。
5. **外部接口是本进程的只读 HTTP：`POST /v1/search`，只绑 `127.0.0.1`。** 发现方式是 spawn 环境变量加上 vault 内 gitignore 的 `.stride/search/agent.json`。不放宽 argv 白名单。检索语义对齐 `queryRanked`（含标题加权），而不是列表过滤的 top 8。
6. **一把 Db 的键是 `normalizePath(vaultPath) + signature`，用引用计数，不按 close-before-open。** `openBackendBody` 先 `await openSearchSession`（新的 `search:open`），`retireSearch` 在发布之后才 fire-and-forget 地 `index.close()`。新的 open 若发现同一键已经持有，就只加引用，不再 `VaneDb.open`。之后的 `search:close` 只丢掉自己的 handle；引用到 0 才关 Db。`planDelivery` 对已打开路径的 `open` 会 focus，但 `fresh` / `restore` 始终 `create`，所以「一个路径一个窗口」不是不变量。跨进程的单写者是 `.vane.lock` / `E_BUSY`，不是 `requestSingleInstanceLock`（开发包和正式包的 `userData` 不同，可以同时活着）。
7. **`search.degraded` 的文案只表示「用户开了向量，但这问不是完整的混合检索」。** 文案继续是 `Fell back to BM25` / `已降级为 BM25`。写入点不止 `publishGap`：还有 `prepareIndexed` 在没有磁盘缓存且 embedding 没做完时的那一行，`openBackendBody` 打开之后的赋值，以及 `SettingsService.syncVault`。这四处在 `searchHostIssue !== 'none'` 时都把该布尔留在 false。原生模块失败、`E_BUSY`、非 dedicated 的内存后端用单独的 `searchHostIssue` 和单独的 i18n 键。每次打开按这次的结果重新设置 `searchHostIssue`，成功的 native 或 WASM 打开写回 `none`。

## Proposed Design

### 总览

```mermaid
flowchart LR
  subgraph page [渲染进程 / 浏览器页面]
    Panel[搜索面板 queryRanked]
    List[列表过滤 runSearch topK 8]
    Tool[内置 search_vault]
    Embed[EmbeddingClient HTTP]
    Cache[SearchDiskCache SEMB]
    Panel --> Rank[searchIndex + rankSearch]
    List --> Rank
    Tool --> Rank
    Rank --> Embed
    Rank --> BE[SearchBackend]
    Cache --> BE
  end

  subgraph browser [pnpm dev]
    WASM["@vane-rs/web memory VFS"]
  end

  subgraph electron [Electron 主进程]
    IPC[search:* IPC]
    DB["@vane-rs/node VaneDb"]
    Disk[".stride/vane/signature/"]
    HTTP["127.0.0.1 POST /v1/search"]
    IPC --> DB --> Disk
    HTTP --> Rank
  end

  CLI[外部 grok / claude / codex]
  BE -->|浏览器| WASM
  BE -->|Electron| IPC
  CLI -->|Bearer + env 或 agent.json| HTTP
```

浏览器路径不经过主进程。Electron 上，embedding HTTP 和 SEMB 仍在页面里；只有 Vane 的 open / add / delete / flush / search / close 进主进程。外部 HTTP 不直接摸 `VaneDb`，而是让持有该 vault 的渲染进程跑一份**不写** `searchMode` / `searchDegraded` / `vault.error` 的 `searchIndex` + `rankSearch`（第 6 节）。标题、归档过滤和密钥仍只有一份实现。

### 1. Electron 主进程如何持有 Db

新增主进程模块 `apps/desktop/electron/search.ts`，由 `registerIpc()` 调用 `registerHostSearch`，模式与 `registerHostFs` 相同：每个 handler 先 `assertTrustedSender`。

进程内表：

```ts
interface NativeIndex {
  vaultPath: string      // normalizePath(vault.vaultPath)，apps/desktop/electron/recent.ts
  signature: string      // 64 hex
  dim: number
  db: VaneDb
  collection: VaneCollection
  refs: Set<string>      // 渲染进程 handle
  queue: Promise<void>   // 只串行 delete/add/flush/close；search 不进这条队列
  corpusHash: string | null
}
```

`@vane-rs/node` 的 `open(path, opts)` 使用 `StdFsVfs::new()`，`path` 是绝对目录。一次打开：

```ts
await open(dbDir, {
  persistence: 'persistent',
  autoCommit: 'off',
  pageCacheMb: 32,
})
const collection = await db.collection('notes', schema, {
  tokenizer: 'jieba',
  autoCommit: 'off',
})
```

`schema` 与 `packages/search-web/src/search.ts` 的 `schemaFor` 一致：`text` 为 text，`vec` 为 vector、`metric: 'cosine'`、维度 `dim > 0 ? dim : 1`。Node 的 jieba 词典由 `vane-core` 的 `dict-zh` feature 在 `Db::open` 时装入，不从渲染进程再传一份 `dictData`。

`upsert` 复刻 `VaneSearchBackend`：对这批 id 先 `delete`，再 `add`，再 `flush`。`dim > 0` 且文档没带向量时写入等长 0 向量；`dim === 0` 时写宽度 1 的 0 向量。查询侧：`mode === 'hybrid'` 且 `vector.length === dim && dim > 0` 才把向量交给 Vane，并设 `fusion: 'rrf'`；否则 `mode: 'text'`。`search:query` 的 `topK` 是页面要的引擎召回：列表过滤 8，`queryRanked` 和外部桥都是 30。主进程拒绝非正整数或大于 100 的值，这次 IPC 失败，vault 打开不失败。HTTP 正文里的 `topK` **不**传进 `search:query`（第 6 节：只当作 `rankSearch` 的 `limit`）。

`delete` / `add` / `flush`，以及「丢掉一个 handle」，进 `queue`，一次只跑一个写。`search` 不进入这条队列。它只等**当前正在执行**的那一次写结束，因此看不见写到一半的 `add`，只看见上一次已经 `flush` 的文档，然后插到尚未开始的 upsert 前面。一次写若在 search 已经开始之后才要启动，就等到这次 search 返回。引擎调用最多一个在飞，但查询不用等完重建积压的每一批。HTTP 的 15 秒从接受请求起算，不是排在重建队列后面的等待。若这一次正在进行的 flush 本身把往返撑过 15 秒，回 408；规则要求重试同一次 POST，而不是去扫盘（第 6 节）。

Native 的 `SearchHit.snippet` 允许为空，也应当为空。`@vane-rs/node` 的 hit 是 `{id, score, fields}`，`fields` 来自 `stored_json`。Stride 的 `toDocs` 不带 `meta`，所以 `fields` 为 null。`collection.search` 不把 `SegmentReader::text()` 抄进 hit。主进程**不**读 `fields`，**不**为了片段去碰 `stored.bin`，**不**在主进程留 `Map<id, text>`。`snippet` 填 `undefined`。面板、`search_vault` 和 HTTP 的片段都来自页面里的 `rankSearch`：`indexText` 非空就用 `snippetAt`，只有笔记文本为空才回落到 `hit.snippet`（今天本来就是空）。不把 `searchSnippet` 抽到 `@stride/platform`。不改 Vane 绑定。PR1 的 smoke 断言 `id` 和 `score`，并断言 `fields` 为空；缺 `fields.text` 不是失败。

打开失败时主进程只把稳定 code 送过 IPC（`busy`、`native-load`、`corrupt`、`dim`、`closed`、`bad-request`）。napi 消息里的绝对路径去掉。渲染进程的客户端把它映射成 `PlatformError`。

打包：

- `@vane-rs/node` 只放进 `@stride/desktop` 的 dependencies，不放进 `@stride/search-electron` 或 `@stride/core`。
- `apps/desktop/scripts/build-electron.mjs` 的 esbuild `external` 增加 `@vane-rs/node`。现在只 external 了 `electron`。把 `.node` 打进 `main.cjs` 会坏。
- `electron-builder.yml` 保持 `asar: true`、`npmRebuild: false`（用预编译，不走 node-gyp）。增加 `asarUnpack`，至少覆盖 `**/*.node` 以及 `@vane-rs/node*`。`.node` 留在 asar 里时 `require` 会失败。
- macOS 沿用现有的 `--deep` codesign，确认 `vane.*.node` 在包里通过 `codesign --verify`。
- 运行时从 `electron-dist/main.cjs` 向上能解析到 app 根的 `node_modules/@vane-rs/node`。因此依赖必须声明在 `@stride/desktop` 上，不能只靠主进程源码里的 import 指望 pnpm 提升。

回滚开关：主进程读 `STRIDE_SEARCH_NATIVE`。未设置或 `1` 走 Node。只有显式 `0` 让这次 `search:open` 返回 `unavailable: 'disabled'`，渲染进程改走现有页内 WASM。这是操作者的回滚，不是原生模块加载失败的退路，也不是默认。开关不删除 `.stride/vane/`。这次打开把 `searchHostIssue` 设为 `none`（清掉上一次 native 失败留下的值），不因此点亮 `search.degraded`。不暴露到渲染进程自己的 `import.meta.env`。

### 2. 渲染进程 IPC 客户端

`packages/electron-api` 增加请求通道，并进 `ELECTRON_REQUEST_CHANNELS`（preload 已经按这个集合拒绝未知通道，不用改 `preload.ts` 的逻辑，但通道测试要更新）：

| 通道 | 方向 | 作用 |
|---|---|---|
| `search:open` | 渲染 → 主 | 打开或附着一把 Db，返回 `{ handle, restored }` |
| `search:upsert` | 渲染 → 主 | `SearchDocument[]` |
| `search:remove` | 渲染 → 主 | id 列表 |
| `search:query` | 渲染 → 主 | `SearchQuery` → `SearchHit[]` |
| `search:close` | 渲染 → 主 | 释放引用；最后一个引用关闭 Db |
| `search:markWarm` | 渲染 → 主 | 完整重建且 `vectorGap === 0` 之后写入 `stride.json` |
| `search:externalResult` | 渲染 → 主 | 外部 HTTP 排队请求的结果 |

事件通道增加 `search:external`（主 → 拥有该 vault 的那个 `webContents`）。

`@stride/search-electron` 的形状对齐 `@stride/fs-electron`：只依赖 `@stride/electron-api` 和 `@stride/platform`，导入时不碰 bridge。`electronSearchOpener().open({ vaultKey, dim, signature, vaultPath, corpusHash })` 返回 `{ backend, capture: null, restored }`。`vaultKey` 今天是 `backend.rootLabel`，在 Electron 上就是绝对 vault 路径；客户端仍把路径当作 opaque，真正的目录拼接在主进程做。`capture` 为 null：native 库已经在磁盘上，不再 `export()` 一份 VANE_SNAP 拉回页面。

`openSearchSession` 的分支：

```ts
if (useMemory) return memorySearchOpener().open(...)             // 夹具 / MemoryFileSystem
if (!isDesktopRuntime()) return vaneWebSearchOpener().open(...)  // pnpm dev
if (nativeDisabled) return vaneWebSearchOpener().open(...)       // 仅 STRIDE_SEARCH_NATIVE=0
if (!root.dedicated) return hostMemory('undedicated')             // 不创建 .stride/vane/
try {
  return electronSearchOpener().open(...)
} catch (error) {
  if (isBusy(error)) return hostMemory('busy', { disk: null })   // 本会话不写 SEMB
  return hostMemory('native')                                    // 可保留 SEMB；不加载 @vane-rs/web
}
```

`hostMemory` 用 `memorySearchOpener`，并设置 `searchHostIssue`（第 8 节）。它不调用 `vaneWebSearchOpener`，因此故障路径不会把 VANE_SNAP 解回页面。`isDesktopRuntime()` 看 `window.__STRIDE_ELECTRON__`。`useMemory` 仍覆盖 `?fixture=memory` 和 `MemoryFileSystem`，单测不加载原生模块，也不设置 `searchHostIssue`。`@stride/search-electron` 用动态 `import`，与今天的 `@stride/search-web` 一样，避免夹具路径在加载时拉 Electron bridge。

六档之外（例如 musl）没有单独的 WASM 分支。缺 `.node` 落进上面的 `hostMemory('native')`，快照不进页面。六档上的 Electron 不走这条故障退路当默认。

校验（主进程，渲染进程传入的值一律不信任）：

- 路径键是 `normalizePath`（`apps/desktop/electron/recent.ts`）：反斜杠折成 `/`，去掉末尾斜杠，保留长度为 3 的盘符根（`C:/`）。不 `realpath`，不展开 `..`，不做 Windows 大小写折叠。`vault.vaultPath` 就是 `ElectronFileSystem` 的 `rootLabel`，可以含 `..`（`'/vault/../kept'` 是合法根）。**不**因为路径里有 `..` 拒绝 `search:open`。无 NUL。`stat` 必须是目录。Db 键、窗口 focus 和后面的 cwd 比较用同一个函数。
- `signature`：`/^[0-9a-f]{64}$/`。
- `dim`：接受 `normalizeEmbeddingDim`（`packages/core/src/settings.ts`）会接受的整数：显式 `0` 保持 `0`，任意正整数都接受。不设 `0..4096`。页面在 IPC 之前已经规范化。Vane 若对某个极大维度抛错，算 `native-load`：内存后端 + 宿主提示，vault 仍然打开。
- 单批文档数大于 64 时，这一次 `search:upsert` 回 `bad-request`。桌面客户端按现有 `REBUILD_BATCH = 50` 分批，不得因为这一限制让 vault 打开失败。不设单篇字符上限：WASM 今天索引 `indexText` 产出的全部文本，native 同样接受，不跳过、不因此失败整批。id 只拒绝 NUL，不设 1024 长度上限；深层相对路径是合法笔记 id。
- 渲染进程在 `embedGroupRows` 里已经丢掉长度不符的向量，再发 IPC。主进程若仍收到一条**存在**且 `length !==` 打开时 `dim` 的向量（`dim === 0` 时不允许带向量），这一次 upsert 或 query 回 `bad-request`。这是编程错误，不关闭 vault，不换库。
- `search:query` 的 `topK`：正整数且 ≤ 100，否则这一次 IPC 失败。页面只传 8 或 30。

Db 目录是 `path.join(normalizePath(vaultPath), '.stride', 'vane', signature)`。渲染进程不能指定任意 db 路径。

分支看的是 `openVaultRoot` 已经算好的 `root.dedicated`，不要在主进程里另写一套谓词。`dedicated === true` 只有 `isDedicatedVault`（`packages/core/src/vault.ts`）为真：`.stride/vault.json` 是文件，且解析出的 `kind === 'stride-vault'`。缺文件、不是文件、JSON 解析失败、或 `kind` 不是 `stride-vault`，都是 false。`openVaultRoot` 对宽泛的个人目录不会调用 `markDedicatedVault`，因此这种根也是 false。`root.dedicated === false` 时走 `hostMemory('undedicated')`，不创建 `.stride/vane/`，也不是页内 WASM。今天这种根本来就不会打开 `SearchDiskCache`。正式 vault 在 `openVaultRoot` 里会被标成 dedicated，`markDedicatedVault` 会补上已经包含 `.stride/vane/` 和 `.stride/search/` 的 gitignore。这条是 Goals 里写明的例外，不是六个 prebuild 平台的默认。

### 3. 磁盘布局、迁移、签名

```text
<vault>/
  .gitignore                  # 已有 .stride/vane/ 与 .stride/search/
  .stride/search/v1/          # 两边共用的 SEMB + 仅浏览器使用的快照
    manifest.json
    flush-lock/
    vectors/<signature>/pack.bin
    vectors/<signature>/shards/*.bin
    snapshots/<generation>.vane
    agent.json                # 仅 Electron 写入，见检索口
  .stride/vane/<signature>/   # 仅 Electron 主进程
    .vane.lock                # Vane StdFs 排他锁，关闭后文件还在
    manifest.json             # Vane 自己的
    wal.log
    segments/seg_<ulid>/{header,vectors,inverted,stored,idmap}.bin
    stride.json               # Stride 的暖库戳，不是 Vane 格式
```

`stride.json`：

```json
{
  "v": 1,
  "signature": "<64 hex>",
  "dim": 1536,
  "corpusHash": "<64 hex，corpusHash(baseline notes)，见 packages/core/src/search-cache.ts>",
  "dictVersion": "<这一次 Node 构建的 dictVersion() 返回值，不与 npm 2026.8.0 做字符串相等>",
  "engine": "<编进主进程的完整 SHA，来源是 VANE_SOURCE.txt；原生模块不导出 core commit>"
}
```

不写 endpoint、model 原文、API key。签名目录名已经是 `embeddingSignature`。`dictVersion` 只用于诊断，格式以那一次构建的返回值为准（crate 里的日历可能是 `2026.08`，npm 包是 `2026.8.0`，两者不相等也不算错）。

暖库判定（`search:open` 的 `restored`）：

- 目录能打开，且不是新建的空库；
- `stride.json.signature ===` 请求的 signature，`dim` 相等；
- `stride.json.corpusHash ===` 渲染进程传来的 **SEMB baseline** 的 `corpusHash`。这个值是 `corpusHash()`（`packages/core/src/search-cache.ts`）对 baseline 笔记算的，不是打开时对 `vault.notes` 重新走一遍。

这和今天 `snapshotUsable` 的含义对齐：native 段与上次提交的 baseline 一致，至于打开之后笔记有没有变，交给 `planSync`。`restored === true` 时，`prepareIndexed` 对 native 会话**不再**调用 `cache.snapshotUsable()`。那个函数要求一份真实的 VANE_SNAP，且其 corpus 等于 baseline；native 没有这份文件时它会返回 false，然后整库重 upsert。浏览器路径继续先看 `session.restored`，再看 `snapshotUsable`，行为不变。

`flushOwnedDisk` 今天返回 `void` 并吞掉错误。`SearchDiskCache.flush` 的 `true` 也不等于 baseline 已提交：`flushBody` 在 `commit === false`（缺向量，或调用方没要求 commit）时仍可能在 `writeRemainder` 之后返回 `true`，并且**不**更新 `manifest.notes`。因此 flush 助手改为返回 `{ committed: boolean }`。`committed === true` 只表示这次 flush 把 `manifest.notes` 写成了这一批 live baseline。`search:markWarm` 只在 `committed === true`、`vectorGap === 0`、且 capture 窗口里笔记集合没有被改写时调用。传给主进程的哈希是这次提交之后的 `corpusHash(disk.baselineNotes())`，不是页面上另一份可能已经变过的笔记列表。主进程把这个哈希写进 `stride.json`。崩溃停在 markWarm 之前则下次 `restored === false`，用 SEMB 里已有的向量重放文本索引，不重新向供应商要这些 hash 的 embedding。单测覆盖：`undefined` 保留 `manifest.snapshot` 的指针和文件，`null` 清空，`Uint8Array` 替换；以及 `committed === false` 时不调用 `markWarm`。

签名目录的回收跑在三个时刻：成功的 `search:open` 已经把 S 放进 `refs`、尚未返回给渲染进程时；`markWarm` 写完 `stride.json` 之后；以及某签名最后一次 `search:close` 在 `VaneDb.close()` **返回之后**。名字是 64 hex 的目录才参与；`*.bad-*` 不删（见失败一节）。打开失败的那次不跑回收。

保留集（三次回收跑的是同一份，没有写在编号外面的例外）：

1. 本进程里该 vault 上 `refs.size > 0` 的每个签名。这些目录在这一轮不 unlink。`refs` 还在时，后面的 upsert 和 close 仍要写到原来的目录。
2. 带 `stride.json`、且没有活引用的目录里，mtime 最新的那一批。mtime 相同则全部保留。这一批在两种情况下都留：仍有某个活签名还没有 `stride.json`；或者该 vault 上已经没有任何活签名。后一种包括正常退出：留下的可以是刚关掉的那份，也可以是更旧的一份（例如 A）。已有某个活签名写过 `stride.json` 时，不再为这条留下无引用的旧暖目录，它们到下一次回收就可以删。
3. 不在 1 和 2 里的 64-hex 目录才可以删。本进程打开过的，要等它自己的 `VaneDb.close()` 已经返回、`NativeIndex` 已经从表里拿掉。关库之前不删。

因此从已暖的 A 打开尚未 markWarm 的 B，再打开尚未 markWarm 的 C：打开 C 时 B 的 `refs` 还没被 `retireSearch` 丢掉，B 靠第 1 条留在磁盘上，直到 B 的最后一次 `search:close` 在 `VaneDb.close()` 返回之后。只要 C 还没有 `stride.json`，A 靠第 2 条留下。用户在 C 的 `markWarm` 之前退出：关掉 C 之后该 vault 没有活签名，第 2 条仍然留下 mtime 最新的已暖目录，也就是 A，而不是把 A 和刚关掉的未暖目录一起删掉。崩溃不跑这次回收，A 本来就还在；正常退出和崩溃留下同一份暖库。C 一旦 markWarm，第 2 条不再保留无引用的旧暖目录；仍有引用的旧签名继续靠第 1 条留到它自己的最后一次 close。

签名变化的触发不变：`sameIndexSignature` 为 false → `reopenForSettings` → `openBackend` → 新的 `embeddingSignature` → 另一个目录。不要在旧 handle 还活着时 unlink 它的目录。SEMB 侧已有的 `deleteOtherSignatures` 只管向量分片，不管 `.stride/vane/`。

首次升级：没有 `stride.json` 就是冷库。`startRebuild` 照常跑。`planSync` 在 `snapshotValid === false` 时把已有 SEMB 向量标成 `cached`、缺的标成 `embed`。已 embed 过的笔记不会再打 HTTP。BM25 段会整库重写一次。VANE_SNAP 文件留在 `.stride/search/v1/snapshots/`，Electron 不读、不删。浏览器之后若发现 snapshot 的 `corpusHash` 对不上新 baseline，`snapshotUsable` 自然失败，浏览器用 SEMB 自己重建，这是现有逻辑。

SEMB 提交不能再把 `manifest.snapshot` 写成 null。今天 `FlushRequest.snapshot` 缺省和「明确清空」都走 null：

```ts
// flushOwnedDisk：capture 为 null 时 snapshot 变量仍是 null，
// flushBody 于是把 manifest.snapshot 写成 null。
```

改为三态：

- `Uint8Array`：照旧写新的 VANE_SNAP（浏览器）。
- `null`：照旧清空（浏览器 capture 失败或 live 集合在窗口内变了）。
- `undefined`：保留 `this.manifest.snapshot` 指针和文件（Electron，`capture === null`）。

浏览器下次打开若 corpus 已经变了，指针还在也无害，`snapshotUsable` 会拒绝它。

两边不要同时写**同一份 Vane 库**。浏览器的库在 WASM 内存里，落盘形态是 VANE_SNAP；Electron 的库是 `.stride/vane/<signature>/`。它们不共享 `Db::open`，也不会互相拿到 `.vane.lock`。SEMB 仍是同一目录，现有 `flush-lock`（`held/` 目录 rename，心跳 10s，120s 视为过期）继续串行化向量分片。不要同时开着 Electron 和 `pnpm dev` 对同一个 vault 做 embedding：最后一次 SEMB flush 获胜，浏览器快照会和 native 段分叉。这不是锁能自动合并的状态。开发时分开用。

不调用 `compact()`。`VaneCollection` 没有这个方法；缺方法不是「打日志然后继续」。本设计不给 `@vane-rs/node` 加方法。多段各自一份 `OnceLock<Vec<f32>>` 会留到 `Db` 关闭，成本见第 9 节，接受。

`Corrupt` 打开：把该签名目录 rename 成 `.stride/vane/<signature>.bad-<unixMs>`，再开一个空目录，`restored: false`。只重试一次。rename 失败则当作 `native-load`。不把 `.vane.lock` 当成损坏；Vane 的测试要求锁文件留在磁盘上，下次打开仍然成功（`crates/vane-core/tests/db_lock.rs`）。

### 4. Embedding 仍由谁发

不变。`embeddingClient` 在 `vault-search-session.ts` 里用页面的 `fetch`。桌面其它 LLM 走 `host:fetch`，embedding 今天不走那条，本设计不改这条，避免把 key 再送进主进程。

```mermaid
sequenceDiagram
  participant UI as 渲染进程
  participant SEMB as SearchDiskCache
  participant API as Embedding HTTP
  participant Main as 主进程 VaneDb
  UI->>SEMB: content hash 命中?
  alt 未命中且 runtime.active
    UI->>API: POST /embeddings Bearer key
    API-->>UI: float[]
    UI->>SEMB: remember + flush 分片
  end
  UI->>Main: search:upsert id, text, vector
  Note over Main: 不接触 apiKey / endpoint
  Main->>Main: delete + add + flush
```

查询向量走 `searchIndex` → `queryVector` → 同一个 client，带 32 条的 `slot.queries` 缓存（键是 `signature + 查询文本`）。缓存命中不会发 HTTP。然后 `search:query` 把 `vector?: number[]` 送过 IPC。主进程用完即丢，不写入 `stride.json`，不写日志。

维度不符：`embedGroupRows` 已有的路径会设置 `vault.embeddingError`（`settings.embedding.dimDetail`）并跳过该向量。`queryVector` 在 `vector.length !== embedding.dim` 时返回 null，`searchIndex` 退回文本模式并 `degraded: true`。`reopenForSettings` 只在签名四元组变化时发生；同一次打开过程中供应商突然改了宽度，不会自动换目录，banner 保持，直到用户改设置或重开。这是现行为，native 目录按打开时的 `dim` 建，不会在同一把 Db 上改 schema。

### 5. 面板、search_vault、增量 upsert

三条都只换 `SearchBackend` 的实现：

| 调用方 | 函数 | topK | Electron 上的引擎调用 |
|---|---|---|---|
| 搜索面板 `SearchPanelService.refresh` | `queryRanked` | 引擎 30；`rankSearch` 的 `limit` 默认 30 | `search:query` 的 `topK` 是 30，再在页面里做标题加权 |
| 内置工具 `chatVaultHost.searchVault` | `queryRanked` | 同上 | 同上。工具返回值仍是 `{id, title, snippet}`，不加 `score` / `mode` |
| 外部 HTTP | `queryRankedExternal` | 引擎固定 30；HTTP `topK` 只作 `rankSearch` 的 `limit`（省略则 30，夹到 1..30） | **不**把 HTTP `topK` 传进 `search:query`。不写 `searchMode` / `searchDegraded` |
| 列表过滤 `runSearch` | `searchIndex` | 8 | `search:query`。`vault.searchHits` 仍是 `{id, score}` |
| 保存 / 新建 | `upsertIndexed` | 批次在 rebuilder | `search:upsert` |
| 移动 id | `syncMovedIds` | `remove` 旧 id，再 upsert 新 id | `search:remove` + `search:upsert` |
| 打开 vault | `startRebuild` | 50 一篇 | 冷库全量；暖库只 upsert `planSync` 的差集 |

`queryRanked` 为了标题加权，仍会把每篇未归档笔记的 `indexText` 在页面里扫一遍。这是现有成本，Node 消不掉，也不在本设计里改。上百篇可以接受；它不是整库快照。

`NoteIndex` / `noteRebuilder` / `searchIndex` 留在 `@stride/core`，签名不动。

### 6. 外部检索口

只做检索。挂在 Electron 主进程的 `node:http` 上。一个进程一个 socket。`requestSingleInstanceLock` **不**保证一台机器只有一个 Stride：开发包和正式包的 `userData` 不同，可以同时活着。跨进程的单写者是 `.vane.lock` / `E_BUSY`（第 7 节）。

#### 协议

```http
POST /v1/search HTTP/1.1
Host: 127.0.0.1:<port>
Authorization: Bearer <64 hex>
Content-Type: application/json

{"query":"关键词","topK":30}
```

`topK` 可省略，默认 30，只在页面里夹到 1..30，并且只作为 `rankSearch` 的 `limit`，在标题加权之后切片。引擎查询保持 30，和今天的 `queryRanked` 一样。把客户端的 `topK` 传进 `search:query` 会在标题加权之前改变正文召回，不这么做。未知字段拒绝（400 `bad-request`）。body 上限 16 KiB。`query` 去空白后长度 1..2000。

```json
{
  "mode": "hybrid",
  "degraded": false,
  "hits": [
    {
      "id": "folder/note",
      "title": "标题",
      "snippet": "……",
      "score": 1000001.2
    }
  ]
}
```

- `id` 是笔记 id（去掉 `.stride.json` 的相对路径），不是文件绝对路径。
- `title` 来自渲染进程内存里的 `vault.notes`，不是索引里单独存的列。
- `snippet` 和 `score` 来自 `rankSearch`。标题子串命中的 `score` 是 `1_000_000 +` 引擎分，**不是**概率，也不是 RRF 原值。
- `mode` 是这一问的引擎模式：`text` 或 `hybrid`。整份响应一个值。
- `degraded` 与 `searchIndex` 的 `degraded` 相同。
- 归档笔记和 Type 文档沿用 `queryRanked` 的过滤（`queryRanked` 去掉归档；Type 文档是否出现取决于它们在不在 `vault.notes` 且没归档。不新增过滤）。

错误体只有 `{ "error": "<code>" }`，没有堆栈、没有笔记文本、没有查询回显。

| HTTP | code | 何时 |
|---|---|---|
| 200 |  | 成功，命中可以为空数组 |
| 400 | `bad-request` | JSON、字段、长度 |
| 401 | `unauthorized` | 缺 token、token 不对、token 不属于任何打开的 vault |
| 403 | `browser-origin` | 带了 `Origin`，或 `Host` 不是 `127.0.0.1:<port>` |
| 404 | `not-found` | 路径不是 `/v1/search` |
| 405 | `method` | 不是 POST |
| 408 | `timeout` | 渲染进程 15s 内没有 `search:externalResult`（查询 embed 超时是 10s） |
| 413 | `too-large` | body |
| 429 | `busy` | 该 vault 已有一条外部查询在飞。`Retry-After: 1` |
| 503 | `vault-closed` | 索引已关，或拥有它的页面没了 |

没有 `/healthz`。端口扫描不应确认「有一个 vault 开着」。连不上就是进程不在。

#### 鉴权与绑定

- `server.listen(0, '127.0.0.1')`。禁止 `0.0.0.0`、`::`、网卡地址。
- 接受连接后再看 `socket.remoteAddress === '127.0.0.1'`，否则销毁 socket。防的是本机误绑，不是 LAN。
- Token：键是 `normalizePath(vaultPath)`，和 Db 键、`withSearchEndpoint` 用同一个函数。每个键 32 字节，`randomBytes`，hex。进程活着就不变。同一次进程里，规范化之后已经有键的再次打开复用这 32 字节，不另铸，也不因为 `C:\Vault` 与 `C:/Vault`、或尾部斜杠写成两个键。`ElectronFileSystem` 保存的是调用方传入的根字符串（`C:\Vault` 保持 `C:\Vault`），只有 `normalizePath` 才折成 `C:/Vault`。这样已经 spawn 的 CLI 环境变量不会因为 `reopenForSettings` 或第二次打开的写法不同而失效。应用重启才换 token。比较用 `timingSafeEqual`。`withSearchEndpoint` 比较的也是这个键：规范化后命中则写入该键上已有的 token，不会在两个未规范化的字符串之间挑选。
- 拒绝任何带 `Origin` 的请求，并且不发送 `Access-Control-Allow-Origin`。恶意网页拿不到 vault 里的 token 文件；即便 token 泄露，浏览器跨源请求也会被 403。curl 不带 `Origin`。
- URL 写死 `http://127.0.0.1:<port>/v1/search`，不用 `localhost`。`localhost` 可能解析到 `::1`，而我们不听 IPv6。

Token 和 URL 写到 `<vault>/.stride/search/agent.json`，模式 `0600`（Windows 上 `chmod` 尽力而为，文件仍在用户自己的 vault 里）。原子写：临时文件 + rename。内容：

```json
{ "v": 1, "url": "http://127.0.0.1:PORT/v1/search", "token": "<64 hex>" }
```

`.stride/search/` 已被 gitignore。不要把这个文件加进 git。`agent.json` 是每个 vault 一份，不是每个签名一份。删除它只有两个时机：该 `normalizePath(vaultPath)` 上已经没有任何 `NativeIndex`，并且也没有任何 `webContents` 仍打开着这个 vault；以及 `before-quit`。某一个签名的最后一次 `search:close` 若同路径上还有别的签名，或还有别的窗口开着这个 vault，就留下文件。新签名的 `search:open` 会按同一把 token 重写这份文件，旧签名随后的 close 不得把它删掉。`main.ts` 的 `before-quit` 今天会 `disposeAllShellSessions` / `disposeAllAgentProcesses` / `disposeHostFetches`；同一处加上 `disposeHostSearch()`：停 HTTP、关全部 Db、删全部 `agent.json`。崩溃后文件会留下旧端口；下次成功打开会覆盖。旧 token 对不上新进程，所以旧文件不能冒充新会话。

索引 `search:open` 成功就写文件，不等待 embedding 结束。重建过程中，查询不排在尚未开始的 upsert 后面（第 1 节）：它看见的是上一次已经 `flush` 的文档，看不见写到一半的 `add`。面板和这条 HTTP 用的是同一条跳队规则，所以两者都不必等完整个重建；它们各自开始的那一刻看见的 flush 点可以不同。正在进行的 flush 若把 15 秒撑满，HTTP 回 408，这是可重试的，不是索引损坏。向量缺口时响应里的 `degraded` 可以是 true，但那只出现在 JSON 里，不写 `vault.searchDegraded`。

#### 主进程如何问渲染进程

HTTP handler 不调用 `collection.search`。它用 token 找到 vault，再找到 `search:open` 时记下的 `webContents`：

```mermaid
sequenceDiagram
  participant CLI
  participant Main as 主进程 HTTP
  participant Page as 拥有该 vault 的页面
  participant DB as VaneDb
  CLI->>Main: POST /v1/search Bearer
  Main->>Page: 事件 search:external {id, query, topK} 只发给 owner webContents
  Page->>Page: queryRankedExternal（不写 searchMode / searchDegraded）
  Page->>DB: search:query topK 30
  DB-->>Page: SearchHit[]（snippet 可空）
  Page->>Page: rankSearch limit = topK
  Page->>Main: search:externalResult 只从 owner webContents 接受
  Main-->>CLI: 200 JSON
```

`id` 是主进程 `randomBytes` 的不可猜测值。主进程只接受该请求记下的 owner `webContents` 发来的 `search:externalResult`；其它窗口即使猜到 `id` 也填不了这个 HTTP。408 之后迟到的或重复的结果丢掉。页面上核对 `vault.vaultPath` 只用来发现「这个窗口已经换成另一个库」，回 `vault-closed`；这不是鉴权。

页面侧在 `VaultService` 初始化时订一次事件（桌面才订）。处理函数走 `queryRankedExternal`：内部仍是 `searchIndex` + `rankSearch`，引擎 `topK` 固定 30，HTTP `topK` 只作 `rankSearch` 的 `limit`。它**不**写 `vault.searchMode`，**不**调用 `publishGap`，**不**写 `vault.searchDegraded`，**不**写 `vault.error`。今天的 `rankedHits` 会写 `searchMode` 并 `publishGap`，外部路径不能复用那个函数。内置工具继续走原来的 `queryRanked`，只映射 `{id, title, snippet}`。`searchHostIssue !== 'none'` 的会话在进 `searchIndex` 时传 `embedding: null`，让模式是 `text`（内存后端忽略向量，若仍传入向量会报 hybrid）。

每个 vault 同时只允许一条外部查询。第二条 429。这是为了不让 CLI 把 embedding 接口打满；面板自己的查询不占这条锁。

#### 外部 CLI 怎么发现

两路，都不要改 argv 白名单：

1. **Stride 拉起的进程。** `environmentFor(pathOverride, command)` 保持现在的签名，只改 PATH。cwd 是 spawn 选项，在 `checkCwd` 之后才有。在 `agent:spawn` 里、`spawn` 之前调用新的 `withSearchEndpoint(env, cwd)`：用 `normalizePath(cwd)` 和每个已打开 vault 的 `normalizePath(vaultPath)` 比较，相等才写入 `STRIDE_SEARCH_URL` 和 `STRIDE_SEARCH_TOKEN`。不改 `acceptedArgs`。Codex / Grok 的 argv 仍与 canonical 全等；Claude 仍只多规则和可选 `--resume`。环境变量不会出现在 argv 白名单比较里。子进程继承的是这一份 env，不是把 token 写进规则。token 不进日志。
2. **用户自己在 vault 里启动的 CLI。** 读 `.stride/search/agent.json`。规则要求：环境变量未设置，或连接拒绝、401、503 时，重新读文件再试。408 和 429 重试同一次 POST，不重读文件。不要把第一次读到的 token 缓存到进程死。env 是快路径；文件是重启和「不是 Stride spawn」的路径。

`VAULT_CLI_RULES` 追加一句，全文仍然是单一常量，主进程继续用全等比较。现有常量 402 字符，追加 222 字符，合计 624，仍小于测试上限 700。追加的句子以一个空格开头：

>  Search with POST STRIDE_SEARCH_URL and bearer STRIDE_SEARCH_TOKEN. If unset, or on connection refusal, 401, or 503, read .stride/search/agent.json and retry. On 408 or 429, retry the same POST. Do not build another index.

这一句里的 `.stride/search/agent.json` 含有仅有的两个 `/`。`packages/platform/src/agent-process.test.ts` 今天是 `not.toMatch(/~|sk-|api[_-]?key|\//i)`，整句会失败。测试改为：常量恰好包含一次 `.stride/search/agent.json`；把这个子串去掉之后，剩余文本不再匹配原来的正则（因此 `~`、`sk-`、`apikey` / `api_key` / `api-key`，以及任何其它 `/` 仍然失败）。不要写成「允许一个斜杠字符」。规则里没有 token、没有端口、没有家目录。Claude 的进程列表能看到这个相对路径，看不到密钥。Codex 的 `developerInstructions` 和 Grok 的 `_meta.rules` 用的是同一个常量，会一起更新。`docs/agent-session-design.md` 仍写着规则在 `packages/core`、不含路径、约 600 字符；PR4 改掉这三处，不另开文档债。

浏览器 `pnpm dev` 不听这个端口。那里没有外部 CLI 宿主（`unavailableAgentProcessHost`）。

### 7. 多窗口与锁

`apps/desktop/electron/windows-plan.ts` 的 `planDelivery`：`intent.kind === 'open'` 且 `normalizePath` 后已有窗口，就 `focus`。`fresh` 和 `restore` 始终 `{ type: 'create' }`，所以同一路径可以有两个窗口。Db 键用的 `normalizePath` 就是这个函数，和 focus 表不会拆成两套路径。

`openBackendBody` 的顺序与「先 close 再 open」相反。`openSearchSession` 在发布 vault 之前被 await，新的 `search:open` 先到。`retireSearch` 要等 `startRebuild` 赋上之后才调用，而且不 await：它稍后 flush 旧的磁盘缓存，再 `index.close()`。两个 WASM 实例掩盖了这一点；一把进程级 `VaneDb` 掩盖不了。因此：

- 键是 `normalizePath(vaultPath) + signature`。新的 `search:open` 发现这把键已经持有时，只把新 handle 放进 `refs`，**不再** `VaneDb.open`，`restored` 与第一把相同。
- 之后到达的 `search:close` 只丢掉自己的 handle。引用到 0 才 `VaneDb.close()`。close 不得在还有引用时关掉进程级 Db，不得 unlink 仍有引用的签名目录，也不得取消新 handle 已经排进同一条写队列的 upsert。目录删除只发生在 `VaneDb.close()` 返回之后，规则见第 3 节。旧 handle 的 close 和新 handle 的写共享第 1 节的队列：close 消息只移除自己的 handle；排在它前面的写照常做完；新 handle 的写因为引用还在，不会被这次 close 丢掉。`retireSearch` 保持 fire-and-forget。删掉「`retireSearch` 保证先 close 再 open」这句话。
- 不同 signature（设置刚改完）：新目录的 `search:open` 同样先到，是另一把键，会 `VaneDb.open` 新目录。旧签名的 close 稍后把旧引用降到 0，再关旧 Db、放 `.vane.lock`。目录是否删除按第 3 节，在 `VaneDb.close()` 返回之后决定；引用还在时不删。两把锁在不同目录上，不互相等。
- `webContents` destroyed：丢掉它在每个签名上的 handle。某一个签名引用到 0 则在 `VaneDb.close()` 返回之后按第 3 节回收目录。`agent.json` 只在该 `normalizePath(vaultPath)` 上再没有任何 `NativeIndex`、且没有别的 `webContents` 仍打开这个 vault 时删除。一个签名关完、另一个签名或另一个窗口还在，文件留下。
- 第二个 **进程** `Db::open` 同一目录得到 `VaneError::Busy`（`try_lock_exclusive` → `flock` 的 `WouldBlock`）。不删目录、不重试开库、不退回页内 WASM。WASM 退路会把快照解进页面，并可能和持锁进程抢 SEMB 的 `flush-lock`。这一进程走 `hostMemory('busy')`：`memorySearchOpener`，`slot.disk = null`（本会话不写 SEMB），`searchHostIssue = 'busy'`。不写 `searchDegraded`。

浏览器永不调用 `search:open`，所以不会碰 `.vane.lock`。`requestSingleInstanceLock` 挡不住「开发包 + 正式包」同时打开同一个 vault；那种情况靠上面的 `E_BUSY`，不靠「一台机器一个进程」。

### 8. 失败与降级

| 失败 | 引擎 | `search.degraded` | `searchHostIssue` | vault 能否打开 |
|---|---|---|---|---|
| embedding 429 / 5xx / 网络，重试后仍失败 | 已打开的那份（Electron 上是 native 文本索引） | 是。只经 `publishGap` | `none` | 已经开着 |
| 查询向量超时 10s 或长度 ≠ `dim` | 同上，文本模式 | 是，只经 `publishGap` | `none` | 已经开着 |
| 设置维度与打开时的 `dim` 不同 | 要等 `reopenForSettings` 换目录。期间文本模式 | 是（`openDim !== runtime.dim`） | `none` | 已开着 |
| `STRIDE_SEARCH_NATIVE=0` | 页内 WASM | 仅当 `publishGap` 的现有条件 | `none`。这是回滚开关，不是故障 | 能开 |
| 原生模块 `require` 失败，或 open 非 Busy 且重试后仍失败。六档里没打进包的 `.node`，以及矩阵外的架构，都走这一行，不单开页内 WASM | `memorySearchOpener`。不加载 `@vane-rs/web`。可保留 SEMB，供下一次 native 打开复用向量 | **否** | `native` | 能开。今天 search 打开失败会让整个 `openBackendBody` 失败；桌面这条改成降级打开。浏览器打开失败仍失败 |
| `E_BUSY` | `memorySearchOpener`，`slot.disk = null` | **否** | `busy` | 能开 |
| 非 dedicated vault | `memorySearchOpener`，不创建 `.stride/vane/` | **否** | `undedicated` | 能开 |
| `Corrupt` 且 rename 成功 | 空的 native 库，整库重建，向量尽量来自 SEMB | 重建完成前按缺口，只经 `publishGap` | `none` | 能开 |

`search.degraded` 的文案和 `data-testid="search-degraded"` 不动：英文 `Fell back to BM25`，中文 `已降级为 BM25`。它只表示「用户开了向量，但这问不是完整的混合检索」。写入点和 Key Decision 7 相同，一共四处：`publishGap`、`prepareIndexed` 在没有磁盘缓存且 embedding 没做完时的那一行、`openBackendBody` 打开之后的 `intended && !active`，以及 `SettingsService.syncVault`。这四处里会把布尔设为 true 的赋值，只在 `searchHostIssue === 'none'` 时执行。健康打开且 embedding 打算用但还没激活时，`openBackendBody` 的那一行仍然要点亮这句文案。表里写「只经 `publishGap`」的行，宿主状态已经是 `none`，指的是那一种失败走哪一次查询降级，不是说其它写入点要删掉。

每次 `openSearchSession` 都按**这一次**的结果写 `searchHostIssue`：`kind` 是 `wasm` 或 `native` 时写 `none`，否则写 `native` / `busy` / `undedicated`。`reopenForSettings` 走的是同一个 `VaultService` 上的 `openBackend`，所以上一次的 `'native'` 会被下一次成功的 Node 打开或 `STRIDE_SEARCH_NATIVE=0` 清成 `none`。没有「故障标志一旦写上就永不清除」这条。

`openBackendBody` 在 `openSearchSession` 返回之后今天会执行 `vault.searchDegraded = runtime.intended && !runtime.active`。这一行会清掉 opener 里的一次性赋值，也会在宿主故障时误点亮 BM25 句子。改为：仅当这一次的 `searchHostIssue !== 'none'` 时跳过这行。`publishGap` 在 `searchHostIssue !== 'none'` 时把 `searchDegraded` 留在 false，其它索引进度字段照旧。宿主故障会话进 `searchIndex` 时传 `embedding: null`，模式是 `text`。内存后端忽略向量；若仍把向量传进去，`searchIndex` 会报 hybrid，句子就又错了。

另外两处今天也会写 `searchDegraded`，不能只改 `publishGap` 和 `openBackendBody`：

- `prepareIndexed`（`vault-search-session.ts`）在 `!current && embedded.size < embedNotes.length && runtime.intended` 时置 `vault.searchDegraded = true`。`E_BUSY` 把 `slot.disk` 置空，非 dedicated 本来就没有 `SearchDiskCache`，两条都会走进这个分支，把 §8 表里标成否的行点亮成 `Fell back to BM25`。`searchHostIssue !== 'none'` 时这行不执行。
- `SettingsService.syncVault`（`settings.service.ts`）在签名没变、因此不会 `reopenForSettings` 时，执行 `if (!after.intended) vault.searchDegraded = false; else if (!after.active) vault.searchDegraded = true`。后半句在宿主故障期间也会点亮 BM25 句子。`searchHostIssue !== 'none'` 时不把 `searchDegraded` 设为 true；`intended === false` 时仍可把它设为 false。PR3 要改这个文件。

宿主文案是新的 i18n 键，`en.ts` 和 `zh.ts` 成对，**不**出现 “BM25” / “已降级为 BM25”：

| `searchHostIssue` | 键 | `data-testid` | 英文 | 中文 |
|---|---|---|---|---|
| `native` | `search.hostNative` | `search-host-native` | The on-disk search index did not open. Results are coming from a temporary in-memory index. | 磁盘搜索索引没有打开。结果来自临时内存索引。 |
| `busy` | `search.hostBusy` | `search-host-busy` | Another Stride process has this vault's search index open. Results are coming from a temporary in-memory index. | 另一个 Stride 进程正占用这个库的搜索索引。结果来自临时内存索引。 |
| `undedicated` | `search.hostUndedicated` | `search-host-undedicated` | This folder is not a dedicated vault, so search is using a temporary in-memory index. | 这个文件夹不是专用库，搜索使用临时内存索引。 |

`embeddingError` 继续只放供应商错误和维度明细，不把 napi 的路径塞进去。

日志（主进程 `console.error` / `console.info`，前缀 `[stride-search]`）：事件名、签名前 8 位、文档数、耗时、稳定 code。不打绝对路径、查询文本、向量、token、Authorization 头、API key。渲染进程保持现有 `console.warn('stride search cache: ...')`。没有独立的 metrics 系统，不新增。用户能看见的是 `indexPhase`、`indexWork`、`indexDone`、`indexTotal`、`searchDegraded`、`searchHostIssue`、`embeddingError`。没有 `compact` 事件。

### 9. Node 消不掉的内存

`SegmentReader::open` 不读 `vectors.bin` 的 payload。第一次 **向量** 检索调用 `load_vectors` → `read_all`，结果留在 `OnceLock<Vec<f32>>` 里，直到 `Db` 关闭。Node 绑定没有 `compact`，多段不会在进程内合并，每段一份 `OnceLock` 都留到关闭；tombstone 还没合并时，常驻大于「活文档 × dim × 4」。本设计的搜索不读 `fields`，也不为片段调用 `text()`，因此不把 `stored.bin` 算进常驻。页缓存另计，默认 32MB，按页从磁盘拿倒排，不是整库快照。

数量级，单段、dim 1536、f32：

| 笔记数 | `vectors.bin` 进进程后的常驻 | 约 |
|---|---|---|
| 200（上百篇这一档） | 200 × 1536 × 4 | 1.2 MB |
| 200，dim 2560（设置注释里的 Qwen 宽度） | 200 × 2560 × 4 | 2.0 MB |
| 2 000 | 2000 × 1536 × 4 | 12.3 MB |
| 10 000 | 10000 × 1536 × 4 | 61.4 MB |

再加上默认 32MB 页缓存。不把 `compact` 写成能减少重复段的手段：这个方法不在 Node 绑定上，本设计也不加。

相对今天：WASM 把整份 VANE_SNAP（倒排 + 原文 + 向量 + manifest）解进线性内存，并且 `VaneSearchBackend.texts` 在 JS 堆再留每篇 `indexText`。Node 去掉的是这一份「快照 + JS 全文副本」的页面常驻。去掉不了的是主进程里、第一次向量检索之后的那段 `Vec<f32>`，以及页面里本来就有的 `vault.notes`（`rankSearch` 的片段从这里来）。

### 打开与外部查询的时序

```mermaid
sequenceDiagram
  participant Page as 渲染进程
  participant Main as 主进程
  participant Disk as .stride/vane/sig
  Page->>Page: currentEmbedding + embeddingSignature
  Page->>Page: SearchDiskCache.open（SEMB）
  Page->>Main: search:open path, dim, signature, baselineCorpus
  Main->>Disk: VaneDb.open + flock
  Disk-->>Main: 已有 stride.json?
  Main-->>Page: handle, restored
  Page->>Page: load notes, startRebuild
  alt restored
    Page->>Main: 只 upsert/remove planSync 的差集
  else 冷库或签名已变
    Page->>Main: 分批 upsert；向量能从 SEMB 拿的不再 embed
  end
  Page->>Main: search:markWarm corpusHash
  Main->>Disk: 写 stride.json
```

## API / Interface Changes

### `SearchBackend`（不变）

```ts
interface SearchDocument { id: string; text: string; vector?: number[] }
interface SearchQuery { text: string; topK: number; mode: 'text' | 'hybrid'; vector?: number[] }
interface SearchHit { id: string; score: number; snippet?: string }  // native 上 snippet 为 undefined
interface SearchBackend {
  upsert(docs: SearchDocument[]): Promise<void>
  remove(ids: string[]): Promise<void>
  search(query: SearchQuery): Promise<SearchHit[]>
  close(): Promise<void>
}
```

### `FlushRequest.snapshot` 三态（`packages/core/src/search-cache.ts`）

```ts
export interface FlushRequest {
  live: readonly BaselineNote[]
  commit: boolean
  /** bytes：写新快照。null：清空。undefined：保留 manifest 里已有的快照指针。 */
  snapshot?: Uint8Array | null
}
```

只有 Electron 的 `flushOwnedDisk` 在 `capture == null` 时传 `undefined`。浏览器调用点保持现在的 `null` 或 bytes。

```ts
interface FlushOutcome {
  /** true 仅当这次 flush 写入了 manifest.notes。writeRemainder 成功但 commit 为 false 时是 false。 */
  committed: boolean
}
```

`markWarm` 只在 `committed === true` 时调用，哈希是 `corpusHash(disk.baselineNotes())`（`packages/core/src/search-cache.ts` 的 `corpusHash`）。

### 打开参数

平台上的 `SearchOpenOptions` 今天只有 `{ vaultKey, dim }`，浏览器保持这样。`@stride/search-electron` 的 opener 多三个字段，写进 API，而不是藏在调用点：

```ts
interface NativeSearchOpenOptions extends SearchOpenOptions {
  signature: string
  vaultPath: string
  /** SEMB baseline 的 corpusHash()；没有 baseline 时为 null。 */
  corpusHash: string | null
}
```

`dim` 与 `normalizeEmbeddingDim` 相同：`0` 或任意正整数。不在这里夹到 4096。

### `searchHostIssue`

```ts
type SearchHostIssue = 'none' | 'native' | 'busy' | 'undedicated'
```

挂在 vault 会话上。每次打开按这一次的 `kind` 重写：`wasm` 或 `native` 为 `none`，否则为 `native` / `busy` / `undedicated`。允许从非 `none` 写回 `none`。仅就这一次打开而言，非 `none` 时跳过 `openBackendBody` 的 `searchDegraded = intended && !active`，并让 `publishGap`、`prepareIndexed` 的 `!current` 分支、`syncVault` 都把 `searchDegraded` 留在 false（`syncVault` 在 `intended === false` 时仍可写 false）。文案见第 8 节。`@stride/desktop` 的 `package.json` 要依赖 `@stride/search-electron`；`pnpm-workspace` 的 `packages/*` 只会建出这个包，不会替桌面应用声明依赖。

### 会话

```ts
interface SearchSession {
  backend: SearchBackend
  capture: (() => Promise<Uint8Array>) | null  // native 恒为 null
  restored: boolean
  kind: 'memory' | 'wasm' | 'native'
}
```

`prepareIndexed`：`kind === 'native' && restored` 时把 `planSync` 的 `snapshotValid` 当作 true，不读 VANE_SNAP。

### `queryRanked` 与外部桥

面板和 `search_vault` 仍调用 `queryRanked(text)`，不传 `topK`：引擎 30，`rankSearch` 的 `limit` 默认 30，会写 `searchMode` 并 `publishGap`。

外部桥用另一个函数，不放进工具 schema：

```ts
interface RankedQuery {
  mode: 'text' | 'hybrid'
  degraded: boolean
  hits: RankedHit[]  // score 含标题加权；切片发生在标题加权之后
}

function queryRankedExternal(text: string, limit: number): Promise<RankedQuery>
```

`limit` 省略时按 30，夹到 1..30，只传给 `rankSearch`。引擎的 `search:query` 始终 `topK: 30`。这个函数不写 `vault.searchMode`、`vault.searchDegraded`、`vault.error`，也不调用 `publishGap`。

### spawn 环境

`environmentFor(pathOverride, command)` 的签名不变。新的 `withSearchEndpoint(env, cwd)` 在 `checkCwd` 之后、`spawn` 之前调用，用 `normalizePath` 比较 cwd 和已打开的 vault 路径。

### 外部 HTTP

见第 6 节。没有其它路径，没有 WebSocket，没有 MCP `tools/list`。

### argv

`acceptedAgentArgv` 的结构不变。变的是 `VAULT_CLI_RULES` 常量的内容，因此 Claude 后缀的全等比较会接受新句子、拒绝旧句子。这是常量更新，不是白名单放宽。

## Data Model Changes

- 新目录 `.stride/vane/<signature>/`，内容是 Vane 段文件加 `stride.json`。gitignore 已覆盖。
- 新文件 `.stride/search/agent.json`，一个 vault 一份。某个签名关掉时不删；该 `normalizePath` 上不再有 `NativeIndex`、且没有窗口还开着这个 vault 时删，`before-quit` 也删。gitignore 已覆盖。
- `.stride/search/v1/manifest.json` 的 `snapshot` 字段在 Electron 提交时保持原值，不再被写成 null。
- 不迁移 VANE_SNAP → 段目录。不改 SEMB 的 `SEMB` magic、记录布局、`VECTOR_SHARD_RECORDS = 256`。
- 笔记文件、`.stride/vault.json`、设置文件、密钥存储都不改。
- 不写 `~/.vane`，不写 userData 里的索引副本。非 dedicated vault 不落 native 目录。

没有在线迁移脚本。升级后的第一次打开就是重建；向量复用 SEMB。

## Alternatives Considered

### 1. Electron 也继续 WASM，只把快照换到 OPFS

OPFS 正是 `vaneWebSearchOpener` 注释里放弃的路径：失败时 `IDBOpenDBRequest` 会让打开 vault 失败，残留 `SyncAccessHandle` 会让下一次也失败。而且快照仍在 webview 进程里。不满足「不要整库常驻页面」这一条。否决。

### 2. 上 Vane 侧车（`crates/vane` 的 daemon / MCP / `~/.vane`）

侧车自带 watch、切块和自己的 embedding，索引不在 Stride 的 `indexText` + 用户 HTTP embedding 上。外部 agent 会拿到另一份库。还要管守护进程生命周期、Windows 上 vane CLI 的历史缺口（`docs/TASKS.md` AD-1 写过这条）。用户已经否决。本设计的 HTTP 口是 Stride 进程内的只读查询，不是侧车。

### 3. 把 VANE_SNAP 在主进程解包成 StdFs 目录，避免重建

Node `OpenOptions` 没有 snapshot，WASM 也拒绝在非 memory VFS 上解包。要在主进程重写一套解包器，等于把 `import_snapshot_bytes` 移植出 `vane-wasm`，并和段格式绑死。SEMB 已经能避免重新 embed，文本重建对上百篇是一次打开成本，不是每次按键成本。否决移植解包器。

### 4. 外部接口做成 stdin 工具或放宽 argv 去调用 `stride search`

没有产品内的 `stride` CLI 连着正在运行的 app。放宽 `acceptedAgentArgv` 会让渲染进程有机会塞进别的旗标，这是现有白名单要防的事。环境变量加一个 gitignore 文件不碰 argv 比较。否决改白名单。

### 5. 主进程自己读 `*.stride.json` 并自己 embed，HTTP 不绕回页面

主进程就要复制 `indexText` / `plainText`、密钥读取和 `searchDegraded`。AD-1 把这些留在渲染进程是对的。绕回页面多一次 IPC（15s 预算、embed 本身 10s），换来一份编排。采用绕回页面。

## Security & Privacy Considerations

威胁模型：本机上的其它用户、恶意网页、以及已经能读 vault 的进程。不防「能读 vault 目录的同一用户」——他们本来就能读笔记。防的是把笔记检索暴露到局域网，以及网页靠猜端口把索引读走。

- 绑定 `127.0.0.1`，核对 `remoteAddress`，拒绝 `Origin`，无 CORS，Bearer 常量时间比较。Token 不进 argv、不进规则、不进日志。
- `agent.json` 在 gitignore 下，模式 0600。规则里只有相对路径。
- IPC 通道在 `ELECTRON_REQUEST_CHANNELS` 白名单里，sender 必须通过 `assertTrustedSender`。handle 是随机 id，不是路径。
- 主进程从 vault 根拼接 `.stride/vane/<signature>`，signature 是 64 hex，挡目录穿越。
- API key 留在渲染进程的 `EmbeddingClient` 请求头里。SEMB 里是向量不是 key。`stride.json` 没有 endpoint。
- 外部响应的 snippet 是笔记纯文本片段，和面板一样。不返回 `properties`、不返回全文。
- 日志不含查询和路径全称。
- inspect daemon 的 `*` CORS 与本口无关，端口也不复用 14388。
- 外部口没有写方法。拿到 token 的本机进程也只能检索当前打开的 vault，不能借这个口改笔记。

残余风险：同一用户的恶意本地进程可以读 `agent.json` 再查询。这与它直接读 `*.stride.json` 等价，严重性低。缓解是进程退出删文件、重启换 token，而不是假装本机文件保密。

## Observability

- 主进程单行日志：`[stride-search] event=open|close|busy|native-load|corrupt|http status=... docs=N ms=N sig=前8位`。没有 `compact`。
- 不新增指标管道、不新增告警。没有现成的客户端 telemetry。
- `search.degraded` 的文案和 `data-testid="search-degraded"` 不变。新增 `search-host-native`、`search-host-busy`、`search-host-undedicated`（第 8 节）。`embeddingError` 和索引进度字段保持。
- 外部 408 / 503 不写入笔记，只回给 CLI。渲染进程不把这些码塞进 `vault.error`，也不借它们写 `searchDegraded`。`vault.error` 仍只留给 `runSearch` 自己的抛错。

## Rollout Plan

1. PR1–PR2 合入后桌面仍走 WASM。原生模块只在主进程单测和手动 smoke 里打开临时目录。
2. PR3 把 Electron 默认切到 Node。`STRIDE_SEARCH_NATIVE=0` 立即回到 WASM，磁盘上的 `.stride/vane/` 留着，下次打开仍可暖启动。不在回滚时删除用户索引。
3. PR4 打开 HTTP。回滚 PR4 不影响本地搜索。关掉检索口的方式是不调用 `listen`（若需要单独开关，用 `STRIDE_SEARCH_HTTP=0`，默认开）。关口时不写 `agent.json`，规则让 CLI 在连不上时停，而不是去扫盘。
4. 发布矩阵就是版本差里的六档：`@vane-rs/node-linux-x64-gnu`、`@vane-rs/node-linux-arm64-gnu`、`@vane-rs/node-darwin-arm64`、`@vane-rs/node-darwin-x64`、`@vane-rs/node-win32-x64-msvc`、`@vane-rs/node-win32-arm64-msvc`。这六台上 Electron 的稳态是 Node。打包前在该平台跑 PR1 的 open / upsert / search / 第二把 open 必须 `busy`。
5. 六档之外缺二进制时走第 8 节的通用 native-load（内存后端，`search.hostNative`）。不为任何一档单开页内 WASM。

回滚失败的定义：`STRIDE_SEARCH_NATIVE=0` 之后搜索面板的 jieba 行为应与升级前一致（又回到页面内快照）。这是已知的内存回退，不是数据回退。SEMB 没被 native 路径写坏，因为向量格式没变。

## Risks

| 风险 | 严重性 | 缓解 |
|---|---|---|
| 预编译 `.node` 没打进 asarUnpack，正式包 `require` 失败 | 高 | PR1 的打包检查：解包后的 app 里能 `require('@vane-rs/node')` 并 `open` 临时目录。失败走内存后端 + `search.hostNative`，vault 仍能开。不退回页内 WASM |
| `@vane-rs/node` 与 WASM 0.4.5 不是同一次 core，段或分词不一致 | 高 | PR1 先用 wasm SHA-256 对上 tarball，再把 SHA 写进 `VANE_SOURCE.txt` 并编译六档 Node。对不上就停。`dictVersion()` 记构建返回值，不和 `2026.8.0` 做字符串相等。不从 registry 拉 0.4.3 来顶替 0.4.5 的 WASM |
| Electron 的 SEMB commit 把浏览器快照指针清掉 | 中 | `snapshot === undefined` 才表示保留；单测覆盖三态。`markWarm` 只在 `committed === true` 时写 |
| 冷启动整库重写文本索引，第一次打开变慢 | 中 | 只发生在没有 `stride.json` 或 corpus 对不上时。向量仍走 SEMB。上百篇、批 50，是一次打开不是每次查询 |
| 首次混合检索后 `Vec<f32>` 常驻主进程，多段直到 close | 中 | 已量化。不在页面里。不调用 `compact`。不声称内存与 corpus 无关 |
| `E_BUSY` 时若误退回 WASM，两个进程抢 SEMB，或快照回到页面 | 中 | Busy 专用内存后端，`disk = null`，`searchHostIssue = 'busy'`，不写 `searchDegraded` |
| 规则句子里的相对路径出现在 Claude argv | 低 | 无 token。测试只放行子串 `.stride/search/agent.json`（其中两个 `/`）；去掉之后不得再有 `/` |
| 外部查询绕回页面，重建中的长 flush 得到 408 | 低 | 查询不排在重建队列后面。408 与 429 重试同一次 POST。503 / 401 / 连接拒绝才重读 `agent.json` |
| Windows `chmod 0600` 无效果 | 低 | 同一用户可读笔记。绑定回环和 Bearer 仍在 |

## Open Questions

没有未决问题。已拍板的四点不再开放。`STRIDE_SEARCH_NATIVE=0` 仍是回滚开关，不是默认。

**已关闭（2026-11-24，同日按 0.4.3 更正）：** 早先按 `@vane-rs/node@0.4.1` 只看到四档，把 Linux ARM 和 Windows ARM 写成矩阵外。当前主包 `@vane-rs/node@0.4.3` 的 `optionalDependencies` 指向六个同版本平台包，其中 `@vane-rs/node-linux-arm64-gnu`（`vane.linux-arm64-gnu.node`，约 5.9 MB）和 `@vane-rs/node-win32-arm64-msvc`（`vane.win32-arm64-msvc.node`，约 4.9 MB）已经在列。`napi.targets` 与 `release.yml` 的 build job 一并包含 `aarch64-unknown-linux-gnu`（ubuntu-24.04-arm）和 `aarch64-pc-windows-msvc`（windows-11-arm）。macOS arm64 的 runner 是 macos-15，不是已退役的 macos-14。这六档都走 Node 磁盘索引。支持矩阵以版本差那张表为准。

## References

- `docs/TASKS.md` AD-1、T0.5：搜索走 vane WASM，Node 只在 Electron 主进程。实现 PR3 要改 AD-1 里「搜索统一走 WASM」那一句，改成「浏览器 WASM，Electron 主进程 `@vane-rs/node`」。
- `packages/platform/src/search.ts`：`SearchBackend`、`MemorySearchBackend`。
- `packages/search-web/src/search.ts`：`vaneWebSearchOpener`、schema、`delete`+`add`+`flush`、snippet。
- `packages/core/src/search.ts`：`searchIndex`、`noteRebuilder`、`QUERY_EMBED_TIMEOUT_MS`。
- `packages/core/src/search-cache.ts`：`SEARCH_CACHE_DIR`、`embeddingSignature`、`corpusHash`、`planSync`、`isVaneSnapshot`、flush 锁。
- `packages/core/src/search-rank.ts`：`rankSearch` 标题分 `1_000_000`；`indexText` 非空时片段来自 `snippetAt`，否则才用 `hit.snippet`。
- `packages/core/src/settings.ts`：`normalizeEmbeddingDim` 接受 `0` 和任意正整数。
- `packages/core/src/vault.ts`：`VAULT_GITIGNORE_ENTRIES` 已含 `.stride/vane/`、`.stride/vane-dim`、`.stride/search/`。
- `apps/desktop/src/services/vault/vault-search-session.ts`（`embedGroups` 的 `EMBED_BATCH` / `EMBED_ATTEMPTS`）、`vault-open.ts`。
- `apps/desktop/src/services/settings/settings.service.ts`：`sameIndexSignature`、`syncVault`。
- `packages/platform/src/agent-process.ts`：`VAULT_CLI_RULES`、`acceptedAgentArgv`。
- `apps/desktop/electron/agent-process.ts`：`environmentFor(pathOverride, command)`、`checkCwd`，cwd 在 spawn 选项上。
- `apps/desktop/electron/recent.ts`：`normalizePath`。
- `apps/desktop/electron/windows-plan.ts`：`open` focus；`fresh` / `restore` 始终 create。
- `docs/agent-session-design.md`：规则位置和长度已过时，PR4 更新。
- `apps/desktop/electron/main.ts`：`before-quit`。
- Vane `docs/SPEC.md` §4.2 `OpenOptions`（snapshot 仅 WASM memory）、§6.2 段布局与懒加载。
- Vane `crates/vane-node`：`VaneDb.open`、`StdFsVfs`、`@vane-rs/node@0.4.3` 的六个 optional 平台包。
- Vane `crates/vane-wasm/src/worker.rs`：非 memory VFS 拒绝 snapshot。
- Vane `crates/vane-core/src/segment/mod.rs`：`load_vectors` / `read_all`。
- Vane `crates/vane-core/src/vfs/std_fs.rs` 与 `tests/db_lock.rs`：`.vane.lock`、第二把 open 为 `E_BUSY`。
- Vane `crates/vane`：明确不采用的侧车（watch、chunk、`~/.vane`、MCP）。

## PR Plan

### PR1 — 把与 WASM 0.4.5 字节对齐的 `@vane-rs/node` 钉进桌面主进程

- 影响：`apps/desktop/package.json`、`apps/desktop/vendor/` 下的 node 与六个平台包（`@vane-rs/node-linux-x64-gnu`、`@vane-rs/node-linux-arm64-gnu`、`@vane-rs/node-darwin-arm64`、`@vane-rs/node-darwin-x64`、`@vane-rs/node-win32-x64-msvc`、`@vane-rs/node-win32-arm64-msvc`）、`apps/desktop/vendor/VANE_SOURCE.txt`、`apps/desktop/scripts/build-electron.mjs`（esbuild external）、`apps/desktop/electron-builder.yml`（`asarUnpack`）、`apps/desktop/electron/search-native.ts`（只负责 `require` 与临时目录 smoke，尚不注册 IPC）、对应单测。
- 依赖：无。
- 变更：先选一个候选 SHA，干净编译它的 `bindings/web`。包版本必须是 `0.4.5`，且每个 `*.wasm`（`vane_wasm_simd.wasm`、`vane_wasm_scalar.wasm`，若 tarball 里有 `vane_wasm_bg.wasm` 也算）的 SHA-256 与 `packages/search-web/vendor/vane-rs-web-0.4.5.tgz` 一致。对上之后才把完整 SHA 写入 `VANE_SOURCE.txt` 并编译 Node，以 `file:` 钉进 `@stride/desktop`。对不上就停，不另找一个提交凑二进制，也不从 registry 安装 0.4.3 来顶替 0.4.5 的 WASM。编译产物是上面六个平台包。在对上的那次提交上再核对：没有 `compact`，hit 的 `fields` 为空。smoke 断言 `id` 和 `score`，并断言 `fields` 为空；不要求 `fields.text`。把该次 Node 构建的 `dictVersion()` 返回值记入 pin 文件，不和 npm `2026.8.0` 做字符串相等。渲染进程与 `SearchBackend` 行为不变，桌面用户仍走 WASM。

### PR2 — `SearchBackend` 的 Electron IPC，桌面仍不默认切换

- 影响：`packages/electron-api/src/index.ts` 与通道测试、`packages/electron-api/src/search.ts`、`apps/desktop/electron/search.ts`、`apps/desktop/electron/main.ts`（注册 handler）、`packages/search-electron/**`、`apps/desktop/package.json`（依赖 `@stride/search-electron`）。`pnpm-workspace` 已覆盖 `packages/*`，不必改 workspace 清单。不改 `packages/platform` 的 snippet 助手，也不改 `search-web` 的 `texts` Map。
- 依赖：PR1。
- 变更：主进程按 `normalizePath(vaultPath) + signature` 持有一把 `VaneDb`，引用计数。提供 open / upsert / remove / query / close / markWarm。路径用 `recent.ts` 的 `normalizePath`，不拒绝合法的 `..`。`dim` 接受 `0` 和任意正整数。超过 64 篇的一批只让这一次 IPC 失败。不设正文长度上限，不设 id 长度上限。`search` 不排进写队列。错误 code 不含绝对路径。`@stride/search-electron` 实现 `SearchBackend`，opener 多传 `signature`、`vaultPath`、`corpusHash`，单测用假的 bridge。此 PR 不改 `openSearchSession` 的默认分支，桌面运行时仍是 WASM。

### PR3 — Electron 打开 vault 时改走主进程索引，浏览器保持 WASM

- 影响：`apps/desktop/src/services/vault/vault-search-session.ts`、`vault-open.ts`、`apps/desktop/src/services/settings/settings.service.ts` 的 `syncVault`、`packages/core/src/search-cache.ts` 的 snapshot 三态、`{ committed }` 和 `search-cache.test.ts`、`apps/desktop/electron/search.ts` 的目录布局、`stride.json` 与签名目录回收、`apps/desktop/src/i18n/en.ts` 与 `zh.ts` 的三条宿主文案、`docs/TASKS.md` 的 AD-1 搜索那一句。
- 依赖：PR2。
- 变更：六个有 prebuild 的平台上，`isDesktopRuntime()` 且未设置 `STRIDE_SEARCH_NATIVE=0` 时走 `@stride/search-electron`，目录 `.stride/vane/<signature>/`。`restored` 看 `stride.json` 与 SEMB baseline 的 `corpusHash()`，native 暖路径不调用 `snapshotUsable`。Electron 的 SEMB commit 在 `capture == null` 时传 `snapshot: undefined`。`markWarm` 只在 flush 返回 `committed: true` 时调用，哈希取 `corpusHash(disk.baselineNotes())`。签名目录回收按第 3 节的同一份保留集：`refs.size > 0` 的目录不删；无引用且 `stride.json` mtime 最新的那一批（并列全留）在仍有未暖的活签名时保留，在该 vault 已经没有任何活签名时也保留（正常退出留下下一次要暖启动的那一份，可以是刚关掉的，也可以是更旧的 A）。删除只针对不在保留集里、且本进程打开过的目录要等 `VaneDb.close()` 返回之后。不调用 `compact`。新的 `search:open` 先于 `retireSearch` 的 close；同一键只加引用。非 dedicated 用 `openVaultRoot` 的 `root.dedicated`（即 `isDedicatedVault`），不另写谓词。每次打开都重写 `searchHostIssue`：`wasm` / `native` 为 `none`，失败为 `native` / `busy` / `undedicated`。`STRIDE_SEARCH_NATIVE=0` 仍走页内 WASM，并把 `searchHostIssue` 设为 `none`。原生模块失败、`E_BUSY`、非 dedicated 走 `memorySearchOpener`，不加载 `@vane-rs/web`。`E_BUSY` 另把 `slot.disk` 置空。`publishGap`、`openBackendBody`、`prepareIndexed` 的 `!current` 分支、`syncVault` 在 `searchHostIssue !== 'none'` 时不把 `searchDegraded` 设为 true。浏览器打开失败仍失败。不为六档里的任何一档、也不为矩阵外（例如 musl）单开页内 WASM 分支。Linux ARM 与 Windows ARM 在六档里，和另外四档一样走 Node。缺 `.node`（六档里没打进包，或矩阵外的架构）与其它 native-load 一样走 `memorySearchOpener`。浏览器单测仍走 `vaneWebSearchOpener` 或 memory opener。

### PR4 — 本机只读检索口，供外部 Agent 查询当前 vault

- 影响：`apps/desktop/electron/search-http.ts`、`apps/desktop/electron/main.ts` 的 `before-quit`、`apps/desktop/electron/agent-process.ts`（`environmentFor` 签名不动，spawn 处加 `withSearchEndpoint`）、`packages/platform/src/agent-process.ts` 的 `VAULT_CLI_RULES`、`packages/platform/src/agent-process.test.ts` 与 `apps/desktop/electron/agent-process.test.ts` 的规则全等断言、`apps/desktop/src/services/vault/vault-search-session.ts` 的 `queryRankedExternal`、`VaultService` 对 `search:external` 的订阅、`packages/electron-api` 的事件通道、`docs/agent-session-design.md`。
- 依赖：PR3。检索口要打到已经换过的那份索引上；只依赖 PR2 会让外部查询打到尚未切换的 WASM，和「当前打开的这份磁盘索引」不符。
- 变更：`127.0.0.1` 随机端口，`POST /v1/search`，per-vault Bearer。token 表、`agent.json` 和 `withSearchEndpoint` 都用 `normalizePath(vaultPath)` 当键；同键再次打开复用原来的 32 字节。`agent.json` 0600。某一个签名的最后一次 `search:close` 不删这份文件；该路径上不再有 `NativeIndex`、且没有窗口还开着这个 vault 时才删，`before-quit` 也删。spawn 时经 `withSearchEndpoint` 注入 `STRIDE_SEARCH_URL` / `STRIDE_SEARCH_TOKEN`。不修改 `acceptedAgentArgv` 的旗标结构。规则追加第 6 节那一句（合计 624 字符）；测试放行子串 `.stride/search/agent.json`，去掉之后仍用原来的正则。HTTP 只发给 owner `webContents`，`id` 用 `randomBytes`，408 之后的迟到结果丢掉。页面走 `queryRankedExternal`：引擎 topK 30，HTTP `topK` 只作 `rankSearch` 的 `limit`，不写 `searchMode` / `searchDegraded` / `vault.error`。响应含 `id`、`title`、`snippet`、`score`、`mode`、`degraded`。拒绝 `Origin`、错误 Host、非回环 `remoteAddress`。退出时关端口并删除全部 `agent.json`。`STRIDE_SEARCH_HTTP=0` 不监听。内置 `search_vault` 的返回字段不变。同步 `docs/agent-session-design.md`：规则在 `packages/platform`，有这一处相对路径，长度 624。
