# WebSocket protocol

All commands use HA's authenticated WebSocket connection and require TV-control permission, checked again on every audio and stop operation. Each TV can have one active recording; TVs are independent.

## Commands

| Command | Takes | Result and effect |
| --- | --- | --- |
| `tv_voice_bridge/start` | Fresh 32-character lowercase hex `request_id`, optional `remote_entity`, optional `mode` (`assistant`, the default, or `app`) | Reserves the TV, connects and requests voice. In `assistant` mode returns `session_id`, `binary_handler_id`, `protocol_version: 2`, `sample_rate: 16000`, `chunk_bytes: 8192`, `max_seconds: 15`, `max_bytes: 480000`. In `app` mode it is a subscription; see [App mode](#app-mode). |
| `tv_voice_bridge/progress` | `session_id`, next expected `sequence` | Returns `received_bytes`. |
| `tv_voice_bridge/stop` | `session_id`, `cancel` (default false), `expected_bytes` | When `expected_bytes` matches the received total, forwards the held audio to the TV in `chunk_bytes` pieces and ends voice; with `cancel`, discards it. Replies after the TV connection closes with `received_bytes`, `forwarded_bytes`, `peak`, `delivery_failed` and `error`. |
| `tv_voice_bridge/cancel` | `request_id` | Cancels the connection's pending or ready session, including during start. Idempotent. |
| `tv_voice_bridge/list` | — | TVs the user may control. |

## Audio frames

Audio travels only as binary frames on the same WebSocket: one HA handler byte, the 16-byte session token, a uint32 little-endian sequence starting at zero, then 1–16384 bytes of even-length PCM16LE. Frames and commands keep WebSocket order. In `assistant` mode the bridge holds the audio in memory and forwards it to the TV only on stop; in `app` mode it forwards each frame as it arrives.

## Limits

| Limit | Value |
| --- | --- |
| TV connection | 10 s |
| Voice start after the 1 s readiness delay | 5 s (`app` mode: 3 s, then `no_app_listening`) |
| First audio after voice start | 30 s |
| Upload inactivity after that | 15 s |
| Session lifetime | 90 s |
| Audio per session | 480000 bytes |

Uploaded frames extend the inactivity deadline, never the session lifetime.

## Errors and cleanup

Errors are stable codes that frontends localize. Logs never include audio payloads or exception text. After a frame failure or timeout, the owning connection receives the original code on progress or stop for 30 seconds (at most 128 retained across the integration); other connections receive `session_ended`. Disconnect, entry unload and HA shutdown clean up sessions.

## App mode

`start` with `mode: "app"` asks a TV app's own voice search to listen, such as YouTube's on-screen mic, instead of the assistant. The user first moves the TV's focus onto the app's mic icon.

1. The result only acknowledges the subscription (`null`). Startup runs as in `assistant` mode, but the bridge presses **OK** (DPAD_CENTER) instead of SEARCH and waits up to 3 s for the TV's voice offer. Offers without a package list are accepted.
2. An event `{"type": "listening", ...}` follows with the same session fields as an `assistant` result, plus `mode: "app"` and `chunk_bytes: 3200` (100 ms). Binary frames then stream as usual, and the bridge forwards each one to the TV at once.
3. Exactly one terminal event ends the subscription:
   - `{"type": "ended", ...}` with the `stop` result fields plus `ended_by_tv`. With `error: null` and `ended_by_tv: true`, the app heard the end of speech and closed voice: the normal end. After the TV's close the bridge sends no voice end.
   - `{"type": "error", "code": ...}` when startup fails, for example `no_app_listening` when no app started recording after OK.

`stop` (with matching `expected_bytes`) ends voice early; its reply follows the `ended` event. Unsubscribing (`unsubscribe_events`) or `cancel` closes the session and ends voice. **Cancelling cannot recall audio**: frames already reached the TV. The 15 s cap, inactivity deadlines, ownership and permission checks are the same as in `assistant` mode.

### In-app voice on Android TV

Observed on an NVIDIA Shield (Android 11, Remote Service 7.00.999235495, YouTube 5.30.340) with a standalone test client, before the bridge implemented app mode:

- Every connected client that announces the voice feature is an audio device for the Remote Service. **The last client that sends a key becomes the active one.** So the bridge presses OK from its own connection: keys from HA's core Android TV Remote connection or the physical remote come from different clients.
- The Remote Service offers voice to the active client **only when an app starts recording** (16 kHz mono, VOICE_RECOGNITION). An app that is already listening sends no offer when the focus moves, so its listening screen must be closed first.
- In-app offers carry no package list and used session id 1. Assistant offers list `com.google.android.katniss`.
- YouTube closes voice (server field 31) about 0.8–1 s after speech ends: offer to close took 2.6–2.8 s for 1.7–1.8 s of speech.
- Sending more than about 9 KB at once logs `AudioTrack internal buffer is full`; the Shield applies backpressure and nothing is lost. A burst of 3.2 s right after the offer, and an offer held 5 s before any audio, both worked.
- YouTube recognized Hebrew itself; no speech-to-text runs on the bridge side.

## TV messages

`custom_components/tv_voice_bridge/voice.proto` defines the voice messages: client field 30 configures the session, 31 carries raw audio and 32 ends voice; server field 30 requests voice and 31 closes the session. Handshake, ping and key messages follow upstream `remotemessage.proto` numbering, and tests check them against `tests/upstream_schema.proto`, a fixed copy of the androidtvremote2 0.3.2 layout. Session behaviour on the TV side is described in [Compatibility](compatibility.md).
