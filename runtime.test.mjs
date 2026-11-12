import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("native bridge + stdio MCP share runtime and attachment bytes without OAuth", { timeout: 15000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "discord-runtime-"));
    process.env.DISCORD_MCP_HOME = dir;
    delete process.env.DISCORD_BRIDGE_FILE;
    delete process.env.DISCORD_UPLOADS_DIR;
    // Only Electron's app-opening API is replaced. Network, native plugin, server,
    // bridge credentials, and attachment filesystem are real; no Discord API calls.
    const hooks = registerHooks({ resolve(specifier, context, next) {
        if (specifier === "electron") return { url: 'data:text/javascript,export const shell = {};', shortCircuit: true };
        if (specifier === "./format" && context.parentURL?.endsWith("/native.ts")) return next("./format.ts", context);
        return next(specifier, context);
    } });
    const native = await import("./userplugins/sendToAgent/native.ts");
    let child;
    try {
        native.configure(null, { runtimeDirectory: dir, claudeCommand: "claude", claudeSessionsDirectory: dir });
        let evaluated;
        native.startBridge({ sender: { isDestroyed: () => false, executeJavaScript: async call => { evaluated = call; return { result: { bridge: "ready" } }; } } });
        const bridgeFile = join(dir, "bridge.json");
        for (let i = 0; !existsSync(bridgeFile) && i < 100; i++) await new Promise(r => setTimeout(r, 10));
        const bridge = JSON.parse(readFileSync(bridgeFile));
        assert.equal(bridge.token.length, 64);
        assert.equal((await fetch(`http://127.0.0.1:${bridge.port}/call`, { method: "POST", body: "{}" })).status, 403);
        child = spawn(process.execPath, [fileURLToPath(new URL("./mcp/server.mjs", import.meta.url))], { env: { ...process.env, DISCORD_MCP_HOME: dir }, stdio: ["pipe", "pipe", "pipe"] });
        let id = 0;
        const pending = new Map();
        createInterface({ input: child.stdout }).on("line", line => { const answer = JSON.parse(line); pending.get(answer.id)?.(answer); pending.delete(answer.id); });
        const rpc = (method, params) => new Promise(resolve => { pending.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
        assert.ok((await rpc("initialize", {})).result.capabilities.tools);
        const result = await rpc("tools/call", { name: "discord_list_servers", arguments: {} });
        assert.equal(JSON.parse(result.result.content[0].text).bridge, "ready");
        assert.match(evaluated, /mcpCall\("discord_list_servers",\{\}\)/);
        const made = await rpc("tools/call", { name: "discord_create_upload", arguments: { filename: "test.txt" } });
        const upload = JSON.parse(made.result.content[0].text);
        assert.match(upload.upload_url, /^http:\/\/127\.0\.0\.1:\d+\/upload\//);
        assert.equal((await fetch(upload.upload_url, { method: "PUT", body: "attachment bytes" })).status, 200);
        assert.equal((await native.uploadInfo(null, upload.upload_id)).filename, "test.txt");
        assert.equal(Buffer.from(await native.readUpload(null, upload.upload_id)).toString(), "attachment bytes");
        assert.equal((await fetch(upload.upload_url, { method: "PUT", body: "again" })).status, 410);
        await native.removeUpload(null, upload.upload_id);
        await assert.rejects(native.readUpload(null, upload.upload_id), /doesn't exist/);
        assert.equal(existsSync(join(dir, "mcp-password.txt")), false);
        assert.equal(existsSync(join(dir, "oauth-state.json")), false);
    } finally {
        child?.kill(); native.stopBridge(); hooks.deregister();
        rmSync(dir, { recursive: true, force: true });
    }
});
