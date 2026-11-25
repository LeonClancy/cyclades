# Cyclades

一個入口，管所有機器上的所有 coding agent。

在手機（Telegram）或瀏覽器開 session，指定在哪台機器跑、用哪家 agent（Claude、Codex、Antigravity 或其他 ACP agent）。工具呼叫可以遠端核准，session 也可以在機器之間、廠牌之間 handoff。

> 狀態：立項中，還沒有程式碼。

## 形狀

```
herald（Telegram / Web）
      │
      ▼
delos（控制平面：node／session registry、event log、approval gateway、router）
      ▲ 各台機器主動外連
      │
motu（每台機器一個 node daemon；憑證只留在本機）
  ├ Claude 驅動器：Claude Agent SDK
  ├ Codex 驅動器：codex app-server
  └ 通用 ACP 驅動器
```

## 文件

- [立項文件](docs/charter.md)：願景、目標、非目標、里程碑、風險、待決事項
- [研究報告](docs/research/multi-machine-agent-control-plane.md)：多機 agent 控制平面的業界做法、ACP 現況、多模型轉接層與認證條款
