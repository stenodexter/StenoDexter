"use client";

import { useEffect, useState } from "react";

const MAX_ATTEMPTS = 3;

type PreloadState =
  | { status: "idle" | "loading"; progress: number }
  | { status: "ready"; src: string; streamed: boolean };

/**
 * Downloads the whole audio file into memory before playback so network
 * stalls can never cut or chop the dictation mid-way.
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
      for (let i = 1; i <= MAX_ATTEMPTS; i++) {
        try {
          const blob = await download();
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
