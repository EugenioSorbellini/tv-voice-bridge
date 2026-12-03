"""Protocol limits and integration identifiers."""

DOMAIN = "tv_voice_bridge"
VERSION = "1.4.0-alpha.1"
CONF_REMOTE_ENTITY = "remote_entity"
CONF_ANDROIDTV_ENTRY_ID = "androidtv_entry_id"
SAMPLE_RATE = 16000
CHUNK_BYTES = 8192
MAX_CHUNK_BYTES = 16384
MAX_SECONDS = 15
MAX_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS
CONNECT_TIMEOUT = 10.0
VOICE_START_TIMEOUT = 5.0
VOICE_READY_DELAY = 1.0
# Voice modes: "assistant" presses SEARCH and uploads on release (the default);
# "app" presses OK on an app's focused mic and forwards audio live.
MODE_ASSISTANT = "assistant"
MODE_APP = "app"
MODES = (MODE_ASSISTANT, MODE_APP)
# The Shield offered voice about 0.2 s after OK; nothing listening means no offer.
APP_OFFER_TIMEOUT = 3.0
# 100 ms of audio: below the Shield's ~9 KB AudioTrack buffer, so no backpressure.
LIVE_CHUNK_BYTES = 3200
UPLOAD_IDLE_SECONDS = 15.0
FIRST_AUDIO_TIMEOUT = MAX_SECONDS + UPLOAD_IDLE_SECONDS
SESSION_TIMEOUT = 90.0
CLOSE_TIMEOUT = 5.0
TERMINAL_ERROR_SECONDS = 30.0
MAX_TERMINAL_ERRORS = 128
# HA's first byte routes the frame. Our header prevents replay and slot reuse.
BINARY_HEADER_BYTES = 20  # 16-byte session token + uint32 little-endian sequence
