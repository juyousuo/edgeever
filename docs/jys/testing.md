何時閱讀：改完程式、準備提交，或要在 PR 寫驗證證據時。

# 測試

本倉庫使用 Bun。根目錄 `package.json` 的 `packageManager` 是版本依據。

## 必跑

依變更範圍選擇，不要用「稍後再測」代替證據：

- 文件或 Fork 規則：確認連結可讀，且未寫入內部識別碼。
- Fork 閘門：`bun scripts/jys-checks.mjs`。
- `scripts/`：`bun test scripts/<name>.test.mjs`
- `apps/api`、`apps/web`、`packages/shared`：跑對應目錄既有測試。
- 型別或建置相關：`bun run typecheck`；Web 變更再跑 `bun run build:web`。
- 行動端型別：`bun run typecheck:mobile`。

完整非 E2E 回歸是 `bun run test`。本 Fork 的上游 `test.yml` 只在官方庫 `tianma-if/edgeever` 執行；不要把官方 workflow 被跳過當成已通過。

## 證據

PR 寫實際跑過的指令、修剪後的輸出、以及 commit SHA。修 bug 時另附「拿掉修正後測試失敗」的結果。該還原檢查只作為 PR 證據，不放進 CI 自動跑。

## 不要做的事

- 不要改官方 `test.yml` 的觸發條件來讓 Fork 跑官方 job。
- 沒有 USB 真機時，Android 功能標明真機驗證未完成；禁止用模擬器充數。
