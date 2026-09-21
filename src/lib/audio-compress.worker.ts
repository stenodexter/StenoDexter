// Encodes PCM to MP3 with the reference LAME encoder (compiled to WASM), off
// the main thread so the admin page stays responsive during a long encode.

import { createMp3Encoder } from "wasm-media-encoders";

// Sample rates LAME can write without resampling.
export type LameSampleRate =
  | 8000
  | 11025
  | 12000
  | 16000
  | 22050
  | 24000
  | 32000
  | 44100
  | 48000;

export interface EncodeRequest {
  channels: Float32Array[];
  sampleRate: LameSampleRate;
  bitrate: 64 | 128;
}

export type EncodeResponse =
  | { type: "progress"; progress: number }
  | { type: "done"; mp3: Uint8Array }
  | { type: "error"; message: string };

const CHUNK = 1152 * 64; // samples per encode() call

self.onmessage = async (e: MessageEvent<EncodeRequest>) => {
  const post = (msg: EncodeResponse, transfer: Transferable[] = []) =>
    (self as unknown as Worker).postMessage(msg, transfer);

  try {
    const { channels, sampleRate, bitrate } = e.data;
    const encoder = await createMp3Encoder();
    encoder.configure({
      sampleRate,
      channels: channels.length as 1 | 2,
      bitrate,
      // Keep the source sample rate — no resampling.
      outputSampleRate: sampleRate,
    });

    const total = channels[0]!.length;
    const parts: Uint8Array[] = [];
    let size = 0;
    const keep = (chunk: Uint8Array) => {
      // The encoder owns this memory; copy before the next call.
      const copy = chunk.slice();
      parts.push(copy);
      size += copy.length;
    };

    for (let i = 0; i < total; i += CHUNK) {
      keep(encoder.encode(channels.map((c) => c.subarray(i, i + CHUNK))));
      post({ type: "progress", progress: Math.min(1, (i + CHUNK) / total) });
    }
    keep(encoder.finalize());

    const mp3 = new Uint8Array(size);
    let offset = 0;
    for (const p of parts) {
      mp3.set(p, offset);
      offset += p.length;
    }
    post({ type: "done", mp3 }, [mp3.buffer]);
  } catch (err) {
    post({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
