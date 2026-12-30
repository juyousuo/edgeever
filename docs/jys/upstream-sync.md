何時閱讀：準備對齊上游 `tianma-if/edgeever`，或懷疑 Fork 遷移編號已落後、撞號時。

# 上游同步

本 Fork 的產品程式來自上游。同步機制沿用既有 Fork + Workers Builds 流程，見 `scripts/prepare-upstream-sync.mjs` 與 `.github/workflows/sync-edgeever-upstream.yml`。

## 開始前

1. `git fetch upstream main`（若尚無 remote：`git remote add upstream https://github.com/tianma-if/edgeever.git`）。
2. 比較 `migrations/`：同號不同檔即為衝突。
3. 確認 `wrangler.toml` 仍有 `keep_vars = true`，避免部署時清掉儀表板變數。
4. 同步衝突另案處理。功能 PR 不要順便做 merge、rebase 或改寫上游同步腳本。

## 不要做的事

- 不要為了通過檢查而修改已執行的舊 Migration。
- 不要改官方 `.github/workflows/test.yml` 的觸發或 `if:` 條件。
- 不要把內部工作區連結、內部頁面 ID、或派工內容寫進公開同步說明。

## 同步之後

跑與變更目錄對應的測試，並確認遷移檢查能讀到 `upstream/main`。若 fetch 失敗，先修好 remote 與網路，再重跑檢查。
