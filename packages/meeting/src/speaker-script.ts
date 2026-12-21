// The page script for speaker audio (google-meeting-service.md §7.2): registered for every document, it runs in Meet's own world before Meet's code.
import { randomBytes } from 'node:crypto'

/** The rate the script mixes each track down to. */
export const SPEAKER_RATE = 16_000
/** How much of one source's audio the script gathers before it queues it. */
export const SPEAKER_RUN_MS = 250
/** Only sources played this close to the frame are compared; older ones are still listed for 10 s. */
export const PLAYOUT_MS = 100
/** Items the page holds between drains; the oldest audio goes first. */
const QUEUE_MAX = 400
/** The largest participant message or list answer the page queues, in bytes. */
const MESSAGE_MAX = 1 << 20
/** A frame quieter than this RMS, in 16-bit units (about -60 dBFS), carries no sound. */
const SOUND_FLOOR = 33
/** A source quieter than this audio level is not taken as the frame's speaker. */
const LEVEL_FLOOR = 0.001

const SYNC_URL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'

/** A name for the drain no page could guess, new for each browser. */
export const drainName = (): string => `_${randomBytes(12).toString('hex')}`

/** Reads and clears what the script queued, as JSON; null where the script is not running. */
export const drainExpression = (name: string): string =>
  `(() => { const d = window[${JSON.stringify(name)}]; return typeof d === 'function' ? d() : null })()`

// Plain source text, not a serialised function, so a bundler's rewriting never reaches the page.
export const speakerScript = (name: string): string => String.raw`(() => {
  const DRAIN = ${JSON.stringify(name)};
  if (location.origin !== 'https://meet.google.com' || window.top !== window || Object.prototype.hasOwnProperty.call(window, DRAIN)) return;
  const RATE = ${SPEAKER_RATE}, RUN = ${(SPEAKER_RATE * SPEAKER_RUN_MS) / 1000}, PLAYOUT_MS = ${PLAYOUT_MS}, QUEUE_MAX = ${QUEUE_MAX};
  const MESSAGE_MAX = ${MESSAGE_MAX}, SOUND_FLOOR = ${SOUND_FLOOR}, LEVEL_FLOOR = ${LEVEL_FLOOR}, SYNC_URL = ${JSON.stringify(SYNC_URL)};
  const queue = [];
  let tracks = 0, receivers = 0;
  const push = (item) => {
    queue.push(item);
    if (queue.length > QUEUE_MAX) {
      const i = queue.findIndex((x) => x.k === 'a');
      queue.splice(i < 0 ? 0 : i, 1);
    }
  };
  const b64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // Meet would read received audio through encoded streams of its own, which leaves the tracks silent.
  try {
    if (window.RTCRtpReceiver) delete RTCRtpReceiver.prototype.createEncodedStreams;
  } catch (e) {}
  // The loudest source played with this frame, else the receiver itself, so sound is never dropped for want of a name.
  const sourceOf = (receiver, index) => {
    let list = [];
    try {
      list = receiver.getContributingSources() || [];
    } catch (e) {}
    let ref = Date.now(), latest = -Infinity;
    for (const s of list) if (s.timestamp > latest) latest = s.timestamp;
    // A browser that times playout on another clock is compared with its own latest.
    if (latest > -Infinity && Math.abs(latest - ref) > 10000) ref = latest;
    let best = null;
    for (const s of list) {
      if (Math.abs(ref - s.timestamp) > PLAYOUT_MS || !((s.audioLevel || 0) > LEVEL_FLOOR)) continue;
      if (!best || s.audioLevel > best.audioLevel) best = s;
    }
    return best ? 'c' + best.source : 'r' + index;
  };
  // One frame mixed down to mono at RATE as 16-bit samples, each the mean of the input it covers.
  const mono = (frame) => {
    const n = frame.numberOfFrames, ch = frame.numberOfChannels, rate = frame.sampleRate;
    if (!n || !ch || !rate) return null;
    const mix = new Float32Array(n), plane = ch > 1 ? new Float32Array(n) : mix;
    for (let c = 0; c < ch; c++) {
      frame.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      if (ch > 1) for (let i = 0; i < n; i++) mix[i] += plane[i] / ch;
    }
    const out = new Int16Array(Math.floor((n * RATE) / rate)), step = rate / RATE;
    for (let i = 0; i < out.length; i++) {
      const a = Math.floor(i * step), b = Math.max(a + 1, Math.floor((i + 1) * step));
      let sum = 0;
      for (let j = a; j < b; j++) sum += mix[j];
      out[i] = Math.max(-32768, Math.min(32767, Math.round((sum / (b - a)) * 32767)));
    }
    return out;
  };
  const sound = (samples) => {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return samples.length > 0 && Math.sqrt(sum / samples.length) > SOUND_FLOOR;
  };
  // Reads a received track beside Meet's own playout, and queues its sound in runs of one source.
  const read = async (track, receiver) => {
    if (typeof MediaStreamTrackProcessor !== 'function') return;
    const index = receivers++;
    tracks++;
    let run = null;
    const flush = () => {
      if (run && run.n) push({ k: 'a', s: run.s, at: run.at, p: b64(new Uint8Array(run.pcm.buffer, 0, run.n * 2)) });
      run = null;
    };
    try {
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done) break;
        try {
          const samples = mono(frame);
          if (!samples || !sound(samples)) {
            flush();
            continue;
          }
          const s = sourceOf(receiver, index);
          const at = Date.now() - (samples.length * 1000) / RATE;
          if (run && (run.s !== s || run.n + samples.length > run.pcm.length || at - (run.at + (run.n * 1000) / RATE) > 50)) flush();
          if (!run) run = { s, at: Math.round(at), pcm: new Int16Array(RUN * 2), n: 0 };
          run.pcm.set(samples, run.n);
          run.n += samples.length;
          if (run.n >= RUN) flush();
        } finally {
          frame.close();
        }
      }
    } catch (e) {
    } finally {
      flush();
      tracks--;
    }
  };
  const message = (data) => {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength <= MESSAGE_MAX) push({ k: 'c', b: b64(new Uint8Array(data)) });
    } else if (data && typeof data.arrayBuffer === 'function' && data.size <= MESSAGE_MAX) data.arrayBuffer().then(message, () => {});
  };
  const watch = (pc) => {
    pc.addEventListener('track', (e) => {
      if (e.track && e.track.kind === 'audio') read(e.track, e.receiver);
    });
    // The channel on which Meet sends who is in the call and which stream is whose.
    pc.addEventListener('datachannel', (e) => {
      if (e.channel && e.channel.label === 'collections') e.channel.addEventListener('message', (m) => message(m.data));
    });
  };
  const Native = window.RTCPeerConnection;
  if (typeof Native === 'function') {
    const Wrapped = function RTCPeerConnection(...args) {
      const pc = new Native(...args);
      try {
        watch(pc);
      } catch (e) {}
      return pc;
    };
    Wrapped.prototype = Native.prototype;
    Object.setPrototypeOf(Wrapped, Native);
    window.RTCPeerConnection = Wrapped;
    if (window.webkitRTCPeerConnection === Native) window.webkitRTCPeerConnection = Wrapped;
  }
  // Everyone already in the call comes in Meet's own list call; the channel carries the changes.
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function fetch(...args) {
      const answer = nativeFetch.apply(this, args);
      answer.then((res) => {
        if (res && res.ok && res.url === SYNC_URL)
          res.clone().text().then((t) => {
            if (t.length <= MESSAGE_MAX) push({ k: 's', t });
          }, () => {});
      }, () => {});
      return answer;
    };
  }
  Object.defineProperty(window, DRAIN, { value: () => JSON.stringify({ v: 1, tracks, items: queue.splice(0) }) });
})()`
