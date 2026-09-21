"use client";

import { useEffect, useState } from "react";

const MAX_ATTEMPTS = 3;
const CACHE_NAME = "dictation-audio";

// The browser's internal Cache Storage (not a user-visible file) keeps the
// downloaded dictation so a reload mid-dictation doesn't re-download it.
// Only one dictation is kept, and it's cleared once the dictation stage ends.
async function openAudioCache() {
  try {
    return typeof caches === "undefined" ? null : await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function readCached(url: string) {
  const cache = await openAudioCache();
  if (!cache) return null;
  try {
    // Drop leftovers from other tests so only the current dictation is kept.
    for (const req of await cache.keys()) {
      if (req.url !== url) await cache.delete(req);
    }
    const hit = await cache.match(url);
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}

async function writeCached(url: string, blob: Blob) {
  const cache = await openAudioCache();
  try {
    await cache?.put(
      url,
      new Response(blob, { headers: { "Content-Type": blob.type } }),
    );
  } catch {
    // Quota / private mode — reload will just download again.
  }
}

export async function clearDictationAudioCache() {
  try {
    if (typeof caches !== "undefined") await caches.delete(CACHE_NAME);
  } catch {
    // no-op
  }
}

type PreloadState =
  | { status: "idle" | "loading"; progress: number }
  | { status: "ready"; src: string; streamed: boolean };

/**
 * Downloads the whole audio file into memory before playback so network
 * stalls can never cut or chop the dictation mid-way. Served from Cache
 * Storage when the page is reloaded mid-dictation.
 *
 * Retries up to MAX_ATTEMPTS times. If the download still fails (network,
 * CORS on localhost, ...), falls back to streaming the original URL so the
 * test is never blocked outright.
 */
export function useAudioPreload(url: string | null) {
  const [state, setState] = useState<PreloadState>({
    status: "idle",
    progress: 0,
  });

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;

    const download = async () => {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const total = Number(res.headers.get("content-length")) || 0;
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (total > 0) {
          setState({
            status: "loading",
            progress: Math.min(99, Math.round((received / total) * 100)),
          });
        }
      }

      const type = res.headers.get("content-type") ?? "audio/mpeg";
      return new Blob(chunks as BlobPart[], { type });
    };

    void (async () => {
      setState({ status: "loading", progress: 0 });

      const cached = await readCached(url);
      if (controller.signal.aborted) return;
      if (cached) {
        objectUrl = URL.createObjectURL(cached);
        setState({ status: "ready", src: objectUrl, streamed: false });
        return;
      }

      for (let i = 1; i <= MAX_ATTEMPTS; i++) {
        try {
          const blob = await download();
          if (controller.signal.aborted) return;
          void writeCached(url, blob);
          objectUrl = URL.createObjectURL(blob);
          setState({ status: "ready", src: objectUrl, streamed: false });
          return;
        } catch (err) {
          if (controller.signal.aborted) return;
          console.warn(`[audio-preload] attempt ${i} failed`, err);
          if (i < MAX_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, 1000 * i));
            if (controller.signal.aborted) return;
          }
        }
      }
      // All attempts failed — stream instead of blocking the test.
      setState({ status: "ready", src: url, streamed: true });
    })();

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);

  return state;
}
