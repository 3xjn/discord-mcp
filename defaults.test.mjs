import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("fresh HTTP home generates a password, advertises loopback, and accepts an env password", { timeout: 15000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "discord-http-default-"));
    let child;
    const run = async password => {
        const env = { ...process.env, DISCORD_MCP_HOME: dir, DISCORD_MCP_PORT: "0" };
        for (const key of ["DISCORD_MCP_PUBLIC_URL", "DISCORD_OAUTH_PASSWORD", "DISCORD_OAUTH_PASSWORD_FILE", "DISCORD_OAUTH_STATE_FILE", "DISCORD_MCP_LOG", "DISCORD_UPLOADS_DIR"]) delete env[key];
        if (password) env.DISCORD_OAUTH_PASSWORD = password;
        child = spawn(process.execPath, [fileURLToPath(new URL("./mcp/server.mjs", import.meta.url)), "--http"], { env, stdio: ["ignore", "ignore", "pipe"] });
        const base = await new Promise((resolve, reject) => {
            let output = "";
            child.stderr.on("data", chunk => { output += chunk; const match = /listening on (\d+)/.exec(output); if (match) resolve(`http://127.0.0.1:${match[1]}`); });
            child.once("error", reject);
            child.once("exit", code => reject(new Error(`HTTP exited ${code}: ${output}`)));
        });
        const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
        assert.equal(metadata.issuer, base);
        const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
        const client = await (await fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) })).json();
        const verifier = "fixture-verifier";
        const form = { client_id: client.client_id, redirect_uri: redirect, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", password: password ?? readFileSync(join(dir, "mcp-password.txt"), "utf8") };
        const login = await fetch(`${base}/authorize`, { method: "POST", redirect: "manual", body: new URLSearchParams(form) });
        assert.equal(login.status, 302);
        const code = new URL(login.headers.get("location")).searchParams.get("code");
        const token = await (await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirect, code, code_verifier: verifier }) })).json();
        const response = await (await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discord_create_upload", arguments: { filename: "test.txt" } } }) })).json();
        const upload = JSON.parse(response.result.content[0].text);
        assert.equal(upload.upload_url, `${base}/upload/${upload.upload_id}`);
        assert.equal((await fetch(upload.upload_url, { method: "PUT", body: "local HTTP bytes" })).status, 200);
        assert.equal(readFileSync(join(dir, "uploads", `${upload.upload_id}.bin`), "utf8"), "local HTTP bytes");
        child.kill(); await once(child, "exit"); child = undefined;
    };
    try {
        await run();
        assert.match(readFileSync(join(dir, "mcp-password.txt"), "utf8"), /^[\w-]{24}$/);
        rmSync(join(dir, "mcp-password.txt"));
        await run("test-only-env-password");
        assert.equal(existsSync(join(dir, "mcp-password.txt")), false);
    } finally { child?.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test("default runtime bridge wins over read-only legacy fallback; explicit override wins over both", { timeout: 15000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "discord-home-"));
    const bridge = createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ result: { credential: req.headers.authorization } })); });
    await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
    const legacy = join(dir, "Documents", "ChatGPT", "discord-intake", "bridge.json");
    const modern = join(dir, ".discord-mcp", "bridge.json");
    const custom = join(dir, "custom", "bridge.json");
    const putBridge = (file, token) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ port: bridge.address().port, token })); };
    let child;
    try {
        putBridge(legacy, "legacy-fixture"); putBridge(custom, "custom-fixture");
        const env = { ...process.env, USERPROFILE: dir, HOME: dir };
        delete env.DISCORD_MCP_HOME; delete env.DISCORD_BRIDGE_FILE;
        const start = () => {
            child = spawn(process.execPath, [fileURLToPath(new URL("./mcp/server.mjs", import.meta.url))], { env, stdio: ["pipe", "pipe", "inherit"] });
            const lines = createInterface({ input: child.stdout });
            return async () => {
                const answer = once(lines, "line");
                child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discord_list_servers", arguments: {} } }) + "\n");
                return JSON.parse(JSON.parse((await answer)[0]).result.content[0].text).credential;
            };
        };
        let call = start();
        assert.equal(await call(), "Bearer legacy-fixture");
        putBridge(modern, "modern-fixture");
        assert.equal(await call(), "Bearer modern-fixture");
        child.kill(); await once(child, "exit"); child = undefined;
        env.DISCORD_BRIDGE_FILE = custom;
        call = start();
        assert.equal(await call(), "Bearer custom-fixture");
        assert.equal(existsSync(join(dir, ".discord-mcp", "mcp-password.txt")), false);
    } finally { child?.kill(); bridge.close(); bridge.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); }
});
