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

以擁有者登入網頁後，開啟 **設定 → MCP → WorkItem 短效憑證**。填寫可辨識的標籤，分別為兩種用途各簽發一次。每枚有效 30 分鐘，憑證值只在當次視窗可見；清單只顯示 ID 與到期時間，不可找回憑證值。發證結果不明時先查清單，撤銷未使用的憑證再重辦。綁定只填 ID，不能填憑證值；憑證值只由本人填入核准的本機安全輸入或已隔離的客戶端憑證庫。簽發不會啟用試點、修改綁定或核准原生操作。

- 這是工作流程放行，不是原生指令核准。登記採 `mode: "workitem-pilot"`，僅含一張單、版本與摘要碼。擁有者分別建立無筆記本權限、最多一小時的 `workitem:pilot`、`workitem:status` 專用憑證，登記不同的 `requesterTokenId`、`statusTokenId`。一般、舊的或 Codync 唯讀憑證不得領取試點；原生 App 指令與 Buzz 備援維持各自的流程。
- 維運端把 `EDGE_EVER_PILOT_ORIGIN`、`..._RECEIPT_ID`、`..._TASK_ID`、`..._VERSION`、`..._INSTRUCTION_SHA`、`..._JOURNAL`（該筆專用本機 SQLite）及 `..._TOKEN` 放入受保護的程序環境，不傳到對話或日誌。使用支援 `node:sqlite` 的 Node.js 或 Bun 執行 `scripts/edgeever-work-item-pilot-gate.mjs --tick`。也可用 `--watch` 最長十五分鐘，或用不需憑證的 `--status` 唯讀本機狀態。
- 領取前先以 SQLite 保留該筆，兩個程序競爭只會有一個領取者。只有匹配且未過期的本人回執能將本機關卡改成 `released`。中斷、遺失回覆或不一致時顯示 `needs-reconciliation`，不自動重送。關卡只記狀態，不執行指令、不新增任務、不改 App 權限；Codync 可再查但不能領取。正式試點前應先用一張無業務假單實機驗收並核對回退流程。

在 JYS 由本人輸入時，請在受信任的本機終端直接啟動關卡的 `--prompt-once` 模式。只預設非敏感的工作單綁定資料及紀錄檔路徑；核對畫面上的來源、工作單 ID 和版本，再輸入放行端的專用憑證。輸入不顯示，只在該程序中執行一次檢查，不寫入檔案、SQLite、環境變數或日誌。不要放入指令、參數、管線，也不要從 Agent 內啟動。按 Esc、輸入無效或等待超過一分鐘都不送請求。此入口不配置 Codync 的獨立唯讀憑證，也不改原生核准。它無法防範有權監看本機的程式。

## 候選：同一筆 Hermes 原生請求，共用本人核准頁

兩套實際 App 通過私人假單驗收前，不要接真實業務。使用獨立的
`hermes-native-once` 登記，不改既有流程試點與 Buzz。擁有者簽發的工作端
僅有 `workitem:hermes-native`，Codync 仍只有 `workitem:status`。唯讀、
舊試點或通用 API／OAuth 憑證均不能領取原生回執。登記超過五分鐘或已過期，
服務不接受。

隔離主機使用 Hermes 官方的核准傳輸介面。`hermes_exact_owner_transport.py`
從主機觀察事件確認等待中的原生請求、原會話及已人工覆核的動作摘要碼。
維運者須把這次請求的綁定碼、擁有者、工作單版次與期限登記到原有機制，
不能由工作單自動登記。`hermes_exact_owner_exchange.py` 只對指定 HTTPS
來源建立一次，兩端顯示同一個擁有者網址，唯讀等候；只有收到符合該筆的
本人決定才領取一次。不會安裝外掛、索取主機級票據或傳送指令內容。
逾期與結果不明均不放行、不重送，也不把同一筆改由 Buzz 放行。

Codync 的隔離唯讀接線可明確設定
`EDGE_EVER_WORK_ITEM_STATUS_APPROVAL_VIEW=hermes-native-once`，在等待期間顯示
本人核准網址。連結不是憑證；只有擁有者能在 EdgeEver 決定，Codync 不送
核准請求。隔離實機仍需另接可信登記回讀、安全輸入和兩端實際顯示。
這份變更不會開通正式站、現有 Bot 或既有設定。

實機驗收：兩套 App 打開同一張無害假單，由本人只點一次；兩邊都顯示決定，
而原 Hermes 任務只留下 1 次測試續跑標記。另驗拒絕、逾期、錯單、重點及
回應遺失。已領回執不代表已續跑。復原時先核對原請求與回執，再停隔離接線、
撤登記及撤銷未用憑證；未登記工作仍照原本的 Buzz 流程。

### 原生逐筆接單（選擇啟用，無須逐筆部署）

固定測試登錄和逐筆接單不可同時開啟。保留精確 HTTPS 網址
`EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN`，移除 `EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT`，
將 `EDGE_EVER_WORK_ITEM_NATIVE_LANE` 設為只含 `workspaceId`、`ownerId` 和
`laneId` 的 JSON；都不是 Token。維持 Workers Builds 部署方式，migration 0119
只新增表和索引。回歸測試和指定實機入口驗證完成前不要開啟。復原時取消設定
lane 或回到原 Worker 版本，不修改既有 Buzz 路徑。

登入擁有者網頁後，開啟 `/api/v1/work-item-approvals/lane`，把同一工作區內
兩枚仍有效的 Hermes 原生請求憑證、Codync 唯讀憑證的**公開 ID**配對，不填
Token 值。憑證輪替不需部署，換綁會讓舊配對的未領取請求失效，不移轉核准。
過時表單、混用用途、撤銷／過期或有筆記本存取能力的憑證一律拒絕。仍保留
短效期限。也可不用配對頁，而由維運者額外在 JSON 固定
`requesterTokenId` 和 `statusTokenId`。

原生端每次提交確切的工作單、版本、摘要碼、已遮蔽的核准說明，以及不超過
五分鐘的到期時間。同組只允許一張進行中。完全相同的重送回傳同一張回執，
不延長時間；改範圍、說明或期限不是重送。只有原本站內的擁有者能決定；
Codync 只能查詢，不能建立、核准或領取。已領取不代表工作已完成，須另驗
原生端結果。

`NativeLaneTransport` 與 `NativeLaneExchange` 是明示選用的主機端元件。
只能裝在擁有者管理的獨立 Hermes 設定檔，由宿主限定會話，並從作業系統
安全儲存載入憑證。不傳任意聊天歷史，Codync 只讀原本那張回執。不可繞開
原生關卡，或在領取結果不明時換管道重試。Hermes 不支援自訂傳輸的工具類型
維持原樣；API 與原廠合約測試通過，不代表已接上日用兩端或已部署。

日用入口可書籤化：兩個 App 開同一個擁有者專用 `/api/v1/work-item-approvals/lane`，登入後只出現現行配對「目前待核准」那一筆連結；GET 不代表核准，Codync 的讀取憑證不能列出或開啟擁有者頁。過期、已決定、已撤銷的申請端或舊配對都不會出現可核准連結。

Workers Builds 從**當前實際分流的 Worker 版本**保留這兩個既有非機密設定；不會從草稿版、固定試點、一般設定或未啟用的 Worker 繼承。各活躍版本設定不一致就保留現行部署不繼續。要關閉，先在正式部署移除這兩個變數，或在該環境把 `EDGE_EVER_DISABLE_MANAGED_WORK_ITEM_LANE=true` 隨正常部署使用。配對憑證仍有期限，本變更不做自動發證或放寬期限，也不變更 Hermes 的一般工具核准關卡、Codync Bot 或 Buzz。

給日用宿主：`DailyNativeLane` 只接認證的本機 `gui` 或 `acp` viewer（由宿主端提供原主設定檔、session key 和具一次核准權的 viewer admission；禁止拿客戶端自報標籤當作身分）。先各用現有短效憑證唯讀探測配對：失敗且尚未建單才可透過原廠 `transport_fallback: builtin` 回原流程。發過建單請求、領取結果不明、本人拒絕／到期，一律不再送 Buzz 或重試同一動作。程式不替其他 profiles、遠端聊天、排程與代理子程序作決定。原廠不提供自訂傳輸的一般工具核准，仍由原廠原流程處理；正式切換前需在實際的日用兩端核對通知、同筆領取、到期和回退，不能用隔離測試當作已切換。

## JYS Windows 日用裝置配對

從 Muse 或其他外部應用開啟時，使用同一個 EdgeEver 正式站首頁的 `/?open=work-item-approval`。瀏覽器沒有登入時先完成原有登入（含必要的二次驗證），接著才前往本人逐筆核准頁。`/api/v1/work-item-approvals/lane` 仍是受保護的頁面，未登入直開會收到 401；新入口不代核准、不改權限，也不用把 Token 放在網址裡。

本模式不用短效測試 Token 好幾次。每個用戶端各有一把 Ed25519 裝置金鑰：私鑰使用 Windows DPAPI（目前登入使用者）加密放在本機，只匯出公鑰。Hermes 只可建立、查看和領取已由本人核准的那筆；Codync 只能查確切回執和回傳同一個私有入口，不可核准。仍需本人對每筆在 EdgeEver 按一次。簽章涵蓋 HTTPS 網址、方法、內容類型、本文摘要、時間、nonce 和裝置 ID；寫入證明在有效窗內不可重播。撤銷、更換或擁有者失去權限會讓舊裝置不能操作。有新的日用配對後，原本的測試配對不會被復活。未配對時仍維持舊功能。這不是一般用途 OAuth，憑證不能存取 Wiki、MCP 或一般 API。**同一 Windows 使用者下的程序屬同一信任邊界；DPAPI 不隔離彼此。不要把不受信任的 Bot shell 放進同一 Windows 帳號。**

1. 在 JYS 使用已驗證版本，先把套件打包到新的獨立資料夾：`node scripts/package-jys-edgeever-daily.mjs <絕對路徑>/jys-edgeever-daily-staged`。在套件資料夾中，分別執行 `node edgeever-work-item-device-windows.mjs init hermes` 和 `node edgeever-work-item-device-windows.mjs init codync`。重跑只讀回原公鑰、不換私鑰、不自行登記。
2. 擁有者重新登入正式 EdgeEver，10 分鐘內到 `/api/v1/work-item-approvals/lane/devices` 把兩枚公鑰分別填入對應欄位。只貼輸出的 `publicKey`（43 字元），不要傳私鑰。撤銷入口在同頁，無須重發測試 Token。初次配對與換綁有稽核紀錄。
3. Hermes 宿主以經驗證的原廠外掛方式，只把套件安裝到明確指定的 JYS 日用 profile。私有裝置資料夾 `%LOCALAPPDATA%/JYS-EdgeEver-Device/hermes-profile.json` 只保存 `origin`、`workspaceId`、`ownerId`、`home`（該 profile 的完整路徑）、`node`（受信任的 Node.exe 絕對路徑），都不是密鑰。以原廠方式明確選擇 `security.approval.transport = jys-workitem-once`、`security.approval.transport_fallback = builtin`；先核對既有模式、版本與在途工作，不用全域覆蓋。裝置預檢失敗且尚未送出請求才回原流程；送出後拒絕、逾期或不確定不能再走第二條路。
4. Codync 只在指定日用 Bot 加上本機 Command 連接器：`"<Node.exe>" "<套件絕對路徑>/edgeever-work-item-device-windows.mjs" codync-stdio "<正式 HTTPS origin>"`。不輸入任何金鑰，不套用其他 Bot。它可以查看原 Hermes 送出的同一張回執，或開啟共用擁有者核准頁。進入實機驗收後才切入日用流量：從兩個實際視窗各以已配對的裝置連線，逐筆檢查有新視窗也不必重新配對；用一筆無害動作確認本人一次核准、一次續跑、Codync 只讀回執、撤銷／送件失敗回退。
5. 仍保留原廠不支援自訂傳輸的一般工具核准，不修改 ACP 權限對話或原廠簽署的 AppX，不會關掉 Buzz。遇到不支援的核准類型不算全切。要回復，先在本人頁撤銷裝置，再退回該 profile 的原核准設定、移除該 Bot 的連接器。不要以降版來回復舊測試配對；舊配對已在正式配對時原子移除。
