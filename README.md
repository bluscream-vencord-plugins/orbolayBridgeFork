# OrbolayBridgeFork

Equicord user plugin: a fork of Equicord's built-in **OrbolayBridge**, which connects Discord to [Orbolay](https://github.com/SpikeHD/Orbolay) over a local WebSocket.

Enable either this or the built-in OrbolayBridge, not both, or both will connect to Orbolay.

## On top of the built-in plugin

- Reconnects with an adjustable backoff (minimum, maximum, multiplier) that can be turned off. The delay only starts over once a connection stayed open for five seconds, so a server that accepts and drops connections still backs off.
- Settings buttons and toolbox actions to reconnect, send a test notification and open Orbolay's settings.
- Optional "connected" notification in Orbolay and connection toasts.
- Live streamer mode changes are forwarded, not just the state when connecting.
- Every message to Orbolay goes through one helper that skips sending while the connection isn't open, so Discord events no longer throw "Still in CONNECTING state" while Orbolay isn't running.
- Voice updates are handled in order, and a channel you already left is never reported as joined.
- Switching to a voice channel in another server no longer shows you as disconnected when the old server's leave arrives late.
- Orbolay is told who you are again whenever Discord logs in, so it also works when Orbolay connects before Discord has loaded your account, and after switching accounts.
- Clicking a direct message notification in Orbolay opens it. The built-in plugin only handles server messages.
- The official app's soundboard works: it sends `PLAY_SOUNDBOARD_SOUND` with `sound_id` and `source_guild_id`, which the built-in plugin doesn't handle.
- Voice states carry `camera`, which the official app reads.

Not handled, same as the built-in plugin: the official app's `SET_USER_VOLUME` (the volume slider in its user menu).

## Fork-only protocol additions

These need a forked Orbolay that understands them. The official app ignores them; for unknown commands it logs a warning.

| Direction | Command or field | Meaning |
| --- | --- | --- |
| to Orbolay | `TYPING_START` `{ userId, channelId }` | Someone is typing in your voice channel's server (not sent in DM calls). |
| to Orbolay | `CHANNEL_JOINED` extra fields `guildId`, `channelId`, `channelName`, `guildName`, `soundboardSounds` | Channel details and the server's soundboard. |
| to Orbolay | voice state fields `video`, `watching` | Camera on, and whether they watch your stream. |
| from Orbolay | `START_STREAM` `{ source: "game" \| "screen" }` | Start streaming the running game or the screen. |
| from Orbolay | `TOGGLE_CAMERA` | Toggle your camera. |
| from Orbolay | `PLAY_SOUNDBOARD_SOUND` `{ soundId, guildId }` | Play a soundboard sound in your voice channel. The official app's `{ sound_id, source_guild_id }` works too. |

Speaking is sent the way the official app expects it, as `VOICE_STATE_UPDATE` with `{ userId, speaking }`.

## Kept in sync with the built-in plugin

Includes the built-in plugin's changes up to Equicord commit `d1a92f8`: ShowMeYourName custom names and friend nicknames, the soundboard list (`SOUNDBOARD_UPDATE`), forwarding your voice channel's chat when Orbolay asks for it, notification forwarding, and the button to open Orbolay's settings.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Port | 6888 | Orbolay's port, 1 to 65535. Changing it reconnects. |
| Auto reconnect | on | Reconnect after the connection drops. |
| Minimum / maximum reconnect delay | 1 s / 60 s | The first wait, and the longest one. A maximum below the minimum uses the minimum. |
| Reconnect multiplier | 2 | How much each failed attempt lengthens the next wait. |
| Connected notification | on | Show "Connected" in Orbolay after connecting. |
| Show toasts | on | Toasts for connecting and disconnecting. |

## Install

```sh
cd src/userplugins
git clone https://github.com/bluscream-vencord-plugins/orbolayBridgeFork
```

Rebuild Equicord, disable OrbolayBridge and enable OrbolayBridgeFork. Update with `git pull`.
