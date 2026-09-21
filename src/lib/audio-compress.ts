// Client-side compression engine for dictation audio. Runs entirely in the
// admin's browser before upload (decode with Web Audio, encode with the
// reference LAME encoder in a worker), so the server does no extra work.

import type {
  EncodeRequest,
  EncodeResponse,
  LameSampleRate,
} from "./audio-compress.worker";

export type CompressionLevel = "original" | "light" | "strong";

export const COMPRESSION_OPTIONS: {
  level: CompressionLevel;
  label: string;
  detail: string;
}[] = [
  { level: "original", label: "Original", detail: "No compression" },
  { level: "light", label: "Light", detail: "128 kbps stereo" },
  { level: "strong", label: "Strong", detail: "64 kbps mono" },
];

const PRESETS = {
  light: { bitrate: 128, mono: false },
  strong: { bitrate: 64, mono: true },
} as const;

const LAME_SAMPLE_RATES: readonly LameSampleRate[] = [
  8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000,
];

// A compressed file must be at least this much smaller to be worth using.
const MIN_SAVING = 0.9;
// Output length may differ from the source by encoder padding only.
const MAX_DURATION_DRIFT_S = 0.2;

export function estimateSize(
  level: CompressionLevel,
  file: File,
  durationSeconds: number,
) {
  if (level === "original" || durationSeconds <= 0) return file.size;
  const estimate = (PRESETS[level].bitrate * 1000 * durationSeconds) / 8;
  return Math.min(file.size, Math.round(estimate));
}

export function formatBytes(bytes: number) {
  return bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(1)} MB`
    : `${Math.round(bytes / 1000)} KB`;
}

// ── sample-rate detection ────────────────────────────────────────────────────
// decodeAudioData resamples to the AudioContext's rate, so we read the file's
// own rate first and decode at exactly that rate (no resampling).

function mp3SampleRate(b: Uint8Array): number | null {
  let i = 0;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    i =
      10 +
      (((b[6]! & 127) << 21) |
        ((b[7]! & 127) << 14) |
        ((b[8]! & 127) << 7) |
        (b[9]! & 127));
  }
  const RATES: Record<number, number[]> = {
    3: [44100, 48000, 32000], // MPEG1
    2: [22050, 24000, 16000], // MPEG2
    0: [11025, 12000, 8000], // MPEG2.5
  };
  for (const end = Math.min(b.length - 4, i + 64 * 1024); i < end; i++) {
    if (b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) continue;
    const version = (b[i + 1]! >> 3) & 3;
    const layer = (b[i + 1]! >> 1) & 3;
    const rateIdx = (b[i + 2]! >> 2) & 3;
    if (version === 1 || layer !== 1 || rateIdx === 3) continue;
    return RATES[version]?.[rateIdx] ?? null;
  }
  return null;
}

function m4aSampleRate(b: Uint8Array): number | null {
  // AudioSampleEntry 'mp4a': sample rate is a 16.16 value 24 bytes after the type.
  for (let i = 4; i < b.length - 32; i++) {
    if (
      b[i] === 0x6d &&
      b[i + 1] === 0x70 &&
      b[i + 2] === 0x34 &&
      b[i + 3] === 0x61
    ) {
      const rate = (b[i + 28]! << 8) | b[i + 29]!;
      return rate > 0 ? rate : null;
    }
  }
  return null;
}

function detectSampleRate(b: Uint8Array): LameSampleRate {
  const rate = mp3SampleRate(b) ?? m4aSampleRate(b) ?? 48000;
  return (LAME_SAMPLE_RATES as readonly number[]).includes(rate)
    ? (rate as LameSampleRate)
    : 48000;
}

// ── channel choice for mono ──────────────────────────────────────────────────
// If both channels carry the same signal, averaging loses nothing. If they
// differ (e.g. two mics, one quieter/duller), averaging would blur the voice,
// so keep the stronger channel instead.

function pickMono(buffer: AudioBuffer): { data: Float32Array; note: string } {
  if (buffer.numberOfChannels === 1) {
    return { data: buffer.getChannelData(0), note: "source is mono" };
  }
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);
  let ll = 0,
    rr = 0,
    lr = 0;
  for (let i = 0; i < L.length; i += 16) {
    ll += L[i]! * L[i]!;
    rr += R[i]! * R[i]!;
    lr += L[i]! * R[i]!;
  }
  const corr = lr / Math.sqrt(ll * rr || 1);
  const levelDiffDb = 10 * Math.log10((ll || 1e-12) / (rr || 1e-12));

  if (corr > 0.98 && Math.abs(levelDiffDb) < 1) {
    const mix = new Float32Array(L.length);
    for (let i = 0; i < L.length; i++) mix[i] = (L[i]! + R[i]!) / 2;
    return { data: mix, note: "channels identical, mixed to mono" };
  }
  return levelDiffDb >= 0
    ? { data: L, note: "kept left channel (clearer)" }
    : { data: R, note: "kept right channel (clearer)" };
}

// ── encode ───────────────────────────────────────────────────────────────────

function encodeInWorker(
  req: EncodeRequest,
  onProgress: (p: number) => void,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL("./audio-compress.worker.ts", import.meta.url),
      { type: "module" },
    );
    worker.onmessage = (e: MessageEvent<EncodeResponse>) => {
      const msg = e.data;
      if (msg.type === "progress") return onProgress(msg.progress);
      worker.terminate();
      if (msg.type === "done") resolve(msg.mp3);
      else reject(new Error(msg.message));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || "Encoder failed"));
    };
    worker.postMessage(
      req,
      req.channels.map((c) => c.buffer),
    );
  });
}

// Decodes with Web Audio rather than an <audio> element: Chrome defers loading
// media elements in background tabs, which would hang an upload if the admin
// switches tabs; decodeAudioData works regardless.
async function decode(bytes: Uint8Array, sampleRate?: number) {
  const ctx = new AudioContext(sampleRate ? { sampleRate } : undefined);
  try {
    return await ctx.decodeAudioData(bytes.buffer.slice(0) as ArrayBuffer);
  } finally {
    void ctx.close();
  }
}

/** Audio length in whole seconds (rounded up), or 0 if it can't be read. */
export async function readAudioDuration(file: File): Promise<number> {
  try {
    const buffer = await decode(new Uint8Array(await file.arrayBuffer()));
    return Math.ceil(buffer.duration);
  } catch {
    return 0;
  }
}

export interface CompressionResult {
  file: File;
  /** What actually happened, for the admin toast. */
  summary: string;
}

export async function compressDictationAudio(
  file: File,
  level: CompressionLevel,
  onProgress: (progress: number) => void = () => undefined,
): Promise<CompressionResult> {
  if (level === "original") return { file, summary: "Uploaded original" };

  const preset = PRESETS[level];
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sampleRate = detectSampleRate(bytes);

  const buffer = await decode(bytes, sampleRate);

  // Already at or below the target bitrate: re-encoding would only lose quality.
  const sourceKbps = (file.size * 8) / buffer.duration / 1000;
  if (sourceKbps <= preset.bitrate * 1.05) {
    return {
      file,
      summary: `Already ${Math.round(sourceKbps)} kbps — uploaded original`,
    };
  }

  let channels: Float32Array[];
  let channelNote = "";
  if (preset.mono) {
    const mono = pickMono(buffer);
    channels = [mono.data.slice()];
    channelNote = ` · ${mono.note}`;
  } else {
    channels = Array.from(
      { length: Math.min(2, buffer.numberOfChannels) },
      (_, i) => buffer.getChannelData(i).slice(),
    );
  }

  const mp3 = await encodeInWorker(
    { channels, sampleRate, bitrate: preset.bitrate },
    onProgress,
  );

  const name = file.name.replace(/\.[^.]+$/, "") + ".mp3";
  const out = new File([mp3 as BlobPart], name, { type: "audio/mpeg" });

  // Safety checks: never upload a file that got longer/shorter or bigger.
  const outDuration = (await decode(mp3, sampleRate)).duration;
  if (Math.abs(outDuration - buffer.duration) > MAX_DURATION_DRIFT_S) {
    throw new Error("Compressed audio length doesn't match the original");
  }
  if (out.size > file.size * MIN_SAVING) {
    return {
      file,
      summary: "Compression wouldn't save space — uploaded original",
    };
  }

  return {
    file: out,
    summary: `Compressed ${formatBytes(file.size)} → ${formatBytes(out.size)}${channelNote}`,
  };
}
