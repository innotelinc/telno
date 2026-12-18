/*
 * Live caller-voice audio path, as an AudioWorklet module.
 *
 * capture   Turns the microphone into 16 kHz mono signed 16-bit PCM frames
 *           (40 ms by default) and posts each frame to the page, which sends
 *           it over the authenticated voice-stream WebSocket.
 * playback  Buffers converted 16 kHz PCM frames from the server and plays them
 *           at the AudioContext rate when this track replaces the outgoing
 *           WebRTC microphone track.
 *
 * The file lives on this origin so the console's `script-src 'self'` policy
 * allows it, the same reason the SCIF mask worklet is a static file.
 */

class VoiceCloneCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.sampleRate || 16000;
    this.chunkSamples = Math.max(1, opts.chunkSamples || 640);
    this.chunk = new Int16Array(this.chunkSamples);
    this.filled = 0;
    this.acc = 0;
  }

  emit(sample) {
    const v = Math.max(-1, Math.min(1, sample));
    this.chunk[this.filled] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    this.filled += 1;
    if (this.filled >= this.chunkSamples) {
      const frame = this.chunk.buffer.slice(0);
      this.port.postMessage(frame, [frame]);
      this.filled = 0;
    }
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (output) output.fill(0);
    if (!input) return true;
    // Phase-accumulator resample to 16 kHz. Chrome's 48 kHz and 44.1 kHz
    // graphs both land on an exact enough grid for the voice model; the output
    // is 16 kHz anyway and the model resamples to its own 16 kHz input.
    for (let i = 0; i < input.length; i += 1) {
      this.acc += this.targetRate;
      if (this.acc >= sampleRate) {
        this.acc -= sampleRate;
        this.emit(input[i]);
      }
    }
    return true;
  }
}

class VoiceClonePlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.sourceRate = opts.sampleRate || 16000;
    this.capacity = this.sourceRate * 20;
    this.ring = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.available = 0;
    this.phase = 0;
    this.step = this.sourceRate / sampleRate;
    // Three seconds of slack, and playback waits for a small prebuffer before
    // it starts again after an underrun. Converted chunks arrive in bursts, so
    // playing the first packet the moment it lands is heard as choppy gaps.
    this.maxBuffer = Math.floor(this.sourceRate * 3);
    this.prebuffer = Math.floor(this.sourceRate * 0.8);
    this.playing = false;
    this.port.onmessage = (event) => this.append(event.data && event.data.pcm);
  }

  append(buffer) {
    if (!buffer) return;
    const samples = new Int16Array(buffer);
    for (let i = 0; i < samples.length; i += 1) {
      this.ring[this.write] = samples[i] / 32768;
      this.write = (this.write + 1) % this.capacity;
      this.available += 1;
    }
    // Keep latency bounded if conversion ever runs ahead of playback. Dropping
    // the oldest audio is better than building a multi-second delay into a
    // live call.
    if (this.available > this.maxBuffer) {
      const drop = this.available - this.maxBuffer;
      this.read = (this.read + drop) % this.capacity;
      this.available = this.maxBuffer;
      this.phase = 0;
    }
  }

  process(inputs, outputs) {
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    if (!this.playing) {
      if (this.available < this.prebuffer) {
        output.fill(0);
        return true;
      }
      this.playing = true;
    }
    for (let i = 0; i < output.length; i += 1) {
      if (this.available <= 0) {
        output[i] = 0;
        this.phase = 0;
        this.playing = false;
        continue;
      }
      const s0 = this.ring[this.read];
      if (this.available === 1) {
        output[i] = s0;
        this.phase += this.step;
        while (this.phase >= 1) {
          this.phase -= 1;
          this.read = (this.read + 1) % this.capacity;
          this.available -= 1;
          if (this.available <= 0) {
            this.phase = 0;
            break;
          }
        }
        continue;
      }
      const next = (this.read + 1) % this.capacity;
      const s1 = this.ring[next];
      output[i] = s0 + (s1 - s0) * this.phase;
      this.phase += this.step;
      while (this.phase >= 1 && this.available > 1) {
        this.phase -= 1;
        this.read = (this.read + 1) % this.capacity;
        this.available -= 1;
      }
    }
    return true;
  }
}

registerProcessor('voice-clone-capture', VoiceCloneCaptureProcessor);
registerProcessor('voice-clone-playback', VoiceClonePlaybackProcessor);
