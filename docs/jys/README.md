何時閱讀：在本 Fork（`juyousuo/edgeever`）改程式、開 PR、或同步上游之前。

# 居遊所 Fork 協作文件

本目錄只寫本 Fork 特有、會影響執行或判斷的規則。產品背景仍以根目錄 `README.md` 與 `AGENTS.md` 為準。

## 文件

| 文件 | 何時閱讀 |
| --- | --- |
| [testing.md](testing.md) | 改完程式、準備提交或回報驗證時 |
| [migration-numbering.md](migration-numbering.md) | 新增或檢查 `migrations/` SQL 時 |
| [upstream-sync.md](upstream-sync.md) | 準備對齊 `tianma-if/edgeever` 或處理上游遷移編號時 |
| [public-repo-rules.md](public-repo-rules.md) | 寫入任何會進入本公開庫的檔案或 PR 正文時 |
| 根目錄 `REVIEW.md` | 審查本 Fork 的 PR 時 |

## 使用方式

1. 先讀對應文件的第一行，確認這次工作是否需要它。
2. 只遵守與本次變更有關的規則；不要把本目錄內容複製進產品 README。
3. 根目錄 `AGENTS.md` 仍是官方協作規則。本目錄補充 Fork 閘門，不取代官方規則。
4. 本機可跑 `bun scripts/jys-checks.mjs`；CI 才是主要閘門。文件說明意圖與修復方向。

## 範圍

- 適用分支：`main`、`suncaa-team-prod`，以及指向它們的 PR。
- 不處理上游同步衝突本身；同步衝突另案處理。
- 新文件以繁體中文維護。根目錄 `AGENTS.md` 沒有對應英文檔，因此只加一行指向本索引。
