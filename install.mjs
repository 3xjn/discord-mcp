#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = dirname(fileURLToPath(import.meta.url));
const help = `Discord MCP installer (Node.js 22.18+)
Usage: node install.mjs [options]
  --setup-vencord           Clone Vencord into the runtime directory and build
  --vencord-dir <path>      Copy plugin into an existing source checkout and build
  --inject                 Run pnpm inject after building (interactive)
  --skip-build             Copy plugin only; build/inject manually later
  --skip-vencord, --mcp-only  Install MCP and configure clients only
  --runtime-dir <path>      Default: DISCORD_MCP_HOME or ~/.discord-mcp
  --config-home <path>      Relocate ALL client config paths (for isolated installs/tests)
  --clients <list>          antigravity,codex,claude,cursor or none
                           Default: auto-detect installed clients
  --dry-run                Print actions without writing or running commands
  --help                   Show this help
Existing discord client entries are preserved. Edit/remove them yourself to migrate.
Requires Git and pnpm only when setting up/building Vencord.`;

export function mergeCodex(text, entry) {
    // Preserve any existing Discord definition, including quoted/dotted keys.
    if (/^\s*(?:\[+\s*["']?mcp_servers["']?\s*\.\s*["']?discord(?:["']|\s|\.|\])|["']?mcp_servers["']?\s*\.\s*["']?discord["']?\s*[.=]|["']?discord["']?\s*=)/m.test(text)) return text;
    if (/^\s*["']?mcp_servers["']?\s*=/m.test(text)) throw new Error("Codex uses an inline mcp_servers table; add Discord manually. No config was changed.");
    return `${text}${text.endsWith("\n") || !text ? "" : "\n"}\n[mcp_servers.discord]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\nenv = { DISCORD_MCP_HOME = ${JSON.stringify(entry.env.DISCORD_MCP_HOME)} }\n`;
}

function run(command, args, cwd) {
    console.log(`Run: ${command} ${args.join(" ")}`);
    // Invoke pnpm's JS entry point via Node on Windows, avoiding cmd.exe quoting.
    if (process.platform === "win32" && command === "pnpm") {
        const located = spawnSync("where.exe", ["pnpm"], { encoding: "utf8" });
        const candidates = (located.stdout ?? "").trim().split(/\r?\n/);
        const executable = candidates.find(path => path.endsWith(".exe") && existsSync(path));
        const cli = candidates.flatMap(path => ["pnpm.cjs", "pnpm.mjs"].map(name => join(dirname(path), "node_modules", "pnpm", "bin", name))).find(existsSync);
        if (executable) { command = executable; }
        else {
            if (!cli) throw new Error("Install pnpm globally with npm install -g pnpm, then rerun the installer.");
            args = [cli, ...args]; command = process.execPath;
        }
    }
    const result = spawnSync(command, args, { cwd, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message ?? result.status}`);
}

export function install(argv = process.argv.slice(2)) {
    const values = new Set(["--runtime-dir", "--config-home", "--clients", "--vencord-dir"]);
    const switches = new Set(["--setup-vencord", "--inject", "--skip-build", "--skip-vencord", "--mcp-only", "--dry-run", "--help"]);
    const options = {};
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (values.has(key)) {
            if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`Missing value for ${key}`);
            options[key] = argv[++i];
        } else if (switches.has(key)) options[key] = true;
        else throw new Error(`Unknown option ${key}. Use --help.`);
    }
    if (options["--help"]) { console.log(help); return; }
    const configHome = resolve(options["--config-home"] ?? process.env.DISCORD_MCP_CONFIG_HOME ?? homedir());
    const runtime = resolve(options["--runtime-dir"] ?? process.env.DISCORD_MCP_HOME ?? join(homedir(), ".discord-mcp"));
    const server = join(runtime, "mcp", "server.mjs");
    const entry = { command: process.execPath, args: [server], env: { DISCORD_MCP_HOME: runtime } };
    const clients = options["--clients"]?.split(",") ?? [
        ...(existsSync(join(configHome, ".gemini")) ? ["antigravity"] : []),
        ...(existsSync(join(configHome, ".codex")) ? ["codex"] : []),
        ...(existsSync(join(configHome, ".claude")) || existsSync(join(configHome, ".claude.json")) ? ["claude"] : []),
        ...(existsSync(join(configHome, ".cursor")) ? ["cursor"] : [])
    ];
    const paths = {
        antigravity: join(configHome, ".gemini", "config", "mcp_config.json"),
        codex: join(configHome, ".codex", "config.toml"),
        claude: join(configHome, ".claude.json"),
        cursor: join(configHome, ".cursor", "mcp.json")
    };
    // Plan all config edits before writing; invalid JSON never gets overwritten.
    const changes = [];
    for (const client of new Set(clients)) {
        if (client === "none") continue;
        const file = paths[client];
        if (!file) throw new Error(`Unknown client ${client}`);
        const before = existsSync(file) ? readFileSync(file, "utf8") : "";
        let after;
        if (client === "codex") after = mergeCodex(before, entry);
        else {
            const data = before ? JSON.parse(before.replace(/^\uFEFF/, "")) : {};
            if (!data || Array.isArray(data) || typeof data !== "object") throw new Error(`Expected JSON object in ${file}`);
            data.mcpServers ??= {};
            if (!data.mcpServers || Array.isArray(data.mcpServers) || typeof data.mcpServers !== "object") throw new Error(`Expected mcpServers object in ${file}`);
            if (Object.hasOwn(data.mcpServers, "discord")) { console.log(`Preserving existing discord entry: ${file}`); continue; }
            data.mcpServers.discord = client === "claude" ? { type: "stdio", ...entry } : entry;
            after = JSON.stringify(data, null, 2) + "\n";
        }
        if (after !== before) changes.push({ file, before, after });
        else console.log(`Preserving existing discord entry: ${file}`);
    }
    const skipVencord = options["--skip-vencord"] || options["--mcp-only"];
    if (skipVencord && (options["--setup-vencord"] || options["--vencord-dir"] || options["--inject"])) throw new Error("Vencord setup flags cannot be combined with --mcp-only/--skip-vencord");
    if (options["--inject"] && options["--skip-build"]) throw new Error("--inject requires a build");
    let vencord;
    let clone = false;
    if (!skipVencord) {
        vencord = options["--vencord-dir"] ?? process.env.VENCORD_DIR;
        if (!vencord) vencord = [process.cwd(), join(runtime, "vencord"), join(configHome, "Vencord"), join(configHome, "vencord")].find(path => {
            try { return JSON.parse(readFileSync(join(path, "package.json"), "utf8")).name === "vencord"; } catch { return false; }
        });
        if (!vencord && options["--setup-vencord"]) { vencord = join(runtime, "vencord"); clone = !existsSync(vencord); }
        if (vencord) {
            vencord = resolve(vencord);
            if (!clone && (!existsSync(join(vencord, "src")) || JSON.parse(readFileSync(join(vencord, "package.json"), "utf8")).name !== "vencord")) throw new Error("--vencord-dir must be a Vencord source checkout");
        } else if (options["--inject"]) throw new Error("--inject requires --setup-vencord or --vencord-dir");
    }
    console.log(`Install server: ${server}`);
    for (const change of changes) console.log(`Configure: ${change.file}`);
    if (vencord) console.log(`${clone ? "Clone Vencord and install" : "Install"} plugin: ${vencord}`);
    if (options["--dry-run"]) return;
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(server), { recursive: true });
    for (const name of ["server.mjs", "oauth.mjs"]) {
        const from = join(SOURCE, "mcp", name), to = join(runtime, "mcp", name);
        if (resolve(from) !== resolve(to)) copyFileSync(from, to);
    }
    for (const { file, before, after } of changes) {
        mkdirSync(dirname(file), { recursive: true });
        if (before) writeFileSync(`${file}.discord-mcp-backup-${Date.now()}`, before, { mode: 0o600, flag: "wx" });
        writeFileSync(file, after, { mode: 0o600 });
    }
    if (vencord) {
        if (clone) run("git", ["clone", "https://github.com/Vendicated/Vencord.git", vencord], runtime);
        const target = join(vencord, "src", "userplugins", "sendToAgent");
        if (existsSync(target)) {
            const backup = `${target}.discord-mcp-backup-${Date.now()}`;
            // Backups live outside src so Vencord doesn't compile a second plugin.
            mkdirSync(join(runtime, "plugin-backups"), { recursive: true });
            cpSync(target, join(runtime, "plugin-backups", backup.split(/[\\/]/).pop()), { recursive: true, errorOnExist: true, force: false });
        }
        cpSync(join(SOURCE, "userplugins", "sendToAgent"), target, { recursive: true });
        if (!options["--skip-build"]) {
            run("pnpm", ["install", "--frozen-lockfile"], vencord);
            run("pnpm", ["build", "--dev"], vencord);
            if (options["--inject"]) run("pnpm", ["inject"], vencord);
        }
        console.log(`Next: ${options["--inject"] ? "restart Discord" : "run pnpm inject in " + vencord + ", then restart Discord"} and enable SendToAgent in Settings > Vencord > Plugins.`);
    } else console.log("MCP installed. To install the Discord plugin, rerun with --setup-vencord --inject, or --vencord-dir <checkout> --inject.");
    console.log("Restart your MCP clients. Discord must be running with SendToAgent enabled.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { install(); } catch (error) { console.error(`Installation failed: ${error.message}`); process.exitCode = 1; }
}
