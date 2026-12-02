import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { copyWithToast } from "@utils/discord";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { Message } from "@vencord/discord-types";
import { ChannelStore, Menu, MessageStore, showToast, useMemo, useState } from "@webpack/common";

import { AgentKind, AgentThread, buildPrompt, groupByProject, idsInRange, matchThreads, parseMessageElementId, selectionCss, toRecord } from "./format";
import { callTool } from "./mcp";

const Native = VencordNative.pluginHelpers.SendToAgent as PluginNative<typeof import("./native")>;
const logger = new Logger("SendToAgent");

const AGENT_LABELS: Record<AgentKind, string> = { antigravity: "Antigravity", claude: "Claude", codex: "Codex" };
const REFRESH_MS = 60_000;
const RECENT_COUNT = 5;
const SEARCH_RESULTS = 15;
const MESSAGE_SELECTOR = '[id^="chat-messages-"]';

let threads: AgentThread[] = [];
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let style: HTMLStyleElement | undefined;
let rangeAnchor: { channelId: string; messageId: string; } | undefined;
const selection = new Map<string, Message>();

// Runs on a timer, never on menu open, so opening the menu stays instant
function refreshThreads() {
    Native.listThreads()
        .then(list => threads = list)
        .catch(e => {
            logger.error("Could not list threads", e);
            showToast({ text: "Send to agent could not list your threads", variant: "critical" });
        });
}

function selectionChanged() {
    if (style) style.textContent = selectionCss(selection.keys());
}

function clearSelection() {
    selection.clear();
    rangeAnchor = undefined;
    selectionChanged();
}

function selectMessage(channelId: string, messageId: string) {
    const message = MessageStore.getMessage(channelId, messageId);
    if (message) selection.set(messageId, message);
    else showToast({ text: "Could not select that message", variant: "critical" });
}

function onClick(event: MouseEvent) {
    if (!event.ctrlKey) return;
    const element = (event.target as Element).closest?.(MESSAGE_SELECTOR);
    const target = element && parseMessageElementId(element.id);
    if (!target) return;

    event.preventDefault();
    event.stopPropagation();

    const { channelId, messageId } = target;
    if (event.shiftKey && rangeAnchor?.channelId === channelId) {
        const rendered = [...document.querySelectorAll(MESSAGE_SELECTOR)]
            .map(e => parseMessageElementId(e.id))
            .filter(p => p?.channelId === channelId)
            .map(p => p!.messageId);
        for (const id of idsInRange(rendered, rangeAnchor.messageId, messageId)) selectMessage(channelId, id);
    } else if (selection.has(messageId)) {
        selection.delete(messageId);
    } else {
        selectMessage(channelId, messageId);
    }
    rangeAnchor = target;
    selectionChanged();
}

function onKeyDown(event: KeyboardEvent) {
    // Escape belongs to an open menu first
    if (event.key === "Escape" && selection.size && !document.querySelector('[role="menu"]')) clearSelection();
}

function takeRecords(message: Message) {
    const messages = new Map(selection).set(message.id, message);
    clearSelection();
    return [...messages.values()].map(m => {
        const channel = ChannelStore.getChannel(m.channel_id);
        const parent = channel?.isThread() ? ChannelStore.getChannel(channel.parent_id) : undefined;
        return toRecord(m, channel, parent);
    });
}

function sendToThread(thread: AgentThread, message: Message) {
    const records = takeRecords(message);
    const label = `${AGENT_LABELS[thread.agent]}: ${thread.title}`;
    showToast({ text: `Sending ${records.length} to ${label}`, variant: "success" });

    Native.send(thread.agent, thread.id, thread.cwd, records, thread.projectId)
        .then(({ code, logPath, openedInApp }) => {
            refreshThreads();
            if (openedInApp) showToast({ text: `Opened in Codex. Check the draft and press Enter.`, variant: "success" });
            else if (code === 0) showToast({ text: `${label} finished`, variant: "success" });
            else {
                logger.error(`${label} exited with ${code}. See ${logPath}`);
                showToast({ text: `${label} failed. See ${logPath}`, variant: "critical" });
            }
        })
        .catch(e => {
            logger.error(`Could not send to ${label}`, e);
            showToast({ text: `Could not send to ${label}: ${e?.message ?? e}`, variant: "critical" });
        });
}

async function copyPrompt(message: Message) {
    await copyWithToast(buildPrompt(takeRecords(message)), "Copied prompt to clipboard.");
}

function threadItem(thread: AgentThread, message: Message, prefix: string, showAgent = false) {
    const id = `vc-agent-${prefix}-${thread.agent}-${thread.id ?? "new"}-${thread.projectId ?? thread.cwd}`;
    return (
        <Menu.MenuItem
            key={id}
            id={id}
            label={thread.title}
            subtext={showAgent ? `${AGENT_LABELS[thread.agent]} · ${thread.project}` : undefined}
            action={() => sendToThread(thread, message)}
        />
    );
}

function buildTargets(message: Message, query: string) {
    if (query.trim())
        return matchThreads(threads, query).slice(0, SEARCH_RESULTS).map(t => threadItem(t, message, "search", true));

    const recent = threads.filter(t => t.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_COUNT);
    return [
        <Menu.MenuGroup key="recent" label="Recent">
            {recent.map(t => threadItem(t, message, "recent", true))}
        </Menu.MenuGroup>,
        <Menu.MenuGroup key="agents" label="Agents">
            {(Object.keys(AGENT_LABELS) as AgentKind[]).map(kind => (
                <Menu.MenuItem key={kind} id={`vc-agent-${kind}`} label={AGENT_LABELS[kind]}>
                    {groupByProject(threads.filter(t => t.agent === kind)).map(([project, list]) => (
                        <Menu.MenuItem key={project} id={`vc-agent-${kind}-${project}`} label={project}>
                            {list.map(t => threadItem(t, message, "tree"))}
                        </Menu.MenuItem>
                    ))}
                </Menu.MenuItem>
            ))}
            <Menu.MenuItem id="vc-agent-copy" label="Copy prompt" action={() => copyPrompt(message)} />
        </Menu.MenuGroup>
    ];
}

const patchMessageMenu: NavContextMenuPatchCallback = (children, { message }: { message: Message; }) => {
    const [query, setQuery] = useState("");
    const targets = useMemo(() => message && buildTargets(message, query), [threads, message?.id, query]);
    if (!message) return;

    const isSelected = selection.has(message.id);
    const count = new Map(selection).set(message.id, message).size;

    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem id="vc-agent" label={count > 1 ? `Send ${count} to agent` : "Send to agent"}>
                <Menu.MenuControlItem
                    id="vc-agent-search"
                    control={(props, ref) => (
                        <Menu.MenuSearchControl
                            {...props}
                            query={query}
                            onChange={setQuery}
                            ref={ref}
                            placeholder="Search threads"
                        />
                    )}
                />
                {targets}
            </Menu.MenuItem>
            <Menu.MenuItem
                id="vc-agent-select"
                label={isSelected ? "Remove from selection" : "Add to selection"}
                subtext="Tip: Ctrl+click messages"
                action={() => {
                    if (isSelected) selection.delete(message.id);
                    else selection.set(message.id, message);
                    selectionChanged();
                }}
            />
            {selection.size > 0 && (
                <Menu.MenuItem id="vc-agent-clear" label={`Clear selection (${selection.size})`} action={clearSelection} />
            )}
        </Menu.MenuGroup>
    );
};

const settings = definePluginSettings({
    runtimeDirectory: {
        type: OptionType.STRING,
        description: "Shared MCP runtime directory. Use the same DISCORD_MCP_HOME in your MCP client if you change this. Restart Discord after changing.",
        default: "~/.discord-mcp"
    },
    antigravityCommand: {
        type: OptionType.STRING,
        description: "Antigravity CLI executable on PATH, or its full path (no arguments).",
        default: "agy"
    },
    claudeCommand: {
        type: OptionType.STRING,
        description: "Claude CLI executable on PATH, or its full path (no arguments).",
        default: "claude"
    },
    claudeSessionsDirectory: {
        type: OptionType.STRING,
        description: "Claude session directory for the Send to agent menu. Restart Discord after changing.",
        default: "~/.claude/projects"
    },
    serverName: {
        type: OptionType.STRING,
        description: "Server the allowed channels below belong to (exact name). Anything else needs your approval.",
        default: ""
    },
    channelNames: {
        type: OptionType.STRING,
        description: "Channels and forums agents can read and send in without asking, separated by commas. * covers every channel you can see in that server.",
        default: ""
    },
    allowSending: {
        type: OptionType.BOOLEAN,
        description: "Let agents send messages as you through the MCP tools. Turn off to make them read-only.",
        default: true
    },
    grants: {
        type: OptionType.STRING,
        description: "What you chose Always allow for. Delete an entry to be asked again. user: is a person, server: a server, and plain numbers are channels.",
        default: ""
    }
});

export default definePlugin({
    name: "SendToAgent",
    description: "Ctrl+click messages to select them, then right-click to send them to an Antigravity, Claude, or Codex thread, or copy as a prompt. Also serves the Discord MCP tools.",
    authors: [{ name: "Discord MCP contributors", id: 0n }],
    desktopOnly: true,
    settings,

    // Called by the local bridge in native.ts. Errors come back as data so the agent can read them.
    async mcpCall(tool: string, args: any) {
        try {
            return { result: await callTool(settings.store, tool, args) };
        } catch (e: any) {
            logger.error(`MCP call ${tool} failed`, e);
            return { error: String(e?.body?.message ?? e?.message ?? e) };
        }
    },

    contextMenus: {
        "message": patchMessageMenu
    },

    start() {
        Native.configure({ runtimeDirectory: settings.store.runtimeDirectory, antigravityCommand: settings.store.antigravityCommand, claudeCommand: settings.store.claudeCommand, claudeSessionsDirectory: settings.store.claudeSessionsDirectory })
            .then(() => Native.startBridge()).catch(e => {
            logger.error("Could not start the MCP bridge", e);
            showToast({ text: "Discord MCP bridge failed to start", variant: "critical" });
        });
        refreshThreads();
        refreshTimer = setInterval(refreshThreads, REFRESH_MS);
        style = document.createElement("style");
        document.head.append(style);
        document.addEventListener("click", onClick, true);
        document.addEventListener("keydown", onKeyDown);
    },

    stop() {
        Native.stopBridge();
        clearInterval(refreshTimer);
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKeyDown);
        style?.remove();
        style = undefined;
        selection.clear();
        rangeAnchor = undefined;
    }
});
