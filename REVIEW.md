何時閱讀：審查本 Fork 的 PR、或準備提出審查意見時。

# 審查規則

只報會影響正確性、安全、部署或公開庫規則的問題。命名、排版、語氣等吹毛求疵略過。

每則問題必須同時寫出 `file:line` 與觸發條件。沒有這兩項就不要送出。

## 問題類型

1. **遷移編號重複或撞上游**  
   觸發：PR 新增或改名 `migrations/*.sql`，或審查發現同號多檔。  
   依據：`migrations/0116_mcp_oauth.sql:1`、`migrations/0118_work_item_approvals.sql:1`、`scripts/jys-checks.mjs:1`。  
   已套用的舊衝突若只出現在例外清單，不要在功能 PR 要求默默改名。

2. **公開庫洩漏**  
   觸發：公開檔或 PR 正文出現內部頁面 ID、私人連結、派工內容，或禁用的內部標記。  
   依據：`docs/jys/public-repo-rules.md:1`、`scripts/jys-checks.mjs:1`。

3. **部署會清掉儀表板變數**  
   觸發：`wrangler.toml` 缺少頂層 `keep_vars = true`。  
   依據：`wrangler.toml:4`。

4. **Fork 新增的 Web 檔寫死顏色**  
   觸發：相對 `upstream/main` 為新增的 `apps/web` 檔出現 hex/rgb/hsl。  
   依據：`scripts/jys-checks.mjs:1`。不要要求重構上游 token 或既有樣式層。

5. **缺少驗證證據**  
   觸發：PR 沒有實際指令、修剪輸出或 commit SHA；修 bug 卻沒有「拿掉修正後測試失敗」。  
   依據：`.github/pull_request_template.md:29`。還原檢查只作為 PR 證據，不要求 CI 自動執行。

6. **改到官方測試閘門或上游同步衝突**  
   觸發：PR 修改 `.github/workflows/test.yml` 的觸發或 `if:`，或把同步衝突修補混進功能變更。  
   依據：`.github/workflows/test.yml:30`、`docs/jys/upstream-sync.md:1`。

## 不要做的事

- 不要因為官方 `test.yml` 在本 Fork 被跳過，就當成測試已通過。
- 不要在審查裡要求合併；合併由維護者決定。
