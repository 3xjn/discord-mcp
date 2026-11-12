import { showNotification } from "@api/Notifications";
import { PluginNative } from "@utils/types";
import { ChannelStore, closeModal, Constants, GuildChannelStore, GuildStore, Modal, NavigationRouter, openModal, RelationshipStore, RestAPI, UserStore } from "@webpack/common";

import { addGrant, hasGrant, isChannelAllowed, toRecord } from "./format";

const FORUM_CHANNEL_TYPE = 15;
const DM_CHANNEL_TYPE = 1;
const GROUP_DM_CHANNEL_TYPE = 3;
const MAX_MESSAGES = 100;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_PEOPLE = 25;
const MAX_ATTACHMENTS = 5;
// Keeps an always-on agent from hammering Discord with your account
const MIN_REQUEST_GAP_MS = 1500;
const MIN_SEND_GAP_MS = 5000;
const MAX_SENDS_PER_WINDOW = 30;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const APPROVAL_TIMEOUT_MS = 2 * 60 * 1000;
// Tool calls can't hang for long, so the agent is told to retry while the popup stays open
const APPROVAL_WAIT_MS = 45 * 1000;
const ONCE_GRANT_TTL_MS = 5 * 60 * 1000;

const Native = VencordNative.pluginHelpers.SendToAgent as PluginNative<typeof import("./native")>;

export interface McpSettings {
    serverName: string;
    channelNames: string;
    allowSending: boolean;
    grants: string;
}

type Answer = "once" | "always" | "deny";

let nextRequestAt = 0;
let sendTimes: number[] = [];
const pendingApprovals = new Map<string, Promise<Answer>>();
const onceGrants = new Map<string, number>();

async function discordGet(url: string, query?: Record<string, any>) {
    const now = Date.now();
    const wait = Math.max(0, nextRequestAt - now);
    nextRequestAt = now + wait + MIN_REQUEST_GAP_MS;
    if (wait) await new Promise(r => setTimeout(r, wait));
    return (await RestAPI.get({ url, query })).body;
}

function askUser(summary: string, detail?: string) {
    return new Promise<Answer>(resolve => {
        let timer: ReturnType<typeof setTimeout>;
        const finish = (answer: Answer) => {
            clearTimeout(timer);
            resolve(answer);
        };
        const key = openModal(props => (
            <Modal
                {...props}
                title="An agent is asking for permission"
                actions={[
                    { text: "Deny", variant: "secondary", onClick: () => { finish("deny"); props.onClose(); } },
                    { text: "Allow once", variant: "secondary", onClick: () => { finish("once"); props.onClose(); } },
                    { text: "Always allow", variant: "primary", onClick: () => { finish("always"); props.onClose(); } }
                ]}
            >
                <p style={{ color: "var(--text-default)", marginBottom: 8 }}>{summary}</p>
                {detail && <p style={{ color: "var(--text-muted)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{detail.slice(0, 500)}</p>}
            </Modal>
        ), { onCloseCallback: () => finish("deny") });
        timer = setTimeout(() => closeModal(key), APPROVAL_TIMEOUT_MS);
        showNotification({ title: "An agent is asking for permission", body: summary });
    });
}

// Runs in Discord, where nothing the model says can answer for you
async function requirePermission(settings: McpSettings, key: string, summary: string, detail?: string) {
    if (hasGrant(settings.grants, key)) return;

    const takeOnce = () => {
        const expires = onceGrants.get(key);
        onceGrants.delete(key);
        return !!expires && expires > Date.now();
    };
    if (takeOnce()) return;

    let pending = pendingApprovals.get(key);
    if (!pending) {
        pending = askUser(summary, detail).then(answer => {
            pendingApprovals.delete(key);
            if (answer === "always") settings.grants = addGrant(settings.grants, key);
            if (answer === "once") onceGrants.set(key, Date.now() + ONCE_GRANT_TTL_MS);
            return answer;
        });
        pendingApprovals.set(key, pending);
    }

    const answer = await Promise.race([pending, new Promise<null>(r => setTimeout(() => r(null), APPROVAL_WAIT_MS))]);
    if (answer === null) throw new Error("Waiting for the user to approve in Discord. Try again in a minute. If they aren't there, it will be denied.");
    if (answer === "deny") throw new Error("The user denied this, or didn't answer in time. Don't retry unless they ask.");
    if (answer === "once") takeOnce();
}

function userLabel(userId: string) {
    const user = UserStore.getUser(userId);
    return user ? `${user.globalName ?? user.username} (@${user.username})` : `user ${userId}`;
}

function requireId(value: unknown, name: string) {
    if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error(`${name} must be an ID`);
    return value;
}

// Works out what is being accessed, and whether your allowed list already covers it
async function resolveTarget(settings: McpSettings, args: any) {
    if (args.user_id !== undefined) {
        const userId = requireId(args.user_id, "user_id");
        const channelId = ChannelStore.getDMFromUserId(userId);
        return { channel: channelId ? ChannelStore.getChannel(channelId) : undefined, parent: undefined, userId, access: `user:${userId}`, label: `your DMs with ${userLabel(userId)}`, preapproved: false };
    }

    const channelId = requireId(args.channel_id, "channel_id");
    const channel: any = ChannelStore.getChannel(channelId) ?? await discordGet(`/channels/${channelId}`);
    if (channel.type === DM_CHANNEL_TYPE) {
        const userId = channel.getRecipientId?.() ?? channel.recipients?.[0]?.id;
        return { channel, parent: undefined, userId, access: `user:${userId}`, label: `your DMs with ${userLabel(userId)}`, preapproved: false };
    }
    if (channel.type === GROUP_DM_CHANNEL_TYPE)
        return { channel, parent: undefined, userId: undefined, access: channel.id, label: `the group DM "${channel.name || channel.id}"`, preapproved: false };

    const parent: any = channel.parent_id && (channel.isThread?.() ?? channel.thread_metadata)
        ? ChannelStore.getChannel(channel.parent_id)
        : undefined;
    const guild = GuildStore.getGuild(channel.guild_id);
    return {
        channel,
        parent,
        userId: undefined,
        access: parent?.id ?? channel.id,
        label: `#${channel.name} in ${guild?.name ?? "another server"}`,
        preapproved: guild?.name === settings.serverName && isChannelAllowed(settings.channelNames, channel.name, parent?.name)
    };
}

async function listServers(settings: McpSettings) {
    await requirePermission(settings, "servers", "See the list of servers you're in");
    return { servers: GuildStore.getGuildsArray().map(g => ({ id: g.id, name: g.name })) };
}

async function listChannels(settings: McpSettings, args: any) {
    const defaultGuild = GuildStore.getGuildsArray().find(g => g.name === settings.serverName);
    const guildId = args.server_id !== undefined ? requireId(args.server_id, "server_id") : defaultGuild?.id;
    const guild = guildId && GuildStore.getGuild(guildId);
    if (!guild) throw new Error("You're not in that server");

    const isDefault = guild.id === defaultGuild?.id;
    if (!isDefault || args.all) await requirePermission(settings, `server:${guild.id}`, `See every channel you can see in ${guild.name}`);

    const channels = (GuildChannelStore.getChannels(guild.id).SELECTABLE as any[])
        .map(c => c.channel)
        .filter(c => !isDefault || args.all || isChannelAllowed(settings.channelNames, c.name));

    const result: any[] = [];
    for (const c of channels) {
        const entry: any = { id: c.id, name: c.name };
        if (c.type === FORUM_CHANNEL_TYPE) {
            const { threads } = await discordGet(`/channels/${c.id}/threads/search`, { archived: false, sort_by: "last_message_time", sort_order: "desc", limit: 25 });
            entry.threads = threads.map((t: any) => ({ id: t.id, name: t.name }));
        }
        result.push(entry);
    }
    return { server: guild.name, channels: result };
}

async function findPeople(settings: McpSettings, args: any) {
    await requirePermission(settings, "people", "Search your friends and the people you have DMs with");
    const query = String(args.query ?? "").toLowerCase();
    const ids = new Set([...RelationshipStore.getFriendIDs(), ...ChannelStore.getDMUserIds()]);
    const people: any[] = [];
    for (const id of ids) {
        const user = UserStore.getUser(id);
        if (!user) continue;
        const names = [user.username, user.globalName, RelationshipStore.getNickname(id)];
        if (query && !names.some(n => n?.toLowerCase().includes(query))) continue;
        people.push({ user_id: id, username: user.username, display_name: user.globalName ?? null, friend: RelationshipStore.isFriend(id), has_dm: !!ChannelStore.getDMFromUserId(id) });
        if (people.length >= MAX_PEOPLE) break;
    }
    return { people };
}

async function readMessages(settings: McpSettings, args: any) {
    const { channel, parent, access, label, preapproved } = await resolveTarget(settings, args);
    if (!preapproved) await requirePermission(settings, `read:${access}`, `Read ${label}`);
    if (!channel) throw new Error("You have no DM history with that person");

    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), MAX_MESSAGES);
    const query: Record<string, any> = { limit };
    if (args.before !== undefined) query.before = requireId(String(args.before), "before");
    const messages = await discordGet(Constants.Endpoints.MESSAGES(channel.id), query);
    return { messages: messages.reverse().map((m: any) => toRecord(m, channel, parent)) };
}

function formatSize(bytes: number) {
    return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function uploadToDiscord(channelId: string, uploads: { id: string; filename: string; size: number; }[]) {
    const { body } = await RestAPI.post({
        url: `/channels/${channelId}/attachments`,
        body: { files: uploads.map((u, i) => ({ id: String(i), filename: u.filename, file_size: u.size, is_clip: false })) }
    });
    return Promise.all(body.attachments.map(async (file: any, i: number) => {
        const res = await fetch(file.upload_url, { method: "PUT", body: await Native.readUpload(uploads[i].id) });
        if (!res.ok) throw new Error(`Discord refused ${uploads[i].filename}: HTTP ${res.status}. It may be over your upload limit.`);
        return { id: String(i), filename: uploads[i].filename, uploaded_filename: file.upload_filename };
    }));
}

async function sendMessage(settings: McpSettings, args: any) {
    if (!settings.allowSending) throw new Error("Sending is turned off in the SendToAgent plugin settings");
    const text = args.text ?? "";
    const uploadIds: string[] = args.attachments ?? [];
    if (typeof text !== "string" || !Array.isArray(uploadIds)) throw new Error("text must be a string and attachments a list of upload IDs");
    if (!text.trim() && !uploadIds.length) throw new Error("Send some text or an attachment");
    if (text.length > MAX_MESSAGE_LENGTH) throw new Error(`Messages are limited to ${MAX_MESSAGE_LENGTH} characters`);
    if (uploadIds.length > MAX_ATTACHMENTS) throw new Error(`Send at most ${MAX_ATTACHMENTS} attachments at a time`);
    if (args.reply_to !== undefined) requireId(String(args.reply_to), "reply_to");
    const uploads = await Promise.all(uploadIds.map(id => Native.uploadInfo(String(id))));

    const target = await resolveTarget(settings, args);
    if (!target.channel && !RelationshipStore.isFriend(target.userId!))
        throw new Error("You can only start new DMs with friends. Cold-messaging strangers from an account is what gets it banned.");
    if (!target.preapproved) await requirePermission(settings, `send:${target.access}`, `Send messages as you to ${target.label}`, `First message:\n${text}`);
    // Files need their own approval, even in channels on your allowed list
    if (uploads.length) {
        const list = uploads.map(u => `${u.filename} (${formatSize(u.size)})`).join("\n");
        await requirePermission(settings, `files:${target.access}`, `Send files as you to ${target.label}`, `${list}\n\nMessage:\n${text}`);
    }

    const now = Date.now();
    sendTimes = sendTimes.filter(t => now - t < SEND_WINDOW_MS);
    const last = sendTimes.at(-1);
    if (sendTimes.length >= MAX_SENDS_PER_WINDOW) throw new Error(`Send limit reached: ${MAX_SENDS_PER_WINDOW} messages per hour`);
    if (last && now - last < MIN_SEND_GAP_MS) throw new Error(`Wait ${Math.ceil((MIN_SEND_GAP_MS - (now - last)) / 1000)} seconds before sending again`);
    sendTimes.push(now);

    const channelId = target.channel?.id ?? (await RestAPI.post({ url: "/users/@me/channels", body: { recipient_id: target.userId } })).body.id;
    const attachments = uploads.length ? await uploadToDiscord(channelId, uploads) : [];
    const { body } = await RestAPI.post({
        url: Constants.Endpoints.MESSAGES(channelId),
        body: {
            content: text,
            // Text from an agent never pings @everyone, roles, users or the person replied to
            allowed_mentions: { parse: [], replied_user: false },
            ...(attachments.length && { attachments }),
            ...(args.reply_to !== undefined && { message_reference: { message_id: String(args.reply_to) } })
        }
    });
    await Promise.all(uploads.map(u => Native.removeUpload(u.id)));

    showNotification({
        title: `Agent sent a message to ${target.label}`,
        body: [text.slice(0, 200), ...uploads.map(u => `Attached ${u.filename}`)].filter(Boolean).join("\n"),
        onClick: () => NavigationRouter.transitionTo(`/channels/${target.channel?.guild_id ?? "@me"}/${channelId}/${body.id}`)
    });
    return { status: "sent", message_id: body.id, channel_id: channelId };
}

export function callTool(settings: McpSettings, tool: string, args: any) {
    const input = args ?? {};
    switch (tool) {
        case "discord_list_servers": return listServers(settings);
        case "discord_list_channels": return listChannels(settings, input);
        case "discord_find_people": return findPeople(settings, input);
        case "discord_read_messages": return readMessages(settings, input);
        case "discord_send_message": return sendMessage(settings, input);
        default: throw new Error(`Unknown tool ${tool}`);
    }
}
