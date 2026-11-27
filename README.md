# Cyclades

一個控制面，多個入口。

Cyclades 讓多個入口共用同一個工作控制面。工作可以在機器之間交接，agent 可以交辦給別家的 agent，使用者在需要做決定時收到通知。

> 2026-11-27 起程式從零重寫，目前還沒有可以執行的程式。舊版本保留在 tag `archive/v0`。

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [使用情境](docs/scenarios.md)：目前想拿它做的事，驗收參考，不是規格。
- [待決事項](docs/open-questions.md)
- [決策紀錄](docs/decisions/)
- 研究報告
  - [多機 agent 控制平面](docs/research/multi-machine-agent-control-plane.md)：業界做法、ACP 現況、多模型轉接層與認證條款
  - [TypeScript、Bun 開發規則](docs/research/typescript-bun-dev-rules.md)：tsconfig、Biome、Clean Code、Clean Architecture 與公開 skill 的評估
  - [Agent loop 與能力邊界](docs/research/agent-loop-and-capabilities.md)：agent loop 怎麼運作、agent 怎麼得知環境、誰在限制它能碰到的東西，以及對 Cyclades 的意涵
