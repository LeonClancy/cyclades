# 連線協定：WebSocket 加 JSON-RPC 2.0

狀態：accepted，2026-11-28。

## 背景

里程碑 1 第一步用 WebSocket 加自訂的 JSON 訊息（`requestId`、`result`、事件推送）連接 delos 與 client、motu。第二步開始前，使用者問到同類系統通常用 WebSocket、gRPC 還是 JSON-RPC。依 [multi-machine-agent-control-plane.md](../research/multi-machine-agent-control-plane.md)：OpenClaw 用 WebSocket 加自訂 JSON；GitHub runner 與 Buildkite 用對外的 HTTPS；ACP、MCP、LSP 與 Codex app-server 用 JSON-RPC 2.0。

## 決定

1. **傳輸維持 WebSocket**，連線方向、驗證方式（第一則訊息出示 token）不變。
2. **訊息格式改成 JSON-RPC 2.0**：
   - 指令是 request（`id`、`method`、`params`），回覆是 response（`result` 或 `error`）。
   - 事件推送、`replayDone` 這類不需要回覆的訊息是 notification（沒有 `id`）。
   - method 用 `領域.動作` 命名，例如 `work.start`、`work.answerDecision`、`events.subscribe`、`motu.register`。
   - 格式錯誤、method 不存在、參數不合法用 JSON-RPC 標準錯誤碼（-32700、-32600、-32601、-32602）。預期內的領域失敗（例如已經有人回答、機器離線）用應用錯誤碼，`error.data.code` 放現有的字串代碼。
3. **schema 仍以 zod 為唯一來源**，放在 `@cyclades/contract`。不引入 JSON-RPC 函式庫；信封格式很小，用 zod 定義即可。
4. 驗證、序號、只能回答一次、重連補送等行為不變，只換訊息外層。
5. **delos 到 motu 的指令是 notification**（2026-11-28 回覆實作者的提問）：派工、傳話、核准、停止不等同步回覆，執行結果一律由 motu 的事件回報；motu 收到無法執行的指令時，要回報 `failed` 事件。method 用 `exec.*` 前綴，不跟 client 到 delos 的 `work.*` 同名。`motu.register`、`motu.report` 是 request，讓 delos 能回覆拒絕；`motu.replayDone`、`motu.ready` 與事件推送是 notification。

## 理由

- **跟 agent 生態一致**：ACP、MCP、Codex app-server 都是 JSON-RPC 2.0。motu 對內（delos）對外（各家 agent）用同一套概念，之後的 Orca 入口或其他 client 可以直接用現成的 JSON-RPC 工具。
- **傳輸不變**：WebSocket 雙向、能推送事件，第一步的連線與驗證邏輯可以保留。
- **現在改成本最低**：第二步的 motu 與 `cyc` 都會建在這套協定上，等它們做完再改要多動兩個套件。

## 被否決的選項

- **維持自訂格式**：可以用，但別的工具要先讀我們的文件才知道怎麼接。
- **gRPC**：`.proto` 會跟 zod 變成兩份型別來源；要多一套 protobuf 工具鏈；Bun 上的相容性沒有實測過；需要 HTTP/2 與 TLS。對一個人用、幾台機器的規模太重。
