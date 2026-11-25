# Cyclades 立項文件

狀態：立項中（2026-11-25）
研究依據：[docs/research/multi-machine-agent-control-plane.md](research/multi-machine-agent-control-plane.md)

## 一句話

一個入口，管所有機器上的所有 coding agent：在手機或瀏覽器開 session、指定在哪台機器跑、用哪家 agent，核准工具呼叫，並在機器之間、廠牌之間 handoff。

## 背景

用 Orca ADE 之後，agent fleet 的協作能力很明顯：對話之間可以輕鬆 handoff，agent 可以開別家的 agent 交辦事情。但這些能力綁在單一台機器上。手上有多台機器（工作機、家用機、伺服器）時，每台都是一座孤島：

- 換機器就要重開 session，前一台的脈絡帶不過來。
- 離開電腦就看不到進度，也沒辦法核准 agent 卡住等待的工具呼叫。
- 各家 agent（Claude、Codex、Antigravity、其他 ACP agent）各有自己的介面與 session 格式。

目前看過的參考對象各解決了一部分：

| 對象 | 解決了什麼 | 缺什麼 |
|---|---|---|
| Orca ADE | 單機 agent fleet、Run／Task／Dispatch 編排、跨廠牌委派 | 只限一台機器；Remote Orca Server 需要私網撥入 |
| OpenClaw（龍蝦） | Gateway 加節點的連線模型、能力宣告、IM 入口 | 事件不重播，長任務斷線會掉資料 |
| 各家 SDK | Claude Agent SDK、Codex app-server、ACP adapter 都已穩定可用 | 只管單一 session，沒有跨機與入口 |

## 目標

1. **單一入口**：Telegram（先）與 Web（後）可以列出、開啟、接續任何機器上的 session。
2. **多機**：每台機器跑一個 node daemon，主動外連控制平面，不需要開入站埠或私網。
3. **多廠牌**：Claude 與 Codex 用原生驅動，其他 agent 走 ACP；介面依能力矩陣顯示可用功能。
4. **遠端核准**：工具呼叫的核准可以在手機上處理，可以隔夜再回。
5. **跨機 handoff**：session 可以從一台機器交給另一台、從一家交給另一家，以 git branch 加交接筆記為可攜單位。
6. **憑證不離機**：每台節點用自己的登入或 key，控制平面只存 `credential_ref`。

## 非目標

- 不做多租戶或給其他人用的服務。只給本人使用，這也是能用訂閱登入的前提（見研究報告「認證與服務條款」）。
- 不取代 Orca 的單機編排能力；Orca 可以是某台節點上的執行器。
- 不解析 TUI、不修改 agent binary，只透過官方介面（SDK、app-server、ACP）接 agent。
- 不自建 agent loop、不做模型推論轉接（不是 LLM proxy）。
- 第一版不做環境佈建（box、VM）。

## 命名

基克拉澤斯群島（Cyclades）的希臘文原意是「圍成一圈」，指的是一圈島圍繞著中心的 Delos。專案的形狀相同：中心有一座堡壘，一圈城邦從它延伸出去。

| 名稱 | 指的是 |
|---|---|
| Cyclades | 整個專案；CLI 縮寫 `cyc` |
| delos | 控制平面（中心的島與堡壘） |
| motu | 每台機器上的 node daemon（環礁外圈的小島） |
| herald | Telegram 入口（傳令官） |

元件名稱是工作名稱，Phase 0 動工前可以再調整。命名時查過撞名：搜尋沒有找到叫 Cyclades 的開發工具，npm 裸名 `cyclades` 也還沒被註冊；GitHub org 與商標還沒查。

## 架構摘要

```
herald：Telegram / Web
      │ long polling（無入站埠）
      ▼
delos 控制平面：node registry、session registry、event log（session_id + seq）、approval gateway、router
      ▲ outbound WSS，ACP v2 形狀的訊息加信封
      │
motu node daemon（每台機器一個，憑證只在這裡）
  ├ Claude 驅動器：Claude Agent SDK
  ├ Codex 驅動器：codex app-server
  └ 通用 ACP 驅動器：agy、gemini、opencode 等
```

設計理由與各元件範本見研究報告。

## 里程碑

| 階段 | 範圍 | 完成標準 |
|---|---|---|
| 0：單機打通 | Telegram bot、daemon 與控制平面同一行程、Claude 驅動器、一個 topic 一個 session、核准按鈕、SQLite 事件表 | 在手機上開 session、看串流、核准、中斷、resume |
| 1：多機與第二家 | 控制平面獨立；節點 enrollment、能力宣告、心跳與租約；Codex 驅動器；依能力產生 UI | 兩台機器、兩家 agent，以 `--on` 派工；節點斷線時任務標成 `lost` 並通知 |
| 2：可靠性與長尾 | durable 核准、Claude `defer`、`/handoff`、通用 ACP 驅動器、用量面板 | 跨機、跨廠牌 handoff 可重現；核准可隔夜處理 |
| 3：對外相容 | 對外開放 ACP 端點；跨 agent 委派改用 A2A | 同一 session 可以同時從 Telegram 與編輯器操作 |

## 風險

| 風險 | 影響 | 對策 |
|---|---|---|
| 服務條款：訂閱登入只限個人使用 | 做成多人服務就必須改 API key | 非目標寫明只給本人用；節點能力宣告標註憑證類型 |
| ACP v2 尚未凍結，遠端傳輸還是 RFD | 線上協定可能要改 | 只借 v2 的訊息形狀，傳輸自訂；保留換成 `/acp` 的空間 |
| 各家 SDK 更新頻繁 | 驅動器跟不上 | 只用官方介面；驅動器各自獨立、各自 pin 版本 |
| Telegram 私人聊天 topics 是新功能 | 可能不穩 | 保留「群組加 forum topics」備援 |
| Telegram 訊息是 prompt injection 入口 | agent 被惡意輸入操控 | user ID 白名單；repo、branch 名稱當不可信資料 |
| 有副作用的任務重跑 | 重複 push、改檔 | 租約過期標成 `lost`，由人決定，不自動重派 |

## 待決事項

已決定：

- 與朋友專案的關係：只當設計參考，不重用程式碼、不整合、不當成依賴。見 [decisions/friend-projects-as-references.md](decisions/friend-projects-as-references.md)。
- 技術棧：TypeScript 加 Bun，用 mise 固定版本。見 [decisions/tech-stack.md](decisions/tech-stack.md)。

待決：

1. **控制平面部署位置**：公開 HTTPS／WSS 端點，或全部放進 Tailscale。
2. **durable 層**：DBOS、Restate 或自建狀態機，Phase 2 前決定。
3. **是否直接站在現成專案上**：HAPI 的多機能力與授權、Rivet Sandbox Agent 的事件 schema，Phase 1 前花半天確認。
