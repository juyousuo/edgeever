# Gemini 接入方式：EdgeEver 和 GitHub

在 Gemini 加入自訂連接器後，可以直接在對話裡查 EdgeEver 筆記和 GitHub repo。連接器在電腦網頁版設定一次，手機的 Gemini 也能用。

| 要接的服務 | MCP 伺服器網址 | 用戶端 ID 和密鑰 |
| --- | --- | --- |
| [EdgeEver](#接-edgeever) | `https://edgeever.benagent.workers.dev/mcp` | 留空 |
| [EdgeEver 團隊站](#接-edgeever-團隊站) | 向站台管理者索取，結尾是 `/mcp` | 留空 |
| [GitHub（唯讀）](#接-github) | `https://api.githubcopilot.com/mcp/readonly` | 要先在 GitHub 建立 |

## 開始之前

- Gemini 用個人 Google 帳號登入，並開啟歷史記錄。
- Google 的說明寫自訂應用程式限 18 歲以上、美國地區、英文對話。2026-12-17 實測，中文對話可以用。
- 密碼和密鑰一律自己輸入，不要貼進任何 AI 對話。

## 接 EdgeEver

站台要部署到包含 [PR #25](https://github.com/juyousuo/edgeever/pull/25) 的版本，較舊的版本會拒絕 Gemini。OAuth 的運作方式見 [mcp-oauth.zh-TW.md](mcp-oauth.zh-TW.md)。

1. 用電腦打開 <https://gemini.google.com/customize/connectors>，按「＋ 自訂」。
2. 「MCP 伺服器網址」填 `https://edgeever.benagent.workers.dev/mcp`。用戶端 ID 和用戶端密鑰**留空**，按「繼續」。
3. 看完說明，勾選接受風險，按「連結」。
4. 在跳出的 EdgeEver 授權頁輸入 EdgeEver 的帳號和密碼。這個瀏覽器已經登入的話不用輸入。帳號開了兩步驟驗證時，要先在同一個瀏覽器登入 EdgeEver。
5. 選權限。預設是「讀取和寫入」，只想讓 Gemini 查資料就選「只能讀取」。
6. 按「核准」，再按「回到 Gemini」。

連好後，連接器頁會出現「Edgeever」。

### 接 EdgeEver 團隊站

步驟相同，第 2 步改填團隊站的網址，第 4 步用**團隊站的帳號**登入。

- 每個帳號有自己的工作區，Gemini 只看得到登入那個帳號的筆記。
- 站內分享過來的筆記，從 Gemini 讀不讀得到：待確認。
- 團隊站如果是手動部署，合併到 `main` 不會自動更新。重新部署前先拉最新的 `main`，以免蓋掉 PR #25 的修正。

## 接 GitHub

用 GitHub 官方的 MCP 伺服器。Gemini 內建的「GitHub」是另一個功能，只能把單一 repo 匯入對話，看不到 PR 和 commit。2026-12-17 實測，內建功能只列得出檔名，讀不到檔案內容。

### 先決定能不能接受這個授權範圍

唯讀網址只給 Gemini 讀取、列出、搜尋的工具，不能改 repo。但存在 Google 那邊的**權杖本身有寫入權限**，因為 GitHub 的 OAuth 應用程式沒有「只能讀私人 repo」的選項。實際授權的範圍：

- 所有私人 repo 和專案看板的完整控制
- 建立 gist、上傳套件
- 讀取通知、信箱、個人資料和組織成員

不能接受就不要接。

### 步驟

1. 用電腦打開 <https://gemini.google.com/customize/connectors>，按「＋ 自訂」。
2. 「MCP 伺服器網址」填 `https://api.githubcopilot.com/mcp/readonly`。
3. 展開「其他設定」，按「複製重新導向 URI」。**這個視窗先不要關**。
4. 另開分頁到 <https://github.com/settings/applications/new>，填：
   - Application name：`Gemini MCP Connector`
   - Homepage URL：`https://gemini.google.com`
   - Redirect URI：貼上剛才複製的網址。不要勾「Allow wildcard matching」。
   - 「Expire user access tokens」保持勾選。
5. 按「Register application」，再按「Generate a new client secret」。密鑰只顯示一次。
6. 回到 Gemini，填入用戶端 ID（Client ID）和用戶端密鑰，按「繼續」。
7. 勾選接受風險，按「連結」，在 GitHub 頁面看過授權範圍後按授權。

連好後，連接器頁會出現「GitHub MCP Server」。組織的 repo 可能要由組織擁有者核准這個應用程式才讀得到。

## 使用

1. 在輸入框打 `@`，**從跳出的選單點選連接器**。變成粗體才算選到，只打字或直接貼上不算。
2. 接著打要問的事。
3. Gemini 詢問能不能使用工具時，按「允許」。

| 選單上的名稱 | 用途 |
| --- | --- |
| `@Edgeever` | EdgeEver 筆記。接了多個站時，依名稱分辨 |
| `@GitHub MCP Server` | 查 repo、commit、PR、issue |

每次都詢問太麻煩時，到連接器頁調整該連接器的設定。EdgeEver 的寫入那組建議保留「一律詢問」，因為筆記可能是多個 agent 共用的。

## 測試

先選好連接器，再貼下面的句子。把答案和原本的服務對照，一致才算真的讀到。

| 項目 | 句子 | 2026-12-17 實測 |
| --- | --- | --- |
| EdgeEver 讀取 | `用 get_workspace_stats 查我的 EdgeEver，告訴我有幾則使用中的筆記、幾個筆記本。` | 成功 |
| EdgeEver 寫入 | `新增一則筆記，標題「[TEST] Gemini 連線」，內容「Gemini 寫入測試」。` | 待確認 |
| GitHub 查 repo 和 commit | `裡面有哪些 repo？` | 手機成功，電腦網頁版失敗 |
| GitHub 讀檔案內容 | `讀取 juyousuo/edgeever 的 docs/mcp-oauth.zh-TW.md，列出所有標題。` | 待確認 |

寫入測試做完，到 EdgeEver 把測試筆記丟進垃圾桶。

## 出問題時

| 狀況 | 原因 | 處理 |
| --- | --- | --- |
| Gemini 說沒連上，或沒有對應的工具 | 訊息裡沒有選到連接器 | 重打 `@`，從選單點選 |
| GitHub 停在「正在連接」，或回「I seem to be encountering an error」 | 待確認。電腦網頁版測 4 次都這樣，同時間 EdgeEver 正常 | 改用手機的 Gemini |
| 「Google 重新導向網址遭這個伺服器拒絕」 | EdgeEver 版本太舊，不接受 Gemini 的回呼網址或註冊方式 | 更新到包含 PR #25 的版本並重新部署 |
| `/oauth/register` 回 429 `Too many registered clients` | 註冊的用戶端達到 1000 個上限 | 清掉 `oauth_clients` 裡不用的用戶端。PR #25 之後，重複註冊不再佔名額 |
| 選了連接器還是沒反應 | 中文對話可能不穩定，或歷史記錄關閉 | 改用英文問，並確認歷史記錄已開啟 |

對話上如果掛著電腦名稱的標籤（Gemini 的遠端任務功能），不影響連接器，可以不管。

## 改權限或中斷連線

- **EdgeEver 改權限**：在 EdgeEver 的 API token 清單刪掉「Google (OAuth)」，到 Gemini 重新連結，再選一次權限。
- **EdgeEver 中斷**：在 Gemini 連接器頁按「取消連結」，並在 EdgeEver 的 API token 清單刪掉「Google (OAuth)」。
- **GitHub 中斷**：在 Gemini 連接器頁按「取消連結」，並到 <https://github.com/settings/applications> 的「Authorized OAuth Apps」撤銷「Gemini MCP Connector」。

## 參考

- [Google：連結自訂應用程式](https://support.google.com/gemini?p=lm_custom_connections)
- [Google：OAuth 2.1 implementation guide](https://developers.google.com/connected-apps/mcp/oauth)
- [GitHub：Remote MCP Server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md)
- [GitHub：OAuth 應用程式的權限範圍](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)
