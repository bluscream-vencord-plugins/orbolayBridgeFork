/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/** Orbolay's WebSocket protocol and the Discord names this plugin relies on. */
export const PATTERNS = {
    /** Orbolay listens on ws://127.0.0.1:<port>. */
    host: "ws://127.0.0.1:",
    defaultPort: 6888,

    /** Commands sent to Orbolay. The ones marked fork-only are ignored (and logged) by the official app. */
    outgoing: {
        registerConfig: "REGISTER_CONFIG",
        openConfig: "OPEN_CONFIG",
        channelJoined: "CHANNEL_JOINED",
        channelLeft: "CHANNEL_LEFT",
        voiceStateUpdate: "VOICE_STATE_UPDATE",
        messageNotification: "MESSAGE_NOTIFICATION",
        streamerMode: "STREAMER_MODE",
        soundboardUpdate: "SOUNDBOARD_UPDATE",
        voiceChannelMessage: "VOICE_CHANNEL_MESSAGE",
        /** Fork-only. */
        typingStart: "TYPING_START"
    },

    /** Commands Orbolay sends. */
    incoming: {
        toggleMute: "TOGGLE_MUTE",
        toggleDeaf: "TOGGLE_DEAF",
        disconnect: "DISCONNECT",
        stopStream: "STOP_STREAM",
        navigate: "NAVIGATE",
        setVoiceChannelChat: "SET_VOICE_CHANNEL_CHAT",
        /** Fork-only. */
        startStream: "START_STREAM",
        /** Fork-only. */
        toggleCamera: "TOGGLE_CAMERA",
        /** Fork-only. */
        playSoundboardSound: "PLAY_SOUNDBOARD_SOUND"
    },

    /** Discord's webpack code for starting a stream. */
    startStreamCode: 'type:"STREAM_START"',
    /** "guild:<guildId>:<channelId>:<userId>" or "call:<channelId>:<userId>". */
    streamKey: (guildId: string | null | undefined, channelId: string, userId: string) =>
        guildId ? `guild:${guildId}:${channelId}:${userId}` : `call:${channelId}:${userId}`,
    /** Default soundboard sounds belong to this pseudo server. */
    defaultSoundGuild: "0",
    /** Shown in Orbolay for test and connected notifications. */
    icon: "https://raw.githubusercontent.com/Equicord/Equicord/refs/heads/main/browser/icon.png",
    /** ShowMeYourName stores custom nicknames under this DataStore key. */
    smynCustomNicknamesKey: "SMYNCustomNicknames"
};
