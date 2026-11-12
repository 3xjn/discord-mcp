# Remote HTTP / ChatGPT

Local clients should use stdio. Remote mode is optional and requires Discord and the HTTP server to run on the **same machine**, sharing the runtime directory. A tunnel only exposes the HTTP endpoint; it does not move your Discord session to a server.

## 1. Start a tunnel

With [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), a temporary test tunnel is:

```sh
cloudflared tunnel --url http://127.0.0.1:8787
```

Keep it running and copy its assigned HTTPS URL. For regular use, configure a named tunnel using your own hostname and credentials outside this repository. No Cloudflare configuration or credential file is bundled.

Alternatively, with [Tailscale Funnel](https://tailscale.com/kb/1223/funnel):

```sh
tailscale funnel 8787
```

Use the HTTPS URL it prints. Funnel availability depends on your tailnet's configuration. See the provider's docs for installation and access requirements.

## 2. Start HTTP mode

Set `DISCORD_MCP_PUBLIC_URL` to the tunnel's HTTPS origin (no `/mcp` suffix), then launch the installed server.

PowerShell:

```powershell
$env:DISCORD_MCP_PUBLIC_URL = "https://your-tunnel-host.example"
node "$env:USERPROFILE/.discord-mcp/mcp/server.mjs" --http
```

macOS/Linux:

```sh
DISCORD_MCP_PUBLIC_URL=https://your-tunnel-host.example node ~/.discord-mcp/mcp/server.mjs --http
```

Replace the example hostname with the actual tunnel URL. `DISCORD_MCP_PORT` changes the default `8787`; point the tunnel at the same port. Restart the server if a temporary tunnel URL changes.

The first HTTP launch generates `~/.discord-mcp/mcp-password.txt`. Read that local file privately and enter its password during OAuth login. Or supply `DISCORD_OAUTH_PASSWORD` through your environment. Never commit this password, `bridge.json`, or `oauth-state.json`. Local stdio does not create or require these OAuth files.

HTTP provides OAuth discovery, dynamic registration for HTTPS callbacks on `chatgpt.com`, `chat.openai.com`, and `platform.openai.com`, PKCE S256, rotating refresh tokens, and login rate limiting. Other callback hosts are intentionally refused. Other remote clients must support this flow and an allowed callback, or use stdio locally.

## 3. Connect ChatGPT

Where your account/workspace allows custom MCP apps, enable its developer settings and add a custom MCP connection with URL `https://<your-actual-tunnel-host>/mcp`. Choose OAuth and authenticate using the generated local password. Consult [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) for current UI and account requirements. Both discovery endpoints are hosted at the HTTPS origin; no manual client secret is required.

Keep Discord open and SendToAgent enabled. Approvals still happen inside Discord. Tools send under your own account. A disconnected or denied approval is not permission to retry indefinitely.

Remote attachments use the same one-time upload links as local mode, with the tunnel origin as their base URL. PUT the raw bytes to `upload_url`, then pass `upload_id` to `discord_send_message`. Links expire after 15 minutes and allow one successful upload, with a default maximum of 500 MiB (`DISCORD_MAX_UPLOAD_BYTES`). Tunnel providers and Discord may impose smaller limits. Upload URLs are capabilities: keep them private. Old upload files are pruned after 24 hours when another upload is created.

HTTP writes request method, redacted path, status and timestamp to `~/.discord-mcp/mcp/http.log`. It does not log message arguments, login codes, upload IDs, or authorization headers. `DISCORD_MCP_LOG`, `DISCORD_OAUTH_PASSWORD_FILE`, and `DISCORD_OAUTH_STATE_FILE` override those local file paths.
