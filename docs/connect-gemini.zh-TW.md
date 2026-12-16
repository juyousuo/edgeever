# 把 EdgeEver 接到 Gemini

在 Gemini 網頁版加入 EdgeEver 後，可以直接在對話裡查詢和新增筆記。登入用 OAuth，不用準備 API key。OAuth 的運作方式和允許的回呼網址，見 [mcp-oauth.zh-TW.md](mcp-oauth.zh-TW.md)。

## 開始之前

- EdgeEver 要部署到包含 [PR #25](https://github.com/juyousuo/edgeever/pull/25) 的版本。較舊的版本會拒絕 Gemini。
- Gemini 用個人 Google 帳號登入，並開啟歷史記錄。
- Google 的說明寫自訂應用程式限 18 歲以上、美國地區、英文對話。2026-12-17 實測，中文對話可以用。

## 連線（只要做一次）

1. 打開 <https://gemini.google.com/customize/connectors>，按「＋ 自訂」。
2. 「MCP 伺服器網址」填 `https://edgeever.benagent.workers.dev/mcp`。用戶端 ID 和用戶端密鑰**留空**，按「繼續」。
3. 看完說明，勾選接受風險，按「連結」。
4. 在跳出的 EdgeEver 授權頁輸入 EdgeEver 的帳號和密碼。這個瀏覽器已經登入的話不用輸入。帳號開了兩步驟驗證時，要先在同一個瀏覽器登入 EdgeEver。
5. 選權限。預設是「讀取和寫入」，只想讓 Gemini 查資料就選「只能讀取」。
6. 按「核准」，再按「回到 Gemini」。

連好後，連接器頁會出現「Edgeever」，點進去看得到工具清單。

## 使用

1. 在輸入框打 `@Edgeever`，**從跳出的選單點選它**。變成粗體的「Edgeever」才算選到，只打字或直接貼上不算。
2. 接著打要問的事。
3. Gemini 詢問能不能使用工具時，按「允許」。

每次都詢問太麻煩時，到連接器頁的「Edgeever」調整「唯讀」那組的設定。寫入那組建議保留「一律詢問」，因為筆記可能是多個 agent 共用的。

## 測試

**讀取**：選好 `@Edgeever`，再貼：

```
用 get_workspace_stats 查我的 EdgeEver，告訴我有幾則使用中的筆記、幾個筆記本。
```

把數字和 EdgeEver 裡的對照，一致就代表真的讀到資料。

**寫入**（待確認，尚未實測）：選好 `@Edgeever`，再貼：

```
在「等待分类」筆記本新增一則筆記，標題「[TEST] Gemini 連線」，內容「Gemini 寫入測試」。
```

到 EdgeEver 確認筆記有出現，再把它丟進垃圾桶。

## 出問題時

| 狀況 | 原因 | 處理 |
| --- | --- | --- |
| Gemini 說沒連上 EdgeEver，或沒有 `get_workspace_stats` 工具 | 訊息裡沒有選到連接器 | 重打 `@Edgeever`，從選單點選 |
| 「Google 重新導向網址遭這個伺服器拒絕」 | EdgeEver 版本太舊，不接受 Gemini 的回呼網址或註冊方式 | 更新到包含 PR #25 的版本並重新部署 |
| `/oauth/register` 回 429 `Too many registered clients` | 註冊的用戶端達到 1000 個上限 | 清掉 `oauth_clients` 裡不用的用戶端。PR #25 之後，重複註冊不再佔名額 |
| 選了連接器還是沒反應 | 中文對話可能不穩定，或歷史記錄關閉 | 改用英文問，並確認歷史記錄已開啟 |

對話上如果掛著電腦名稱的標籤（Gemini 的遠端任務功能），不影響 EdgeEver，可以不管。

## 改權限或中斷連線

- **改權限**：在 EdgeEver 的 API token 清單刪掉「Google (OAuth)」，到 Gemini 重新連結，再選一次權限。
- **中斷連線**：在 Gemini 連接器頁的「Edgeever」按「取消連結」，並在 EdgeEver 的 API token 清單刪掉「Google (OAuth)」。

## 參考

- [Google：連結自訂應用程式](https://support.google.com/gemini?p=lm_custom_connections)
- [Google：OAuth 2.1 implementation guide](https://developers.google.com/connected-apps/mcp/oauth)
