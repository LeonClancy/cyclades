# Cyclades 立項文件

狀態：立項中（2026-11-25）

本文件只寫核心思想：這個工具存在的理由，以及它不管長成什麼樣子都不能違反的原則。具體的使用情境放在 [scenarios.md](scenarios.md)，怎麼做放在 [research/](research/) 與 [decisions/](decisions/)，還沒決定的事放在 [open-questions.md](open-questions.md)。這些文件可以隨時改寫，本文件只在核心思想改變時才改。

## 一句話

一個入口，用上所有的 AI。

## 為什麼存在

單機的 agent fleet 工具已經證明，多個 agent 協作的能力很強：對話之間可以輕鬆交接，agent 可以開別家的 agent 來交辦事情。但這些能力都止於一台機器。手上有好幾台機器時，每台都是一座孤島：工作和脈絡帶不到另一台，人一離開那台電腦，就跟上面的 agent 斷了聯繫。

Cyclades 要把機器之間的這道邊界拿掉。

## 核心思想

1. **一個控制面，多個入口**：Telegram、CLI、Orca 等入口都連到同一個控制面。只要確認是本人，從任何一個入口都能存取所有工作與資源；不管是寫程式、查資料、整理、問問題還是聊天，都不用再分別打開各家的 AI app，也不需要知道背後有幾台機器、幾家 AI。
2. **機器不是邊界**：工作、脈絡和協作不受限於單一台機器，可以在機器之間交接。
3. **廠牌不是邊界**：任何 agent 都能把事情交辦給另一家的 agent。
4. **人只在需要判斷時出現**：能自己做的就自己做，只有需要人的決定、或要做不可逆的事時才找人，而且找人時要帶著足以讓人回答的脈絡。
5. **內容留在原地**：程式碼和完整輸出留在執行的機器上，入口只傳遞人需要的部分。
6. **憑證留在原地**：每台機器用自己的登入，不集中保管。
7. **站在既有工具上，但不依附任何一個**：只透過官方介面接 agent 和既有的工具，不重造它們已經做好的事。每個外部工具都只是一個可以替換的 adapter，它的概念不進入 Cyclades 的核心模型。

## 非目標

- 不做多租戶的服務，也不對外提供。使用者可以讓自己群組裡的其他人跟 bot 互動，但核准不可逆或對外的動作永遠只有本人能做。使用者知道，用本人的訂閱處理他人的請求可能不符合各家條款（見研究報告「認證與服務條款」），並自行承擔這個風險；需要時，各台機器可以改用 API key（2026-11-28 使用者決定）。
- 不自建 agent loop，也不做模型推論轉接（不是 LLM proxy）。
- 不解析 TUI、不修改 agent binary。

## 命名

基克拉澤斯群島（Cyclades）的希臘文原意是「圍成一圈」，指的是一圈島圍繞著中心的 Delos。專案的形狀相同：中心有一座堡壘，一圈城邦從它延伸出去。

| 名稱 | 指的是 |
|---|---|
| Cyclades | 整個專案；CLI 縮寫 `cyc` |
| delos | 中心：入口背後的控制平面 |
| motu | 每台機器上的常駐程式（環礁外圈的小島） |
| herald | 對話入口（傳令官） |
| kybernetes | 替使用者做細部決定的角色（舵手：決定航向，但不替船長做最後的決定） |

元件名稱是工作名稱，可以再調整。命名時查過撞名：搜尋沒有找到叫 Cyclades 的開發工具，npm 裸名 `cyclades` 也還沒被註冊；GitHub org 與商標還沒查。

## 參考對象

| 對象 | 借鏡什麼 |
|---|---|
| Orca ADE | 單機 agent fleet、跨廠牌委派、對話交接 |
| OpenClaw（龍蝦） | Gateway 加節點的連線模型、IM 入口 |
| 朋友的兩個專案 | 只當設計參考，見 [decisions/friend-projects-as-references.md](decisions/friend-projects-as-references.md) |
| 各家 SDK 與 ACP | 驅動 agent 的官方介面 |
| CI runner（GitHub Actions、Buildkite、Nomad） | 節點主動外連、能力宣告、心跳與租約 |

詳細比較見 [research/multi-machine-agent-control-plane.md](research/multi-machine-agent-control-plane.md)。
