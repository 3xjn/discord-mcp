// Minimal OAuth 2.1 for one user: dynamic client registration, PKCE (S256) and a password page.
// Only ChatGPT redirect hosts can register, so a token can't be handed to anyone else's site.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const ALLOWED_REDIRECT_HOSTS = new Set(["chatgpt.com", "chat.openai.com", "platform.openai.com"]);
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 50;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

const sha256 = text => createHash("sha256").update(text).digest();
const hashHex = text => sha256(text).toString("hex");
const newToken = () => randomBytes(32).toString("base64url");
const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function isAllowedRedirect(uri) {
    try {
        const { protocol, hostname } = new URL(uri);
        return protocol === "https:" && ALLOWED_REDIRECT_HOSTS.has(hostname);
    } catch {
        return false;
    }
}

function loadOrCreate(file, create) {
    try {
        return readFileSync(file, "utf8").trim();
    } catch {
        const value = create();
        writeFileSync(file, value, { mode: 0o600 });
        return value;
    }
}

export function createOAuth({ publicUrl, stateFile, passwordFile, now = Date.now }) {
    mkdirSync(dirname(stateFile), { recursive: true });
    mkdirSync(dirname(passwordFile), { recursive: true });
    const passwordHash = sha256(process.env.DISCORD_OAUTH_PASSWORD || loadOrCreate(passwordFile, () => randomBytes(18).toString("base64url")));
    // Tokens are stored hashed, so this file alone can't be used to log in
    let state = { clients: {}, access: {}, refresh: {} };
    try {
        state = JSON.parse(readFileSync(stateFile, "utf8"));
    } catch { /* first run */ }
    const save = () => writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });

    const codes = new Map();
    let failedLogins = 0;
    let lockedUntil = 0;

    function issueTokens(clientId) {
        const accessToken = newToken();
        const refreshToken = newToken();
        const time = now();
        for (const store of [state.access, state.refresh])
            for (const [hash, entry] of Object.entries(store))
                if (entry.expires < time) delete store[hash];
        state.access[hashHex(accessToken)] = { clientId, expires: time + ACCESS_TTL_MS };
        state.refresh[hashHex(refreshToken)] = { clientId, expires: time + REFRESH_TTL_MS };
        save();
        return { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refreshToken };
    }

    function authorizeParams(params) {
        const client = state.clients[params.client_id];
        if (!client) return { error: "Unknown client" };
        if (!client.redirectUris.includes(params.redirect_uri)) return { error: "Redirect address not allowed" };
        if (params.response_type !== "code") return { error: "Only the code flow is supported" };
        if (params.code_challenge_method !== "S256" || !params.code_challenge) return { error: "PKCE with S256 is required" };
        return { client };
    }

    function loginPage(params, message = "") {
        const fields = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
            .filter(k => params[k] !== undefined)
            .map(k => `<input type="hidden" name="${k}" value="${escapeHtml(params[k])}">`)
            .join("");
        return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Discord MCP login</title>
<body style="font:16px system-ui;max-width:26rem;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Allow access to your Discord tools?</h1>
<p>${escapeHtml(state.clients[params.client_id].name)} wants to read Discord and send messages as you, asking you first for anything new.</p>
${message ? `<p role="alert" style="color:#b00020">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/authorize">${fields}
<label for="password">Password</label><br><input id="password" name="password" type="password" autofocus required style="width:100%;padding:.5rem;margin:.5rem 0 1rem;box-sizing:border-box">
<button style="padding:.5rem 1rem">Allow</button></form></body>`;
    }

    function handleLogin(params, sendHtml, redirect) {
        const { error } = authorizeParams(params);
        if (error) return sendHtml(400, `<!doctype html><p>${escapeHtml(error)}</p>`);
        if (now() < lockedUntil) return sendHtml(429, loginPage(params, "Too many wrong passwords. Try again in 15 minutes."));

        if (!timingSafeEqual(sha256(params.password ?? ""), passwordHash)) {
            if (++failedLogins >= MAX_FAILED_LOGINS) {
                lockedUntil = now() + LOCKOUT_MS;
                failedLogins = 0;
            }
            return sendHtml(401, loginPage(params, "Wrong password."));
        }
        failedLogins = 0;

        const code = newToken();
        codes.set(code, { clientId: params.client_id, redirectUri: params.redirect_uri, challenge: params.code_challenge, expires: now() + CODE_TTL_MS });
        const target = new URL(params.redirect_uri);
        target.searchParams.set("code", code);
        if (params.state) target.searchParams.set("state", params.state);
        redirect(target.href);
    }

    function handleToken(params) {
        if (params.grant_type === "authorization_code") {
            const code = codes.get(params.code);
            // Codes work once, even if the attempt fails
            codes.delete(params.code);
            if (!code || code.expires < now() || code.clientId !== params.client_id || code.redirectUri !== params.redirect_uri)
                return [400, { error: "invalid_grant" }];
            if (sha256(params.code_verifier ?? "").toString("base64url") !== code.challenge)
                return [400, { error: "invalid_grant" }];
            return [200, issueTokens(code.clientId)];
        }
        if (params.grant_type === "refresh_token") {
            const hash = hashHex(params.refresh_token ?? "");
            const entry = state.refresh[hash];
            if (!entry || entry.expires < now() || entry.clientId !== params.client_id) return [400, { error: "invalid_grant" }];
            delete state.refresh[hash];
            return [200, issueTokens(entry.clientId)];
        }
        return [400, { error: "unsupported_grant_type" }];
    }

    function handleRegister(raw) {
        let body;
        try {
            body = JSON.parse(raw);
        } catch {
            return [400, { error: "invalid_client_metadata" }];
        }
        const uris = body.redirect_uris;
        if (!Array.isArray(uris) || !uris.length || !uris.every(isAllowedRedirect))
            return [400, { error: "invalid_redirect_uri", error_description: "Only ChatGPT redirect addresses are allowed" }];
        if (Object.keys(state.clients).length >= MAX_CLIENTS) return [429, { error: "too_many_clients" }];

        const clientId = newToken();
        const name = String(body.client_name ?? "ChatGPT").slice(0, 80);
        state.clients[clientId] = { name, redirectUris: uris };
        save();
        return [201, { client_id: clientId, client_name: name, redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }];
    }

    return {
        resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource`,

        isAuthorized(req) {
            const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
            const entry = match && state.access[hashHex(match[1])];
            return !!entry && entry.expires >= now();
        },

        // Returns true when the request was an OAuth route and has been answered
        handle(req, res, raw) {
            const url = new URL(req.url, publicUrl);
            const sendJson = ([status, body]) => {
                res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
                res.end(JSON.stringify(body));
            };
            const sendHtml = (status, html) => {
                res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://chat.openai.com https://platform.openai.com; frame-ancestors 'none'" });
                res.end(html);
            };
            const form = () => Object.fromEntries(new URLSearchParams(raw));

            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                sendJson([200, { resource: `${publicUrl}/mcp`, authorization_servers: [publicUrl], bearer_methods_supported: ["header"] }]);
            } else if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
                sendJson([200, {
                    issuer: publicUrl,
                    authorization_endpoint: `${publicUrl}/authorize`,
                    token_endpoint: `${publicUrl}/token`,
                    registration_endpoint: `${publicUrl}/register`,
                    response_types_supported: ["code"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    code_challenge_methods_supported: ["S256"],
                    token_endpoint_auth_methods_supported: ["none"]
                }]);
            } else if (url.pathname === "/register" && req.method === "POST") {
                sendJson(handleRegister(raw));
            } else if (url.pathname === "/authorize" && req.method === "GET") {
                const params = Object.fromEntries(url.searchParams);
                const { error } = authorizeParams(params);
                if (error) sendHtml(400, `<!doctype html><p>${escapeHtml(error)}</p>`);
                else sendHtml(200, loginPage(params));
            } else if (url.pathname === "/authorize" && req.method === "POST") {
                handleLogin(form(), sendHtml, href => {
                    res.writeHead(302, { Location: href, "Cache-Control": "no-store" });
                    res.end();
                });
            } else if (url.pathname === "/token" && req.method === "POST") {
                sendJson(handleToken(form()));
            } else {
                return false;
            }
            return true;
        }
    };
}
