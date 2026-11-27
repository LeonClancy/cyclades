# 技術棧：TypeScript 加 Bun

狀態：accepted，2026-11-25。

## 背景

Cyclades 有三個元件：delos（控制平面）、motu（node daemon）、herald（Telegram 入口）。motu 要直接呼叫各家原生介面：

- Claude Agent SDK 有 TypeScript 與 Python 版本。hooks（例如 `PreToolUse`、`defer`）是行程內的 callback，只能在同一個語言裡寫。
- Codex app-server 是 JSON-RPC 協定，可以用 `codex app-server generate-ts` 產生跟版本對應的 TypeScript 型別。
- ACP 的官方 SDK 有 TypeScript 與 Rust；官方 adapter `claude-agent-acp`、`codex-acp` 都是 TypeScript，可以當映射參考。
- 同一個資料夾下朋友的專案也用 TypeScript 加 Bun 並以 mise 管理版本，可以當成這套工具鏈實際可行的參考（只參考，見 `friend-projects-as-references.md`）。

## 決定

1. 三個元件都用 **TypeScript**，放在同一個 repo。
2. Runtime 與套件管理用 **Bun**，版本用 **mise** 固定（`mise.toml`）。2026-11-27 調整：使用者決定先用 Homebrew 全域安裝 Bun（1.4.5），暫不使用 mise；之後要固定版本時再加 `mise.toml`。
3. 測試用 `bun test`。
4. 任何元件發現 Bun 不相容（例如某家 SDK 依賴 Node 專屬 API），該元件可以改在 Node 上跑，但要另寫一份 decision 記錄原因；其他元件不跟著換。
5. 2026-11-27 補充：repo 改成 Bun workspaces 的 monorepo，delos、motu、contract 各自是套件，入口是 app；所有套件只支援 Bun，不支援 Node。見 [packages.md](packages.md)。型別檢查用 Bun 內建的 `bun check`；排版與 lint 用 Biome（2026-11-27 使用者決定，比較見 [typescript-bun-dev-rules.md](../research/typescript-bun-dev-rules.md) 第 1.4 節）。

## 理由

- **Claude hooks 決定了語言**：Cyclades 的全量稽核（`PreToolUse`）與可延後的核准（`defer`）都是行程內 callback，motu 至少要有一部分用 TS 或 Python 寫。TS 能同時用 Claude SDK、Codex 產生的型別與 ACP SDK，Python 拿不到後兩者的官方型別。
- **一個語言跑三個元件**：delos、motu、herald 之間傳的是同一組 ACP v2 形狀的訊息，共用一份型別定義，協定改動時編譯器就會抓到不一致。
- **工具鏈已有實例可參考**：Bun 加 mise 的組合在同類的 TS agent 專案上已經跑得起來，選它不需要摸索。
- **Bun 適合 daemon**：單一 binary、啟動快、內建 SQLite（`bun:sqlite`），初期的事件表不需要額外依賴；之後也可以用 `bun build --compile` 把 motu 打包成單一執行檔，方便裝到各台機器。

## 效能不是選語言的依據

一件工作的時間幾乎都花在 agent loop 上：模型推論、工具執行、等人回答，動輒以分鐘、小時計。Cyclades 本身只做轉送、記錄事件與派工，一般語言的效能差異在這個尺度下看不出來。所以選語言看的是能不能直接用到各家官方介面，以及開發速度，不看執行效能。

## 被否決的選項

- **Rust**：原本的第一選擇。適合常駐 daemon，也能編成單一執行檔；Codex 本身與 ACP 都有 Rust 實作。否決的原因有兩個：Claude Agent SDK 沒有 Rust 版，hooks 只能在 TS 或 Python 行程內寫，motu 會變成 Rust 加 TS sidecar；而 Rust 帶來的效能優勢落在不是瓶頸的地方（見上一節）。Bun 的 `bun build --compile` 一樣能產出單一執行檔，Rust 在部署上的優勢也不明顯。
- **Go**：適合 daemon 與網路服務，但 Claude 的 hooks 只能在 TS 或 Python 行程內寫，motu 會變成 Go 加 TS sidecar 兩個行程，增加一層 IPC。
- **Python**：Claude Agent SDK 有 Python 版，但 Codex app-server 與 ACP 沒有官方 Python 型別。
- **Node.js**：相容性最好，但要另外挑 SQLite driver 與打包工具。保留為單一元件不相容時的退路（決定第 4 點）。

## 之後開發時可以留意

- **motu 有機會改用 Rust**：否決 Rust 的主要原因是 motu 要在行程內接 Claude Agent SDK 的 hooks。如果執行層契約定下來後，motu 只透過 Orca CLI、ACP stdio 這類行程外的介面跟 agent 溝通，完全不需要在行程內接任何 SDK，這個障礙就不存在了。到時候可以只把 motu 改用 Rust，delos 與 herald 不動。前提是共用的訊息型別要能跨語言，例如用 JSON Schema 產生兩邊的型別，而不是只寫在 TS 裡。`decisions/execution-adapters.md` 已決定第一個 adapter 在行程內接 Claude Agent SDK，所以至少 Claude 路徑會維持 TS；`decisions/execution-contract.md` 也已把 Claude 的延後核准（`pausableApproval`）與全量稽核列為要用到的能力，所以 Claude adapter 確定維持 TS。Rust 只剩一種可能：motu 核心與 Codex、Gemini adapter 用 Rust，Claude adapter 另開一個 TS 行程，兩者用契約定義的訊息溝通；這要等實作後看維護成本再評估。
