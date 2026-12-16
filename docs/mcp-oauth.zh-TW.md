# 用 OAuth 把 EdgeEver 接到 Claude 自訂連接器

Claude 的自訂連接器（Settings > Connectors > Add custom connector）只接受 OAuth，不能直接填 API key。這個改動讓 EdgeEver 的 `/mcp` 同時支援兩種登入：

- **API key（Bearer token）**：照舊。其他 agent 現在用的 key 不用改。
- **OAuth 2.1**：給 Claude 這類只會 OAuth 的 MCP 用戶端。用動態註冊（DCR）和 PKCE（S256）。

## 怎麼運作

1. 用戶端打 `/mcp` 沒帶 token，會收到 401，`WWW-Authenticate` 裡指向 `/.well-known/oauth-protected-resource/mcp`。
2. 用戶端讀 `/.well-known/oauth-authorization-server`，再到 `/oauth/register` 註冊。
3. 你的瀏覽器會開 `/oauth/authorize` 授權頁。
   - 這個瀏覽器已經登入 EdgeEver：直接按「核准」。
   - 沒登入：輸入 EdgeEver 的帳號和密碼。錯誤次數限制和一般登入一樣。
   - 可以選「讀取和寫入」或「只能讀取」。
4. 用戶端拿授權碼到 `/oauth/token` 換 token。

換到的 token 就是一把普通的 EdgeEver API token，會出現在 API token 清單裡，名稱是「用戶端名稱 (OAuth)」。清單不會顯示它的值。要撤銷，就在清單裡刪掉。

## 新增的東西

- 資料表：`oauth_clients`、`oauth_authorization_codes`（migration `0116_mcp_oauth.sql`）。
- 路由：`/.well-known/oauth-protected-resource[/mcp]`、`/.well-known/oauth-authorization-server[/mcp]`、`/oauth/register`、`/oauth/authorize`、`/oauth/token`。
- `wrangler.toml` 的 `run_worker_first` 和 `apps/api/src/app-paths.ts` 加了 `/oauth/*`，不然會被網頁前端接走。`/.well-known/` 的兩個 OAuth 路徑原本就由 Worker 處理，現在改成回真正的資料。
- 帳號開了兩步驟驗證（TOTP）時，授權頁不收帳號密碼，要先在同一個瀏覽器登入 EdgeEver 再核准。
- **不需要**新的 Worker secret、KV 或其他 binding。

允許的回呼網址（redirect URI）：

- `https://claude.ai/api/mcp/auth_callback`
- `https://claude.com/api/mcp/auth_callback`
- 本機 `http://localhost:*`、`http://127.0.0.1:*`（Claude Code 用）
- Gemini 自訂應用程式：`https://oauth-redirect{,-sandbox,-test}.googleusercontent.com/{r,a}/user_bound_custom-mcp-*`。同主機的其他路徑會轉到任意 Google Cloud 專案，所以不放行。

同名稱、同回呼網址重複註冊時，會拿回原本的 client_id，不會新增一筆。上限 1000 以不重複的用戶端計算。

其他用戶端要用別的回呼網址時，在 Worker 加變數 `EDGE_EVER_OAUTH_REDIRECT_URIS`，用逗號分隔完整網址。

## 部署步驟

用你上次部署 EdgeEver 的同一種方式：

**A. Cloudflare Workers Builds 接著這個 repo**
合併進 `main` 後會自動建置。建置指令 `bun run deploy:cloudflare-builds` 會先套用 D1 migration，再部署。

**B. 在自己電腦用指令部署**

```bash
bun install
bun run deploy
```

`bun run deploy` 會依序：建置 → 套用遠端 D1 migration（`0116_mcp_oauth.sql`）→ 部署 Worker → 驗證。

## 部署後檢查

```bash
curl -s https://edgeever.benagent.workers.dev/.well-known/oauth-protected-resource/mcp
```

應該看到 `"resource": "https://edgeever.benagent.workers.dev/mcp"`。

## 在 Claude 加連接器

1. Settings > Connectors > Add custom connector。
2. 網址填 `https://edgeever.benagent.workers.dev/mcp`。OAuth Client ID 和 Secret 留空。
3. 按 Connect，在跳出的 EdgeEver 授權頁核准。

## 在 Gemini 加連接器

步驟、測試和排錯見 [connect-gemini.zh-TW.md](connect-gemini.zh-TW.md)。

## 回復

要拿掉 OAuth：還原這個 PR 再部署一次。新加的兩張表留著不影響任何東西。已發出的 OAuth token 在 API token 清單刪掉即可。
