/**
 * The live caller-voice AudioWorklet: captured microphone samples leave as
 * 16 kHz int16 PCM, and converted PCM received from the platform is played
 * out of the playback processor. A thrown error in the playback handler used
 * to drop every converted chunk and send silence, so this pins the audio path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(
  join(fileURLToPath(new URL('.', import.meta.url)), '../web/public/voice-clone-worklet.js'),
  'utf8'
);

function loadWorklet() {
  const registered = {};
  class Processor {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
  }
  const context = vm.createContext({
    AudioWorkletProcessor: Processor,
    registerProcessor: (name, type) => {
      registered[name] = type;
    },
    sampleRate: 48000,
  });
  vm.runInContext(source, context);
  context.registered = registered;
  return context;
}

test('playback processor plays buffered PCM instead of dropping it', () => {
  const peak = vm.runInContext(
    `(() => {
      const Playback = registered['voice-clone-playback'];
      const proc = new Playback({ processorOptions: { sampleRate: 16000 } });
      const pcm = new Int16Array(4800).fill(8000);
      proc.port.onmessage({ data: { pcm: pcm.buffer } });
      const output = [new Float32Array(128)];
      proc.process([], [output]);
      let max = 0;
      for (const value of output[0]) max = Math.max(max, Math.abs(value));
      return max;
    })()`,
    loadWorklet()
  );
  assert.ok(peak > 0.1, `expected audible output, got peak ${peak}`);
});

test('capture processor emits 16 kHz int16 frames from a 48 kHz input', () => {
  const frames = vm.runInContext(
    `(() => {
      const Capture = registered['voice-clone-capture'];
      const proc = new Capture({ processorOptions: { sampleRate: 16000, chunkSamples: 160 } });
      const sent = [];
      proc.port.postMessage = (frame) => sent.push(frame);
      const input = [new Float32Array(480).fill(0.5)];
      proc.process([input], [[new Float32Array(480)]]);
      const samples = sent.reduce((total, frame) => total + new Int16Array(frame).length, 0);
      const first = sent.length ? new Int16Array(sent[0])[0] : 0;
      return { frames: sent.length, samples, first };
    })()`,
    loadWorklet()
  );
  assert.equal(frames.samples, 160);
  assert.equal(frames.first, 16384);
});
