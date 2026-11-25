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
2. Runtime 與套件管理用 **Bun**，版本用 **mise** 固定（`mise.toml`）。
3. 測試用 `bun test`。
4. 任何元件發現 Bun 不相容（例如某家 SDK 依賴 Node 專屬 API），該元件可以改在 Node 上跑，但要另寫一份 decision 記錄原因；其他元件不跟著換。

## 理由

- **Claude hooks 決定了語言**：Cyclades 的全量稽核（`PreToolUse`）與可延後的核准（`defer`）都是行程內 callback，motu 至少要有一部分用 TS 或 Python 寫。TS 能同時用 Claude SDK、Codex 產生的型別與 ACP SDK，Python 拿不到後兩者的官方型別。
- **一個語言跑三個元件**：delos、motu、herald 之間傳的是同一組 ACP v2 形狀的訊息，共用一份型別定義，協定改動時編譯器就會抓到不一致。
- **工具鏈已有實例可參考**：Bun 加 mise 的組合在同類的 TS agent 專案上已經跑得起來，選它不需要摸索。
- **Bun 適合 daemon**：單一 binary、啟動快、內建 SQLite（`bun:sqlite`），Phase 0 的事件表不需要額外依賴；之後也可以用 `bun build --compile` 把 motu 打包成單一執行檔，方便裝到各台機器。

## 被否決的選項

- **Go**：適合 daemon 與網路服務，但 Claude 的 hooks 只能在 TS 或 Python 行程內寫，motu 會變成 Go 加 TS sidecar 兩個行程，增加一層 IPC。
- **Python**：Claude Agent SDK 有 Python 版，但 Codex app-server 與 ACP 沒有官方 Python 型別。
- **Node.js**：相容性最好，但要另外挑 SQLite driver 與打包工具。保留為單一元件不相容時的退路（決定第 4 點）。
