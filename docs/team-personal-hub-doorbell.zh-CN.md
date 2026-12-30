# 团队站个人中枢纽门铃

本文说明 `suncaa-team` Worker 上可选启用的个人中枢纽门铃，与团队领单表、消息表门铃分开。

Worker 可监视一张或多张个人 `[中樞 2]` 派工表。被监视的表保存后，`狀態` 为 `待接單` 的列会叫醒对应 Agent 接收器。签名、测试单跳过、按路由去重，以及 `EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS` 的语义与原来的单表配置相同。

## 必要设置

个人门铃默认关闭。须同时设置下面两项，且团队门铃已对同一来源启用：

- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`：默认个人表。登记里未写 `memo_id` 的条目使用这张表。
- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY`：目的地 JSON 数组。

可选：

- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS`：设为 `true` 时，单号或标题含 `TEST` 或 `測試` 的单也会响。平时不设或设为 `false`。

每条登记需要 `id`、`agent`、`assignees`、`url`、`secret_binding`、`enabled`。

可选字段：

- `memo_id`：监视这张表，而不是 `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`。
- `workspace_id`：仅当写入发生在该工作区时才响。省略时，该表仍按原来的方式匹配任意工作区。

`secret_binding` 必须是 `EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_*`。`url` 必须是 HTTPS，路径为 `/doorbell`。

匹配只在「被写入的那张表」对应的登记里进行。两张不同的表可以使用相同的指派名称。同一张表上，同一指派若有两条 enabled 登记，会因歧义而跳过。

写入未登记的表会被忽略。若设置了 `workspace_id`，来自其他工作区的写入不会叫醒该条登记。

## Marshall 与 Libby

Marshall 现有登记不写 `memo_id`，继续使用 `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`。Libby 的中枢在同一个 Worker 的 `Libby's workspace`，因此她的登记同时写上 `memo_id` 和 `workspace_id`。

撰写本文时 `suncaa-team` 上的实际 id：

- Marshall 表：`memo_10a6518177d74b2dab891e6022beaf57`，工作区 `ws_default`
- Libby 表：`memo_c9b355df1ac24785acce96e05d0ca087`，工作区 `ws_fedcf3e1c07e4fa0ac51f567d303c3b2`

```json
[
  {
    "id": "marshall-claude",
    "agent": "Claude",
    "assignees": ["Claude"],
    "url": "https://marshall-claude.jyshub.com/doorbell",
    "secret_binding": "EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_MARSHALL_CLAUDE",
    "enabled": true
  },
  {
    "id": "marshall-codex",
    "agent": "Codex",
    "assignees": ["Codex"],
    "url": "https://marshall-codex.jyshub.com/doorbell",
    "secret_binding": "EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_MARSHALL_CODEX",
    "enabled": true
  },
  {
    "id": "libby-claude",
    "memo_id": "memo_c9b355df1ac24785acce96e05d0ca087",
    "workspace_id": "ws_fedcf3e1c07e4fa0ac51f567d303c3b2",
    "agent": "Claude",
    "assignees": ["Claude"],
    "url": "https://libby-claude.example.test/doorbell",
    "secret_binding": "EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_LIBBY_CLAUDE",
    "enabled": true
  },
  {
    "id": "libby-codex",
    "memo_id": "memo_c9b355df1ac24785acce96e05d0ca087",
    "workspace_id": "ws_fedcf3e1c07e4fa0ac51f567d303c3b2",
    "agent": "Codex",
    "assignees": ["Codex"],
    "url": "https://libby-codex.example.test/doorbell",
    "secret_binding": "EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_LIBBY_CODEX",
    "enabled": true
  }
]
```

启用 Libby 条目前，把示例 URL 换成真实接收器地址，并把各条密钥存成独立的 Worker Secret。本文不会改线上 Worker 设置。

Libby 的 `[中樞 2]` 与 Marshall 使用相同的门铃列：`單號／關聯卡號`、`任務標題`、`狀態`、`指派目標 Agent`。她工作区里的写入走同一个 Worker 存储适配器，因此在本匹配改动部署并更新登记后，门铃钩子可以看到这些写入。

## 回滚

删掉新增登记，或清空 `EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY`，即可回到原来的个人门铃行为。重新部署上一版 Worker 也会恢复单表匹配。
