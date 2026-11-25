# Cyclades

一個入口，連到所有機器上的所有 agent。

單機的 agent fleet 工具已經證明多 agent 協作很強，但能力止於一台機器。Cyclades 要把機器之間、廠牌之間的邊界拿掉：人只面對一個對話入口，工作可以在機器之間交接，agent 可以交辦給別家的 agent，人只在需要判斷時被找。

> 狀態：立項中，還沒有程式碼。

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [使用情境](docs/scenarios.md)：目前想拿它做的事，驗收參考，不是規格。
- [待決事項](docs/open-questions.md)
- [決策紀錄](docs/decisions/)
- 研究報告
  - [多機 agent 控制平面](docs/research/multi-machine-agent-control-plane.md)：業界做法、ACP 現況、多模型轉接層與認證條款
  - [Agent loop 與能力邊界](docs/research/agent-loop-and-capabilities.md)：agent loop 怎麼運作、agent 怎麼得知環境、誰在限制它能碰到的東西，以及對 Cyclades 的意涵
