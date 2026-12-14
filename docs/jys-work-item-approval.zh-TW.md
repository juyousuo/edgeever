# JYS 工作單共用核准：分段上線

核准頁不能授權任意 Hermes 指令。只有由維運者登記的單一工作單與獨立驗證過的本人帳號可用；未登記的工作單保留原方式。

1. 從可信工作流程綁定工作單 ID 與版本、JYS profile、會話、待核准請求 ID 及執行世代；維運者確認過的畫面說明也納入綁定。兩個介面顯示同一網址。核准頁及日誌不可存放憑證或原始指令。
2. 本人決定一次，專用工作端才可領回執。兩個入口及程式重啟都要用同一份持久化紀錄，原子保留工作區、工作單 ID 及版本；記憶體去重只能測試用。
3. JYS 轉接器只可透過已登記且具有該筆權限的原生入口核准。JYS Hermes a428f5344f7 的 ACP 以會話、請求及執行世代呼叫 approval.respond。不能使用舊佇列、通用 API 金鑰、聊天回覆、session/all/always 或代按。API 自有的測試 run 不能證明可操作桌面或 ACP 會話。
4. 正式工作單啟用前，用已安裝的 JYS 執行端驗收：兩套實際 App 顯示同一張無業務測試單、本人決定、原任務只寫一次無害測試標記。另試拒絕、過期世代、回應遺失與錯誤請求。瀏覽器出現回執或模擬通過不等於正式驗收。
5. 未登記的工作單繼續走 Buzz。同步結果不得發出 Buzz 核准命令，不得對同一登記請求同時開兩套核准，也不修改 Buzz 核心、Hermes 全域傳輸或上游排程。

目前 JYS 已裝版本的本機票據只有 profile／主機範圍，互動票據連帶輸入與執行控制能力，沒有單一會話的只讀與核准票據。本轉接器會拒絕前述票據；需另由維運者接入受限連線，本次不會自行開通。

接續模組不註冊主機、不取憑證、不執行工作、不發通知。native_approval_confirmed 代表原生核准已結算，不代表業務工作完成。回執有歧義就查原生事件及持久紀錄，不自動重送。

復原：停用登記、停止提供連結、逐筆核對未確認的回執與原請求。已領取的回執不能改經 Buzz 使用。保留紀錄，確認該筆已不能經 EdgeEver 核准後，才依原有規則回到 Buzz。

## Codync：單筆、唯讀、即時查回執

- 擁有者從已登入的 EdgeEver 安全環境，明確建立只含 `workitem:status` 的新憑證，有效時間不得超過一小時，不授予筆記本權限。舊憑證不能轉成這個類型；專用憑證不接受編輯，需撤銷後重新簽發。原值只在建立時回傳一次。不要向聊天或紀錄貼憑證；一般 MCP／OAuth 權限不包含此範圍。
- 讓維運者將這支憑證的 ID 登記到同一筆 `EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT.statusTokenId`。ID 必須與 `requesterTokenId` 不同。沒有登記時，普通 OAuth 或其他工作單的憑證都不能替代。
- `scripts/edgeever-work-item-status-stdio.mjs` 只提供 `get_enrolled_work_item_status`，不收參數。用安全的程序環境設定 `EDGE_EVER_WORK_ITEM_STATUS_ORIGIN`（完整 HTTPS origin）、`..._RECEIPT_ID`、`..._TASK_ID`、`..._VERSION` 與 `..._TOKEN`。它只會 GET 該筆回執的即時狀態，不跟隨轉址、不讀筆記、不領取、不核准、不續跑；Codync 回合中斷後可以重新查。
- `claimed` 表示回執被領取，並不代表 Hermes 已完成。這條唯讀線路不改 Codync 原生指令批准，也沒有替 Hermes 提供單一會話核准權。正式單筆開關、Buzz 備援與兩端實機驗收條件仍適用。
- 在 Codync 使用本機 Command 連接器時，只在已確認獨立的試驗 Bot 接入。Codync 新連接器可能預設對所有 Bot 啟用；尚未確認單一 Bot 範圍前，不新增全域連接器、不輸入憑證。正式接線若需由本人輸入，使用 [Codync 官方的加密憑證欄位](https://www.codync.dev/docs/connectors-and-skills#where-credentials-are-kept)，不要放進聊天、指令或明文設定。先用同一張假單驗證。
- `observedAt` 是該次成功回讀的時間，不是核准、領取或執行時間。唯讀票據逾期或被撤銷後，顯示無法讀取，不可改稱已拒絕或請本人重新核准。JYS 的本機放行紀錄需另行回讀。

## WorkItem 工作流程試點

- 這是工作流程放行，不是原生指令核准。登記採 `mode: "workitem-pilot"`，僅含一張單、版本與摘要碼。擁有者分別建立無筆記本權限、最多一小時的 `workitem:pilot`、`workitem:status` 專用憑證，登記不同的 `requesterTokenId`、`statusTokenId`。一般、舊的或 Codync 唯讀憑證不得領取試點；原生 App 指令與 Buzz 備援維持各自的流程。
- 維運端把 `EDGE_EVER_PILOT_ORIGIN`、`..._RECEIPT_ID`、`..._TASK_ID`、`..._VERSION`、`..._INSTRUCTION_SHA`、`..._JOURNAL`（該筆專用本機 SQLite）及 `..._TOKEN` 放入受保護的程序環境，不傳到對話或日誌。使用支援 `node:sqlite` 的 Node.js 或 Bun 執行 `scripts/edgeever-work-item-pilot-gate.mjs --tick`。也可用 `--watch` 最長十五分鐘，或用不需憑證的 `--status` 唯讀本機狀態。
- 領取前先以 SQLite 保留該筆，兩個程序競爭只會有一個領取者。只有匹配且未過期的本人回執能將本機關卡改成 `released`。中斷、遺失回覆或不一致時顯示 `needs-reconciliation`，不自動重送。關卡只記狀態，不執行指令、不新增任務、不改 App 權限；Codync 可再查但不能領取。正式試點前應先用一張無業務假單實機驗收並核對回退流程。

在 JYS 由本人輸入時，請在受信任的本機終端直接啟動關卡的 `--prompt-once` 模式。只預設非敏感的工作單綁定資料及紀錄檔路徑；核對畫面上的來源、工作單 ID 和版本，再輸入放行端的專用憑證。輸入不顯示，只在該程序中執行一次檢查，不寫入檔案、SQLite、環境變數或日誌。不要放入指令、參數、管線，也不要從 Agent 內啟動。按 Esc、輸入無效或等待超過一分鐘都不送請求。此入口不配置 Codync 的獨立唯讀憑證，也不改原生核准。它無法防範有權監看本機的程式。
