// Web Audio capture (16 kHz PCM16) and playback (24 kHz PCM16) for Gemini Live API.

const TARGET_INPUT_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;

function floatToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function downsampleBuffer(buffer, inputRate, outputRate) {
  if (inputRate === outputRate) return buffer;
  const ratio = inputRate / outputRate;
  const newLength = Math.round(buffer.length / ratio);
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

function int16ToBase64(int16) {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToFloat32(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(bytes.byteLength / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}

const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._len = 0;
    this._target = 2048;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    this._buf.push(new Float32Array(ch));
    this._len += ch.length;
    if (this._len >= this._target) {
      const merged = new Float32Array(this._len);
      let offset = 0;
      for (const b of this._buf) {
        merged.set(b, offset);
        offset += b.length;
      }
      this.port.postMessage(merged, [merged.buffer]);
      this._buf = [];
      this._len = 0;
    }
    return true;
  }
}
registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
`;

export class AudioCapture {
  constructor({ onChunk, onLevel } = {}) {
    this.onChunk = onChunk;
    this.onLevel = onLevel;
    this.muted = false;
    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.node = null;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }

    this.source = this.ctx.createMediaStreamSource(this.stream);
    const inputRate = this.ctx.sampleRate;

    const handleSamples = (float32) => {
      if (this.muted) {
        if (this.onLevel) this.onLevel(0);
        return;
      }
      if (this.onLevel) {
        let sum = 0;
        for (let i = 0; i < float32.length; i += 8) {
          sum += float32[i] * float32[i];
        }
        const rms = Math.sqrt(sum / Math.max(1, float32.length / 8));
        this.onLevel(Math.min(1, rms * 4));
      }
      const resampled = downsampleBuffer(float32, inputRate, TARGET_INPUT_RATE);
      const pcm16 = floatToInt16(resampled);
      if (this.onChunk) {
        this.onChunk(int16ToBase64(pcm16));
      }
    };

    if (this.ctx.audioWorklet) {
      const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      try {
        await this.ctx.audioWorklet.addModule(url);
        this.node = new AudioWorkletNode(this.ctx, "pcm-capture-processor");
        this.node.port.onmessage = (e) => handleSamples(e.data);
        this.source.connect(this.node);
        // Connect to a silent gain node so the worklet stays active on all browsers.
        const silent = this.ctx.createGain();
        silent.gain.value = 0;
        this.node.connect(silent);
        silent.connect(this.ctx.destination);
      } finally {
        URL.revokeObjectURL(url);
      }
    } else {
      const proc = this.ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (e) => {
        handleSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
      this.node = proc;
      this.source.connect(proc);
      proc.connect(this.ctx.destination);
    }
  }

  setMuted(muted) {
    this.muted = muted;
  }

  stop() {
    if (this.node) {
      try { this.node.disconnect(); } catch {}
      this.node = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export class AudioPlayer {
  constructor({ onPlaybackState } = {}) {
    this.onPlaybackState = onPlaybackState;
    this.ctx = null;
    this.nextTime = 0;
    this.activeSources = new Set();
    this.playing = false;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  enqueue(base64Pcm) {
    this.ensureContext();
    const samples = base64ToFloat32(base64Pcm);
    if (!samples.length) return;

    const buffer = this.ctx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);

    const now = this.ctx.currentTime;
    if (this.nextTime < now + 0.015) {
      this.nextTime = now + 0.025;
    }
    src.start(this.nextTime);
    this.nextTime += buffer.duration;

    this.activeSources.add(src);
    if (!this.playing) {
      this.playing = true;
      if (this.onPlaybackState) this.onPlaybackState(true);
    }

    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0 && this.playing) {
        this.playing = false;
        if (this.onPlaybackState) this.onPlaybackState(false);
      }
    };
  }

  interrupt() {
    for (const src of this.activeSources) {
      try { src.stop(); } catch {}
    }
    this.activeSources.clear();
    if (this.ctx) {
      this.nextTime = this.ctx.currentTime;
    }
    if (this.playing) {
      this.playing = false;
      if (this.onPlaybackState) this.onPlaybackState(false);
    }
  }

  close() {
    this.interrupt();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
