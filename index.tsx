/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { Button, ButtonVariant } from "@components/Button";
import { Grid } from "@components/Grid";
import { detectClient } from "@plugins/_core/supportHelper";
import showMeYourName from "@plugins/showMeYourName";
import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import { sleep } from "@utils/misc";
import definePlugin, { OptionType } from "@utils/types";
import { SoundboardSound, VoiceState } from "@vencord/discord-types";
import { findByCodeLazy } from "@webpack";
import { ApplicationStreamingStore, ChannelStore, Constants, FluxDispatcher, GuildMemberStore, GuildStore, MediaEngineStore, RelationshipStore, RestAPI, RunningGameStore, SelectedChannelStore, showToast, SoundboardStore, StreamerModeStore, UserStore, useState, VoiceStateStore } from "@webpack/common";

import { PATTERNS } from "./patterns";

const startStream: (guildId: string | null, channelId: string, options: Record<string, unknown>) => void = findByCodeLazy(PATTERNS.startStreamCode);

const logger = new Logger("OrbolayBridgeFork");
const { outgoing: OUT, incoming: IN } = PATTERNS;

/** A connection must stay open this long before the reconnect delay starts over, so a flapping server still backs off. */
const STABLE_CONNECTION_MS = 5000;

interface SoundboardSoundPayload {
    sound_id: string;
    name: string;
    volume: number;
    emoji_id: string | null;
    emoji_name: string | null;
    guild_id: string | null;
    available: boolean;
}

/** The voice state fields Orbolay needs; both store entries and gateway updates have them. */
interface VoiceStateFields {
    userId: string;
    channelId?: string | null;
    oldChannelId?: string | null;
    guildId?: string;
    deaf: boolean;
    mute: boolean;
    selfDeaf: boolean;
    selfMute: boolean;
    selfStream?: boolean;
    selfVideo?: boolean;
}

let ws: WebSocket | null = null;
let currentChannel: string | null = null;
let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
let stableTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let wasConnected = false;
let isRetrying = false;
let shouldConnect = false;
/** Orbolay asks for voice channel chat with SET_VOICE_CHANNEL_CHAT; off until it does, after every (re)connect. */
let voiceChatEnabled = false;
/** Voice updates are handled one after another, so a slow name lookup can't let an older state overtake a newer one. */
let voiceQueue: Promise<void> = Promise.resolve();

/**
 * Sends a command to Orbolay if the connection is open. Discord events keep coming while the plugin is still
 * connecting or Orbolay isn't running, and calling `send` on a socket that isn't open throws, so everything goes
 * through here. Returns whether it was sent.
 */
const send = (payload: Record<string, unknown>) => {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
};

const notificationPayload = (title: string, body: string) => ({
    cmd: OUT.messageNotification,
    message: { title, body, icon: PATTERNS.icon, guildId: "0", channelId: "0", messageId: "0" }
});

/** Starts a new connection attempt now. Returns false while the plugin is off, since nothing can happen then. */
const manualReconnect = (): boolean => {
    if (!shouldConnect) return false;
    clearReconnect();
    reconnectDelay = minDelayMs();
    isRetrying = false;
    wasConnected = false;
    connect();
    return true;
};

const sendTestNotification = (): boolean => send(notificationPayload(
    "**Test** Notification",
    "**bold** *italic* __underline__ ~~strike~~ `code` ||spoiler||\n# Heading 1\n## Heading 2\n### Heading 3\n- Bullet one\n- Bullet two\n1. First\n2. Second"
));

const openConfig = (): boolean => send({ cmd: OUT.openConfig });

/** Runs an action and toasts when it couldn't reach Orbolay, for toolbox entries that otherwise give no feedback. */
const withToast = (action: () => boolean) => () => {
    if (!action()) showToast({ text: "Not connected to Orbolay", variant: "critical" });
};

type BtnState = "idle" | "success" | "error";
const BUTTON_VARIANTS: Record<BtnState, ButtonVariant> = { idle: "primary", success: "positive", error: "dangerPrimary" };

function FeedbackButton({ label, action }: { label: string; action(): boolean; }) {
    const [state, setState] = useState<BtnState>("idle");
    const onClick = () => {
        setState(action() ? "success" : "error");
        setTimeout(() => setState("idle"), 2000);
    };
    return <Button variant={BUTTON_VARIANTS[state]} onClick={onClick}>{label}</Button>;
}

const OrbolaySettingsButtons = () => (
    <Grid columns={3} gap="10px">
        <FeedbackButton label="Reconnect" action={manualReconnect} />
        <FeedbackButton label="Send Test Notification" action={sendTestNotification} />
        <FeedbackButton label="Open Orbolay settings" action={openConfig} />
    </Grid>
);

const settings = definePluginSettings({
    port: {
        type: OptionType.NUMBER,
        description: "Port to connect to.",
        default: PATTERNS.defaultPort,
        isValid: (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535 || "Pick a port between 1 and 65535.",
        onChange: () => manualReconnect()
    },
    autoReconnect: {
        type: OptionType.BOOLEAN,
        description: "Auto-reconnect to Orbolay server when connection is lost.",
        default: true,
        onChange: (enabled: boolean) => {
            if (!enabled) clearReconnect();
            else if (shouldConnect && !ws) scheduleReconnect();
        }
    },
    maxReconnectDelay: {
        type: OptionType.SLIDER,
        description: "Maximum reconnect delay (in seconds). If it's below the minimum, the minimum is used.",
        markers: [5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 300],
        stickToMarkers: false,
        default: 60
    },
    minReconnectDelay: {
        type: OptionType.SLIDER,
        description: "Minimum reconnect delay (in seconds).",
        markers: [1, 2, 5, 10, 15, 20, 25, 30],
        stickToMarkers: false,
        default: 1
    },
    reconnectMultiplier: {
        type: OptionType.SLIDER,
        description: "Reconnect backoff multiplier.",
        markers: [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5],
        stickToMarkers: false,
        default: 2
    },
    sendConnectedNotification: {
        type: OptionType.BOOLEAN,
        description: "Send a connected notification to Orbolay when connected successfully.",
        default: true
    },
    showToasts: {
        type: OptionType.BOOLEAN,
        description: "Show toast notifications for connection events.",
        default: true
    },
    buttons: {
        type: OptionType.COMPONENT,
        component: OrbolaySettingsButtons
    }
});

const minDelayMs = () => settings.store.minReconnectDelay * 1000;
const maxDelayMs = () => Math.max(settings.store.maxReconnectDelay, settings.store.minReconnectDelay) * 1000;

const notify = (text: string, variant: "success" | "critical") => {
    if (settings.store.showToasts) showToast({ text, variant });
};

function clearReconnect() {
    if (reconnectTimeout) clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
}

function scheduleReconnect() {
    clearReconnect();
    const delay = reconnectDelay;
    reconnectDelay = Math.max(minDelayMs(), Math.min(reconnectDelay * settings.store.reconnectMultiplier, maxDelayMs()));
    logger.info(`Reconnecting in ${Math.round(delay)}ms (next backoff: ${Math.round(reconnectDelay)}ms)`);
    reconnectTimeout = setTimeout(connect, delay);
}

const smynInVoice = () => isPluginEnabled(showMeYourName.name) && showMeYourName.settings.store.voiceChannels;

/** The name ShowMeYourName would show: a friend nickname where it applies, else server nickname, display name, username. */
const usernameFor = (guildId: string | undefined, userId: string) => {
    const showFriendName = !guildId
        || smynInVoice() && !showMeYourName.settings.store.friendNameOnlyInDirectMessages;

    return (showFriendName && RelationshipStore.getNickname(userId)) ||
        (guildId && GuildMemberStore.getNick(guildId, userId)) ||
        UserStore.getUser(userId)?.globalName ||
        UserStore.getUser(userId)?.username;
};

/** Custom names set in ShowMeYourName, when it shows them in voice channels. Read once per payload batch. */
const customNames = async (guildId: string | undefined) => {
    if (!guildId || !smynInVoice() || showMeYourName.settings.store.customNameOnlyInDirectMessages) return {};
    return (await DataStore.get<Record<string, string>>(PATTERNS.smynCustomNicknamesKey)) ?? {};
};

/** Users who just joined may not be loaded yet; give them up to three seconds. */
const waitForUserData = async (guildId: string | undefined, userId: string) => {
    const deadline = Date.now() + 3000;
    while (!usernameFor(guildId, userId) && Date.now() < deadline) await sleep(100);
};

/** Whether you're streaming and this user watches it. */
const isWatchingMe = (userId: string) => {
    const stream = ApplicationStreamingStore.getCurrentUserActiveStream();
    return !!stream && !!ApplicationStreamingStore.getViewerIds(stream)?.includes(userId);
};

const stateToPayload = async (guildId: string | undefined, state: VoiceStateFields, names?: Record<string, string>) => {
    await waitForUserData(guildId, state.userId);
    const custom = names ?? await customNames(guildId);

    return {
        userId: state.userId,
        username: custom[state.userId] || usernameFor(guildId, state.userId),
        avatarUrl: UserStore.getUser(state.userId)?.avatar,
        channelId: state.channelId ?? null,
        deaf: state.deaf || state.selfDeaf,
        mute: state.mute || state.selfMute,
        streaming: !!state.selfStream,
        // The official app reads `camera`, the forked one `video`.
        camera: !!state.selfVideo,
        video: !!state.selfVideo,
        watching: isWatchingMe(state.userId),
        speaking: false,
    };
};

const channelStatesPayload = async (guildId: string | undefined, voiceStates: Record<string, VoiceState>) => {
    const names = await customNames(guildId);
    return Promise.all(Object.values(voiceStates).map(s => stateToPayload(guildId, s, names)));
};

/** The fork's own soundboard list for one server, sent with CHANNEL_JOINED for PLAY_SOUNDBOARD_SOUND. */
const getSoundboardSounds = (guildId: string | undefined) => (guildId ? SoundboardStore.getSoundsForGuild(guildId) ?? [] : [])
    .filter(s => s.available)
    .map(s => ({ soundId: s.soundId, name: s.name, volume: s.volume, guildId: s.guildId, emojiName: s.emojiName, emojiId: s.emojiId }));

const toSoundboardPayload = (sound: SoundboardSound, fallbackGuild?: string): SoundboardSoundPayload | null => {
    if (!sound.soundId) return null;
    const guildId = sound.guildId ?? fallbackGuild;

    return {
        sound_id: sound.soundId,
        name: sound.name,
        volume: sound.volume,
        emoji_id: sound.emojiId ?? null,
        emoji_name: sound.emojiName ?? null,
        guild_id: !guildId || guildId === PATTERNS.defaultSoundGuild ? null : guildId,
        available: sound.available,
    };
};

/** Every soundboard sound you can use, in upstream Orbolay's SOUNDBOARD_UPDATE format. */
const sendSoundboardUpdate = () => {
    const sounds: SoundboardSoundPayload[] = [];
    for (const [guildKey, guildSounds] of SoundboardStore.getSounds() ?? []) {
        for (const sound of guildSounds ?? []) {
            const payload = toSoundboardPayload(sound, guildKey);
            if (payload) sounds.push(payload);
        }
    }
    if (sounds.length) send({ cmd: OUT.soundboardUpdate, sounds });
};

/** Sends CHANNEL_JOINED unless you moved on while the names were loading. Returns whether it was sent. */
const sendChannelJoined = async (guildId: string | undefined, channelId: string, voiceStates: Record<string, VoiceState>) => {
    const states = await channelStatesPayload(guildId, voiceStates);
    if (currentChannel !== channelId) return false;
    return send({
        cmd: OUT.channelJoined,
        guildId,
        channelId,
        channelName: ChannelStore.getChannel(channelId)?.name || "",
        guildName: guildId ? GuildStore.getGuild(guildId)?.name || "" : "",
        states,
        soundboardSounds: getSoundboardSounds(guildId),
    });
};

interface IncomingPayload {
    cmd?: unknown;
    [key: string]: unknown;
}

const asString = (value: unknown) => typeof value === "string" && value ? value : undefined;

const incoming = (payload: IncomingPayload) => {
    switch (payload.cmd) {
        case IN.toggleMute:
            FluxDispatcher.dispatch({ type: "AUDIO_TOGGLE_SELF_MUTE", syncRemote: true, playSoundEffect: true, context: "default" });
            break;
        case IN.toggleDeaf:
            FluxDispatcher.dispatch({ type: "AUDIO_TOGGLE_SELF_DEAF", syncRemote: true, playSoundEffect: true, context: "default" });
            break;
        case IN.disconnect:
            FluxDispatcher.dispatch({ type: "VOICE_CHANNEL_SELECT", channelId: null });
            break;
        case IN.stopStream: {
            const userId = UserStore.getCurrentUser().id;
            const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
            if (!voiceState?.channelId) return;
            const channel = ChannelStore.getChannel(voiceState.channelId);
            if (!channel) return;

            FluxDispatcher.dispatch({
                type: "STREAM_STOP",
                streamKey: PATTERNS.streamKey(channel.guild_id, voiceState.channelId, userId),
                appContext: "APP"
            });
            break;
        }
        case IN.navigate: {
            // Direct messages come without a server, and test notifications with a channel that doesn't exist.
            const channel = ChannelStore.getChannel(asString(payload.channel_id) ?? "");
            const messageId = asString(payload.message_id);
            if (!channel || !messageId) break;
            FluxDispatcher.dispatch({ type: "CHANNEL_SELECT", guildId: channel.guild_id ?? null, channelId: channel.id, messageId });
            break;
        }
        case IN.startStream: {
            const userId = UserStore.getCurrentUser().id;
            const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
            if (!voiceState?.channelId) break;
            const channel = ChannelStore.getChannel(voiceState.channelId);
            if (!channel) break;

            const sound = true;
            if (payload.source === "game") {
                const game = RunningGameStore.getRunningGames().find(g => g.pid);
                if (!game) { logger.warn("START_STREAM(game): no running game detected"); break; }
                startStream(channel.guild_id ?? null, voiceState.channelId, {
                    pid: game.pid,
                    sourceId: `window:${game.pid}:0`,
                    sourceName: game.name,
                    audioSourceId: game.name,
                    sound,
                    previewDisabled: false,
                });
            } else {
                startStream(channel.guild_id ?? null, voiceState.channelId, {
                    pid: null,
                    sourceId: "screen:0",
                    sourceName: "Screen",
                    audioSourceId: "Screen",
                    sound,
                    previewDisabled: false,
                });
            }
            break;
        }
        case IN.toggleCamera:
            FluxDispatcher.dispatch({ type: "MEDIA_ENGINE_SET_VIDEO_ENABLED", enabled: !MediaEngineStore.isVideoEnabled() });
            break;
        case IN.playSoundboardSound: {
            // The forked app sends soundId and guildId, the official one sound_id and source_guild_id.
            const soundId = asString(payload.soundId ?? payload.sound_id);
            const guildId = asString(payload.guildId ?? payload.source_guild_id);
            const voiceId = SelectedChannelStore.getVoiceChannelId();
            if (!soundId || !voiceId) break;
            // source_guild_id signals a cross-server (external) soundboard play, which
            // requires the target server to be boost level 2+. Playing a server's own
            // sound in that same server, or a default sound, must omit it, or Discord returns 50101.
            const voiceGuildId = ChannelStore.getChannel(voiceId)?.guild_id;
            const body: Record<string, string> = { sound_id: soundId };
            if (guildId && guildId !== voiceGuildId && guildId !== PATTERNS.defaultSoundGuild) body.source_guild_id = guildId;
            RestAPI.post({ url: Constants.Endpoints.SEND_SOUNDBOARD_SOUND(voiceId), body })
                .catch(e => logger.error("PLAY_SOUNDBOARD_SOUND failed:", e?.body ?? e?.message ?? e));
            break;
        }
        case IN.setVoiceChannelChat:
            voiceChatEnabled = payload.enabled === true;
            break;
    }
};

const inCurrentChannel = (userId: string) => !!currentChannel && VoiceStateStore.getVoiceStateForUser(userId)?.channelId === currentChannel;

/** Fork-only: typing in the voice channel's server. DM calls are skipped, every DM would match there. */
const handleTyping = ({ channelId, userId }: { channelId: string; userId: string; }) => {
    const guildId = currentChannel ? ChannelStore.getChannel(currentChannel)?.guild_id : undefined;
    if (!guildId || ChannelStore.getChannel(channelId)?.guild_id !== guildId) return;
    send({ cmd: OUT.typingStart, userId, channelId });
};

/** Discord's SPEAKING event has no channel, so the user's voice state decides whether it belongs to your channel. */
const handleSpeaking = ({ userId, speakingFlags }: { userId: string; speakingFlags: number; }) => {
    if (!inCurrentChannel(userId)) return;
    send({ cmd: OUT.voiceStateUpdate, state: { userId, speaking: !!speakingFlags } });
};

const handleMessageNotification = (dispatch: { title: string; body: string; icon: string; message: { guild_id?: string; channel_id: string; id: string; }; }) => {
    send({
        cmd: OUT.messageNotification,
        message: {
            title: dispatch.title,
            body: dispatch.body,
            icon: dispatch.icon,
            guildId: dispatch.message.guild_id,
            channelId: dispatch.message.channel_id,
            messageId: dispatch.message.id,
        }
    });
};

/** A stream in your channel started, stopped or changed: send that user's voice state as the store has it now. */
const handleStreamChange = async ({ streamKey }: { streamKey?: string; }) => {
    const userId = String(streamKey ?? "").split(":").pop();
    if (!userId || !currentChannel || !inCurrentChannel(userId)) return;
    const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
    if (!voiceState) return;
    const channelId = currentChannel;
    const state = await stateToPayload(ChannelStore.getChannel(channelId)?.guild_id, voiceState);
    if (currentChannel === channelId) send({ cmd: OUT.voiceStateUpdate, state });
};

async function processVoiceStates(voiceStates: VoiceStateFields[]) {
    const userId = UserStore.getCurrentUser()?.id;

    for (const state of voiceStates) {
        const { guildId } = state;

        if (state.userId === userId) {
            if (state.channelId && state.channelId !== currentChannel) {
                // Recorded before any waiting, so leaving or a second update meanwhile sees the new channel.
                const channelId = currentChannel = state.channelId;
                const voiceStates = VoiceStateStore.getVoiceStatesForChannel(channelId);
                if (await sendChannelJoined(guildId, channelId, voiceStates)) sendSoundboardUpdate();
                break;
            } else if (!state.channelId) {
                // Switching servers also sends a leave for the old server, which can arrive after the join.
                const current = currentChannel ? ChannelStore.getChannel(currentChannel) : undefined;
                if (current && (current.guild_id ?? null) !== (guildId ?? null)) continue;
                currentChannel = null;
                send({ cmd: OUT.channelLeft });
                break;
            }
        }

        if (currentChannel && (state.channelId === currentChannel || state.oldChannelId === currentChannel)) {
            const channelId = currentChannel;
            const payload = await stateToPayload(guildId, state);
            if (currentChannel === channelId) send({ cmd: OUT.voiceStateUpdate, state: payload });
        }
    }
}

const enqueue = (task: () => Promise<void>) => {
    voiceQueue = voiceQueue.then(task).catch(err => logger.error("Handling voice states failed", err));
};

const handleVoiceStateUpdates = ({ voiceStates }: { voiceStates: VoiceStateFields[]; }) => enqueue(() => processVoiceStates(voiceStates));

/** Forwards messages in your voice channel's chat to Orbolay, once it asked for them. */
const handleMessageCreate = async ({ channelId, message, optimistic }: {
    channelId: string;
    optimistic?: boolean;
    message?: {
        id: string;
        type: number;
        guild_id?: string;
        content: string;
        author: { id: string; username: string; global_name?: string | null; globalName?: string | null; avatar?: string | null; };
        mentions?: { id: string; username: string; global_name?: string | null; globalName?: string | null; }[];
    };
}) => {
    // Your own messages arrive twice, first as an optimistic local copy.
    if (optimistic || !voiceChatEnabled || !currentChannel || channelId !== currentChannel || !message?.guild_id) return;
    if (StreamerModeStore.enabled) return;

    const { author } = message;
    const nick = (await customNames(message.guild_id))[author.id] || usernameFor(message.guild_id, author.id);

    send({
        cmd: OUT.voiceChannelMessage,
        channel_id: channelId,
        channel_name: ChannelStore.getChannel(channelId)?.name ?? null,
        guild_name: GuildStore.getGuild(message.guild_id)?.name ?? null,
        message: {
            id: message.id,
            type: message.type,
            guild_id: message.guild_id,
            content: message.content,
            nick: nick ?? null,
            blocked: RelationshipStore.isBlockedOrIgnored(author.id),
            author: {
                id: author.id,
                username: author.username,
                global_name: author.global_name ?? author.globalName ?? null,
                avatar: author.avatar ?? null,
            },
            mentions: (message.mentions ?? []).map(m => ({ id: m.id, username: m.username, global_name: m.global_name ?? m.globalName ?? null })),
        },
    });
};

const handleStreamerMode = () => {
    send({ cmd: OUT.streamerMode, enabled: StreamerModeStore.enabled });
};

const cleanWebSocket = () => {
    if (stableTimer) clearTimeout(stableTimer);
    stableTimer = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
};

/**
 * Tells Orbolay who you are and which voice channel you're in. Runs after connecting to Orbolay and again whenever
 * Discord logs in: the plugin can start before anyone is logged in, and the account can change.
 */
async function register() {
    const userId = UserStore.getCurrentUser()?.id;
    if (!userId || !send({ cmd: OUT.registerConfig, userId })) return;

    // Let the client know whether we are in streamer mode
    handleStreamerMode();

    const channelId = VoiceStateStore.getVoiceStateForUser(userId)?.channelId;
    const previous = currentChannel;
    currentChannel = channelId ?? null;
    if (!channelId) {
        if (previous) send({ cmd: OUT.channelLeft });
        return;
    }

    const guildId = ChannelStore.getChannel(channelId)?.guild_id ?? undefined;
    const channelState = VoiceStateStore.getVoiceStatesForChannel(channelId);
    if (await sendChannelJoined(guildId, channelId, channelState)) sendSoundboardUpdate();
}

/** Everything sent after connecting. */
function onConnected(socket: WebSocket) {
    // Only reset the backoff once the connection proved stable, so a server that accepts and drops still backs off.
    stableTimer = setTimeout(() => {
        if (ws === socket && shouldConnect) reconnectDelay = minDelayMs();
    }, STABLE_CONNECTION_MS);

    notify("Connected to Orbolay server", "success");

    if (settings.store.sendConnectedNotification)
        send(notificationPayload("Connected ✅", `${detectClient().name} is now connected to Orbolay`));

    // Queued behind pending voice updates, so they can't overwrite the channel this reports.
    enqueue(register);
}

const connect = () => {
    reconnectTimeout = null;
    if (!shouldConnect) return;

    cleanWebSocket();
    voiceChatEnabled = false;

    logger.info(`Connecting to Orbolay server on port ${settings.store.port}...`);

    let socket: WebSocket;
    try {
        socket = ws = new WebSocket(PATTERNS.host + settings.store.port);
    } catch (err) {
        logger.error("Couldn't open the WebSocket, check the port setting", err);
        return;
    }

    socket.onopen = () => {
        logger.info("Connected to Orbolay server");
        wasConnected = true;
        isRetrying = false;
        onConnected(socket);
    };

    socket.onmessage = e => {
        let payload: IncomingPayload;
        try {
            payload = JSON.parse(e.data);
        } catch (err) {
            logger.error("Orbolay sent a message that isn't JSON:", err);
            return;
        }
        try {
            incoming(payload);
        } catch (err) {
            logger.error(`Handling ${String(payload.cmd)} failed:`, err);
        }
    };

    socket.onerror = e => {
        logger.error("WebSocket error:", e);
    };

    socket.onclose = () => {
        ws = null;
        cleanWebSocket();

        if (wasConnected) {
            logger.info("Disconnected from Orbolay server.");
            wasConnected = false;
            notify("Disconnected from Orbolay server", "critical");
        } else if (!isRetrying) {
            notify("Orbolay websocket could not connect. Is it running?", "critical");
            isRetrying = true;
        }

        if (shouldConnect && settings.store.autoReconnect) scheduleReconnect();
    };
};

export default definePlugin({
    name: "OrbolayBridgeFork",
    description: "Bridge plugin to connect Discord to Orbolay via WebSocket.",
    tags: ["Utility", "Voice"],
    authors: [
        EquicordDevs.SpikeHD,
        { name: "Bluscream", id: 467777925790564352n },
        { name: "Claude Opus 5.5", id: 0n },
        { name: "Claude Fable 5.2", id: 0n }
    ],
    settings,
    flux: {
        SPEAKING: handleSpeaking,
        VOICE_STATE_UPDATES: handleVoiceStateUpdates,
        RPC_NOTIFICATION_CREATE: handleMessageNotification,
        TYPING_START: handleTyping,
        STREAMER_MODE_UPDATE: handleStreamerMode,
        STREAM_CREATE: handleStreamChange,
        STREAM_UPDATE: handleStreamChange,
        STREAM_DELETE: handleStreamChange,
        MESSAGE_CREATE: handleMessageCreate,
        CONNECTION_OPEN: () => enqueue(register),
    },
    toolboxActions: {
        "Reconnect": manualReconnect,
        "Test Notification": withToast(sendTestNotification),
        "Open Orbolay settings": withToast(openConfig),
    },

    start() {
        shouldConnect = true;
        wasConnected = false;
        isRetrying = false;
        reconnectDelay = minDelayMs();
        connect();
    },

    stop() {
        shouldConnect = false;
        clearReconnect();
        cleanWebSocket();
        currentChannel = null;
        voiceChatEnabled = false;
    }
});
