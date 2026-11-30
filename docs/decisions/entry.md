# 入口：所有入口共用的規則，以及 Telegram

狀態：accepted，2026-11-27；2026-11-28 重寫，拆成「所有入口共用的規則」與「Telegram 專屬的規則」；第 2.2 節的身分綁定方式由使用者確認。

## 背景

charter 第 1 條是「一個控制面，多個入口」。2026-11-28 程式從零重寫後，入口改成 delos 的薄 client（見 [packages.md](packages.md)），身分驗證移到 delos。里程碑 1 已經做出 CLI 入口（`cyc`），里程碑 2 加入 Telegram。這份決策先寫所有入口都要遵守的規則，再寫 Telegram 自己的規則；之後加 Orca 等入口時，只要補一節該入口專屬的規則。

## 第一部分：所有入口共用的規則

### 1.1 入口是 delos 的薄 client

- 入口只做三件事：收輸入、呼叫 `@cyclades/delos/client`、顯示結果。工作狀態、身分判斷、機器與 repo 清單都在 delos。
- 所有入口看到的是同一批工作。從任何一個入口都能查詢與操作所有工作。
- 入口收到的訊息、repo 名稱、branch 名稱都是不可信輸入（設計底線第 6 條），在 IO 層用 zod 驗證。

### 1.2 身分驗證由 delos 判斷

- 每個入口行程用 delos 發的 token 連線，token 的角色決定它能做什麼。delos 只存 token 的雜湊。
- 入口如果代表「透過某個外部帳號操作的人」（例如 Telegram），每次操作都要附上那個帳號的身分；delos 檢查這個帳號有沒有綁定到本人，沒綁定就拒絕。入口自己不判斷是不是本人。
- 身分一律來自確定性的機制（token、綁定紀錄、外部平台簽發的帳號 ID）。不用 LLM 判斷「這像不像本人」。

### 1.3 角色與權限

| 角色 | 是誰 | 查詢、派工、傳話 | 回答需求決策 | 核准不可逆或對外的動作 | 核准能力要求（例如上網） |
|---|---|---|---|---|---|
| `cli` | 本人在自己的終端機 | 可以 | 可以（只在 TTY 互動模式） | 可以（只在 TTY 互動模式） | 可以 |
| `telegram` | Telegram 入口行程，代表已綁定的本人帳號（群組白名單成員僅限聊天） | 可以 | 可以 | 可以（只限本人私訊按鈕） | 可以 |
| `admin`（M5） | Web Admin 管理入口，代表已通過本機管理驗證的本人 | 可以 | 可以 | 可以 | 可以 |
| `archon`（M4） | 私訊聊天的 Archon 調度角色（透過 motu 轉送，無本機檔案／shell 工具） | 可以 | **不可以** | **不可以** | **不可以** |
| `motu` | 各台機器的常駐程式 | 不可以 | 不可以 | 不可以 | 不可以 |
| `kybernetes`（之後） | 替本人做進階自動化決策的角色 | 可以 | 可以，並通知本人，本人可以推翻 | **不可以** | 只依本人預先設定的政策 |

- 「不可以」由 delos 依角色拒絕，不靠入口或 prompt 自律。
- **自主模式例外**（2026-11-30）：本人為指定 repo 開啟自主模式時，`archon` 可以對該 repo 合併到預設 branch 與部署，前提由 delos 檢查（見 [self-update.md](self-update.md) 第 5 節）。回答需求決策、核准動作與能力要求仍然不可以。開關只有本人能切換。
- 核准不可逆或對外的動作，必須是本人當下親手操作：CLI 的 TTY 互動、Telegram 的按鈕。這是整個安全設計的最後一道關卡。
- AI agent 透過 CLI 或 Orca 操作時算不算本人，見 `docs/open-questions.md`「多入口」。

### 1.4 事件送回派工的入口

- 工作的提問、核准、完成與失敗，主動推送給「派出這件工作的入口」。delos 記錄每件工作的來源入口。
- 其他入口不主動推送，但隨時可以查詢並回答。同一題只能回答一次，先到先贏。

### 1.5 顯示 agent 寫的內容

- 原題、選項、核准的動作描述由程式產生；agent 寫的文字（提問內容、核准理由、摘要）放在次要位置並標明來源。
- 送到入口前已由 motu 遮蔽秘密、限制長度、去掉控制字元（見 `isolation-baseline.md` 第 7 節）；入口顯示前再去掉一次控制字元。
- 入口不加人格、名字或稱呼。人格屬於使用者個人的設定，不屬於系統設計。

### 1.6 保存期限

| 資料 | 怎麼保存 |
|---|---|
| 工作的事件紀錄 | 進行中完整保留（斷線重連需要）；結束後保留 30 天，之後只留摘要。清理尚未實作，見 `docs/open-questions.md` |
| 入口與本人的一般對話 | delos 不長期保存原文 |
| motu 本機稽核紀錄 | 留在各台機器，結束後 30 天清理 |

### 1.7 delos 放在哪裡

- 正式運作時，delos 放在一台常駐的雲端 VM；各台機器的 motu 主動外連 delos 的 HTTPS／WSS 端點，一律走 TLS，每台機器一個可以個別撤銷的 token。公司機器只要能往外連 HTTPS，不必裝 VPN。
- 開發階段，delos、motu 與入口可以都在同一台機器上跑。位置、端點、資料目錄都由設定決定，不寫死。

### 1.8 聊天 Session、Archon 與開發 Work 分離（2026-11-29 方向調整）

為了在同一個入口支援「日常與群組閒聊」「隨時切換供應商、模型與 effort」「用人話派工與管理工作」「需要時觸發開發流程替系統擴充工具」，入口背後的活動拆成兩條線：

- **開發 Work（M1–M3）**：綁定 repo、建立 git worktree 與 sandbox、支援需求決策與不可逆動作核准，用於改專案或替獨立 MCP 工具箱（`cyclades-tools`）撰寫新工具。
- **聊天 Session（M4）**：不綁 repo、不開 worktree、關閉本機檔案與 shell 工具。由 delos 保存中立對話紀錄（Transcript）與目前設定（`provider`、`model`、`effort`），支援 `/provider`、`/model`、`/effort`、`/new` 與跨廠家脈絡交接。
- **Archon（M4）**：本人私訊的聊天 Session 預設以 `archon` 模式執行，透過 motu 本機 loopback MCP 暴露 Delos 控制工具（查機器、查工作、派工、看摘要、傳話、停止），請求經 motu 既有的 WebSocket 轉交 delos 以 `archon` 角色驗證執行。agent 碰不到任何 delos token，也不能核准不可逆動作或代答需求決策；由 Archon 派出的 Work 繼承原私訊 bot 來源，事件與核准按鈕直接推回本人私訊。
- **群組極簡邊界（M4）**：僅處理在 delos 群組白名單內的群組，預設需 `@bot` 提及或回覆 bot 訊息才回應（可在 Web Admin 依群組切換為每句皆回）。群組聊天一律以純 `chat` 模式執行（無本機工具、無 Archon 控制工具）；切換供應商／模型／effort、開新 session、發起開發 Work 與核准不可逆動作僅限本人帳號，核准按鈕只送本人私訊。
- **Web Admin（M5）**：獨立入口 `apps/web`，透過 `@cyclades/delos/client` 連線，預設僅綁 `127.0.0.1` 並以管理密碼加 `HttpOnly; SameSite=Strict` cookie 驗證，管理機器、工作、核准、聊天 Session、Telegram 綁定、群組白名單與 delos token。
- 記憶的暫定接法：工作偏好常駐在對話脈絡；過去的工作需要時向 Mouseion 查詢；各台機器上的開發 agent 不直接連 Mouseion。

## 第二部分：Telegram 專屬的規則

### 2.1 管道

- 用 long polling（`getUpdates`）收訊息，不開入站埠。
- bot token 只存在跑 Telegram 入口的那台機器的設定檔，不進 delos，也從所有 agent 的環境變數濾掉。bot token 與 Telegram 入口連 delos 的 token 是兩份不同的憑證。
- 支援私人聊天與 delos 白名單內的群組聊天（`group`、`supergroup`）。未列入白名單的群組與頻道訊息一律忽略。
- 派開發工作的手動指令為 `/work`；`/new` 保留給開啟新的聊天 Session；`/provider`、`/model`、`/effort`、`/session` 控制目前對話設定。

### 2.2 身分：一次性配對碼綁定本人帳號

```mermaid
sequenceDiagram
    actor U as 本人
    participant C as cyc（已驗證的 cli）
    participant D as delos
    participant T as Telegram 入口
    participant TG as Telegram

    U->>C: cyc pair telegram --bot work
    C->>D: 產生配對碼
    D-->>C: 一次性配對碼（10 分鐘內有效）
    U->>TG: 私訊 bot：/pair 配對碼
    TG->>T: update（from.id 由 Telegram 填入）
    T->>D: 配對（bot 名稱、from.id、配對碼）
    D->>D: 驗證配對碼，綁定 telegram:bot/from.id 為本人
    D-->>T: 綁定成功
    T-->>U: 已綁定
```

- **為什麼可信**：Telegram 入口用 bot token 向 Telegram 的伺服器拉訊息，訊息裡的 `from.id` 由 Telegram 填入，別人沒辦法偽造成你的帳號。配對碼只能從已經用 cli token 驗證過的 `cyc` 取得，證明「這個 Telegram 帳號的主人，同時也能操作本人的終端機」。
- **配對碼**：delos 產生，只存雜湊，10 分鐘內有效，只能用一次，綁定到指定的 bot。
- **之後的每次操作**：Telegram 入口把 `from.id` 附在每個請求上；delos 檢查這個帳號是否已綁定到本人，沒綁定就拒絕。
- **解除綁定**：`cyc unpair telegram`，或在 delos 撤銷 Telegram 入口的 token。
- **不寫死在設定檔**：不再用「在設定檔填 Telegram user ID」的做法，避免設定檔被改就換了主人。

### 2.3 多隻 bot

- 可以設定多隻 bot，每隻 bot 有自己的名稱與 delos token，各自配對。
- 從哪隻 bot 派出的工作，事件就送回那隻 bot（第 1.4 節）。在另一隻 bot 裡回覆同一個 message ID 不算數。

### 2.4 互動

- 每則提問與核准都標明是哪一件工作。
- 回答需求決策：用 Telegram 的「回覆」回應那則提問；有選項時也可以直接按選項按鈕。
- 動作核准：只能按「允許／拒絕／停止」按鈕，不接受打字核准。
- 按鈕的 `callback_data` 只放短代碼，對應關係由 Telegram 入口保存；按下後由 delos 依「只能回答一次」處理，處理完移除按鈕。
- 里程碑 2 不做對話 agent：一般訊息只接受指令，例如 `/works`、`/start <repo> <prompt>`、`/show <work>`、`/stop <work>`，其他訊息回覆可用的指令清單。

## 被否決的選項

- **由 kybernetes 或對話 agent 判斷「這像不像本人」**：LLM 判斷不是確定性的，可以被模仿或被 prompt injection 誘導；身分是核准機制的基礎，必須是確定性的。
- **在設定檔寫死 Telegram user ID**（重寫前的做法）：設定檔被改就換了主人；多入口時每個入口各自判斷，違反「身分驗證在 delos」。
- **Telegram 入口自己判斷是不是本人**：同上。
- **每件工作一個 topic，或由對話 agent 判斷你在回哪件工作**：前者比較像遙控器而且 topic 功能不穩；後者可能猜錯。
- **對話 agent 可以代替本人核准，或用打字核准**：對話 agent 會讀到不可信內容，被誘騙時可以繞過核准。
- **雲端 VM 上也放 repo，或讓對話 agent 透過 delos 遠端執行指令**：程式碼離開原本的機器；被誘騙一次就能控制所有機器。
- **只走 Tailscale，或 Tailscale 加公開端點**：公司機器可能不能裝 VPN；兩套連線都要維護。
- **全部永久保存，或全部用完就丟**：前者累積大量私密內容；後者影響斷線重連。
