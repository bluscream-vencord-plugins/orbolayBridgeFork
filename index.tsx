/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DataStore } from "@api/index";
import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { detectClient } from "@plugins/_core/supportHelper";
import showMeYourName from "@plugins/showMeYourName";
import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { SoundboardSound, VoiceState } from "@vencord/discord-types";
import { findByCodeLazy } from "@webpack";
import { ApplicationStreamingStore, ChannelStore, Constants, FluxDispatcher, GuildMemberStore, GuildStore, MediaEngineStore, React, RelationshipStore, RestAPI, RunningGameStore, SelectedChannelStore, showToast, SoundboardStore, StreamerModeStore, UserStore, VoiceStateStore } from "@webpack/common";

const startStreamFn: ((guildId: string | null, channelId: string, options: Record<string, unknown>) => void) | undefined = findByCodeLazy('type:"STREAM_START"');

const logger = new Logger("OrbolayBridgeFork");

const ORBOLAY_ICON = "https://raw.githubusercontent.com/Equicord/Equicord/refs/heads/main/browser/icon.png";

interface SoundboardSoundPayload {
    sound_id: string;
    name: string;
    volume: number;
    emoji_id: string | null;
    emoji_name: string | null;
    guild_id: string | null;
    available: boolean;
}

let ws: WebSocket | null = null;
let currentChannel: string | null = null;
let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let wasConnected = false;
let isRetrying = false;
let shouldConnect = false;
/** Orbolay asks for voice channel chat with SET_VOICE_CHANNEL_CHAT; off until it does, after every (re)connect. */
let voiceChatEnabled = false;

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

const manualReconnect = (): boolean => {
    try {
        if (reconnectTimeout) {
            clearTimeout(reconnectTimeout);
            reconnectTimeout = null;
        }
        reconnectDelay = (settings.store.minReconnectDelay ?? 1) * 1000;
        isRetrying = false;
        wasConnected = false;
        connect();
        return true;
    } catch {
        return false;
    }
};

const sendTestNotification = (): boolean => send({
    cmd: "MESSAGE_NOTIFICATION",
    message: {
        title: "**Test** Notification",
        body: "**bold** *italic* __underline__ ~~strike~~ `code` ||spoiler||\n# Heading 1\n## Heading 2\n### Heading 3\n- Bullet one\n- Bullet two\n1. First\n2. Second",
        icon: ORBOLAY_ICON,
        guildId: "0",
        channelId: "0",
        messageId: "0",
    }
});

const openConfig = (): boolean => {
    if (send({ cmd: "OPEN_CONFIG" })) return true;
    showToast({ text: "Not connected to Orbolay", variant: "critical" });
    return false;
};

type BtnState = "idle" | "success" | "error";

const OrbolaySettingsButtons = () => {
    const [reconnectState, setReconnectState] = React.useState<BtnState>("idle");
    const [notifState, setNotifState] = React.useState<BtnState>("idle");
    const [configState, setConfigState] = React.useState<BtnState>("idle");

    const withFeedback = (setState: (s: BtnState) => void, action: () => boolean) => () => {
        const ok = action();
        setState(ok ? "success" : "error");
        setTimeout(() => setState("idle"), 2000);
    };

    const btnStyle = (state: BtnState): React.CSSProperties => ({
        transition: "background-color 0.2s ease",
        ...(state === "success" && { backgroundColor: "#3ba55c" }),
        ...(state === "error" && { backgroundColor: "#ed4245" }),
    });

    return (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "10px" }}>
            <Button onClick={withFeedback(setReconnectState, manualReconnect)} style={btnStyle(reconnectState)}>
                Reconnect
            </Button>
            <Button onClick={withFeedback(setNotifState, sendTestNotification)} style={btnStyle(notifState)}>
                Send Test Notification
            </Button>
            <Button onClick={withFeedback(setConfigState, openConfig)} style={btnStyle(configState)}>
                Open Orbolay settings
            </Button>
        </div>
    );
};

const settings = definePluginSettings({
    port: {
        type: OptionType.NUMBER,
        description: "Port to connect to.",
        default: 6888,
        restartNeeded: true
    },
    autoReconnect: {
        type: OptionType.BOOLEAN,
        description: "Auto-reconnect to Orbolay server when connection is lost.",
        default: true,
        restartNeeded: false
    },
    maxReconnectDelay: {
        type: OptionType.SLIDER,
        description: "Maximum reconnect delay (in seconds).",
        markers: [5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 300],
        stickToMarkers: false,
        default: 60,
        restartNeeded: false
    },
    minReconnectDelay: {
        type: OptionType.SLIDER,
        description: "Minimum reconnect delay (in seconds).",
        markers: [1, 2, 5, 10, 15, 20, 25, 30],
        stickToMarkers: false,
        default: 1,
        restartNeeded: false
    },
    reconnectMultiplier: {
        type: OptionType.SLIDER,
        description: "Reconnect backoff multiplier.",
        markers: [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5],
        stickToMarkers: false,
        default: 2,
        restartNeeded: false
    },
    sendConnectedNotification: {
        type: OptionType.BOOLEAN,
        description: "Send a connected notification to Orbolay when connected successfully.",
        default: true,
        restartNeeded: false
    },
    showToasts: {
        type: OptionType.BOOLEAN,
        description: "Show toast notifications for connection events.",
        default: true,
        restartNeeded: false
    },
    buttons: {
        type: OptionType.COMPONENT,
        component: OrbolaySettingsButtons
    }
});

const notify = (text: string, variant: "success" | "critical") => {
    if (settings.store.showToasts) showToast({ text, variant });
};

const sendConfig = () => {
    const userId = UserStore.getCurrentUser()?.id;
    if (userId) send({ cmd: "REGISTER_CONFIG", userId });
};

const waitForPopulate = async <T,>(fn: () => T): Promise<T> => {
    while (true) {
        const result = await fn();
        if (result) return result;
        await new Promise(r => setTimeout(r, 500));
    }
};

const smynInVoice = () => isPluginEnabled(showMeYourName.name) && showMeYourName.settings.store.voiceChannels;

/** The name ShowMeYourName would show: a friend nickname where it applies, else server nickname, display name, username. */
const usernameFor = (guildId: string, userId: string) => {
    const showFriendName = !guildId
        || smynInVoice() && !showMeYourName.settings.store.friendNameOnlyInDirectMessages;

    return (showFriendName && RelationshipStore.getNickname(userId)) ||
        GuildMemberStore.getNick(guildId, userId) ||
        UserStore.getUser(userId)?.globalName ||
        UserStore.getUser(userId)?.username;
};

/** A custom name set in ShowMeYourName, when it shows them in voice channels. */
const customNameFor = async (guildId: string, userId: string) => {
    if (!guildId || !smynInVoice() || showMeYourName.settings.store.customNameOnlyInDirectMessages) return;

    return (await DataStore.get<Record<string, string>>("SMYNCustomNicknames"))?.[userId];
};

/** Users who just joined may not be loaded yet; give them up to three seconds. */
const waitForUserData = async (guildId: string, userId: string) => {
    const deadline = Date.now() + 3000;
    while (!usernameFor(guildId, userId) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 100));
    }
};

/** The voice state fields Orbolay needs; both store entries and gateway updates have them. */
interface VoiceStateFields {
    userId: string;
    channelId?: string | null;
    deaf: boolean;
    mute: boolean;
    selfDeaf: boolean;
    selfMute: boolean;
    selfStream?: boolean;
    stream?: boolean;
    selfVideo?: boolean;
    video?: boolean;
}

/** Whether streams capture sound by default. ApplicationStreamingStore has this at runtime, but Equicord's types don't list it. */
function defaultCaptureSound() {
    const store: object = ApplicationStreamingStore;
    if (!("getDefaultCaptureSettings" in store) || typeof store.getDefaultCaptureSettings !== "function") return true;
    const capture: unknown = store.getDefaultCaptureSettings();
    return typeof capture === "object" && capture !== null && "sound" in capture && typeof capture.sound === "boolean" ? capture.sound : true;
}

const stateToPayload = async (guildId: string, state: VoiceStateFields) => {
    await waitForUserData(guildId, state.userId);

    const activeStream = ApplicationStreamingStore.getCurrentUserActiveStream();
    const isWatchingMe = !!activeStream && !!ApplicationStreamingStore.getViewerIds(activeStream)?.includes(state.userId);

    return {
        userId: state.userId,
        username: await customNameFor(guildId, state.userId) || usernameFor(guildId, state.userId),
        avatarUrl: UserStore.getUser(state.userId)?.avatar,
        channelId: state.channelId ?? null,
        deaf: state.deaf || state.selfDeaf,
        mute: state.mute || state.selfMute,
        streaming: state.selfStream || state.stream,
        video: state.selfVideo || state.video,
        watching: isWatchingMe,
        speaking: false,
    };
};

const channelStatesPayload = (guildId: string, voiceStates: Record<string, VoiceState>) =>
    Promise.all(Object.values(voiceStates).map(s => stateToPayload(guildId, s)));

/** The fork's own soundboard list for one server, sent with CHANNEL_JOINED for PLAY_SOUNDBOARD_SOUND. */
const getSoundboardSounds = (guildId: string) => {
    try {
        const sounds = SoundboardStore?.getSoundsForGuild?.(guildId);
        if (!sounds) return [];
        return Object.values(sounds)
            .filter((s: any) => s.available !== false)
            .map((s: any) => ({
                soundId: s.sound_id ?? s.soundId,
                name: s.name,
                volume: s.volume ?? 1,
                guildId: s.guild_id ?? s.guildId,
                emojiName: s.emoji?.name ?? "🔊",
            }));
    } catch {
        return [];
    }
};

const toSoundboardPayload = (sound: SoundboardSound, fallbackGuild?: string): SoundboardSoundPayload | null => {
    const soundId = sound?.soundId;
    if (!soundId) return null;

    const guildId = sound?.guildId ?? fallbackGuild;

    return {
        sound_id: soundId,
        name: sound.name,
        volume: sound.volume,
        emoji_id: sound?.emojiId ?? null,
        emoji_name: sound?.emojiName ?? null,
        guild_id: !guildId || guildId === "0" ? null : guildId,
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
    if (sounds.length) send({ cmd: "SOUNDBOARD_UPDATE", sounds });
};

const sendChannelJoined = async (guildId: string, channelId: string, voiceStates: Record<string, VoiceState>) => {
    send({
        cmd: "CHANNEL_JOINED",
        guildId,
        channelId,
        channelName: ChannelStore.getChannel(channelId)?.name || "",
        guildName: GuildStore.getGuild(guildId)?.name || "",
        states: await channelStatesPayload(guildId, voiceStates),
        soundboardSounds: getSoundboardSounds(guildId),
    });
};

const incoming = payload => {
    switch (payload.cmd) {
        case "TOGGLE_MUTE":
            FluxDispatcher.dispatch({
                type: "AUDIO_TOGGLE_SELF_MUTE",
                syncRemote: true,
                playSoundEffect: true,
                context: "default"
            });
            break;
        case "TOGGLE_DEAF":
            FluxDispatcher.dispatch({
                type: "AUDIO_TOGGLE_SELF_DEAF",
                syncRemote: true,
                playSoundEffect: true,
                context: "default"
            });
            break;
        case "DISCONNECT":
            FluxDispatcher.dispatch({
                type: "VOICE_CHANNEL_SELECT",
                channelId: null
            });
            break;
        case "STOP_STREAM": {
            const userId = UserStore.getCurrentUser().id;
            const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
            if (!voiceState?.channelId) return;
            const channel = ChannelStore.getChannel(voiceState.channelId);
            if (!channel) return;

            FluxDispatcher.dispatch({
                type: "STREAM_STOP",
                streamKey: `guild:${channel.guild_id}:${voiceState.channelId}:${userId}`,
                appContext: "APP"
            });

            break;
        }
        case "NAVIGATE": {
            if (!payload.guild_id || !payload.channel_id || !payload.message_id) break;

            const { guild_id, channel_id, message_id } = payload;
            FluxDispatcher.dispatch({
                type: "CHANNEL_SELECT",
                guildId: String(guild_id),
                channelId: String(channel_id),
                messageId: String(message_id),
            });

            break;
        }
        case "START_STREAM": {
            if (!startStreamFn) { logger.warn("START_STREAM: startStream fn not found"); break; }
            const userId = UserStore.getCurrentUser().id;
            const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
            if (!voiceState?.channelId) break;
            const channel = ChannelStore.getChannel(voiceState.channelId);
            if (!channel) break;

            const soundEnabled = defaultCaptureSound();

            if (payload.source === "game") {
                const games = RunningGameStore?.getRunningGames?.() ?? [];
                const game = games[0];
                if (!game) { logger.warn("START_STREAM(game): no running game detected"); break; }
                startStreamFn(channel.guild_id ?? null, voiceState.channelId, {
                    pid: game.pid,
                    sourceId: `window:${game.pid}:0`,
                    sourceName: game.name ?? "Game",
                    audioSourceId: game.name ?? "Game",
                    sound: soundEnabled,
                    previewDisabled: false,
                });
            } else {
                startStreamFn(channel.guild_id ?? null, voiceState.channelId, {
                    pid: null,
                    sourceId: "screen:0",
                    sourceName: "Screen",
                    audioSourceId: "Screen",
                    sound: soundEnabled,
                    previewDisabled: false,
                });
            }
            break;
        }
        case "TOGGLE_CAMERA": {
            const enabled = MediaEngineStore?.isVideoEnabled?.() ?? false;
            FluxDispatcher.dispatch({ type: "MEDIA_ENGINE_SET_VIDEO_ENABLED", enabled: !enabled });
            break;
        }
        case "PLAY_SOUNDBOARD_SOUND": {
            const { soundId, guildId } = payload;
            if (!soundId) break;
            const voiceId = SelectedChannelStore.getVoiceChannelId();
            if (!voiceId) break;
            // source_guild_id signals a cross-server (external) soundboard play, which
            // requires the target server to be boost level 2+. Playing a server's own
            // sound in that same server must omit it, or Discord returns 50101.
            const voiceGuildId = ChannelStore.getChannel(voiceId)?.guild_id;
            const body: Record<string, string> = { sound_id: soundId };
            if (guildId && guildId !== voiceGuildId) body.source_guild_id = guildId;
            RestAPI.post({
                url: Constants.Endpoints.SEND_SOUNDBOARD_SOUND(voiceId),
                body
            }).catch((e: any) => logger.error("PLAY_SOUNDBOARD_SOUND failed:", e?.body ?? e?.message ?? e));
            break;
        }
        case "SET_VOICE_CHANNEL_CHAT":
            voiceChatEnabled = payload.enabled === true;
            break;
    }
};

const handleTyping = dispatch => {
    // Only forward typing in the same server as the voice channel you're in.
    if (!currentChannel) return;
    const voiceChannel = ChannelStore.getChannel(currentChannel);
    if (!voiceChannel) return;
    const typingChannel = ChannelStore.getChannel(dispatch.channelId);
    if (!typingChannel || typingChannel.guild_id !== voiceChannel.guild_id) return;

    send({ cmd: "TYPING_START", userId: dispatch.userId, channelId: dispatch.channelId });
};

const handleSpeaking = dispatch => {
    if (!currentChannel || dispatch.channelId !== currentChannel) return;
    send({ cmd: "SPEAKING_UPDATE", userId: dispatch.userId, speaking: !!dispatch.speakingFlags });
};

const handleMessageNotification = dispatch => {
    send({
        cmd: "MESSAGE_NOTIFICATION",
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

// Discord fires STREAM_CREATE/STREAM_DELETE (not VOICE_STATE_UPDATES) when a
// user starts/stops streaming, so we re-emit that user's voice state with an
// explicit streaming flag to keep the overlay in sync.
const handleStreamChange = (streaming: boolean) => async (dispatch: any) => {
    if (!currentChannel) return;
    // streamKey: "guild:<guildId>:<channelId>:<userId>" or "call:<channelId>:<userId>"
    const userId = String(dispatch.streamKey || "").split(":").pop();
    if (!userId) return;
    const voiceState = VoiceStateStore.getVoiceStateForUser(userId);
    if (!voiceState || voiceState.channelId !== currentChannel) return;
    const guildId = ChannelStore.getChannel(currentChannel)?.guild_id;
    const state = await stateToPayload(guildId, { ...voiceState, userId });
    state.streaming = streaming;
    send({ cmd: "VOICE_STATE_UPDATE", state });
};

const handleVoiceStateUpdates = async dispatch => {
    const userId = UserStore.getCurrentUser()?.id;

    for (const state of dispatch.voiceStates) {
        const ourState = state.userId === userId;
        const { guildId } = state;

        if (ourState) {
            if (state.channelId && state.channelId !== currentChannel) {
                const voiceStates = await waitForPopulate(() =>
                    VoiceStateStore?.getVoiceStatesForChannel(state.channelId)
                );

                await sendChannelJoined(guildId, state.channelId, voiceStates);
                currentChannel = state.channelId;
                sendSoundboardUpdate();

                break;
            } else if (!state.channelId) {
                send({ cmd: "CHANNEL_LEFT" });
                currentChannel = null;

                break;
            }
        }

        if (
            !!currentChannel &&
            (state.channelId === currentChannel ||
                state.oldChannelId === currentChannel)
        ) {
            send({ cmd: "VOICE_STATE_UPDATE", state: await stateToPayload(guildId, state as VoiceState) });
        }
    }
};

const handleStreamWatchers = async () => {
    if (!currentChannel) return;
    const voiceStates = VoiceStateStore.getVoiceStatesForChannel(currentChannel);
    if (!voiceStates) return;

    const guildId = ChannelStore.getChannel(currentChannel)?.guild_id;
    if (!guildId) return;

    await sendChannelJoined(guildId, currentChannel, voiceStates);
};

/** Forwards messages in your voice channel's chat to Orbolay, once it asked for them. */
const handleMessageCreate = async ({ channelId, message }) => {
    if (!voiceChatEnabled || !currentChannel || channelId !== currentChannel || !message?.guild_id) return;
    if (StreamerModeStore.enabled) return;

    const { author } = message;
    const nick = await customNameFor(message.guild_id, author.id) || usernameFor(message.guild_id, author.id);

    send({
        cmd: "VOICE_CHANNEL_MESSAGE",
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

const handleStreamerMode = dispatch => {
    send({ cmd: "STREAMER_MODE", enabled: dispatch.value });
};

const cleanWebSocket = () => {
    if (ws) {
        ws.onopen = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        try {
            ws.close();
        } catch (e) {
            logger.error("Failed to close WebSocket:", e);
        }
        ws = null;
    }
};

const connect = () => {
    if (!shouldConnect) return;

    cleanWebSocket();
    voiceChatEnabled = false;

    logger.info(`Connecting to Orbolay server on port ${settings.store.port}...`);

    ws = new WebSocket("ws://127.0.0.1:" + settings.store.port);

    ws.onopen = async () => {
        logger.info("Connected to Orbolay server");
        wasConnected = true;
        isRetrying = false;
        reconnectDelay = (settings.store.minReconnectDelay ?? 1) * 1000;

        notify("Connected to Orbolay server", "success");

        const userId = await waitForPopulate(() => UserStore.getCurrentUser()?.id);
        if (!userId) return;

        sendConfig();

        if (settings.store.sendConnectedNotification) {
            send({
                cmd: "MESSAGE_NOTIFICATION",
                message: {
                    title: "Connected ✅",
                    body: `${detectClient().name} is now connected to Orbolay`,
                    icon: ORBOLAY_ICON,
                    guildId: "0",
                    channelId: "0",
                    messageId: "0",
                }
            });
        }

        // Let the client know whether we are in streamer mode
        send({ cmd: "STREAMER_MODE", enabled: StreamerModeStore.enabled });

        const userVoiceState = VoiceStateStore.getVoiceStateForUser(userId);
        if (!userVoiceState?.channelId) return;

        const channel = ChannelStore.getChannel(userVoiceState.channelId);
        if (!channel) return;

        const guildId = channel.guild_id;
        const channelState = VoiceStateStore.getVoiceStatesForChannel(userVoiceState.channelId);
        if (!guildId || !channelState) return;

        await sendChannelJoined(guildId, userVoiceState.channelId, channelState);
        currentChannel = userVoiceState.channelId;
        sendSoundboardUpdate();
    };

    ws.onmessage = e => {
        try {
            incoming(JSON.parse(e.data));
        } catch (err) {
            logger.error("Error parsing message:", err);
        }
    };

    ws.onerror = e => {
        logger.error("WebSocket error:", e);
    };

    ws.onclose = () => {
        cleanWebSocket();

        if (wasConnected) {
            logger.info("Disconnected from Orbolay server.");
            wasConnected = false;
            notify("Disconnected from Orbolay server", "critical");
        } else if (!isRetrying) {
            notify("Orbolay websocket could not connect. Is it running?", "critical");
            isRetrying = true;
        }

        if (shouldConnect && settings.store.autoReconnect) {
            const currentDelay = reconnectDelay;
            const maxDelayMs = (settings.store.maxReconnectDelay ?? 60) * 1000;
            const minDelayMs = (settings.store.minReconnectDelay ?? 1) * 1000;
            const multiplier = settings.store.reconnectMultiplier ?? 2;
            reconnectDelay = Math.max(minDelayMs, Math.min(reconnectDelay * multiplier, maxDelayMs));

            logger.info(`Reconnecting in ${Math.round(currentDelay)}ms (next backoff: ${Math.round(reconnectDelay)}ms)`);

            reconnectTimeout = setTimeout(() => {
                connect();
            }, currentDelay);
        }
    };
};

export default definePlugin({
    name: "OrbolayBridgeFork",
    description: "Bridge plugin to connect Discord to Orbolay via WebSocket",
    tags: ["Utility", "Voice"],
    authors: [EquicordDevs.SpikeHD],
    settings,
    flux: {
        SPEAKING: handleSpeaking,
        VOICE_STATE_UPDATES: handleVoiceStateUpdates,
        RPC_NOTIFICATION_CREATE: handleMessageNotification,
        TYPING_START: handleTyping,
        STREAMER_MODE: handleStreamerMode,
        STREAM_WATCHERS_ADD: handleStreamWatchers,
        STREAM_WATCHERS_REMOVE: handleStreamWatchers,
        STREAM_CREATE: handleStreamChange(true),
        STREAM_DELETE: handleStreamChange(false),
        MESSAGE_CREATE: handleMessageCreate,
    },
    toolboxActions: {
        "Reconnect": manualReconnect,
        "Test Notification": sendTestNotification,
        "Open Orbolay settings": openConfig,
    },

    start() {
        shouldConnect = true;
        wasConnected = false;
        isRetrying = false;
        reconnectDelay = (settings.store.minReconnectDelay ?? 1) * 1000;
        connect();
    },

    stop() {
        shouldConnect = false;
        if (reconnectTimeout) {
            clearTimeout(reconnectTimeout);
            reconnectTimeout = null;
        }
        cleanWebSocket();
    }
});
