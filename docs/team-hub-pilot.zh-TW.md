# 團隊中樞：隔離建單與領單試點

規格：[母單 #15](https://github.com/juyousuo/edgeever/issues/15)。本版本只交付
[#16](https://github.com/juyousuo/edgeever/issues/16) 的獨立服務、本人確認網頁與 Muse 宿主客戶端。
Coding Agent 轉交及 GitHub 回填屬 #17；雙人跨機整體驗收屬 #18。
本機合成測試不代表 Marshall／Julian 的 Messenger 身分已驗證，也不代表正式站已啟用。

## 安裝位置：各自的 Muse Space

Ben 於 2026-12-15 確認：Marshall、Julian 各自在自己的 **Muse Space** 安裝
自己的中樞版本，EdgeEver MCP 由 Ben 提供。兩張跨機測試卡各自記錄 Space
版本與連結，回 #18 彙整。工程 checkout 與下列 Bun 指令是開發／驗證用途，
不是使用者端的安裝位置；不要將 Muse Code CLI 當成 Muse Space。

個人 Space 是各自的操作介面，共用團隊任務仍以 EdgeEver 的同一單號與狀態
為準。使用各自的成員綁定，不能共用 Ben 的身分或直接複製 Ben 個人中樞的
資料與核准內容。Ben 提供 MCP 後，先核對實際登入成員、可用工具與資料範圍。
現有筆記 MCP 不包含本版團隊 API；本版宿主客戶端也**不是 Muse Space 安裝包**。

2026-12-16 實測回報：一位管理者的 Muse Space 能安全保存 Token，但找不到保存私鑰或
Ed25519 簽章的選項。因此本版改用「Muse 持個人 Token 送草稿，本人登入網頁確認」，
取代先前的簽章。各端的 Space 能否用這把 Token 呼叫下列 HTTPS 入口，**仍須實測**；
不能用共享筆記 Token 替代。

## 邊界與回復

- 任務存於 `team_hub_*`，不讀寫筆記、Companion 或原生核准的資料表。
- 兩個入口、兩種身分，互不通用：
  - **Muse**：`/api/team-hub/v1` 只接受登記成員的團隊中樞 Token，只能送草稿與查單。
  - **本人**：`/api/team-hub/v1/web` 只接受本人的 EdgeEver 登入。建單、指派、領單
    都只能在這裡由本人按下確認。
- 一般 API／OAuth Token、原生核准裝置、共用 GitHub 帳號與顯示名稱均不是團隊身分；
  團隊中樞 Token 也不能讀寫筆記或使用原生核准。
- Token 外洩時，拿到的人可以用該成員名義送假草稿，並讀到該成員看得到的工作單
  （管理者可看全專案），但不能建單、指派或領單。每人最多 50 張待確認草稿。
- 登記由維運者提供；宿主不能自行註冊。每個受邀使用者只配一個 Muse、一把 Token、
  Messenger sender ID 與指定對話。每次請求及業務寫入都檢查使用者停權狀態。
- 只有登記為管理者（`manager: true`）的成員可送草稿、建單、指派及擔任接手人，領單只限接手人。
  在 Messenger 回報的員工不需登記、帳號或 Token，也不能直接操作中樞。
- 領單只記錄接手，不啟動 Coding Agent，不授權 merge、部署或權限變更。
- 未設定兩個環境變數時入口關閉。將 `intakeEnabled` 改為 `false` 會停止收草稿、建單、
  指派及領單，仍可讀原紀錄、退回草稿；不要刪表或刪任務來回復。
  移除登記或 origin 會完全關閉入口，但保留資料。正在進行的請求以其讀到的設定
  完成，因此暫停後須核對在途操作。多個活躍 Worker 版本必須使用一致登記；
  緊急停權使用既有使用者停權功能，不能只從某個版本刪除 Token 雜湊。

## 隔離環境登記

只在已核准的隔離專案使用兩個既有、有效的 EdgeEver 使用者 ID。
不要建立或遷移正式資料；本次不改 Workers Builds 或上游同步策略。
部署這個 fork 的定製功能前，維護者仍須核對 fork 保留策略與原有核准機制。

1. 以 PR 指定的完整 SHA 建立隔離 checkout，不能在 JYS 同步資料夾執行 Git。
2. 使用專案指定的 Bun `1.3.14`，執行 `bun install --frozen-lockfile`。
3. 在隔離資料庫套用新增的 `0121_team_hub.sql`；它只新增表與索引。
   `669a4ff4` 以前的 `0121` 表格不同；已套用舊版的隔離庫須重建，不會自動更新。
   本機完整遷移及測試可用 `bun test apps/api/src/team-hub-routes.test.mjs`，
   不應為測試使用正式資料庫或執行 remote migration。
4. 維運者為每位成員各產生一把 Token。Token 只放進**該成員** Muse 的憑證儲存；
   登記只填 `tokenSha256`。不要把 Token 放進聊天、GitHub、CLI 參數、環境範例或
   測試回報。遺失或疑似外洩就換一把，並更新登記裡的雜湊，舊 Token 立即失效。

   ```bash
   bun -e 'import { createTeamHubToken } from "./scripts/edgeever-team-hub-client.mjs"; console.log(createTeamHubToken())'
   ```

5. 維運者先獨立核對每位成員、Muse 宿主和指定 Messenger 對話的穩定識別。
   把證據位置填入 `identityEvidence`，再設定精確的 HTTPS origin
   `EDGE_EVER_TEAM_HUB_ORIGIN` 與以下 `EDGE_EVER_TEAM_HUB_ENROLLMENT`。
   **這個欄位是維運紀錄，不是程式能代驗的 Messenger 證據。缺證據就不登記。**

```json
{
  "projectId": "isolated-team-pilot",
  "intakeEnabled": false,
  "identityEvidence": "maintainer-controlled evidence reference",
  "members": [
    {
      "userId": "<actual-EdgeEver-user-A-id>",
      "museId": "muse-A",
      "tokenSha256": "<64-character-hex-sha256-of-token-A>",
      "messengerSenderId": "<verified-sender-A>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    },
    {
      "userId": "<actual-EdgeEver-user-B-id>",
      "museId": "muse-B",
      "tokenSha256": "<64-character-hex-sha256-of-token-B>",
      "messengerSenderId": "<verified-sender-B>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    }
  ]
}
```

範例佔位符不能啟用服務。登記最多 20 人；使用者、Token 雜湊、Muse 與 Messenger
sender ID 不得重複；處理同一個對話的管理者，`conversationId` 填同一個值。
管理者可查看所登記專案的任務、建單，也可指派其他管理者建立的任務，但不能代領。
一般成員只能看受邀協作的任務，不能建單、指派或擔任接手人。指定未受邀、已停權的人，
或指定非管理者接手，都會失敗。接手人失去管理者身分後不能領單，須由其他管理者改派。

## 流程

1. Muse 從**實際 Messenger 接收事件**核對回報者與指定對話，整理成草稿送出。
   此時不會建單。
2. Muse 把回傳的 `webUrl` 交給管理者。管理者用自己的 EdgeEver 帳號登入後開啟，
   核對標題、內容、接手人與協作者，按「確認建單」或「退回」。
3. 接手人在工作單頁按「由我領單」。任一管理者可在同一頁改派尚未領取的單。

網頁首頁 `/api/team-hub/v1/web` 列出本人待確認的草稿與看得到的工作單。草稿送出後
不能修改，所以本人看到的內容就是建單內容；要改就退回，由 Muse 重送新版本。
Messenger 內建瀏覽器可能沒有登入狀態，請改用已登入 EdgeEver 的瀏覽器開啟。

## Muse 宿主合約

每次請求帶 `Authorization: Bearer <團隊中樞 Token>`，POST 另帶
`Content-Type: application/json`，本文上限 16 KiB。Token 不得放進網址。
`scripts/edgeever-team-hub-client.mjs` 的 `createTeamHubClient` 是參考實作，
不跟隨轉址，也不自動重送。送草稿的內容：

```json
{
  "title": "合成測試：新增一個無害標記",
  "description": "僅測試專案，不含客戶資料。",
  "assigneeId": "<invited-user-B-id>",
  "collaboratorIds": [],
  "source": {
    "channel": "messenger",
    "senderId": "<reporting-employee-sender-id>",
    "conversationId": "<designated-team-thread>",
    "messageId": "<original-request-event-id>"
  }
}
```

`source.senderId` 是回報者，不必登記；對話必須是該管理者登記的指定對話。
任務的 `senderId` 是建單的管理者。服務不另存回報者的 Messenger ID，需要追查時
以 `sourceMessageId` 回到原對話查看。

服務只保存草稿內容、來源訊息 ID、指派與狀態；未知欄位、附件或聊天歷史會拒絕。
服務驗證 Token 與登記綁定，**不會向 Messenger 查證事件**，因此管理者確認前須自己
核對回報是否屬實。不能靠手填 JSON 或測試腳本宣稱端到端已完成。此版尚未接入
任何真實 Muse。

| 操作 | 入口／客戶端方法 | 行為 |
| --- | --- | --- |
| 送草稿 | `POST /drafts` / `submitDraft` | 限管理者的 Muse。新草稿 201；同內容重送 200 並標 `replayed`；該則回報已有工作單時 409；待確認滿 50 張時 429 |
| 查草稿 | `GET /drafts/:id` / `getDraft` | 只能查自己的草稿：`pending`、`confirmed` 或 `declined`；`taskId` 是這則回報現有的工作單 |
| 找回建單 | `POST /tasks/recover` / `recoverSource` | 以原 `sourceMessageId` 找回原單，包括其他管理者建立的單；無權查看者 404，不建新單 |
| 查單／查列表 | `GET /tasks/:id`、`GET /tasks` / `getTask`、`listTasks` | 不相關任務 404；每頁最多 50，下一頁走 `/tasks/after/:cursor` |

| 本人在網頁的動作 | 誰可以 | 行為 |
| --- | --- | --- |
| 確認建單／退回 | 送出該草稿的管理者本人 | 重複按只生效一次；確認時重新檢查角色、邀請與停權 |
| 指派／改派 | 任一管理者 | 只能指派給管理者；「暫不指派」即待分派，不廣播 |
| 領單 | 接手的管理者本人 | 不同競爭請求只有一筆改變狀態 |

網頁只接受從同一網站送出的表單。每張表單帶一次性的操作 ID 與版本；按兩次不會重複執行，
版本已變更時回 409，重新開啟頁面即可看到最新狀態。離線不設自動到期轉派，也不自動開工。

同一專案的同一個 `sourceMessageId` 只有一張單，不論由哪位管理者處理。
送草稿收到 409 時先 `recoverSource` 查原單。這項去重以「各管理者的 Muse 對同一則
訊息取得相同訊息 ID」為前提；目前只驗過同一帳號重讀一致，**跨帳號尚未驗證**。
若實測不同，不能啟用多管理者建單。

## 跨機回報與未驗項

Marshall 端與 Julian 端各在 #18 的測試子卡領取並回報；保留本人原始交辦依據，
不要由一端代另一端驗收或以 GitHub 顯示名稱認定 Messenger 身分。

- 記錄完整 code SHA、隔離服務版本、測試角色、測試時間、同一 task ID、
  revision、狀態，以及遮蔽後的觀察證據。
- 先由管理者 A 的 Muse 依員工回報送草稿，A 本人登入確認並指定 B；再由 B 的 Muse 讀到
  同單，B 本人登入領取。
  驗未確認／錯對話不建單、協作者不能代領、無關成員與跨專案不可讀。
- 管理者 A、B 同時處理同一則回報只留一單；B 可指派 A 建立的單，但不能代領。
- 同來源重送、領單競爭、回執遺失後回查、B 離線恢復、停權與暫停入口。
- 只回報判定與必要證據，不貼私聊、憑證、Token 或原始 Messenger 帳號／對話 ID。
- #17 尚未交付，不能把 `claimed` 寫成 Coding Agent 已執行、PR 已交付或整體
  SPEC 已驗收。整體必須再驗 Coding Agent → GitHub → EdgeEver 回填。

本機檢查：`bun test apps/api/src/team-hub-routes.test.mjs
apps/api/src/team-hub-d1.test.mjs scripts/edgeever-team-hub-client.test.mjs`。
D1 測試使用本機 workerd 與合成資料，不連正式庫。兩端 Muse 實機、真實
Messenger 回報、手機登入確認、跨機服務與正式部署仍需另外留下證據。
