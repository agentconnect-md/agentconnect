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
/** A source quieter than this audio level says nothing about who is speaking. */
const LEVEL_FLOOR = 0.001
/** Sources one frame may name, loudest first. */
export const FRAME_SOURCES_MAX = 4
/** How often, at most, the page reads its audio receivers' counters. */
export const RECEIVER_STATS_MS = 2000
/** Audio receivers whose counters are read. */
export const RECEIVERS_MAX = 16

/** One audio receiver's running counters, in samples, at the page's time `at`. */
export interface ReceiverStats {
  i: number
  at: number
  received: number
  concealed: number
  removed: number
  inserted: number
}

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
  const MESSAGE_MAX = ${MESSAGE_MAX}, SOUND_FLOOR = ${SOUND_FLOOR}, LEVEL_FLOOR = ${LEVEL_FLOOR}, SOURCES = ${FRAME_SOURCES_MAX}, SYNC_URL = ${JSON.stringify(SYNC_URL)};
  const RECEIVERS = ${RECEIVERS_MAX}, STATS_MS = ${RECEIVER_STATS_MS};
  const queue = [], heard = new Map();
  let tracks = 0, receivers = 0, stats = null, statsAt = 0;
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
  // The sources played with this frame, loudest first, else the receiver itself, so sound is never dropped for want of a name.
  const sourcesOf = (receiver, index, held) => {
    let list = [];
    try {
      list = receiver.getContributingSources() || [];
    } catch (e) {}
    let ref = Date.now(), latest = -Infinity;
    for (const s of list) if (s.timestamp > latest) latest = s.timestamp;
    // A browser that times playout on another clock is compared with its own latest.
    if (latest > -Infinity && Math.abs(latest - ref) > 10000) ref = latest;
    const level = (s) => s.audioLevel || 0;
    const fresh = list.filter((s) => Math.abs(ref - s.timestamp) <= PLAYOUT_MS).sort((a, b) => level(b) - level(a));
    if (!fresh.length) return 'r' + index;
    const loud = fresh.filter((s) => level(s) > LEVEL_FLOOR);
    // Levels dip between words, so a quiet frame goes on with the run it follows while that run's sources are still played.
    if (!loud.length && held && held.split(',').every((h) => fresh.some((s) => 'c' + s.source === h))) return held;
    // Meet lists a source of its own mix beside the speaker's at the same level, so the runner is told every one and picks.
    return (loud.length ? loud : fresh).slice(0, SOURCES).map((s) => 'c' + s.source).join(',');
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
    let run = null, held = '', heldEnd = 0;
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
          const at = Date.now() - (samples.length * 1000) / RATE;
          if (run && at - (run.at + (run.n * 1000) / RATE) > 50) flush();
          // Kept past the run's own end, so a run that filled up is still followed.
          const s = sourcesOf(receiver, index, at - heldEnd > 50 ? '' : held);
          if (run && (run.s !== s || run.n + samples.length > run.pcm.length)) flush();
          held = s;
          heldEnd = at + (samples.length * 1000) / RATE;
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
  // The counters of the live audio receivers, answered with the next drain; a page that fell behind plays fewer samples than the clock.
  const measure = async () => {
    const now = Date.now();
    if (now - statsAt < STATS_MS) return;
    statsAt = now;
    const out = [];
    for (const [receiver, { i, track }] of heard) {
      if (track.readyState === 'ended') {
        heard.delete(receiver);
        continue;
      }
      try {
        for (const s of (await receiver.getStats()).values())
          if (s.type === 'inbound-rtp')
            out.push({ i, at: s.timestamp, received: s.totalSamplesReceived || 0, concealed: s.concealedSamples || 0, removed: s.removedSamplesForAcceleration || 0, inserted: s.insertedSamplesForDeceleration || 0 });
      } catch (e) {}
    }
    if (out.length) stats = out;
  };
  let listened = 0;
  const listen = (track, receiver) => {
    const i = listened++;
    if (heard.size < RECEIVERS) heard.set(receiver, { i, track });
  };
  const message = (data) => {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength <= MESSAGE_MAX) push({ k: 'c', b: b64(new Uint8Array(data)) });
    } else if (data && typeof data.arrayBuffer === 'function' && data.size <= MESSAGE_MAX) data.arrayBuffer().then(message, () => {});
  };
  const watch = (pc) => {
    pc.addEventListener('track', (e) => {
      if (!e.track || e.track.kind !== 'audio') return;
      listen(e.track, e.receiver);
      read(e.track, e.receiver);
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
  Object.defineProperty(window, DRAIN, {
    value: () => {
      measure();
      const read = stats;
      stats = null;
      return JSON.stringify({ v: 1, tracks, items: queue.splice(0), ...(read ? { stats: read } : {}) });
    }
  });
})()`
