import { execFile, spawn } from "child_process";
import { randomBytes } from "crypto";
import { shell } from "electron";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "fs";
import { open, readdir, readFile, stat, writeFile } from "fs/promises";
import { createServer } from "http";
import type { IncomingMessage, Server } from "http";
import type { AddressInfo } from "net";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join } from "path";
import { fileURLToPath } from "url";

import { buildPrompt, codexLink, isDiscordCdn, parseAntigravityAnnotation, safeFilename } from "./format";
import type { AgentKind, AgentThread } from "./format";

const HOME = homedir();
let ROOT = process.env.DISCORD_MCP_HOME ?? join(HOME, ".discord-mcp");
let ATTACHMENTS = join(ROOT, "attachments");
let RUNS = join(ROOT, "runs");
let UPLOADS = process.env.DISCORD_UPLOADS_DIR ?? join(ROOT, "uploads");
let BRIDGE_FILE = process.env.DISCORD_BRIDGE_FILE ?? join(ROOT, "bridge.json");
let antigravityBin = "agy";
let claudeBin = "claude";
let claudeSessions = join(HOME, ".claude", "projects");
const ANTIGRAVITY_HOME = process.env.ANTIGRAVITY_HOME ?? join(HOME, ".gemini", "antigravity");
const ANTIGRAVITY_PROJECTS_DIR = join(HOME, ".gemini", "config", "projects");
const CODEX_HOME = process.env.CODEX_HOME ?? join(HOME, ".codex");

function expandHome(value: string) {
    return value === "~" ? HOME : /^~[/\\]/.test(value) ? join(HOME, value.slice(2)) : value;
}

export function configure(_: unknown, options: { runtimeDirectory: string; antigravityCommand?: string; claudeCommand: string; claudeSessionsDirectory: string; }) {
    if (bridge) throw new Error("Restart the plugin to change its runtime directory");
    ROOT = process.env.DISCORD_MCP_HOME || expandHome(options.runtimeDirectory || "~/.discord-mcp");
    if (!isAbsolute(ROOT)) throw new Error("Runtime directory must be an absolute path or start with ~/");
    ATTACHMENTS = join(ROOT, "attachments");
    RUNS = join(ROOT, "runs");
    UPLOADS = process.env.DISCORD_UPLOADS_DIR ?? join(ROOT, "uploads");
    BRIDGE_FILE = process.env.DISCORD_BRIDGE_FILE ?? join(ROOT, "bridge.json");
    antigravityBin = options.antigravityCommand || "agy";
    claudeBin = options.claudeCommand || "claude";
    claudeSessions = expandHome(options.claudeSessionsDirectory || "~/.claude/projects");
}
const MAX_THREADS = 40;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_BRIDGE_BODY = 64 * 1024;

// Sends only go to threads and folders found on disk, never ones named by the renderer
let known: AgentThread[] = [];
const codexCwds = new Map<string, string | null>();

async function findFiles(dir: string, match: (name: string) => boolean) {
    const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
    return entries.filter(e => e.isFile() && match(e.name)).map(e => join(e.parentPath, e.name));
}

function projectName(cwd: string) {
    return cwd.includes("scratch-workspaces") ? "No folder" : basename(cwd);
}

async function claudeThreads() {
    const files = await findFiles(claudeSessions, n => n.endsWith(".json") || n.endsWith(".jsonl"));
    const threads: AgentThread[] = [];
    for (const file of files) {
        try {
            const raw = await readFile(file, "utf8");
            const s = file.endsWith(".jsonl")
                ? raw.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(entry => entry.sessionId && entry.cwd)
                : JSON.parse(raw);
            if (!s) continue;
            s.cliSessionId ??= s.sessionId;
            if (s.isArchived || !s.cliSessionId || !s.cwd) continue;
            threads.push({ agent: "claude", id: s.cliSessionId, title: s.title || "Untitled", project: projectName(s.cwd), cwd: s.cwd, updatedAt: s.lastActivityAt ?? 0 });
        } catch (e) {
            console.warn("[SendToAgent] Skipping unreadable session", file, e);
        }
    }
    return threads.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_THREADS);
}

async function codexCwd(file: string) {
    const handle = await open(file);
    try {
        // session_meta embeds the base instructions, so the first line can be long
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(256 * 1024), 0, 256 * 1024, 0);
        const cwd = buffer.toString("utf8", 0, bytesRead).match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1];
        return cwd ? JSON.parse(`"${cwd}"`) as string : null;
    } finally {
        await handle.close();
    }
}

async function codexThreads() {
    const index = await readFile(join(CODEX_HOME, "session_index.jsonl"), "utf8").catch(() => "");
    const latest = new Map<string, { title: string; updatedAt: number; }>();
    for (const line of index.split("\n").filter(Boolean)) {
        const t = JSON.parse(line);
        latest.set(t.id, { title: t.thread_name, updatedAt: Date.parse(t.updated_at) });
    }

    // Scanning every rollout is slow, so only do it when a thread is new to the cache
    let rollouts: string[] | undefined;
    const threads: AgentThread[] = [];
    for (const [id, { title, updatedAt }] of [...latest].sort((a, b) => b[1].updatedAt - a[1].updatedAt)) {
        if (threads.length >= MAX_THREADS) break;
        if (!codexCwds.has(id)) {
            rollouts ??= await findFiles(join(CODEX_HOME, "sessions"), n => n.startsWith("rollout-"));
            // Archived threads have no rollout here
            const file = rollouts.find(f => f.includes(id));
            codexCwds.set(id, file ? await codexCwd(file) : null);
        }
        const cwd = codexCwds.get(id);
        if (cwd) threads.push({ agent: "codex", id, title, project: projectName(cwd), cwd, updatedAt });
    }
    return threads;
}

function uriToPath(uri?: string) {
    if (!uri) return null;
    try { return fileURLToPath(uri); } catch { return null; }
}

async function antigravityProjects() {
    const map = new Map<string, { id: string; name: string; cwd: string; }>();
    const files = (await readdir(ANTIGRAVITY_PROJECTS_DIR).catch(() => [])).filter(n => n.endsWith(".json"));
    for (const name of files) {
        try {
            const p = JSON.parse(await readFile(join(ANTIGRAVITY_PROJECTS_DIR, name), "utf8"));
            if (!p?.id || !p?.name || p.id === "default-cli-project") continue;
            const folderUri = p.projectResources?.resources?.find((r: any) => r?.gitFolder?.folderUri)?.gitFolder?.folderUri;
            map.set(p.id, { id: p.id, name: p.name, cwd: uriToPath(folderUri) ?? HOME });
        } catch { /* ignore unreadable project config */ }
    }
    return map;
}

type AntigravitySummaryRow = {
    conversation_id: string;
    title: string;
    preview: string;
    last_modified_time: string;
    workspace_uris: string;
    project_id: string;
};

async function readAntigravitySummaries(dbPath: string): Promise<AntigravitySummaryRow[] | null> {
    const sql = "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, project_id FROM conversation_summaries WHERE parent_conversation_id = '' AND nesting_depth = 0 ORDER BY last_modified_time DESC LIMIT 100";
    try {
        const sqlite = await import("node:sqlite");
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try { return db.prepare(sql).all() as AntigravitySummaryRow[]; } finally { db.close(); }
    } catch { /* Electron's Node may lack node:sqlite; fall back to system node */ }
    return new Promise<AntigravitySummaryRow[] | null>(resolve => {
        const script = `const{DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1],{readOnly:true});try{process.stdout.write(JSON.stringify(db.prepare(${JSON.stringify(sql)}).all()));}finally{db.close();}`;
        execFile("node", ["--no-warnings", "-e", script, dbPath], { maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
        });
    });
}

async function antigravityThreads() {
    const projects = await antigravityProjects();
    const annDir = join(ANTIGRAVITY_HOME, "annotations");
    const annotations = new Map<string, { title: string; updatedAt: number; archived: boolean; }>();
    const annFiles = (await readdir(annDir).catch(() => [])).filter(n => /^[0-9a-f-]{36}\.pbtxt$/i.test(n));
    for (const name of annFiles) {
        const id = name.slice(0, -6);
        try {
            const raw = await readFile(join(annDir, name), "utf8");
            const parsed = parseAntigravityAnnotation(raw);
            annotations.set(id, parsed ? { ...parsed, archived: false } : { title: "Untitled", updatedAt: 0, archived: true });
        } catch { /* ignore unreadable annotation */ }
    }

    const rows = await readAntigravitySummaries(join(ANTIGRAVITY_HOME, "conversation_summaries.db"));
    const threads: AgentThread[] = [];
    if (rows) {
        for (const row of rows) {
            const ann = annotations.get(row.conversation_id);
            if (ann?.archived) continue;
            let uris: string[] = [];
            try { uris = row.workspace_uris ? JSON.parse(row.workspace_uris) : []; } catch { /* ignore */ }
            const proj = row.project_id ? projects.get(row.project_id) : undefined;
            const wsCwd = uris.map(uriToPath).find(Boolean) ?? null;
            const cwd = wsCwd ?? proj?.cwd ?? HOME;
            const project = proj?.name ?? (wsCwd ? projectName(wsCwd) : "No folder");
            const title = (ann?.title && ann.title !== "Untitled" ? ann.title : "") || row.title || row.preview?.slice(0, 80) || "Untitled";
            const parsedTime = Date.parse(row.last_modified_time.replace(" ", "T"));
            const updatedAt = Number.isFinite(parsedTime) ? parsedTime : (ann?.updatedAt ?? 0);
            const projectId = proj?.id;
            threads.push({ agent: "antigravity", id: row.conversation_id, title, project, cwd, updatedAt, ...(projectId ? { projectId } : {}) });
            if (threads.length >= MAX_THREADS) break;
        }
        return { threads, projects };
    }

    const convEntries = await readdir(join(ANTIGRAVITY_HOME, "conversations")).catch(() => []);
    const existingIds = new Set(convEntries.map(n => n.replace(/\.(?:db|pb)(?:-(?:wal|shm))?$/, "")));
    for (const [id, ann] of annotations) {
        if (ann.archived || (existingIds.size && !existingIds.has(id))) continue;
        const updatedAt = ann.updatedAt || (await stat(join(annDir, `${id}.pbtxt`)).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
        threads.push({ agent: "antigravity", id, title: ann.title, project: "No folder", cwd: HOME, updatedAt });
    }
    return { threads: threads.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_THREADS), projects };
}

export async function listThreads() {
    const { threads: agy, projects: agyProjects } = await antigravityThreads();
    const threads = [...agy, ...await claudeThreads(), ...await codexThreads()];
    const newThreads = new Map<string, AgentThread>();
    if (agy.length || agyProjects.size)
        newThreads.set(`antigravity:${HOME}`, { agent: "antigravity", id: null, title: "New thread", project: "No folder", cwd: HOME, updatedAt: Number.MAX_SAFE_INTEGER });
    for (const p of agyProjects.values())
        newThreads.set(`antigravity:project:${p.id}`, { agent: "antigravity", id: null, title: "New thread", project: p.name, cwd: p.cwd, updatedAt: Number.MAX_SAFE_INTEGER, projectId: p.id });
    for (const t of threads) {
        if (t.project === "No folder") continue;
        for (const agent of ["antigravity", "claude", "codex"] as const) {
            if (agent === "antigravity" && t.projectId) continue;
            newThreads.set(`${agent}:${t.cwd}`, { ...t, agent, id: null, title: "New thread", updatedAt: Number.MAX_SAFE_INTEGER, projectId: undefined });
        }
    }
    known = [...newThreads.values(), ...threads];
    return known;
}

async function saveImages(records: any[]) {
    mkdirSync(ATTACHMENTS, { recursive: true });
    const saved: string[] = [];
    for (const record of records) {
        for (const a of record.attachments ?? []) {
            if (!a.contentType?.startsWith("image/") || !isDiscordCdn(a.url)) continue;
            const res = await fetch(a.url);
            if (!res.ok) throw new Error(`Could not download ${a.filename}: HTTP ${res.status}`);
            const data = Buffer.from(await res.arrayBuffer());
            if (data.length > MAX_IMAGE_BYTES) throw new Error(`${a.filename} is too large`);
            const path = join(ATTACHMENTS, safeFilename(record.id, a.filename));
            await writeFile(path, data);
            a.localPath = path;
            saved.push(path);
        }
    }
    return saved;
}

// Editing is allowed in the thread's folder. Nothing here auto-approves shell or network access,
// because the prompt holds text from other people.
let bridge: Server | undefined;
let bridgeSender: WebContents | undefined;

async function handleBridgeRequest(req: IncomingMessage, token: string, port: number) {
    if (req.method !== "POST" || req.url !== "/call" || req.headers.host !== `127.0.0.1:${port}` || req.headers.authorization !== `Bearer ${token}`)
        return { status: 403, body: { error: "Forbidden" } };

    let raw = "";
    for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BRIDGE_BODY) return { status: 413, body: { error: "Too large" } };
    }
    if (!bridgeSender || bridgeSender.isDestroyed()) return { status: 503, body: { error: "Discord isn't ready" } };

    const { tool, args } = JSON.parse(raw);
    const call = `Vencord.Plugins.plugins.SendToAgent.mcpCall(${JSON.stringify(tool)},${JSON.stringify(args ?? {})})`;
    return { status: 200, body: await bridgeSender.executeJavaScript(call) };
}

// Only the MCP server gets the token, through a file in your user folder
export function startBridge(e: IpcMainInvokeEvent) {
    bridgeSender = e.sender;
    if (bridge) return;

    const token = randomBytes(32).toString("hex");
    const server = createServer((req, res) => {
        const { port } = server.address() as AddressInfo;
        handleBridgeRequest(req, token, port)
            .catch(err => ({ status: 500, body: { error: String(err?.message ?? err) } }))
            .then(({ status, body }) => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(body));
            });
    });
    server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        mkdirSync(dirname(BRIDGE_FILE), { recursive: true, mode: 0o700 });
        writeFileSync(BRIDGE_FILE, JSON.stringify({ port, token }), { mode: 0o600 });
    });
    bridge = server;
}

export function stopBridge() {
    bridge?.close();
    bridge = undefined;
    bridgeSender = undefined;
    rmSync(BRIDGE_FILE, { force: true });
}

async function requireUpload(id: string) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("That isn't an upload ID");
    const meta = JSON.parse(await readFile(join(UPLOADS, `${id}.json`), "utf8").catch(() => {
        throw new Error("That upload doesn't exist. It may have expired.");
    }));
    if (!meta.size) throw new Error(`${meta.filename} hasn't been uploaded yet`);
    return { id, filename: meta.filename as string, size: meta.size as number };
}

export function uploadInfo(_: unknown, id: string) {
    return requireUpload(id);
}

export async function readUpload(_: unknown, id: string) {
    await requireUpload(id);
    return new Uint8Array(await readFile(join(UPLOADS, `${id}.bin`)));
}

export async function removeUpload(_: unknown, id: string) {
    await requireUpload(id);
    rmSync(join(UPLOADS, `${id}.bin`), { force: true });
    rmSync(join(UPLOADS, `${id}.json`), { force: true });
}

function claudeCommand(id: string | null) {
    const args = ["-p", "--permission-mode", "acceptEdits", "--add-dir", ATTACHMENTS];
    if (id) args.push("--resume", id);
    return { bin: claudeBin, args };
}

function antigravityCommand(id: string | null, projectId: string | undefined, prompt: string, promptPath: string) {
    const text = prompt.length <= 8000 ? prompt : `Read the forwarded Discord messages in ${promptPath} and follow the instructions at the top of that file.`;
    const args = ["-p", text, "--mode", "accept-edits", "--add-dir", ATTACHMENTS, "--add-dir", RUNS];
    if (id) args.push("--conversation", id);
    else if (projectId) args.push("--project", projectId);
    return { bin: antigravityBin, args };
}

function cleanEnv() {
    return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE_CODE_") && k !== "CLAUDECODE" && !k.startsWith("ANTIGRAVITY_")));
}

export async function send(_: unknown, agent: AgentKind, id: string | null, cwd: string, records: any[], projectId?: string) {
    const target = known.find(t => t.agent === agent && t.id === id && t.cwd === cwd && (t.projectId ?? undefined) === (projectId ?? undefined));
    if (!target) throw new Error("That thread is no longer available");

    await saveImages(records);
    mkdirSync(RUNS, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const promptPath = join(RUNS, `${stamp}-${agent}.prompt.txt`);
    const logPath = join(RUNS, `${stamp}-${agent}.log`);
    const prompt = buildPrompt(records);
    writeFileSync(promptPath, prompt);

    // Running codex exec here would lock the thread away from the Codex app
    if (agent === "codex") {
        await shell.openExternal(codexLink(id, target.cwd, prompt, promptPath));
        return { code: 0, logPath, openedInApp: true };
    }

    const { bin, args } = agent === "antigravity" ? antigravityCommand(id, target.projectId, prompt, promptPath) : claudeCommand(id);
    const stdin = agent === "antigravity" ? null : openSync(promptPath, "r");
    const log = openSync(logPath, "a");
    return new Promise<{ code: number | null; logPath: string; openedInApp: boolean; }>((resolve, reject) => {
        // Detached so an agent keeps working if Discord closes
        const child = spawn(bin, args, { cwd: target.cwd, env: cleanEnv(), stdio: [stdin ?? "ignore", log, log], detached: true, windowsHide: true });
        child.once("error", reject);
        child.once("exit", code => resolve({ code, logPath, openedInApp: false }));
        child.unref();
    }).finally(() => {
        if (stdin !== null) closeSync(stdin);
        closeSync(log);
    });
}
