何時閱讀：新增 `migrations/` SQL，或檢查遷移編號是否重複、是否撞上上游時。

# 遷移編號

資料庫或種子變更時，只新增遞增編號 SQL，禁止修改已執行的舊 Migration。這與根目錄 `AGENTS.md` 一致。

## 規則

1. 檔名格式：`NNNN_description.sql`，`NNNN` 為四位數字。
2. 本 Fork 內同一編號只能有一個檔。
3. 新編號必須大於本 Fork 現有最大號，也必須大於 `upstream/main`（`tianma-if/edgeever`）現有最大號。
4. 若上游已使用某個編號，Fork 不得再用同一編號放不同檔名。

## 目前已知衝突

本 Fork 的 `main` 目前同時存在：

- `0116_mcp_oauth.sql` 與 `0116_table_row_pages.sql`
- `0118_work_item_approvals.sql` 與 `0118_resource_download_tokens.sql`

另外 `0119`–`0124` 的 Fork 檔名與上游同號檔不同。這些檔已在 Fork 部署使用，重新編號是獨立的高風險工作，不在本協作重構範圍內。暫時例外與原因寫在 `scripts/jys-checks-exceptions.json`。

## 修復

- 重複或撞號：不要改舊檔內容來「擠」編號。新增遷移時改用下一個未使用且高於雙方最大號的編號。
- 已套用的衝突檔：先停下來，另開遷移修復方案；不要在功能 PR 裡默默改名。
