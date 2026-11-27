# 套件內的分層：IO、控制、邏輯、儲存

狀態：accepted，2026-11-27。

## 背景

[packages.md](packages.md) 定了套件之間的邊界，但套件內部怎麼切還沒有規定。使用者預期這個專案會長得很大（更多入口、更多 agent，之後還有記憶模組），要求 IO 層、控制層、邏輯層、儲存層一定要分清楚。這份決策依 2026-11-27 與使用者確認的方向。

## 決定

### 1. 四層與職責

每個有執行邏輯的套件與 app，`src/` 底下依層分目錄：

| 層 | 目錄 | 負責 | 不負責 |
|---|---|---|---|
| IO 層 | `src/io/` | 跟外部收發：WebSocket server 與 client、CLI 參數與終端機互動、Telegram、各家 agent SDK adapter、git 與子行程、讀設定檔。**用 zod 驗證所有進來的資料**，轉成 contract 型別後交給控制層 | 決定要做什麼 |
| 控制層 | `src/control/` | 一個操作的流程：拿已驗證的輸入、從儲存層讀狀態、交給邏輯層判斷、把結果寫回儲存層、透過 IO 層的介面送出去 | 判斷規則本身、SQL、協定細節 |
| 邏輯層 | `src/logic/` | 純函式的判斷：狀態轉換、權限判斷、路由、重試策略、隔離基準的計算。輸入資料，輸出新狀態或「要執行的動作」 | 任何 I/O、時間與亂數（需要時由控制層當參數傳入） |
| 儲存層 | `src/store/` | 資料怎麼存：Drizzle schema 與 migration、查詢、交易。把資料列轉成 contract 型別再交出去 | 業務判斷 |

另外有一個組裝入口 `src/main.ts`：建立各層的實例、把它們接起來、啟動行程。它是唯一可以 import 所有層的檔案，本身不寫邏輯。

### 2. 依賴方向

```mermaid
flowchart LR
    IO["IO 層"] --> Control["控制層"]
    Control --> Logic["邏輯層"]
    Control --> Store["儲存層"]
    Control -. 透過自己定義的介面 .-> IO
    Logic --> Contract["@cyclades/contract"]
    Store --> Contract
    Control --> Contract
    IO --> Contract
```

| 層 | 可以 import | 不可以 import |
|---|---|---|
| IO | 控制層、contract、外部 SDK | 邏輯層、儲存層 |
| 控制 | 邏輯層、儲存層、contract | IO 層、任何外部 SDK、Drizzle |
| 邏輯 | contract | 其他所有層、任何 I/O、Drizzle、外部 SDK |
| 儲存 | contract、Drizzle | IO、控制、邏輯層 |

- **控制層要對外送東西時**（推事件給 client、送指令給 motu），在控制層定義需要的介面，由 IO 層實作，在 `main.ts` 注入。控制層不 import IO 層。
- **控制層直接呼叫儲存層的函式**，不另外抽 repository 介面。測試時用 `:memory:` 的 SQLite，不需要替換儲存層。之後真的出現第二種儲存實作時，再在控制層定義介面。
- 套件不需要每一層都有。例如入口 app 通常只有 IO 與控制層；沒有要存的資料就不建 `store/`。方向規則不變。

### 3. 用測試檢查

依賴方向用 `bun test` 的 import 掃描測試檢查（[packages.md](packages.md) 的測試同時檢查套件之間與層之間）。違反方向的 import 直接讓測試失敗。

## 理由

- **使用者預期專案會變大**：之後會有更多入口、更多 agent。各層各自長大時，邊界清楚才不會又長歪；舊架構的 herald 就是 IO、控制、判斷、狀態全混在一起。
- **邏輯層是純函式**：最重要的規則（狀態轉換、權限、隔離基準）不用起 server、不用資料庫就能測。
- **儲存層獨立**：換資料庫或改儲存方式只改這一層，控制層的流程不用動。
- **控制層透過介面送出**：控制層不知道對面是 WebSocket 還是 Telegram，換管道不改流程。

## 被否決的選項

- **只分「純邏輯、adapter、組裝」三塊**：原本的提案。使用者要求儲存與控制也要獨立成層。
- **Clean Architecture 的五層目錄（Entities、UseCases、InterfaceAdapters、Frameworks、DTO mapper）**：層數多、樣板多，大部分層在這個專案沒有對應的實際內容。
- **控制層透過 repository 介面存取儲存層**：現在只有一種儲存實作，介面只會轉手一次。等真的有第二種實作再加。
