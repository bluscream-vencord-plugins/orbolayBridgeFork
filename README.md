# OrbolayBridgeFork

Equicord user plugin: a fork of Equicord's built-in **OrbolayBridge**, which connects Discord to [Orbolay](https://github.com/SpikeHD/Orbolay) over a local WebSocket.

Enable either this or the built-in OrbolayBridge, not both, or both will connect to Orbolay.

## On top of the built-in plugin

- Reconnects with an adjustable backoff (minimum, maximum, multiplier) and can be turned off.
- Settings buttons and toolbox actions to reconnect, send a test notification and open Orbolay's settings.
- Optional "connected" notification in Orbolay and connection toasts.
- Commands from Orbolay to start a stream (game or screen), toggle the camera and play soundboard sounds.
- Forwards typing in your voice channel's server, stream starts and stops, and who is watching your stream.
- Every message to Orbolay goes through one helper that skips sending while the connection isn't open, so Discord events no longer throw "Still in CONNECTING state" while Orbolay isn't running.

## Kept in sync with the built-in plugin

Includes the built-in plugin's changes up to Equicord commit `d1a92f8` (2026-11-18): ShowMeYourName custom names and friend nicknames, the soundboard list (`SOUNDBOARD_UPDATE`), forwarding your voice channel's chat when Orbolay asks for it, notification forwarding, and the button to open Orbolay's settings.

## Install

```sh
cd src/userplugins
git clone https://github.com/bluscream-vencord-plugins/orbolayBridgeFork
```

Rebuild Equicord, disable OrbolayBridge and enable OrbolayBridgeFork. Update with `git pull`.
