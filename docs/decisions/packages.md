# 套件邊界：delos、motu 做成套件，入口是客戶端

狀態：accepted，2026-11-27。

## 背景

舊程式（tag `archive/v0`）把 delos、motu、herald 寫成同一個專案裡的子模組，跑在同一個行程。邊界只靠慣例維持，結果 herald 一個模組同時負責管道、對話、事件呈現與身分驗證，入口的設定檔也決定了派工能用的 repo 清單。2026-11-27 決定程式從零重寫，並先用套件把邊界固定下來。

這份決策依 2026-11-27 與使用者逐題確認的選擇。

## 決定

### 1. monorepo，用 Bun workspaces 拆成幾個套件

```
packages/
  contract/   @cyclades/contract  指令、事件、狀態、能力宣告的型別與合法狀態轉換
  delos/      @cyclades/delos     delos 服務，以及給入口用的 delos client
  motu/       @cyclades/motu      motu 常駐程式與各家 adapter
apps/
  cli/        CLI 入口
  telegram/   Telegram bot 入口（私聊、群聊與互動通知）
  web/        Web Admin 管理入口（M5 新增）
```

### 2. delos 是服務，不是 library

- delos 服務是常駐行程，整個系統只有一份。工作、事件紀錄、核准與需求決策、身分驗證都在這裡。
- 入口不 `import` delos 服務本身，只用 `@cyclades/delos` 提供的 client 連線操作。這樣 CLI 與 Telegram 看到的是同一個控制面（核心思想第 1 條）。
- motu 每台機器一份，主動外連 delos 服務（設計底線第 4 條）。

### 3. 依賴方向

| 套件或 app | 可以依賴 | 不可以依賴 |
|---|---|---|
| `contract` | 無（不依賴任何 SDK） | 其他所有套件 |
| `delos` | `contract` | `motu`、各家 SDK、任何 app |
| `motu` | `contract`、各家 SDK（只在自己的 adapter 內） | `delos` 的內部實作、任何 app |
| `apps/*` | `delos` 的 client、`contract` 的型別 | `delos` 服務內部、`motu` |

- delos 與 motu 之間只傳契約裡的指令和事件，即使開發階段跑在同一台機器上也一樣。
- 身分驗證由 delos 服務判斷，入口只負責出示憑證。入口不自己決定「這是不是本人」，也不決定派工能用哪些 repo。

### 4. 先不發布到 npm registry

套件只在 repo 內用 workspaces 互相引用。公開 API 穩定後再決定是否發布，發布前要先查 `@cyclades` scope 是否可用。

### 5. 只支援 Bun

所有套件與 app 都只在 Bun 上跑，可以直接用 `bun:sqlite` 等 Bun 內建功能。見 [tech-stack.md](tech-stack.md)。

## 理由

- **用套件的公開 API 強制邊界**：入口只拿得到 client，碰不到 delos 內部或 motu，舊架構「入口模組什麼都管」的情況在結構上就做不出來。
- **delos 做成服務**：如果入口各自 `import` delos，CLI 和 Telegram 會各有一份 delos，彼此看不到對方的工作。
- **motu 獨立成套件**：之後到其他機器只需要裝 motu，不必帶著 delos 和入口。

## 被否決的選項

- **一個套件 `cyclades`，用不同 export 區分 delos 與 motu**：比較簡單，但每台機器都會裝到整包，邊界也只靠 export 慣例維持。
- **一開始就發布到 npm**：API 還在變，發布後的相容性負擔不值得。
- **同時支援 Node**：要換 SQLite driver 與其他 Bun 專屬功能，目前沒有 Node 使用者。
- **入口放到別的 repo 或用 git submodule**：開發初期 client API 常常改，放在同一個 repo 才能一次改完並跑測試。邊界靠套件與依賴規則隔開，不需要靠 repo 隔開。等某個入口變得很重（例如對話 agent 回來），或決定發布到 npm、讓別人寫自己的入口時，再考慮拆出去。
- **現在就做共用的入口套件**：CLI 與 Telegram 共用的操作本來就是 delos client 的 API；剩下的顯示與輸入方式各管道不同。舊架構的 herald 就是先做了一個什麼都管的入口層才長歪。等第三個入口出現、重複的邏輯確定了再抽。

## 還沒決定

- 入口與 delos 服務、motu 與 delos 服務之間用什麼連線方式（例如 WebSocket、HTTP 加 SSE），以及各入口出示什麼憑證。第一個里程碑的計畫裡決定。
