# 團隊中樞：隔離建單與領單試點

規格：[母單 #15](https://github.com/juyousuo/edgeever/issues/15)。本版本只交付
[#16](https://github.com/juyousuo/edgeever/issues/16) 的獨立服務與 Muse 宿主客戶端。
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
各端必須查明 Space 的可信宿主／連接器能否接入這個合約，實際安裝與 MCP
轉接尚未驗證；不能以共享筆記 Token 或在瀏覽器嵌入私鑰替代。

## 邊界與回復

- 任務存於 `team_hub_*`，不讀寫筆記、Companion 或原生核准的資料表。
- `/api/team-hub/v1` 只接受登記的 Muse Ed25519 簽章；一般 API／OAuth、
  瀏覽器 Cookie、原生核准裝置與顯示名稱均不是團隊身分。
- 登記由維運者提供；宿主不能自行註冊。每個受邀使用者只配一個 Muse、公鑰、
  Messenger sender ID 與指定對話。每次請求及業務寫入都檢查使用者停權狀態。
- 只有登記為管理者（`manager: true`）的成員可建單、指派及擔任接手人，領單只限接手人。
  在 Messenger 回報的員工不需登記、帳號或金鑰，也不能直接操作中樞。
- 領單只記錄接手，不啟動 Coding Agent，不授權 merge、部署或權限變更。
- 未設定兩個環境變數時入口關閉。將 `intakeEnabled` 改為 `false` 會停止建單、
  指派及領單，仍可讀原紀錄及回查操作；不要刪表或刪任務來回復。
  移除登記或 origin 會完全關閉入口，但保留資料。正在進行的請求以其讀到的設定
  完成，因此暫停後須核對在途操作。多個活躍 Worker 版本必須使用一致登記；
  緊急停權使用既有使用者停權功能，不能只從某個版本刪除公鑰。

## 隔離環境登記

只在已核准的隔離專案使用兩個既有、有效的 EdgeEver 使用者 ID。
不要建立或遷移正式資料；本次不改 Workers Builds 或上游同步策略。
部署這個 fork 的定製功能前，維護者仍須核對 fork 保留策略與原有核准機制。

1. 以 PR 指定的完整 SHA 建立隔離 checkout，不能在 JYS 同步資料夾執行 Git。
2. 使用專案指定的 Bun `1.3.14`，執行 `bun install --frozen-lockfile`。
3. 在隔離資料庫套用新增的 `0121_team_hub.sql`；它只新增表與索引。
   `afcf75d5` 的舊版 `0121` 去重條件不同；已套用舊版的隔離庫須重建，不會自動更新。
   本機完整遷移及測試可用 `bun test apps/api/src/team-hub-routes.test.mjs`，
   不應為測試使用正式資料庫或執行 remote migration。
4. 每個可信 Muse 宿主從作業系統安全儲存載入**各自**的 Ed25519 私鑰；
   只交出公鑰。不要把任意 Agent shell 當成可信簽章器，也不要把私鑰放進
   聊天、GitHub、CLI 參數、環境範例或測試回報。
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
      "publicKey": "<43-character-base64url-public-key-A>",
      "messengerSenderId": "<verified-sender-A>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    },
    {
      "userId": "<actual-EdgeEver-user-B-id>",
      "museId": "muse-B",
      "publicKey": "<43-character-base64url-public-key-B>",
      "messengerSenderId": "<verified-sender-B>",
      "conversationId": "<designated-team-thread>",
      "manager": true
    }
  ]
}
```

範例佔位符不能啟用服務。登記最多 20 人；使用者、公鑰、Muse 與 Messenger
sender ID 不得重複；處理同一個對話的管理者，`conversationId` 填同一個值。
管理者可查看所登記專案的任務、建單，也可指派其他管理者建立的任務，但不能代領。
一般成員只能看受邀協作的任務，不能建單、指派或擔任接手人。指定未受邀、已停權的人，
或指定非管理者接手，都會失敗。接手人失去管理者身分後不能領單，須由其他管理者改派。

## Muse 宿主合約

`scripts/edgeever-team-hub-client.mjs` 提供 `createTeamHubClient`。
宿主自行從受保護的儲存載入私鑰並建立客戶端，不提供通用簽章 API。
同一 OS 使用者能讀到私鑰的程序屬同一信任邊界；本模組不隔離這些程序。

宿主必須從**實際 Messenger 接收事件**核對回報者與指定對話，向管理者展示整理後的
`title`、`description`、`assigneeId`、`collaboratorIds`，用 `teamHubDraftSha256`
先計算摘要碼；收到該管理者本人對這一版內容的另一則明確確認事件後，才呼叫
`createConfirmedTask`：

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
  },
  "confirmation": {
    "messageId": "<distinct-manager-confirmation-event-id>",
    "draftSha256": "<sha256-of-the-displayed-draft>"
  }
}
```

`source.senderId` 是回報者，不必登記；對話必須是該管理者登記的指定對話。
任務的 `senderId` 是建單的管理者。服務不另存回報者的 Messenger ID，需要追查時
以 `sourceMessageId` 回到原對話查看。

服務只保存確認後的內容、必要事件 ID、指派與狀態。未知欄位、附件、聊天歷史
或缺確認資料會拒絕。服務驗證可信宿主的簽章與登記綁定，**不會向 Messenger
查證事件**。如果實際 Muse 沒有可信事件來源或無法保護簽章能力，應回報阻擋，
不能靠手填 JSON 或測試腳本宣稱端到端已完成。此版尚未接入任何真實 Muse。

簽章涵蓋 `JSON.stringify(["edgeever-team-hub-v1", method, absoluteUrl,
"application/json", projectId, museId, createdSeconds, nonce, sha256(exactBody)])`。
Ed25519 簽章以 base64url 放入 `x-team-hub-signature`；另外三個欄位為
`x-team-hub-muse`、`x-team-hub-created`、`x-team-hub-nonce`。
服務接受過去 30 秒至未來 5 秒的證明；寫入 nonce 不重播，請求上限 16 KiB。
GET 重複讀取仍查即時停權，但不寫證明紀錄，不因狀態輪詢消耗寫入額度。
請求不跟隨轉址。私鑰不傳給 EdgeEver。

| 操作 | 入口／客戶端方法 | 行為 |
| --- | --- | --- |
| 建單 | `POST /tasks` / `createConfirmedTask` | 限管理者。新單 201；同一來源重送 200 並標 `replayed`；內容不符，或另一位管理者已用不同摘要建單，回 409 |
| 找回建單 | `POST /tasks/recover` / `recoverSource` | 以原 `sourceMessageId` 找回原單，包括其他管理者建立的單；無權查看者 404，不建新單 |
| 查單／查列表 | `GET /tasks/:id`、`GET /tasks` / `getTask`、`listTasks` | 不相關任務 404；每頁最多 50，下一頁走 `/tasks/after/:cursor` |
| 指派 | `POST /tasks/:id/assign` / `assignTask` | 任一管理者可把未領單指派給管理者，指定其他人回 403；未指定即待分派，不廣播 |
| 領單 | `POST /tasks/:id/claim` / `claimTask` | 只有接手的管理者本人的 Muse 可領；不同競爭請求只有一筆改變狀態 |
| 回查操作 | `GET /tasks/:id/operations/:requestId` / `getOperation` | 回原操作的 actor、版本與狀態；不執行動作 |

表內路徑均以 `/api/team-hub/v1` 為前綴。指派與領單傳送預先保存的 UUID
`requestId`、讀到的 `expectedRevision`；指派另帶 `assigneeId`（可為 null）。
同一操作重送沿用 ID，使用新的簽章 nonce；回傳 `replayed: true` 不代表新一次
領單或開工。回執遺失時先 `recoverSource`／`getTask`／`getOperation`，不要
自行改 ID 重送。離線不設自動到期轉派，也不自動開工。

同一專案的同一個 `sourceMessageId` 只有一張單，不論由哪位管理者處理。
建單收到 409 時先 `recoverSource` 查原單。這項去重以「各管理者的 Muse 對同一則
訊息取得相同訊息 ID」為前提；目前只驗過同一帳號重讀一致，**跨帳號尚未驗證**。
若實測不同，不能啟用多管理者建單。

## 跨機回報與未驗項

Marshall 端與 Julian 端各在 #18 的測試子卡領取並回報；保留本人原始交辦依據，
不要由一端代另一端驗收或以 GitHub 顯示名稱認定 Messenger 身分。

- 記錄完整 code SHA、隔離服務版本、測試角色、測試時間、同一 task ID、
  revision、request ID、狀態，以及遮蔽後的觀察證據。
- 先由管理者 A 依員工回報確認、建單、指定 B；再由 B 本人的 Muse 讀同單並領取。
  驗未確認／錯對話不建單、協作者不能代領、無關成員與跨專案不可讀。
- 管理者 A、B 同時處理同一則回報只留一單；B 可指派 A 建立的單，但不能代領。
- 同來源重送、領單競爭、回執遺失後回查、B 離線恢復、停權與暫停入口。
- 只回報判定與必要證據，不貼私聊、憑證、私鑰或原始 Messenger 帳號／對話 ID。
- #17 尚未交付，不能把 `claimed` 寫成 Coding Agent 已執行、PR 已交付或整體
  SPEC 已驗收。整體必須再驗 Coding Agent → GitHub → EdgeEver 回填。

本機檢查：`bun test apps/api/src/team-hub-routes.test.mjs
apps/api/src/team-hub-d1.test.mjs scripts/edgeever-team-hub-client.test.mjs`。
D1 測試使用本機 workerd 與合成資料，不連正式庫。UI、兩端 Muse 實機、真實
Messenger 確認、跨機服務與正式部署仍需另外留下證據。
