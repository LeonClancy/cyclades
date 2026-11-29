# 執行層 adapter 的接入方式與順序

狀態：accepted，2026-11-27。

## 背景

motu 要透過 adapter 驅動各家 agent（核心思想第 7 條：外部工具只透過可替換的 adapter 接入）。前期查證顯示，adapter 離 loop 越近，能控制與觀察的越多；離得越遠，能力越不確定。原本的規劃是先做 Orca adapter，再用 Claude Agent SDK 做第二個 adapter 驗證契約。2026-11-29 確認現階段先沿用三家訂閱制 SDK 自帶的 agent loop，將工程重心放在統一管理 SDK 生命週期、隔離邊界與參數控制。

## 決定

1. **先接三家原生 agent，再接第三方工具**，順序如下：

| 順序 | agent | 接入方式 | 理由 |
|---|---|---|---|
| 1 | Claude | Claude Agent SDK，在 motu 行程內（TS） | 唯一拿得到 `defer`（可延後的核准）與 `PreToolUse` 全量稽核的路徑，能力最完整，適合當定義契約的基準 |
| 2 | Codex | 直接說 `codex app-server` 的 JSON-RPC 協定（stdio），型別用 `codex app-server generate-ts` 產生 | 見下方「Codex 的接入方式」 |
| 3 | Gemini | Antigravity CLI 的 `agy acp`（ACP stdio server），用 ACP 的 TS SDK 接 | Gemini CLI 個人方案已停止服務，改由 Antigravity CLI 接手；`agy acp` 是官方提供的程式化介面 |
| 4 以後 | 第三方工具（Orca、OpenCode 等） | 各自的官方介面 | 等契約用三家原生 agent 驗證過再接 |

2. **契約從原生 agent 推出來。** 三家的「需要人」「暫停」「終止」形狀各不相同（Claude 有 `defer`，Codex 要行程存活，ACP 只有 `request_permission`），用三家一起驗證，契約才不會偏向任何一家。
3. **Codex 的接入方式：直接說 app-server 協定，不用 Codex TS SDK。**

## Codex 的接入方式

| 選項 | 底層 | 能接核准嗎 | 結論 |
|---|---|---|---|
| Codex TS SDK | spawn `codex exec --experimental-json` | 不能 | 否決：核准請求回不去 |
| Codex Python SDK | 啟動 `codex app-server --listen stdio://` | 能 | 否決：與 TS 技術棧不一致 |
| **app-server 協定** | `codex app-server` stdio | 能 | **採用** |
| `codex-acp` adapter | app-server 外再包一層 ACP | 能 | 否決：多一層轉換，ACP 看不到 hook 層級的事件，也失去 `turn/steer`、`thread/inject_items` 等原生操作 |

採用 app-server 的理由：
- 用 TS 寫、又能接到 approval 與 `requestUserInput` 的唯一方式。
- 拿得到完整的原生控制：`turn/steer`、`turn/interrupt`、`thread/fork`、`thread/revert`、`thread/inject_items`，以及 token 用量與 rate limit 事件。
- 型別可以跟著 Codex 版本產生。

## 要接受的風險

- **app-server 官方標示 experimental、不支援 production workload。** 對策：鎖定 Codex 版本；協定相關程式碼全部集中在 Codex adapter 內，不外漏到契約。
- **Codex 的核准要求行程存活**，沒有 `defer`。採無限等待直到本人回應，若行程異常結束或 motu 重啟則回報中斷（見 [execution-contract.md](execution-contract.md) 第 4 節）。
- **`agy acp` 的能力尚未逐項驗證**，例如是否支援 ACP 的 `systemPrompt`、權限請求的形狀、sandbox 與環境變數的設定方式。本機 `agy` 1.5.15 已確認有 `acp` 子指令，並有 `--sandbox`、`--add-dir`、`--process-per-session` 等參數。實作 Gemini adapter 前要先做一次 spike。

## 被否決的選項

- **先做 Orca adapter**：Orca 能否往外送核准請求與工具呼叫事件還不知道，用它定義契約，契約會被它的能力上限綁住，也容易把 Orca 的概念帶進核心模型。
- **全部走 ACP**：實作最省事，但會失去 Claude 的 `defer` 與全量稽核，以及 Codex 的原生操作；這些正是「人只在需要判斷時出現」最需要的能力。
