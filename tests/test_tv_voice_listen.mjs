// Tap-to-talk listener and overlay (tv-voice-listen.mjs) with a stubbed microphone,
// AudioContext, worklet, DOM and Home Assistant connection. The stub server answers
// the app-mode start subscription and stop like the bridge, and records every
// message and binary frame. Each block below is one scenario.
import assert from 'node:assert/strict';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

let media;
let context;
let processor;
class AudioContext {
  constructor() { context = this; this.closed = false; this.audioWorklet = { addModule: async () => {} }; }
  async resume() {}
  async close() { this.closed = true; }
  node() { return { connect() {}, disconnect() {} }; }
  createMediaStreamSource() { return this.node(); }
  createGain() { return { ...this.node(), gain: {} }; }
}
class Worklet {
  constructor(_context, name, options) {
    processor = this;
    this.name = name;
    this.options = options;
    this.posted = [];
    this.port = { postMessage: message => {
      this.posted.push(message);
      if (message.type === 'stop') queueMicrotask(() => this.port.onmessage?.({ data: { type: 'stopped' } }));
    } };
  }
  connect() {}
  disconnect() {}
  audio(length, fill = 10) {
    const bytes = new Uint8Array(length).fill(fill);
    this.port.onmessage?.({ data: { type: 'audio', bytes: bytes.buffer, peak: .2 } });
  }
}
let getUserMedia = async () => makeMedia();
function makeMedia() {
  const stream = { stopped: false, getTracks() { return [{ stop() { stream.stopped = true; } }]; } };
  return media = stream;
}
Object.defineProperty(globalThis, 'navigator', { configurable: true,
  value: { mediaDevices: { getUserMedia: (...args) => getUserMedia(...args) } } });

class EventTargetStub {
  constructor() { this.listeners = {}; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name, fn) { this.listeners[name] = (this.listeners[name] || []).filter(item => item !== fn); }
  emit(name, event = {}) { (this.listeners[name] || []).forEach(fn => fn(event)); }
}
const makeWin = () => Object.assign(new EventTargetStub(), {
  isSecureContext: true, AudioContext, AudioWorkletNode: Worklet,
});

const { VoiceListener, OverlayView, install, LISTEN_EVENT, errorCode } =
  await import('../custom_components/tv_voice_bridge/frontend/tv-voice-listen.mjs');
const { localize } = await import('../custom_components/tv_voice_bridge/frontend/localize.mjs');

const token = '0123456789abcdef0123456789abcdef';
const listening = { type: 'listening', session_id: token, binary_handler_id: 4, chunk_bytes: 3200,
  sample_rate: 16000, max_seconds: 15, max_bytes: 480000, protocol_version: 2, mode: 'app' };

function makeHass({ subscribe, stop } = {}) {
  const calls = [];
  const frames = [];
  const unsubscribed = [];
  const connection = Object.assign(new EventTargetStub(), {
    socket: { readyState: 1, send: buffer => frames.push(new Uint8Array(buffer)) },
    async subscribeMessage(callback, message, options) {
      calls.push({ message, options });
      connection.emitEvent = callback;
      if (subscribe) await subscribe(callback);
      return () => { unsubscribed.push(message.request_id); return Promise.resolve(); };
    },
  });
  const hass = { connection, locale: { language: 'en' }, callWS: async message => {
    calls.push({ message });
    if (stop) return stop(message);
    return { forwarded_bytes: message.expected_bytes, delivery_failed: false, error: null };
  } };
  return { hass, connection, calls, frames, unsubscribed };
}

function makeView() {
  const view = { states: [], levels: [], closed: null };
  view.show = (state, code) => view.states.push(code ? `${state}:${code}` : state);
  view.level = level => view.levels.push(level);
  view.close = cancelled => { view.closed = { cancelled }; };
  return view;
}

function listener(options = {}) {
  const env = makeHass(options);
  const view = makeView();
  const win = makeWin();
  const doc = new EventTargetStub();
  const voice = new VoiceListener({ hass: env.hass, remoteEntity: 'remote.shield', view, win, doc });
  return { ...env, view, win, doc, voice };
}

const header = (frame) => ({
  handler: frame[0],
  token: [...frame.subarray(1, 17)].map(value => value.toString(16).padStart(2, '0')).join(''),
  sequence: new DataView(frame.buffer).getUint32(17, true),
  audio: frame.subarray(21),
});

// The TV ends listening after the speech: the normal end.
// Taps, captures audio before the TV is ready, then the TV starts listening, more
// audio arrives and the TV's ended event follows.
// Verifies: the microphone opens before the TV session, and start is an app-mode
// subscription for the configured entity that is never resubscribed; early audio
// waits, then goes out first; frames carry handler 4, the token and consecutive
// sequences, split at the 3200-byte chunk size; the overlay goes starting ->
// listening -> closed, with levels from capture; the microphone and context are
// released and the server's ended subscription isn't unsubscribed again.
{
  const { voice, view, calls, frames, unsubscribed, connection } = listener();
  const done = voice.start();
  assert.deepEqual(view.states, ['starting']);
  await flush();
  assert.equal(processor.name, 'tv-voice-pcm');
  assert.deepEqual(processor.options.processorOptions, { targetRate: 16000, maxSeconds: 15 });
  assert.equal(calls.length, 1);
  const { message, options } = calls[0];
  assert.equal(message.type, 'tv_voice_bridge/start');
  assert.equal(message.mode, 'app');
  assert.equal(message.remote_entity, 'remote.shield');
  assert.match(message.request_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(options, { resubscribe: false });
  processor.audio(2048, 1);
  assert.equal(frames.length, 0, 'Audio waits until the TV listens.');
  connection.emitEvent(listening);
  assert.deepEqual(view.states, ['starting', 'listening']);
  assert.equal(frames.length, 1);
  processor.audio(4096, 2);
  assert.deepEqual(frames.map(frame => header(frame).sequence), [0, 1, 2]);
  assert.deepEqual(frames.map(frame => header(frame).audio.length), [2048, 3200, 896]);
  assert.ok(frames.every(frame => header(frame).handler === 4 && header(frame).token === token));
  assert.equal(header(frames[0]).audio[0], 1, 'Early speech is sent first.');
  assert.equal(view.levels.length, 2);
  connection.emitEvent({ type: 'ended', error: null, ended_by_tv: true, forwarded_bytes: 6144 });
  assert.deepEqual(await done, { error: null, cancelled: false, sent_bytes: 6144 });
  assert.deepEqual(view.closed, { cancelled: false });
  assert.ok(media.stopped && context.closed);
  assert.deepEqual(unsubscribed, []);
  assert.equal(voice.state, 'done');
  processor.audio(2048);
  assert.equal(frames.length, 3, 'Nothing is sent after the end.');
}

// The user taps again while listening: stop sends the tail and ends voice.
// Verifies: the worklet is told to stop and flush; stop carries the session and
// exactly the bytes sent; the overlay shows stopping and then closes without error.
{
  const { voice, view, calls, frames, connection } = listener();
  const done = voice.start();
  await flush();
  connection.emitEvent(listening);
  processor.audio(3200);
  voice.stop();
  assert.deepEqual(processor.posted, [{ type: 'stop' }]);
  assert.deepEqual(await done, { error: null, cancelled: false, sent_bytes: 3200 });
  const stop = calls.find(call => call.message.type === 'tv_voice_bridge/stop').message;
  assert.deepEqual(stop, { type: 'tv_voice_bridge/stop', session_id: token, expected_bytes: 3200 });
  assert.equal(frames.length, 1);
  assert.deepEqual(view.states, ['starting', 'listening', 'stopping']);
  assert.ok(view.closed);
}

// The TV closed first, so stop finds the session already ended.
// Verifies: session_ended after a stop counts as a normal end.
{
  const { voice, view, connection } = listener({ stop: async () => { throw { code: 'session_ended' }; } });
  const done = voice.start();
  await flush();
  connection.emitEvent(listening);
  voice.stop();
  assert.equal((await done).error, null);
  assert.ok(view.closed);
}

// Nothing on the TV is listening.
// Verifies: the no_app_listening error event is shown with its code, the microphone
// is released, and the error text tells the user where to put the focus.
{
  const { voice, view, connection } = listener();
  const done = voice.start();
  await flush();
  connection.emitEvent({ type: 'error', code: 'no_app_listening' });
  assert.equal((await done).error, 'no_app_listening');
  assert.deepEqual(view.states, ['starting', 'error:no_app_listening']);
  assert.ok(media.stopped && context.closed);
  assert.match(localize('en', 'errors.no_app_listening'), /mic icon/);
  assert.match(localize('he', 'errors.no_app_listening'), /מיקרופון/);
}

// An ended event with an error, e.g. the 15 s limit, is shown as that error.
{
  const { voice, view, connection } = listener();
  const done = voice.start();
  await flush();
  connection.emitEvent(listening);
  connection.emitEvent({ type: 'ended', error: 'recording_limit', ended_by_tv: false });
  assert.equal((await done).error, 'recording_limit');
  assert.equal(view.states.at(-1), 'error:recording_limit');
}

// Microphone denied.
// Verifies: the error is microphone_denied and the TV is never asked to listen, so
// OK is not pressed on the TV.
{
  getUserMedia = async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); };
  const { voice, view, calls } = listener();
  assert.equal((await voice.start()).error, 'microphone_denied');
  assert.equal(calls.length, 0);
  assert.equal(view.states.at(-1), 'error:microphone_denied');
  getUserMedia = async () => makeMedia();
}

// No HTTPS: the browser has no microphone API.
// Verifies: secure_context is reported synchronously, before any microphone request.
{
  let asked = false;
  getUserMedia = async () => { asked = true; return makeMedia(); };
  const { voice, win } = listener();
  win.isSecureContext = false;
  assert.equal((await voice.start()).error, 'secure_context');
  assert.equal(asked, false);
  getUserMedia = async () => makeMedia();
}

// A tap before the TV listens cancels.
// Verifies: the subscription is cancelled once it exists, nothing is sent and the
// overlay closes as cancelled; a late listening event is ignored.
{
  let release;
  const { voice, view, unsubscribed, frames, connection, calls } =
    listener({ subscribe: () => new Promise(resolve => { release = resolve; }) });
  const done = voice.start();
  await flush();
  assert.equal(calls.length, 1);
  voice.stop();
  assert.deepEqual(await done, { error: null, cancelled: true, sent_bytes: 0 });
  assert.deepEqual(view.closed, { cancelled: true });
  release();
  await flush();
  assert.equal(unsubscribed.length, 1);
  connection.emitEvent(listening);
  assert.equal(frames.length, 0);
  assert.equal(calls.filter(call => call.message.type === 'tv_voice_bridge/stop').length, 0);
}

// The backend lacks app mode, or the page loses its connection or visibility.
// Verifies: a rejected subscription reports its known code; an invalid listening
// payload is unsupported_version; a disconnect ends with disconnected; a hidden
// page cancels.
{
  const old = listener({ subscribe: async () => { throw { code: 'unknown_command', message: 'x' }; } });
  assert.equal((await old.voice.start()).error, 'unknown_command');
  const bad = listener();
  const badDone = bad.voice.start();
  await flush();
  bad.connection.emitEvent({ ...listening, protocol_version: 3 });
  assert.equal((await badDone).error, 'unsupported_version');
  const lost = listener();
  const lostDone = lost.voice.start();
  await flush();
  lost.connection.emit('disconnected');
  assert.equal((await lostDone).error, 'disconnected');
  const hidden = listener();
  const hiddenDone = hidden.voice.start();
  await flush();
  hidden.doc.hidden = true;
  hidden.doc.emit('visibilitychange');
  assert.equal((await hiddenDone).cancelled, true);
  assert.equal(errorCode(new Error('free text')), 'unavailable', 'Free-form errors are never shown.');
}

// Minimal DOM for the overlay and the page-wide API.
class Node extends EventTargetStub {
  constructor(name = 'div') { super(); this.name = name; this.style = {}; this.attributes = {}; this.className = ''; this.textContent = ''; this.removed = false; }
  setAttribute(name, value) { this.attributes[name] = value; }
  remove() { this.removed = true; }
  focus() { this.focused = true; }
}
function makeDocument(hass) {
  const doc = new EventTargetStub();
  doc.body = { children: [], appendChild(node) { this.children.push(node); } };
  doc.createElement = () => {
    const host = new Node();
    host.attachShadow = () => {
      const nodes = {};
      const dots = [new Node(), new Node(), new Node(), new Node()];
      host.shadow = {
        set innerHTML(html) {
          this.html = html;
          nodes['.root'] = Object.assign(new Node(), { className: html.match(/class="(root[^"]*)"/)[1] });
          nodes['.root'].dir = html.match(/dir="(\w+)"/)[1];
        },
        querySelector(selector) { return nodes[selector] ||= new Node(); },
        querySelectorAll() { return dots; },
      };
      return host.shadow;
    };
    return host;
  };
  doc.querySelector = name => (name === 'home-assistant' ? { hass } : null);
  return doc;
}

// Overlay in Hebrew: right-to-left, Hebrew labels, errors linger until tapped.
// Verifies: the sheet is appended to the page with dir rtl; the label reads מקשיב…
// while listening; an error shows its translated text; a tap on the sheet calls
// onDismiss; close removes the overlay; dark mode follows the HA theme.
{
  let dismissed = 0;
  const doc = makeDocument();
  const view = new OverlayView({ doc, language: 'he', dark: true, onDismiss: () => dismissed++ });
  view.show('starting');
  const host = doc.body.children[0];
  assert.equal(host.attributes['data-tv-voice-bridge'], 'overlay');
  const root = host.shadow.querySelector('.root');
  assert.equal(root.dir, 'rtl');
  assert.match(root.className, /\bdark\b/);
  assert.equal(host.shadow.querySelector('.label').textContent, 'מתחבר לטלוויזיה…');
  view.show('listening');
  assert.equal(host.shadow.querySelector('.label').textContent, 'מקשיב…');
  assert.match(root.className, /\blistening\b/);
  assert.doesNotMatch(root.className, /\bstarting\b/);
  view.level(.3);
  view.show('error', 'no_app_listening');
  assert.equal(host.shadow.querySelector('.label').textContent, localize('he', 'errors.no_app_listening'));
  host.shadow.querySelector('.sheet').emit('click', {});
  assert.equal(dismissed, 1);
  assert.equal(host.shadow.querySelector('.close').attributes['aria-label'], 'סגור');
  view.close();
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.ok(host.removed);
  const english = new OverlayView({ doc: makeDocument(), language: 'en-GB' });
  english.show('listening');
  english.close();
}

// Page-wide API and DOM events, as android-tv-card and HA's own cards fire them.
// Verifies: install exposes window.tvVoiceBridge once; the tv-voice-bridge-listen
// event starts listening for the entity in its detail, using HA's own hass; a
// second event while listening stops; ll-custom starts only with a
// tv_voice_bridge key; a window without addEventListener (tests, old embeds) is
// left alone.
{
  const env = makeHass();
  const doc = makeDocument(env.hass);
  const win = makeWin();
  const bridge = install(win, doc);
  assert.equal(win.tvVoiceBridge, bridge);
  assert.equal(install(win, doc), bridge, 'Installing twice keeps the first.');
  win.emit('ll-custom', { detail: { action: 'fire-dom-event', browser_mod: {} } });
  assert.equal(bridge.active, false);
  win.emit(LISTEN_EVENT, { detail: { action: 'fire-dom-event', event_type: LISTEN_EVENT, remote_entity: 'remote.shield' } });
  assert.equal(bridge.active, true);
  await flush();
  assert.equal(env.calls[0].message.remote_entity, 'remote.shield');
  env.connection.emitEvent(listening);
  win.emit(LISTEN_EVENT, { detail: {} });
  await flush(); await flush();
  assert.equal(bridge.active, false);
  assert.ok(env.calls.some(call => call.message.type === 'tv_voice_bridge/stop'));
  win.emit('ll-custom', { detail: { tv_voice_bridge: { remote_entity: 'remote.other' } } });
  assert.equal(bridge.active, true);
  await flush();
  assert.equal(env.calls.at(-1).message.remote_entity, 'remote.other');
  bridge.cancel();
  assert.equal(bridge.active, false);
  assert.equal(install({}), undefined);
  await new Promise(resolve => setTimeout(resolve, 220));
}

console.log('Listen overlay: app-mode subscription, live frames, TV end, stop, cancel, errors, RTL overlay and page API passed.');
