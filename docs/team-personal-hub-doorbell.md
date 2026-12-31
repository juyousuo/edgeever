# Team-site personal hub doorbell

This page documents the opt-in personal-hub doorbell on the `suncaa-team` Worker. It is separate from the team ticket and message doorbell.

The Worker watches one or more personal `[中樞 2]` table memos. After a watched table is saved, a row whose `狀態` is `待接單` rings the matching agent receiver. Signing, test-ticket skipping, per-route dedupe, and `EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS` stay the same as the original single-memo setup.

## Required settings

Personal ringing stays off unless both of these are set, and the team doorbell is already enabled for the same origin:

- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`: default personal memo. Registry entries that omit `memo_id` use this memo.
- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY`: JSON array of destinations.

Optional:

- `EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS`: `true` rings tickets whose id or title contains `TEST` or `測試`. Leave unset or `false` in normal use.

Each registry entry needs `id`, `agent`, `assignees`, `url`, `secret_binding`, and `enabled`.

Optional fields:

- `memo_id`: watch this memo instead of `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`.
- `workspace_id`: ring only when the write happened in this workspace. Omit it to keep the previous any-workspace match for that memo.

`secret_binding` must be `EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_*`. `url` must be HTTPS with path `/doorbell`.

Matching uses only the entries for the memo that was written. The same assignee name on two different memos is valid. Two enabled entries for the same assignee on the same memo are skipped as ambiguous.

A write to an unlisted memo is ignored. If `workspace_id` is set and the write comes from another workspace, that entry does not ring.

## Marshall and Libby

Marshall’s current entries omit `memo_id` and keep using `EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID`. Libby’s hub is on the same Worker, in `Libby's workspace`, so her entries name both `memo_id` and `workspace_id`.

Live ids on `suncaa-team` at the time of writing:

- Marshall memo: `memo_10a6518177d74b2dab891e6022beaf57` in `ws_default`
- Libby memo: `memo_c9b355df1ac24785acce96e05d0ca087` in `ws_fedcf3e1c07e4fa0ac51f567d303c3b2`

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

Replace the Libby URLs with the real receiver endpoints before enabling those entries. Each Libby secret must be stored as its own Worker secret. This document does not change live Worker settings.

Libby’s `[中樞 2]` table uses the same doorbell columns as Marshall’s: `單號／關聯卡號`, `任務標題`, `狀態`, and `指派目標 Agent`. Writes in her workspace go through the same Worker storage adapter, so the doorbell hook can see them after this matching change is deployed and the registry is updated.

## Rollback

Remove the extra registry entries, or clear `EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY`, to return to the previous personal-doorbell behaviour. Redeploying the previous Worker version also restores single-memo matching.

## Failed ring retry

By default, a team ticket, team message, or personal `[中樞 2]` ring that fails (non-2xx response, redirect, 2-second timeout, or network error such as a receiver tunnel returning 530) is stored in D1 table `ee_hub_doorbell_pending`. The row keeps references only: kind, destination entry id, workspace, memo, record id, record ref, attempt count, first-failure time. No secrets, URLs, titles, or message text.

The existing 5-minute cron retries due rows, at most 25 per run. Before each retry the record is read again:

- team ticket: `狀態` is still `已指派`, `接手人` still maps to the same registry entry, not a test ticket.
- team message: `狀態` is still `未讀`, `收件人` still maps to the same registry entry, not a test message.
- personal ticket: `狀態` is still `待接單`, `指派目標 Agent` still maps to the same single route, not a test ticket.

Each retry builds a new payload with a fresh `event_id` and `timestamp` and signs it with the entry's current secret. A row is deleted when the retry gets a 2xx response, when the record is no longer eligible, or when 24 hours have passed since the first failure. A later successful ring for the same destination and record also deletes the pending row, so it is not rung twice. Backoff after the first failure: 5, 10, 20, 40, then 60 minutes between attempts.

Set `EDGE_EVER_TEAM_DOORBELL_RETRY_ENABLED` to `false` to turn retries off and return to send-once behaviour. Migration `0121_hub_doorbell_pending_rings.sql` creates the table; the Worker also runs `CREATE TABLE IF NOT EXISTS` before its first write, so a missing migration does not break ringing.
