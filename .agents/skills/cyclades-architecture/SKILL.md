---
name: cyclades-architecture
description: Cyclades 的架構規則：IO、控制、邏輯、儲存四層，Clean Architecture 與 Ports and Adapters 的務實版本，以及套件邊界與依賴方向。寫開發計畫、決定模組或套件怎麼切、設計公開 API 或連線協定時載入；review 計畫時也用這份當檢查表。實作細節（命名、錯誤處理、測試寫法）不在這裡，見 cyclades-implementation。
---

# Cyclades 架構規則

給寫開發計畫的 agent。計畫要把架構決定寫清楚，讓實作的 agent 不需要自己判斷東西該放哪一層。

## 先讀

- `docs/charter.md`：核心思想，任何設計都不能違反。
- `docs/decisions/packages.md`：套件切法、delos 是服務、依賴方向表。
- `docs/decisions/layers.md`：套件內的 IO、控制、邏輯、儲存四層與依賴方向。
- `docs/decisions/storage.md`：SQLite 加 Drizzle。
- `docs/decisions/execution-contract.md`、`docs/decisions/isolation-baseline.md`。
- `docs/open-questions.md`：還沒決定的事不要在計畫裡自行拍板，列出來問使用者。

## 規則

1. **依賴只能往內指**：`apps/*` → `@cyclades/delos/client` → `@cyclades/contract`；`motu`、`delos` 服務 → `contract`。`contract` 不依賴任何東西。計畫裡新增的每個模組都要寫出它可以依賴誰。
2. **contract 是唯一的共用語言**：只放 zod schema、推導出的型別、branded ID、狀態轉換的純函式與錯誤碼。不放 I/O、不讀環境變數、不 import SDK。
3. **外部的東西都是 adapter**：各家 agent SDK、Telegram、SQLite、WebSocket、git、檔案系統。SDK 的型別、ID 與錯誤在 adapter 內轉成契約型別，不外漏（核心思想第 7 條）。
4. **四層一定要分清楚**：每個套件的 `src/` 分成 `io/`、`control/`、`logic/`、`store/`，加上組裝入口 `main.ts`，職責與依賴方向照 `docs/decisions/layers.md`。計畫裡每個新檔案都要寫明屬於哪一層。判斷規則寫在邏輯層的純函式；流程寫在控制層；外部收發與 zod 驗證寫在 IO 層；資料存取寫在儲存層。
5. **控制層透過自己定義的介面對外送出**，由 IO 層實作、在 `main.ts` 注入；控制層直接呼叫儲存層的函式。其他介面只在真的有第二種實作時才定義（例如測試用的假 SDK、另一家 agent），不要預先抽 repository 或 service 介面。
6. **不要多加層**：四層之外不加 UseCase、DTO mapper、Service 這類額外的層或目錄。
7. **入口只是 client**：CLI、Telegram 等入口只做輸入解析、呼叫 delos client、顯示結果。狀態機、身分判斷、資源清單都在 delos 服務。
8. **公開 API 要窄**：每個套件用 `exports` 列出明確的入口，不用 `./*`。計畫要列出新增或變更的公開 API，以及誰會用到。
9. **跨行程的訊息都有 schema 與版本意識**：連線協定的每則訊息定義在 contract，收到時先驗證。改動既有訊息時，計畫要寫明相容性：一起改的有哪些套件，舊資料怎麼處理。
10. **邊界要用工具檢查**：套件之間與層之間的依賴方向，都用 `bun test` 的 import 掃描測試（`Bun.Transpiler` 的 `scanImports`）檢查，加上 `exports` 的封裝。計畫新增邊界時，同時寫出要加的檢查。
11. **資料與憑證的位置是架構決定**：計畫要寫明每份資料存在哪裡（delos、motu 設定檔、使用者本機），憑證不離開各台機器，delos 只存雜湊或 `credential_ref`（`AGENTS.md` 設計底線）。
12. **邊界驗證點要寫進計畫**：列出每個外部入口（連線訊息、CLI 參數、設定檔、環境變數、SDK 回傳、資料庫 JSON 欄位）由哪個 schema 驗證，內部程式才能信任型別。
13. **錯誤與取消是介面的一部分**：設計公開 API 時寫明哪些失敗是預期內的（用回傳值表達）、哪些是異常；會等待 I/O 的操作接受 `AbortSignal`；持有資源的物件怎麼釋放。
14. **測試依層規劃**：邏輯層用純輸入輸出測試；控制層用 `:memory:` SQLite 的儲存層加上假的對外介面；IO 層用假的 SDK、fixture 或真的本機 WebSocket 測轉換與驗證；儲存層對 `:memory:` SQLite 測每個查詢；依賴方向用 import 掃描測試。
15. **工作切小**：一個計畫或一個 worker 的任務要小到單人看得完 diff，每一步都能單獨通過檢查。改到共用契約、新增依賴時，先標出影響範圍給使用者確認。
16. **每個里程碑都要能單獨驗收**：計畫寫出使用者可以親手執行的驗收情境，以及刻意不做的範圍。
17. **YAGNI 優先**：只為這個里程碑的驗收情境設計。「之後可能需要」的彈性不做，寫進計畫的「之後」或 `docs/open-questions.md`。
18. **偏離決策要先問**：計畫跟 `docs/decisions/` 衝突，或需要新增依賴、改核心思想時，先向使用者說明並取得同意，同意後更新對應的決策文件。

## 計畫的固定段落

目標與驗收情境、實作前必讀、範圍（每個模組寫出職責、可依賴的對象、公開 API）、邊界檢查、測試、不做、限制、交付。實作規則不必在計畫裡重寫，寫一句「實作照 `cyclades-implementation` skill」即可。
