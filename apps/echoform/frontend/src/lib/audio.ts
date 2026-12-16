const TARGET_RATE = 24_000;
const MAX_INPUT_BYTES = 80 * 1024 * 1024;
const MAX_DURATION_S = 120;

export interface PreparedWav {
  blob: Blob;
  durationS: number;
}

export function isLikelyAudio(file: File): boolean {
  if (file.type.startsWith("audio/") || file.type === "video/webm" || file.type === "video/mp4") {
    return true;
  }
  return /\.(wav|wave|mp3|m4a|mp4|ogg|oga|opus|flac|webm|aac)$/i.test(file.name);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
}

function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(offset, value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), true);
    offset += bytesPerSample;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function linearResample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const length = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(input.length - 1, left + 1);
    const fraction = position - left;
    output[index] = input[left] * (1 - fraction) + input[right] * fraction;
  }
  return output;
}

/**
 * Decode any browser-supported audio file, mix to mono, resample to 24 kHz,
 * and encode a compact PCM16 WAV. This keeps FFmpeg optional.
 */
export async function blobToMonoWav(input: Blob): Promise<PreparedWav> {
  if (input.size === 0) throw new Error("That recording is empty. Try again.");
  if (input.size > MAX_INPUT_BYTES) {
    throw new Error("This file is larger than 80 MB. Choose a shorter recording.");
  }

  const raw = await input.arrayBuffer();
  let decoded: AudioBuffer;
  try {
    const Ctx: typeof OfflineAudioContext =
      window.OfflineAudioContext ||
      (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (!Ctx) throw new Error("OfflineAudioContext missing");
    const context = new Ctx(1, 1, TARGET_RATE);
    decoded = await context.decodeAudioData(raw.slice(0));
  } catch {
    throw new Error("This file could not be decoded. Use WAV, MP3, M4A, OGG or FLAC.");
  }

  if (!decoded || decoded.length === 0) {
    throw new Error("This audio file is empty.");
  }
  if (decoded.duration > MAX_DURATION_S + 1) {
    throw new Error("This clip is longer than 2 minutes. Trim it to 8–12 seconds first.");
  }

  const channels = decoded.numberOfChannels;
  const mono = new Float32Array(decoded.length);
  for (let channel = 0; channel < channels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let index = 0; index < data.length; index += 1) {
      mono[index] += data[index] / channels;
    }
  }

  const samples = decoded.sampleRate === TARGET_RATE ? mono : linearResample(mono, decoded.sampleRate, TARGET_RATE);
  if (samples.length < TARGET_RATE / 2) {
    throw new Error("That clip is too short. Record at least 6 seconds of clear speech.");
  }

  return {
    blob: encodeMonoWav(samples, TARGET_RATE),
    durationS: samples.length / TARGET_RATE,
  };
}
