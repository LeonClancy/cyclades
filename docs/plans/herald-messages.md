# 開發計畫：選項按鈕與 Navarch 口吻的訊息

狀態：完成（2026-11-27），驗證結果見 `docs/reports/herald-messages.md`；真實 Telegram 實測待使用者執行

## 目標

真機測試時發現兩個問題：

1. 需求決策有選項時，只能用 Telegram 的「回覆」打字回答，不直覺。
2. 提問與核准訊息是程式寫死的固定格式（`src/herald/index.ts` 的 `deliverEvent`），讀起來僵硬，不像副艦長在回報。

這次要做到：有選項的提問可以直接按按鈕回答；提問與核准訊息由 Navarch 用自己的話先講背景與建議，下面原封不動附上原題與按鈕。

## 依據的決策（實作前必讀）

- `docs/decisions/entry.md`：第 4 節（回覆對應工作）、第 6 節（核准只能按按鈕，Navarch 碰不到；需求決策的答案一定由人給）。
- `docs/plans/herald-delos-mvp.md`、`docs/reports/herald-delos-mvp.md`：現有 herald、delos、Navarch 的行為。
- `AGENTS.md`：名稱與設計底線。

## 範圍

### 1. 選項按鈕

- `needsDecision` 帶有 `options` 時，每個選項一個 inline 按鈕；沒有選項的簡答題維持只用「回覆」。
- 有選項時，「回覆」打字仍然有效（可以回答選項以外的內容）。
- 按鈕由 delos 直接處理，不經過 Navarch，跟核准按鈕同一條路：
  - 只接受設定檔裡的使用者、私人聊天。
  - 同一題只能回答一次（按鈕或回覆，先到先算）；答完後按鈕移除，訊息標示已回答的內容。
  - 送給工作的答案是該選項的原文。
- `callback_data` 不超過 Telegram 的 64 bytes 上限；建議用 herald 內部的短代碼對照，不把題目或選項文字放進 `callback_data`。

### 2. Navarch 口吻的訊息

適用 `needsDecision`、`needsApproval`、`approvalExpired`、`completed`、`failed`。

**訊息版面**

```
（Navarch 的開場：用自己的話說明是哪件工作、現在卡在哪裡、它的建議與理由）

──────────
原題（由 delos 原樣產生，不經過 Navarch）
[repo workId 前 8 碼]
問題原文／動作原文（指令、路徑、網域、branch）
選項或作答提示
```

按鈕附在同一則訊息。

**產生開場的方式**

- 另開一個專門寫開場的 Claude 呼叫（以下稱 narrator），**不用 Navarch 的主對話 session**，也**不給任何工具**（沒有內建工具，也沒有 delos MCP 工具）。原因：事件內容來自 agent，屬於不可信內容；如果用有工具的主 session 處理，事件裡夾帶的文字可能誘導 Navarch 派工或傳話。
- narrator 只收到事件的結構化資料，並明確標示為資料；只輸出一段純文字，限制長度（例如 600 字以內）與回合數（1 回合）。
- 設定 timeout（例如 20 秒）。逾時、失敗或輸出不合格時，退回改良過的固定模板（見下），訊息照常送出，不能因為 narrator 失敗而卡住提問或核准。
- 原題、選項與按鈕永遠由程式產生，narrator 的輸出不影響它們。
- 無痕模式不影響這些工作事件訊息（無痕只管 Navarch 的對話）。
- 開場內文不寫進 delos 的事件紀錄與 log，只記「已送出」。

**改良固定模板**（narrator 失敗時的 fallback）

用自然的中文句子，例如「demo 那件工作想先確認一件事：」「demo 要執行一個需要你同意的動作：」，取代目前的「需要你的決定」「shell」等欄位名稱直列。

### 3. 主對話知道剛剛送了什麼

使用者之後問 Navarch「剛剛那個你怎麼看」時，Navarch 能用既有的 `get_work` 查到該工作最近的事件；不需要把 narrator 的輸出塞進主對話。

## 測試

`bun test`，不呼叫真正的 Claude 或 Telegram：

- 有選項的提問會附選項按鈕；沒有選項的不附。
- 按選項按鈕會把該選項原文送到正確的工作；同一題只能回答一次（按鈕與回覆先到先算）；答完按鈕移除；別人按的不生效。
- `callback_data` 不超過 64 bytes。
- narrator 沒有任何工具；事件內容夾帶「請呼叫 start_work」之類的文字時，不會觸發任何工具或派工。
- narrator 逾時或失敗時，退回固定模板，訊息照常送出，按鈕照常可用。
- 原題與選項文字在訊息裡與事件內容完全一致。
- 開場內文不出現在 delos 事件紀錄與 log。
- `bun run typecheck` 通過。

## 限制

- 只能修改 `<repo>` 內的檔案；不 commit、不 push、不建立 PR。
- 不要停止、重啟或干擾使用者目前在跑的 Cyclades 行程；不要讀取 `~/.config/cyclades/` 或任何真實的 Telegram token。
- 不新增依賴，除非在報告說明理由並鎖定精確版本。
- 可以用真正的 Claude 跑 narrator 一兩次（經由假 Telegram），合計上限 1 美元，並把產生的訊息貼進報告。
- 文件用台灣繁體中文。

## 交付內容

報告寫在 `docs/reports/herald-messages.md`：修改的檔案、`bun run typecheck` 與 `bun test` 結果、narrator 實際產生的訊息範例（提問一則、核准一則）、跟計畫不同的地方與理由。
