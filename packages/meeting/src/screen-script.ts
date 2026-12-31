// The page script for shared screens (google-meeting-service.md §7.6): describes every received video track, hands over the one the runner picks as Meet sent it, and tells Meet that AV1 cannot be received.
/** How often, at most, the page describes its video tracks. */
export const TRACK_STATS_MS = 1000
/** Video tracks the page follows; a call has few, as Meet reuses them. */
export const TRACKS_MAX = 64
/** Recorded bytes the page holds between drains; past it the recorder stops as failed. */
const HELD_MAX = 48 << 20

/** One received video track as the page sees it now. */
export interface VideoTrack {
  i: number
  // WebRTC's content type of the stream: `screenshare`, or empty.
  type: string
  ssrc: number
  // The contributing sources that played since the last description.
  sources: number[]
  w: number
  h: number
  // Bytes received so far.
  bytes: number
  // The encoding that arrives, such as `video/VP9`; empty while it is unknown.
  codec?: string
}

export type ScreenCommand = { op: 'start'; rec: number; track: number } | { op: 'stop'; rec: number }

/** Runs `commands` in the page, then reads and clears what the script queued, as JSON; null where the script is not running. */
export const screenDrain = (name: string, commands: readonly ScreenCommand[]): string =>
  `(() => { const d = window[${JSON.stringify(name)}]; return typeof d === 'function' ? d(${JSON.stringify(commands)}) : null })()`

// Plain source text, not a serialised function, so a bundler's rewriting never reaches the page.
export const screenScript = (name: string): string => String.raw`(() => {
  const DRAIN = ${JSON.stringify(name)};
  if (location.origin !== 'https://meet.google.com' || window.top !== window || Object.prototype.hasOwnProperty.call(window, DRAIN)) return;
  const STATS_MS = ${TRACK_STATS_MS}, TRACKS = ${TRACKS_MAX}, HELD_MAX = ${HELD_MAX};
  const tracks = new Map(), recs = new Map();
  let queue = [], held = 0, next = 0, described = null, describedAt = 0;
  const b64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // Only a source whose timestamp moved has played since the last look.
  const played = (t) => {
    let list = [];
    try {
      list = t.receiver.getContributingSources() || [];
    } catch (e) {}
    const now = list.filter((s) => t.seen.get(s.source) !== s.timestamp);
    t.seen = new Map(list.map((s) => [s.source, s.timestamp]));
    return now.map((s) => s.source).slice(0, 8);
  };
  const describe = async () => {
    const now = Date.now();
    if (now - describedAt < STATS_MS) return;
    describedAt = now;
    const out = [];
    for (const [i, t] of tracks) {
      try {
        const stats = await t.receiver.getStats();
        for (const s of stats.values())
          if (s.type === 'inbound-rtp' && s.kind === 'video') {
            t.codec = (stats.get(s.codecId) || {}).mimeType || '';
            out.push({ i, type: s.contentType || '', ssrc: s.ssrc || 0, sources: played(t), w: s.frameWidth || 0, h: s.frameHeight || 0, bytes: s.bytesReceived || 0, codec: t.codec });
          }
      } catch (e) {}
    }
    described = out;
  };
  const start = (c) => {
    const t = tracks.get(c.track);
    if (!t) return queue.push({ k: 'error', rec: c.rec, e: 'no such track' });
    try {
      // The parts are WebM, which holds neither H.264 nor H.265, so only these are encoded again.
      const again = /h26[45]$/i.test(t.codec || '') ? { mimeType: 'video/webm;codecs=vp9' } : {};
      // Otherwise no mimeType, so Chrome writes the encoding it receives; a full picture is asked for once a minute, for the parts to be cut at.
      const mr = new MediaRecorder(new MediaStream([t.track]), { ...again, videoKeyFrameIntervalDuration: 60000 });
      let chain = Promise.resolve();
      recs.set(c.rec, mr);
      mr.onstart = () => queue.push({ k: 'start', rec: c.rec, at: Date.now() });
      mr.onerror = (e) => {
        // A changed encoding ends the recorder, so the next one is started from fresh counters.
        describedAt = 0;
        queue.push({ k: 'error', rec: c.rec, e: String((e && e.error) || e).slice(0, 200) });
      };
      mr.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        chain = chain.then(async () => {
          const bytes = new Uint8Array(await e.data.arrayBuffer());
          if (held + bytes.length > HELD_MAX) {
            queue.push({ k: 'error', rec: c.rec, e: 'the page holds too much' });
            return stop(c.rec);
          }
          held += bytes.length;
          queue.push({ k: 'data', rec: c.rec, b: b64(bytes) });
        });
      };
      mr.onstop = () => chain.then(() => {
        recs.delete(c.rec);
        queue.push({ k: 'stop', rec: c.rec });
      });
      mr.start(1000);
    } catch (e) {
      recs.delete(c.rec);
      queue.push({ k: 'error', rec: c.rec, e: String(e).slice(0, 200) });
    }
  };
  const stop = (rec) => {
    const mr = recs.get(rec);
    try {
      if (mr && mr.state !== 'inactive') mr.stop();
    } catch (e) {}
  };
  const watch = (pc) => {
    pc.addEventListener('track', (e) => {
      if (!e.track || e.track.kind !== 'video' || tracks.size >= TRACKS) return;
      const i = next++;
      tracks.set(i, { track: e.track, receiver: e.receiver, seen: new Map() });
      e.track.addEventListener('ended', () => tracks.delete(i));
    });
  };
  // Many phones and Macs cannot play AV1, so it is left out of what this browser says it can receive; if Meet sends it anyway, it is recorded all the same.
  const refuseAv1 = (Peer) => {
    const Receiver = window.RTCRtpReceiver, line = window.RTCRtpTransceiver.prototype, peer = Peer.prototype;
    const capabilities = Receiver.getCapabilities, prefer = line.setCodecPreferences, chosen = new WeakMap();
    const others = (codecs) => codecs.filter((c) => !/^video\/av1$/i.test(c.mimeType));
    const playable = (codecs) => codecs.some((c) => /^video\/(vp8|vp9|h264|h265)$/i.test(c.mimeType));
    // A line has one list for both directions, so one that sends a picture is left alone.
    const receives = (t) => t.receiver.track.kind === 'video' && /^(sendrecv|recvonly)$/.test(t.direction) && !t.sender.track;
    // Refusing the only encoding that Meet offers on a line would lose its picture.
    const onlyAv1 = (pc, t) => {
      if (pc.signalingState !== 'have-remote-offer' || !t.mid) return false;
      const part = pc.remoteDescription.sdp.split(/\r?\nm=/).find((m) => m.split(/\r?\n/).includes('a=mid:' + t.mid)) || '';
      return /^a=rtpmap:\d+ AV1\//im.test(part) && !/^a=rtpmap:\d+ (VP8|VP9|H264|H265)\//im.test(part);
    };
    Receiver.getCapabilities = function getCapabilities(...args) {
      const all = capabilities.apply(this, args);
      return args[0] === 'video' && all ? { ...all, codecs: others(all.codecs) } : all;
    };
    line.setCodecPreferences = function setCodecPreferences(...args) {
      let codecs = args[0];
      try {
        codecs = [...codecs];
        if (receives(this) && playable(others(codecs))) args[0] = others(codecs);
      } catch (e) {}
      const done = prefer.apply(this, args);
      // Kept with AV1, for an offer of nothing else; an empty list gives the choice back to the browser.
      if (codecs && codecs.length) chosen.set(this, codecs);
      else chosen.delete(this);
      return done;
    };
    const settle = (pc) => {
      try {
        const all = capabilities.call(Receiver, 'video').codecs;
        for (const t of pc.getTransceivers()) {
          try {
            const list = others(chosen.get(t) || all);
            if (receives(t) && playable(list)) prefer.call(t, onlyAv1(pc, t) ? chosen.get(t) || [] : list);
          } catch (e) {}
        }
      } catch (e) {}
    };
    for (const name of ['createOffer', 'createAnswer', 'setLocalDescription']) {
      const native = peer[name];
      peer[name] = function (...args) {
        // A description that is given was settled when it was made.
        if (name !== 'setLocalDescription' || !(args[0] && args[0].sdp)) settle(this);
        return native.apply(this, args);
      };
    }
  };
  const Native = window.RTCPeerConnection;
  if (typeof Native === 'function') {
    try {
      refuseAv1(Native);
    } catch (e) {}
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
  Object.defineProperty(window, DRAIN, {
    value: (commands) => {
      for (const c of commands || []) c.op === 'start' ? start(c) : stop(c.rec);
      describe();
      const items = queue, read = described;
      queue = [];
      held = 0;
      described = null;
      return JSON.stringify({ v: 1, items, ...(read ? { tracks: read } : {}) });
    }
  });
})()`
