// Runs server.mjs over stdio against a fake bridge: node mcp/server.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const dir = mkdtempSync(join(tmpdir(), "discord-mcp-"));
const bridgeFile = join(dir, "bridge.json");
const seen = [];

const bridge = createServer((req, res) => {
    let raw = "";
    req.on("data", d => raw += d).on("end", () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        const { tool } = JSON.parse(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(tool === "discord_send_message" ? { error: "That channel isn't on your allowed list" } : { result: { ok: tool } }));
    });
});
await new Promise(r => bridge.listen(0, "127.0.0.1", r));
writeFileSync(bridgeFile, JSON.stringify({ port: bridge.address().port, token: "secret" }));

const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, DISCORD_MCP_HOME: dir, DISCORD_MCP_LOG: join(dir, "http.log"), DISCORD_BRIDGE_FILE: bridgeFile },
    stdio: ["pipe", "pipe", "inherit"]
});
const pending = new Map();
createInterface({ input: child.stdout }).on("line", l => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
});
let id = 0;
const rpc = (method, params) => new Promise(r => {
    pending.set(++id, r);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});

const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
assert.equal(init.result.protocolVersion, "2025-06-18");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const { result: { tools } } = await rpc("tools/list");
assert.deepEqual(tools.map(t => t.name), ["discord_list_servers", "discord_list_channels", "discord_find_people", "discord_create_upload", "discord_read_messages", "discord_send_message"]);

const ok = await rpc("tools/call", { name: "discord_list_channels", arguments: {} });
assert.equal(JSON.parse(ok.result.content[0].text).ok, "discord_list_channels");
assert.equal(seen[0].auth, "Bearer secret");

const refused = await rpc("tools/call", { name: "discord_send_message", arguments: { channel_id: "1", text: "x" } });
assert.equal(refused.result.isError, true);
assert.match(refused.result.content[0].text, /allowed list/);

assert.equal((await rpc("nope")).error.code, -32601);

bridge.close();
bridge.closeAllConnections();
const closed = await rpc("tools/call", { name: "discord_list_channels", arguments: {} });
assert.equal(closed.result.isError, true, "Discord closed is an error the agent can read");
assert.match(closed.result.content[0].text, /Could not reach Discord/);

rmSync(bridgeFile);
const missing = await rpc("tools/call", { name: "discord_list_channels", arguments: {} });
assert.match(missing.result.content[0].text, /bridge not found/);

child.kill();

const passwordFile = join(dir, "password");
writeFileSync(passwordFile, "right-password");
const startHttpServer = () => spawn(process.execPath, [serverPath, "--http"], {
    env: { ...process.env, DISCORD_MCP_HOME: dir, DISCORD_MCP_LOG: join(dir, "http.log"), DISCORD_BRIDGE_FILE: bridgeFile, DISCORD_OAUTH_PASSWORD_FILE: passwordFile, DISCORD_OAUTH_STATE_FILE: join(dir, "state.json"), DISCORD_MCP_PUBLIC_URL: "https://mcp.test", DISCORD_MCP_PORT: "0", DISCORD_UPLOADS_DIR: join(dir, "uploads"), DISCORD_MAX_UPLOAD_BYTES: "1000" },
    stdio: ["ignore", "ignore", "pipe"]
});
let http = startHttpServer();
const listening = proc => new Promise(r => proc.stderr.once("data", d => r(`http://127.0.0.1:${/listening on (\d+)/.exec(String(d))[1]}`)));
let base = await listening(http);
const postForm = (path, fields) => fetch(base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(fields) });
const postJson = (path, body, token) => fetch(base + path, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
const listTools = { jsonrpc: "2.0", id: 7, method: "tools/list" };

const denied = await postJson("/mcp", listTools);
assert.equal(denied.status, 401, "no token");
assert.match(denied.headers.get("www-authenticate"), /resource_metadata="https:\/\/mcp\.test\/\.well-known\/oauth-protected-resource"/);
assert.equal((await postJson("/mcp", listTools, "made-up")).status, 401, "fake token");
assert.equal((await fetch(`${base}/mcp`)).status, 401, "GET also needs a token");
assert.equal((await postJson("/other", listTools)).status, 404);

assert.equal((await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()).resource, "https://mcp.test/mcp");
const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);

const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
for (const evil of ["https://evil.test/cb", "http://chatgpt.com/cb", "https://chatgpt.com.evil.test/cb", "javascript:alert(1)"])
    assert.equal((await postJson("/register", { redirect_uris: [evil] })).status, 400, `refuses ${evil}`);
assert.equal((await postJson("/register", {})).status, 400, "no redirect");

const registered = await postJson("/register", { client_name: '<script>x</script>', redirect_uris: [redirect] });
assert.equal(registered.status, 201);
const clientId = (await registered.json()).client_id;

const verifier = "a-long-random-pkce-verifier-for-the-test";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const authFields = { client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "xyz" };

const page = await fetch(`${base}/authorize?${new URLSearchParams(authFields)}`);
assert.equal(page.status, 200);
assert.equal(page.headers.get("x-frame-options"), "DENY");
assert.ok(!(await page.text()).includes("<script>x"), "client name is escaped");

assert.equal((await fetch(`${base}/authorize?${new URLSearchParams({ ...authFields, redirect_uri: "https://chatgpt.com/other" })}`)).status, 400, "unregistered redirect");
assert.equal((await fetch(`${base}/authorize?${new URLSearchParams({ ...authFields, code_challenge_method: "plain" })}`)).status, 400, "no plain PKCE");
assert.equal((await postForm("/authorize", { ...authFields, password: "wrong" })).status, 401);

const login = async () => {
    const res = await postForm("/authorize", { ...authFields, password: "right-password" });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location"));
    assert.equal(location.origin + location.pathname, redirect);
    assert.equal(location.searchParams.get("state"), "xyz");
    return location.searchParams.get("code");
};
const tokenFields = code => ({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirect, code, code_verifier: verifier });

const wrongVerifier = await login();
assert.equal((await postForm("/token", { ...tokenFields(wrongVerifier), code_verifier: "nope" })).status, 400, "wrong PKCE");
assert.equal((await postForm("/token", tokenFields(wrongVerifier))).status, 400, "code burned by the failed try");

const code = await login();
const tokens = await (await postForm("/token", tokenFields(code))).json();
assert.equal((await postForm("/token", tokenFields(code))).status, 400, "code works once");

const listed = await (await postJson("/mcp", listTools, tokens.access_token)).json();
assert.equal(listed.id, 7);
assert.equal(listed.result.tools.length, 6);
assert.equal((await postJson("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, tokens.access_token)).status, 202);
const garbage = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}` }, body: "{nope" });
assert.equal((await garbage.json()).error.code, -32700);

const refresh = { grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token };
const renewed = await (await postForm("/token", refresh)).json();
assert.ok(renewed.access_token);
assert.equal((await postForm("/token", refresh)).status, 400, "refresh tokens rotate");
assert.equal((await postForm("/token", { ...refresh, refresh_token: renewed.refresh_token, client_id: "other" })).status, 400, "refresh is bound to its client");

const onDisk = readFileSync(join(dir, "state.json"), "utf8");
assert.ok(!onDisk.includes(renewed.access_token) && !onDisk.includes(renewed.refresh_token), "tokens are stored hashed");

http.kill();
http = startHttpServer();
base = await listening(http);
assert.equal((await postJson("/mcp", listTools, renewed.access_token)).status, 200, "logins survive a restart");

const createUpload = async filename => {
    const res = await (await postJson("/mcp", { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "discord_create_upload", arguments: { filename } } }, renewed.access_token)).json();
    return JSON.parse(res.result.content[0].text);
};
const putTo = (id, body, method = "PUT") => fetch(`${base}/upload/${id}`, { method, body });

const made = await createUpload("../../evil name.zip");
assert.equal(made.upload_url, `https://mcp.test/upload/${made.upload_id}`);
const madeName = JSON.parse(readFileSync(join(dir, "uploads", `${made.upload_id}.json`), "utf8")).filename;
assert.ok(!/[\\/]/.test(madeName), "no path separators reach the filename");
assert.equal((await fetch(`${base}/upload/${made.upload_id}`)).status, 405, "GET can't read an upload back");
assert.equal((await putTo("0".repeat(32), "x")).status, 404, "unknown link");
assert.equal((await fetch(`${base}/upload/not-hex`, { method: "PUT", body: "x" })).status, 404, "bad IDs get no upload route");
assert.equal((await putTo(made.upload_id, "")).status, 400, "empty file");
const tooBig = await createUpload("big.zip");
assert.equal((await putTo(tooBig.upload_id, "x".repeat(1001))).status, 413);
assert.equal((await putTo(made.upload_id, "zip-bytes")).status, 200);
assert.equal(readFileSync(join(dir, "uploads", `${made.upload_id}.bin`), "utf8"), "zip-bytes");
assert.equal(JSON.parse(readFileSync(join(dir, "uploads", `${made.upload_id}.json`), "utf8")).size, 9);
assert.equal((await putTo(made.upload_id, "again")).status, 410, "links work once");
assert.equal(readFileSync(join(dir, "uploads", `${made.upload_id}.bin`), "utf8"), "zip-bytes", "first upload is kept");
const expired = await createUpload("old.zip");
writeFileSync(join(dir, "uploads", `${expired.upload_id}.json`), JSON.stringify({ filename: "old.zip", expires: Date.now() - 1 }));
assert.equal((await putTo(expired.upload_id, "x")).status, 410, "expired link");

for (let i = 0; i < 5; i++) await postForm("/authorize", { ...authFields, password: "wrong" });
assert.equal((await postForm("/authorize", { ...authFields, password: "right-password" })).status, 429, "locked out after repeated failures");
http.kill();

rmSync(dir, { recursive: true, force: true });
console.log("server ok");
