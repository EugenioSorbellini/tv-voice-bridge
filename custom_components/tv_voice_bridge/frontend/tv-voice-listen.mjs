// Tap-to-talk for a TV app's own voice search ("app" mode), with a full-screen
// listening overlay. Loaded on every dashboard with the card, so other cards can
// trigger it without a TV Voice card on the view:
//   window.tvVoiceBridge.listen({ remote_entity: 'remote.tv' })
//   a DOM event named 'tv-voice-bridge-listen' (android-tv-card: fire-dom-event)
//   HA's 'll-custom' event with { tv_voice_bridge: { remote_entity } } (core cards)
// The TV ends listening when the app hears the end of speech. Audio is forwarded
// live, so cancelling cannot recall what already reached the TV.
import { localize } from './localize.mjs';

export const LISTEN_EVENT = 'tv-voice-bridge-listen';
const SAMPLE_RATE = 16000;
const MAX_SECONDS = 15;
// The server allows 10 s to connect, 1 s handshake settle and 3 s for the offer.
const START_TIMEOUT_MS = 16000;
// Never leave a microphone open: the TV and the 15 s cap normally end it first.
const SESSION_TIMEOUT_MS = MAX_SECONDS * 1000 + 10000;
const REQUEST_TIMEOUT_MS = 10000;
const FLUSH_TIMEOUT_MS = 300;
export const ERROR_LINGER_MS = 5000;
const HEADER_BYTES = 21; // Handler id, 16-byte session token, uint32 LE sequence.
const coded = (code) => Object.assign(new Error(code), { code });

export function errorCode(error) {
  if (['NotAllowedError', 'SecurityError'].includes(error?.name)) return 'microphone_denied';
  if (error?.name === 'NotFoundError') return 'microphone_missing';
  if (['NotReadableError', 'TrackStartError'].includes(error?.name)) return 'microphone_busy';
  const code = typeof error?.code === 'string' ? error.code : '';
  // Known codes only, never free-form error text.
  return code && localize('en', `errors.${code}`) !== `errors.${code}` ? code : 'unavailable';
}

function timeout(promise, ms, code) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(coded(code)), ms);
  })]).finally(() => clearTimeout(timer));
}

// One tap-to-talk session. States: starting -> listening -> stopping -> done.
// start() must run inside the user's tap: iOS only opens the microphone and
// resumes audio from a gesture.
export class VoiceListener {
  constructor({ hass, remoteEntity, view, win = globalThis.window, doc = globalThis.document }) {
    this.hass = hass;
    this.remoteEntity = remoteEntity;
    this.view = view;
    this.win = win;
    this.doc = doc;
    this.state = 'idle';
    this.error = null;
    this.sentBytes = 0;
    this.capturedBytes = 0;
    this._queue = [];
    this._sequence = 0;
    this._session = null;
    this._terminal = false;
    this.done = new Promise(resolve => { this._resolveDone = resolve; });
    this._onHide = () => { if (this.doc?.hidden) this.cancel(); };
    this._onPageHide = () => this.cancel();
    this._onDisconnect = () => this._fail(coded('disconnected'));
  }

  start() {
    if (this.state !== 'idle') return this.done;
    this.state = 'starting';
    this.view.show('starting');
    try {
      if (!this.hass?.connection) throw coded('unknown_command');
      if (!this.win?.isSecureContext || !globalThis.navigator?.mediaDevices?.getUserMedia) {
        throw coded('secure_context');
      }
      const AudioContext = this.win.AudioContext || this.win.webkitAudioContext;
      if (!AudioContext) throw coded('browser_unsupported');
      // Both calls stay synchronous in the gesture.
      this._context = new AudioContext();
      this._resume = this._context.resume();
      this._resume.catch(() => {});
      this._media = globalThis.navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (error) {
      this._fail(error);
      return this.done;
    }
    this.doc?.addEventListener?.('visibilitychange', this._onHide);
    this.win.addEventListener?.('pagehide', this._onPageHide);
    this._connection = this.hass.connection;
    this._connection.addEventListener?.('disconnected', this._onDisconnect);
    this._sessionTimer = setTimeout(() => this._fail(coded('session_timeout')), SESSION_TIMEOUT_MS);
    this._run().catch(error => this._fail(error));
    return this.done;
  }

  get active() { return ['starting', 'listening', 'stopping'].includes(this.state); }

  async _run() {
    const media = await this._media;
    this._media = media;
    if (!this.active) { this._stopTracks(); return; }
    await timeout(this._resume, 4000, 'audio_blocked');
    if (!this.active) return;
    const context = this._context;
    if (!context.audioWorklet || !this.win.AudioWorkletNode) throw coded('browser_unsupported');
    await context.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
    if (!this.active) return;
    this._processor = new this.win.AudioWorkletNode(context, 'tv-voice-pcm', {
      processorOptions: { targetRate: SAMPLE_RATE, maxSeconds: MAX_SECONDS },
    });
    this._captureDone = new Promise(resolve => { this._resolveCapture = resolve; });
    this._processor.port.onmessage = ({ data }) => this._onCapture(data);
    this._processor.onprocessorerror = () => this._fail(coded('capture_failed'));
    this._source = context.createMediaStreamSource(media);
    this._mute = context.createGain();
    this._mute.gain.value = 0;
    this._source.connect(this._processor);
    this._processor.connect(this._mute);
    this._mute.connect(context.destination);
    // The microphone works: only now press OK on the TV. Speech before the TV
    // is ready is queued and sent as a burst, which the TV plays out in real time.
    this._startTimer = setTimeout(() => this._fail(coded('session_timeout')), START_TIMEOUT_MS);
    const message = {
      type: 'tv_voice_bridge/start',
      request_id: globalThis.crypto.randomUUID().replaceAll('-', ''),
      mode: 'app',
      ...(this.remoteEntity ? { remote_entity: this.remoteEntity } : {}),
    };
    const unsubscribe = await this._connection.subscribeMessage(
      event => this._onEvent(event), message, { resubscribe: false });
    if (this._terminal) return;
    this._unsubscribe = unsubscribe;
    if (!this.active) this._unsubscribeNow();
  }

  _onEvent(event) {
    if (this._terminal) return;
    if (event?.type === 'listening') {
      if (!this.active) return;
      if (event.protocol_version !== 2 || event.sample_rate !== SAMPLE_RATE ||
          !Number.isInteger(event.binary_handler_id) || event.binary_handler_id < 1 ||
          !Number.isInteger(event.chunk_bytes) || event.chunk_bytes < 2 || event.chunk_bytes > 16384 ||
          !/^[0-9a-f]{32}$/.test(event.session_id ?? '')) {
        this._fail(coded('unsupported_version'));
        return;
      }
      clearTimeout(this._startTimer);
      this._session = event;
      this._header = new Uint8Array(HEADER_BYTES);
      this._header[0] = event.binary_handler_id;
      this._header.set(Uint8Array.from(event.session_id.match(/../g), value => parseInt(value, 16)), 1);
      if (this.state === 'starting') {
        this.state = 'listening';
        this.view.show('listening');
      }
      this._pump();
      if (this.state === 'stopping') this._sendStop();
      return;
    }
    this._terminal = true;
    this._unsubscribe = null; // The server ended the subscription.
    if (event?.type === 'ended' && !event.error) this._finish(null);
    else this._fail(coded(event?.type === 'ended' ? event.error : event?.code));
  }

  _onCapture(data) {
    if (data?.type === 'stopped') {
      this._resolveCapture?.();
      if (data.limit && this.state === 'listening') this.stop();
      return;
    }
    if (data?.type !== 'audio' || !this.active) return;
    const pcm = new Uint8Array(data.bytes);
    this.capturedBytes += pcm.length;
    this._queue.push(pcm);
    this.view.level(data.peak || 0);
    this._pump();
  }

  _pump() {
    const session = this._session;
    if (!session || this._terminal) return;
    const socket = this._connection.socket;
    while (this._queue.length) {
      if (!socket || socket.readyState !== 1) {
        this._fail(coded('disconnected'));
        return;
      }
      let pcm = this._queue.shift();
      if (pcm.length > session.chunk_bytes) {
        this._queue.unshift(pcm.subarray(session.chunk_bytes));
        pcm = pcm.subarray(0, session.chunk_bytes);
      }
      const frame = new Uint8Array(HEADER_BYTES + pcm.length);
      frame.set(this._header);
      new DataView(frame.buffer).setUint32(17, this._sequence++, true);
      frame.set(pcm, HEADER_BYTES);
      socket.send(frame.buffer);
      this.sentBytes += pcm.length;
    }
  }

  // The user is done speaking: send the rest and end voice; the app then searches.
  stop() {
    if (this.state === 'starting' && !this._session) {
      // Nothing to search yet: ending before the TV listens is a cancel.
      this.cancel();
      return this.done;
    }
    if (this.state !== 'listening') return this.done;
    this.state = 'stopping';
    this.view.show('stopping');
    (async () => {
      if (this._processor) {
        this._processor.port.postMessage({ type: 'stop' });
        await timeout(this._captureDone, FLUSH_TIMEOUT_MS, 'capture_failed').catch(() => {});
      }
      this._releaseMicrophone();
      this._pump();
      this._sendStop();
    })();
    return this.done;
  }

  _sendStop() {
    if (this._terminal || !this._session || this._stopSent) return;
    this._stopSent = true;
    timeout(this.hass.callWS({
      type: 'tv_voice_bridge/stop', session_id: this._session.session_id, expected_bytes: this.sentBytes,
    }), REQUEST_TIMEOUT_MS, 'session_timeout').then(result => {
      if (result?.delivery_failed) this._fail(coded(result.error || 'delivery_failed'));
      else this._finish(null);
    }, error => {
      // The TV may have closed voice first; its "ended" event reports that.
      if (error?.code === 'session_ended') this._finish(null);
      else this._fail(error);
    });
  }

  // Abandon: release the microphone and tell the server to close the session.
  cancel() {
    if (!this.active) return this.done;
    this._finish(null, true);
    return this.done;
  }

  _fail(error) {
    if (!this.active) return;
    this._finish(errorCode(error));
  }

  _finish(code, cancelled = false) {
    if (!this.active) return;
    this.state = 'done';
    this.error = code;
    clearTimeout(this._startTimer);
    clearTimeout(this._sessionTimer);
    this._queue = [];
    this._releaseMicrophone();
    this._unsubscribeNow();
    this.doc?.removeEventListener?.('visibilitychange', this._onHide);
    this.win?.removeEventListener?.('pagehide', this._onPageHide);
    this._connection?.removeEventListener?.('disconnected', this._onDisconnect);
    if (code) this.view.show('error', code);
    else this.view.close(cancelled);
    this._resolveDone({ error: code, cancelled, sent_bytes: this.sentBytes });
  }

  _unsubscribeNow() {
    const unsubscribe = this._unsubscribe;
    this._unsubscribe = null;
    if (!unsubscribe || this._terminal) return;
    // Unsubscribing cancels the server session; a finished one may already be gone.
    try { Promise.resolve(unsubscribe()).catch(() => {}); } catch { /* disconnected */ }
  }

  _stopTracks() {
    if (this._media && typeof this._media.getTracks === 'function') {
      this._media.getTracks().forEach(track => track.stop());
    }
  }

  _releaseMicrophone() {
    this._stopTracks();
    this._media = null;
    this._source?.disconnect(); this._processor?.disconnect(); this._mute?.disconnect();
    if (this._processor) this._processor.port.onmessage = null;
    this._resolveCapture?.();
    this._context?.close().catch(() => {});
    this._context = this._source = this._processor = this._mute = null;
  }
}

const styles = `
  :host { all: initial; }
  .root {
    --tvb-surface: #fff; --tvb-text: #202124; --tvb-muted: #5f6368; --tvb-scrim: rgba(32,33,36,.45);
    --tvb-error: #c5221f;
    position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: flex-end;
    justify-content: center; font-family: var(--ha-font-family-body, Roboto, system-ui, sans-serif);
  }
  @media (prefers-color-scheme: dark) {
    .root:not(.light) { --tvb-surface: #202124; --tvb-text: #e8eaed; --tvb-muted: #9aa0a6;
      --tvb-scrim: rgba(0,0,0,.6); --tvb-error: #f28b82; }
  }
  .root.dark { --tvb-surface: #202124; --tvb-text: #e8eaed; --tvb-muted: #9aa0a6;
    --tvb-scrim: rgba(0,0,0,.6); --tvb-error: #f28b82; }
  .scrim { position: absolute; inset: 0; background: var(--tvb-scrim); animation: fade .2s ease-out; }
  .sheet {
    position: relative; box-sizing: border-box; width: 100%; max-width: 560px;
    min-height: 260px; padding: 32px 24px calc(32px + env(safe-area-inset-bottom, 0px));
    background: var(--tvb-surface); color: var(--tvb-text); border-radius: 28px 28px 0 0;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 28px;
    box-shadow: 0 -4px 24px rgba(0,0,0,.18); animation: rise .25s cubic-bezier(.2,0,0,1);
  }
  .closing .sheet { animation: sink .2s ease-in forwards; }
  .closing .scrim { animation: fade .2s ease-in reverse forwards; }
  .dots { display: flex; direction: ltr; align-items: center; justify-content: center; gap: 10px; height: 64px; }
  .dot { width: 14px; height: 14px; border-radius: 7px; transition: height .08s linear, opacity .2s; }
  .dot:nth-child(1) { background: #4285f4; } .dot:nth-child(2) { background: #ea4335; }
  .dot:nth-child(3) { background: #fbbc04; } .dot:nth-child(4) { background: #34a853; }
  .starting .dot, .stopping .dot { animation: wait 1.2s ease-in-out infinite; }
  .starting .dot:nth-child(2), .stopping .dot:nth-child(2) { animation-delay: .15s; }
  .starting .dot:nth-child(3), .stopping .dot:nth-child(3) { animation-delay: .3s; }
  .starting .dot:nth-child(4), .stopping .dot:nth-child(4) { animation-delay: .45s; }
  .error .dot { opacity: .25; }
  .label { margin: 0; font-size: 22px; line-height: 28px; font-weight: 400; text-align: center; }
  .error .label { color: var(--tvb-error); font-size: 17px; line-height: 24px; max-width: 420px; }
  .hint { margin: -16px 0 0; font-size: 14px; color: var(--tvb-muted); text-align: center; min-height: 20px; }
  .close {
    position: absolute; top: 12px; inset-inline-end: 12px; width: 48px; height: 48px; border: 0;
    border-radius: 24px; background: transparent; color: var(--tvb-muted); cursor: pointer;
    display: grid; place-items: center; -webkit-tap-highlight-color: transparent;
  }
  .close:focus-visible { outline: 2px solid #4285f4; }
  .close svg { width: 24px; height: 24px; fill: currentColor; }
  @keyframes wait { 0%, 100% { transform: translateY(0); } 30% { transform: translateY(-10px); } }
  @keyframes rise { from { transform: translateY(100%); } }
  @keyframes sink { to { transform: translateY(100%); } }
  @keyframes fade { from { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .sheet, .scrim, .dot { animation: none !important; transition: none; }
  }
`;

// Google-style listening sheet. Tapping anywhere ends listening (the search
// runs with what was heard); errors stay until tapped or for ERROR_LINGER_MS.
export class OverlayView {
  constructor({ doc = globalThis.document, language = 'en', dark, onDismiss = () => {} } = {}) {
    this.doc = doc;
    this.language = language;
    this.dark = dark;
    this.onDismiss = onDismiss;
    this.host = null;
    this._level = 0;
    this._target = 0;
  }

  _t(key) { return localize(this.language, key); }

  _build() {
    const doc = this.doc;
    const host = this.host = doc.createElement('div');
    host.setAttribute('data-tv-voice-bridge', 'overlay');
    const root = host.attachShadow({ mode: 'open' });
    const rtl = ['he', 'ar', 'fa', 'ur'].includes(this.language.split('-')[0]);
    root.innerHTML = `<style>${styles}</style>
      <div class="root${this.dark === true ? ' dark' : this.dark === false ? ' light' : ''}" dir="${rtl ? 'rtl' : 'ltr'}" lang="${this.language.replace(/[^A-Za-z-]/g, '')}">
        <div class="scrim"></div>
        <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="tvb-label">
          <button class="close" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg></button>
          <div class="dots" aria-hidden="true"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
          <p class="label" id="tvb-label" role="status" aria-live="polite"></p>
          <p class="hint"></p>
        </div>
      </div>`;
    this.root = root.querySelector('.root');
    this.label = root.querySelector('.label');
    this.hint = root.querySelector('.hint');
    this.closeButton = root.querySelector('.close');
    this.dots = [...root.querySelectorAll('.dot')];
    this.closeButton.setAttribute('aria-label', this._t('listen.close'));
    const dismiss = (event) => { event.preventDefault?.(); event.stopPropagation?.(); this.onDismiss(); };
    root.querySelector('.scrim').addEventListener('click', dismiss);
    root.querySelector('.sheet').addEventListener('click', dismiss);
    this._onKey = (event) => { if (event.key === 'Escape') this.onDismiss(); };
    doc.addEventListener?.('keydown', this._onKey);
    doc.body.appendChild(host);
    this.closeButton.focus?.({ preventScroll: true });
  }

  show(state, code) {
    if (!this.host) this._build();
    clearTimeout(this._linger);
    this.state = state;
    this.root.className = this.root.className.replace(/\b(starting|listening|stopping|error|closing)\b/g, '').trim() + ' ' + state;
    const label = state === 'error' ? this._t(`errors.${code}`) : this._t(`listen.${state}`);
    this.label.textContent = label;
    this.hint.textContent = state === 'listening' ? this._t('listen.hint') : '';
    this.root.setAttribute('aria-busy', String(state === 'starting' || state === 'stopping'));
    if (state === 'listening') this._animate();
    else this._resetDots();
    if (state === 'error') this._linger = setTimeout(() => this.close(), ERROR_LINGER_MS);
  }

  level(peak) {
    // Peak amplitude 0..1; speech peaks around .1-.5. Decays between chunks.
    this._target = Math.max(this._target, Math.min(1, Math.sqrt(Math.max(0, peak)) * 1.6));
  }

  _animate() {
    if (this._frame || typeof globalThis.requestAnimationFrame !== 'function') return;
    const weights = [.65, 1, .85, .55];
    const tick = (now) => {
      if (this.state !== 'listening' || !this.host) { this._frame = null; this._resetDots(); return; }
      this._level += (this._target - this._level) * .35;
      this._target *= .86;
      this.dots.forEach((dot, index) => {
        const wobble = .75 + .25 * Math.sin(now / 90 + index * 1.7);
        dot.style.height = `${14 + Math.round(this._level * 46 * weights[index] * wobble)}px`;
      });
      this._frame = globalThis.requestAnimationFrame(tick);
    };
    this._frame = globalThis.requestAnimationFrame(tick);
  }

  _resetDots() { this.dots?.forEach(dot => { dot.style.height = ''; }); }

  close() {
    clearTimeout(this._linger);
    const host = this.host;
    if (!host) return;
    this.host = null;
    this.state = 'closed';
    if (this._frame) globalThis.cancelAnimationFrame?.(this._frame);
    this._frame = null;
    this.doc.removeEventListener?.('keydown', this._onKey);
    this.root.className += ' closing';
    setTimeout(() => host.remove(), 200);
  }
}

// Page-wide entry point. A second tap while listening ends it; a tap on a
// lingering error dismisses it and starts again.
export function createBridge({ win = globalThis.window, doc = globalThis.document } = {}) {
  let current = null;
  let view = null;
  const bridge = {
    version: 1,
    get active() { return Boolean(current?.active); },
    listen(options = {}) {
      if (current?.active) {
        current.stop();
        return current.done;
      }
      view?.close();
      const hass = options.hass || doc?.querySelector?.('home-assistant')?.hass;
      const language = options.language || hass?.locale?.language || hass?.language || 'en';
      const remoteEntity = options.remote_entity ?? options.entity;
      view = new OverlayView({ doc, language, dark: hass?.themes?.darkMode,
        onDismiss: () => { if (listener.active) listener.stop(); else listenerView.close(); } });
      const listenerView = view;
      const listener = current = new VoiceListener({ hass, remoteEntity, view, win, doc });
      return listener.start();
    },
    stop() { return current?.stop(); },
    cancel() { return current?.cancel(); },
  };
  return bridge;
}

export function install(win = globalThis.window, doc = globalThis.document) {
  if (!win || win.tvVoiceBridge || typeof win.addEventListener !== 'function') return win?.tvVoiceBridge;
  const bridge = createBridge({ win, doc });
  win.tvVoiceBridge = bridge;
  // android-tv-card's fire-dom-event: event_type tv-voice-bridge-listen, detail = action.
  win.addEventListener(LISTEN_EVENT, (event) => bridge.listen(event.detail || {}));
  // HA core cards' fire-dom-event always uses ll-custom; only claim our own events.
  win.addEventListener('ll-custom', (event) => {
    const options = event.detail?.tv_voice_bridge;
    if (options) bridge.listen(typeof options === 'object' ? options : {});
  });
  return bridge;
}
