---
name: cyclades-architecture
description: Cyclades 的架構規則：Clean Architecture、Ports and Adapters、Functional core / imperative shell 的務實版本，以及套件邊界與依賴方向。寫開發計畫、決定模組或套件怎麼切、設計公開 API 或連線協定時載入；review 計畫時也用這份當檢查表。實作細節（命名、錯誤處理、測試寫法）不在這裡，見 cyclades-implementation。
---

# Cyclades 架構規則

給寫開發計畫的 agent。計畫要把架構決定寫清楚，讓實作的 agent 不需要自己判斷東西該放哪一層。

## 先讀

- `docs/charter.md`：核心思想，任何設計都不能違反。
- `docs/decisions/packages.md`：套件切法、delos 是服務、依賴方向表。
- `docs/decisions/execution-contract.md`、`docs/decisions/isolation-baseline.md`。
- `docs/open-questions.md`：還沒決定的事不要在計畫裡自行拍板，列出來問使用者。

## 規則

1. **依賴只能往內指**：`apps/*` → `@cyclades/delos/client` → `@cyclades/contract`；`motu`、`delos` 服務 → `contract`。`contract` 不依賴任何東西。計畫裡新增的每個模組都要寫出它可以依賴誰。
2. **contract 是唯一的共用語言**：只放 zod schema、推導出的型別、branded ID、狀態轉換的純函式與錯誤碼。不放 I/O、不讀環境變數、不 import SDK。
3. **外部的東西都是 adapter**：各家 agent SDK、Telegram、SQLite、WebSocket、git、檔案系統。SDK 的型別、ID 與錯誤在 adapter 內轉成契約型別，不外漏（核心思想第 7 條）。
4. **Functional core, imperative shell**：狀態轉換、權限判斷、路由、重試策略這類決策寫成純函式（輸入資料，輸出新狀態或「要執行的動作」）；I/O、時間、亂數、SDK 呼叫集中在外殼。計畫要指出每個功能的決策邏輯放在哪個純函式模組。
5. **port 只在真的有第二種實作時才定義**：例如測試用的假 SDK、未來的另一家 agent。只有一種實作、也沒有測試替換需求時，直接呼叫，不要預先抽介面。port 放在使用它的模組旁邊，不另開一層目錄。
6. **每個套件只分兩三塊**：純邏輯、adapter、組裝入口。不要照搬 Entities／UseCases／InterfaceAdapters／Frameworks 這類四五層的目錄結構。
7. **入口只是 client**：CLI、Telegram 等入口只做輸入解析、呼叫 delos client、顯示結果。狀態機、身分判斷、資源清單都在 delos 服務。
8. **公開 API 要窄**：每個套件用 `exports` 列出明確的入口，不用 `./*`。計畫要列出新增或變更的公開 API，以及誰會用到。
9. **跨行程的訊息都有 schema 與版本意識**：連線協定的每則訊息定義在 contract，收到時先驗證。改動既有訊息時，計畫要寫明相容性：一起改的有哪些套件，舊資料怎麼處理。
10. **邊界要用工具檢查**：依賴方向用 `bun test` 的 import 掃描測試（`Bun.Transpiler` 的 `scanImports`）檢查，加上 `exports` 的封裝。計畫新增邊界時，同時寫出要加的檢查。
11. **資料與憑證的位置是架構決定**：計畫要寫明每份資料存在哪裡（delos、motu 設定檔、使用者本機），憑證不離開各台機器，delos 只存雜湊或 `credential_ref`（`AGENTS.md` 設計底線）。
12. **邊界驗證點要寫進計畫**：列出每個外部入口（連線訊息、CLI 參數、設定檔、環境變數、SDK 回傳、資料庫 JSON 欄位）由哪個 schema 驗證，內部程式才能信任型別。
13. **錯誤與取消是介面的一部分**：設計公開 API 時寫明哪些失敗是預期內的（用回傳值表達）、哪些是異常；會等待 I/O 的操作接受 `AbortSignal`；持有資源的物件怎麼釋放。
14. **測試策略分三層**：純邏輯用純輸入輸出測試；adapter 用假的 SDK、`:memory:` SQLite 或 fixture 測轉換與錯誤包裝；邊界用 import 掃描測試。計畫寫出每個模組屬於哪一層。
15. **工作切小**：一個計畫或一個 worker 的任務要小到單人看得完 diff，每一步都能單獨通過檢查。改到共用契約、新增依賴時，先標出影響範圍給使用者確認。
16. **每個里程碑都要能單獨驗收**：計畫寫出使用者可以親手執行的驗收情境，以及刻意不做的範圍。
17. **YAGNI 優先**：只為這個里程碑的驗收情境設計。「之後可能需要」的彈性不做，寫進計畫的「之後」或 `docs/open-questions.md`。
18. **偏離決策要先問**：計畫跟 `docs/decisions/` 衝突，或需要新增依賴、改核心思想時，先向使用者說明並取得同意，同意後更新對應的決策文件。

## 計畫的固定段落

目標與驗收情境、實作前必讀、範圍（每個模組寫出職責、可依賴的對象、公開 API）、邊界檢查、測試、不做、限制、交付。實作規則不必在計畫裡重寫，寫一句「實作照 `cyclades-implementation` skill」即可。
