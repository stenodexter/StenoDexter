"use client";

// ─── app/(user)/test/[test]/attempt/[attemptId]/page.tsx ─────────────────────

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useRouter, useParams } from "next/navigation";
import { trpc } from "~/trpc/react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { Badge } from "~/components/ui/badge";
import {
  clearDictationAudioCache,
  useAudioPreload,
} from "~/hooks/use-audio-preload";
import { useCookie } from "~/hooks/use-cookie";
import { useLeaveGuard } from "~/hooks/use-leave-guard";
import { useReturnTo } from "~/hooks/use-return-to";
import { withReturnTo } from "~/lib/return-to";
import {
  SkipForward,
  Send,
  CheckCircle2,
  ZoomIn,
  ZoomOut,
  Lock,
  Play,
} from "lucide-react";
import { format } from "date-fns";

// ─── constants ────────────────────────────────────────────────────────────────

const COUNTDOWN_SECONDS = 5;
const SYNC_LOCAL_MS = 3_000;
const SYNC_SERVER_MS = 15_000;
const AUDIO_SYNC_MS = 5_000;
const AUDIO_GRACE_SECONDS = 30;
// Short pause before auto-resuming after a reload mid-dictation.
const RESUME_DELAY_MS = 1_000;
const TIME_UP_RETRY_MS = 5_000;

const FONT_MIN = 14;
const FONT_MAX = 48;
const FONT_STEP = 2;
const FONT_DEFAULT = 16;

const DRAFT_KEY = (attemptId: string) => `attempt_draft_${attemptId}`;
// Audio position saved every second on this device, so a reload resumes
// within ~1s even though the server only hears about it every 5s.
const AUDIO_POS_KEY = (attemptId: string) => `attempt_audio_pos_${attemptId}`;
const AUDIO_LOCAL_SAVE_MS = 1_000;

// ─── types ────────────────────────────────────────────────────────────────────

type Stage = "countdown" | "audio" | "break" | "transcription" | "submitted";

// ─── helpers ──────────────────────────────────────────────────────────────────

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function formatTime(s: number) {
  const m = Math.floor(s / 60);
  return `${pad(m)}:${pad(s % 60)}`;
}

// ─── Circular progress ────────────────────────────────────────────────────────

function CircularProgress({
  pct,
  timeLeft,
  total,
  danger = false,
  size = 120,
}: {
  pct: number;
  timeLeft: number;
  total: number;
  danger?: boolean;
  size?: number;
}) {
  const R = size * 0.367;
  const circ = 2 * Math.PI * R;
  const cx = size / 2;
  const strokeW = Math.max(4, size * 0.05);

  return (
    <div
      className="relative flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={cx}
          cy={cx}
          r={R}
          fill="none"
          stroke="hsl(var(--border))"
          strokeWidth={strokeW}
        />
        <circle
          cx={cx}
          cy={cx}
          r={R}
          fill="none"
          stroke={danger ? "hsl(var(--destructive))" : "hsl(var(--primary))"}
          strokeWidth={strokeW}
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={circ * (1 - pct / 100)}
          style={{ transition: "stroke-dashoffset 1s linear" }}
        />
      </svg>
      <div className="absolute flex flex-col items-center gap-0.5">
        <span
          className={`leading-none font-bold tabular-nums ${danger ? "text-destructive" : "text-foreground"} ${size >= 140 ? "text-2xl" : "text-base"}`}
        >
          {formatTime(timeLeft)}
        </span>
        <span
          className={`text-muted-foreground ${size >= 140 ? "text-sm" : "text-[10px]"}`}
        >
          / {formatTime(total)}
        </span>
      </div>
    </div>
  );
}

// ─── Waveform ─────────────────────────────────────────────────────────────────

function AudioWaveform({ isPlaying }: { isPlaying: boolean }) {
  const BAR_COUNT = 48;
  const baseHeights = useMemo(
    () => Array.from({ length: BAR_COUNT }, () => 0.15 + Math.random() * 0.55),
    [],
  );
  const [heights, setHeights] = useState(baseHeights);
  const rafRef = useRef<number>(0);
  const lastRef = useRef<number>(0);

  useEffect(() => {
    if (!isPlaying) {
      setHeights(baseHeights.map((h) => h * 0.3));
      return;
    }
    const animate = (ts: number) => {
      if (ts - lastRef.current > 80) {
        lastRef.current = ts;
        setHeights((prev) =>
          prev.map((_, i) => {
            const base = baseHeights[i] ?? 0.3;
            return Math.max(
              0.08,
              Math.min(1, base + (Math.random() - 0.5) * 0.35),
            );
          }),
        );
      }
      rafRef.current = requestAnimationFrame(animate);
    };
    rafRef.current = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(rafRef.current);
  }, [isPlaying, baseHeights]);

  return (
    <div
      className="flex items-center justify-center gap-[3px]"
      style={{ height: 72 }}
    >
      {heights.map((h, i) => (
        <div
          key={i}
          className="bg-primary/70 rounded-full"
          style={{
            width: 3,
            height: `${Math.round(h * 72)}px`,
            transition: "height 0.08s ease",
            opacity: isPlaying ? 0.6 + h * 0.4 : 0.25,
          }}
        />
      ))}
    </div>
  );
}

// ─── Countdown overlay ────────────────────────────────────────────────────────

function CountdownOverlay({
  count,
  testTitle,
  attemptType,
  loadingProgress,
  onStart,
}: {
  count: number;
  testTitle: string;
  attemptType: string;
  /** Audio download progress; `null` once the audio is ready. */
  loadingProgress: number | null;
  /** Shown once audio is ready; the countdown only begins after this click. */
  onStart?: () => void;
}) {
  if (loadingProgress !== null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-6 px-6 text-center select-none">
        <p className="text-xl font-bold">{testTitle}</p>
        <p className="text-muted-foreground animate-pulse text-sm">
          Loading audio… {loadingProgress}%
        </p>
        <div className="bg-border h-1 w-64 overflow-hidden rounded-full">
          <div
            className="bg-primary h-full transition-all"
            style={{ width: `${loadingProgress}%` }}
          />
        </div>
        <p className="text-muted-foreground text-xs">
          You can start once the dictation is fully loaded
        </p>
      </div>
    );
  }

  if (onStart) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-6 px-6 text-center select-none">
        <p className="text-xl font-bold">{testTitle}</p>
        <div className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 className="h-4 w-4" />
          Audio loaded
        </div>
        <Button size="lg" onClick={onStart} className="gap-2" autoFocus>
          <Play className="h-4 w-4" />
          Start dictation
        </Button>
        <p className="text-muted-foreground text-xs">
          A {COUNTDOWN_SECONDS}-second countdown follows. Find a quiet place and
          stay in fullscreen.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-8 px-6 text-center select-none">
      <div className="space-y-2">
        <p className="text-xl font-bold">{testTitle}</p>
        <Badge
          variant={attemptType === "assessment" ? "default" : "secondary"}
          className="capitalize"
        >
          {attemptType === "assessment" ? "test" : "practice"}
        </Badge>
      </div>
      <div className="space-y-1">
        <p className="text-muted-foreground text-sm">
          Get ready — audio begins shortly
        </p>
        <p className="text-muted-foreground text-xs">
          Find a quiet place and stay in fullscreen
        </p>
      </div>
      <span
        key={count}
        className="text-foreground animate-in zoom-in-50 text-[96px] leading-none font-bold tabular-nums duration-200"
      >
        {count}
      </span>
      <p className="text-muted-foreground text-[11px] tracking-widest uppercase">
        seconds remaining
      </p>
    </div>
  );
}

// ─── Audio stage ──────────────────────────────────────────────────────────────
// Playback drives this stage: time left comes from the audio element and the
// stage ends on `ended`, so buffering can never cut the dictation short.

function AudioStage({
  src,
  durationSeconds,
  startAtSeconds,
  resumed,
  positionKey,
  onEnded,
  onProgress,
  onSkip,
}: {
  src: string;
  durationSeconds: number;
  startAtSeconds: number;
  /** Page was reloaded mid-dictation: resume by itself after a short pause. */
  resumed: boolean;
  /** localStorage key the playback position is saved under every second. */
  positionKey: string;
  onEnded: () => void;
  onProgress: (s: number) => void;
  onSkip: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  const [resuming, setResuming] = useState(resumed);
  const [current, setCurrent] = useState(startAtSeconds);
  const [total, setTotal] = useState(durationSeconds);
  const onEndedRef = useRef(onEnded);
  const onProgressRef = useRef(onProgress);
  onEndedRef.current = onEnded;
  onProgressRef.current = onProgress;

  const secondsLeft = Math.max(0, Math.ceil(total - current));
  const pct = total > 0 ? Math.min(100, (current / total) * 100) : 0;

  const play = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    el.play().then(
      () => setNeedsTap(false),
      // Autoplay blocked (e.g. after a refresh) — ask for a tap instead of
      // silently letting the time run out.
      () => setNeedsTap(true),
    );
  }, []);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.currentTime = startAtSeconds;

    const onPlaying = () => {
      setIsPlaying(true);
      setIsBuffering(false);
    };
    const onPause = () => setIsPlaying(false);
    const onWaiting = () => setIsBuffering(true);
    const onTime = () => setCurrent(el.currentTime);
    const onMeta = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setTotal(el.duration);
      }
    };
    const onEnd = () => {
      setIsPlaying(false);
      onEndedRef.current();
    };
    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onPause);
    el.addEventListener("waiting", onWaiting);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("ended", onEnd);
    // If the browser blocks autoplay (possible after a reload, e.g. Safari),
    // `play` falls back to showing a tap button.
    const resumeTimer = resumed
      ? setTimeout(() => {
          setResuming(false);
          play();
        }, RESUME_DELAY_MS)
      : null;
    if (!resumed) play();

    const tick = setInterval(() => {
      if (!el.paused) onProgressRef.current(Math.floor(el.currentTime));
    }, AUDIO_SYNC_MS);
    const localTick = setInterval(() => {
      if (el.paused) return;
      try {
        localStorage.setItem(positionKey, String(el.currentTime));
      } catch {}
    }, AUDIO_LOCAL_SAVE_MS);

    return () => {
      if (resumeTimer) clearTimeout(resumeTimer);
      clearInterval(tick);
      clearInterval(localTick);
      el.pause();
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("waiting", onWaiting);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("ended", onEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Safety net: if `ended` never fires (broken file, endless stall), move on
  // once the remaining audio time plus a grace period has passed since
  // playback actually started.
  useEffect(() => {
    if (needsTap) return;
    const ms =
      (Math.max(0, durationSeconds - startAtSeconds) + AUDIO_GRACE_SECONDS) *
        1000 +
      (resumed ? RESUME_DELAY_MS : 0);
    const t = setTimeout(() => onEndedRef.current(), ms);
    return () => clearTimeout(t);
  }, [needsTap, durationSeconds, startAtSeconds, resumed]);

  return (
    <div className="flex h-full flex-col items-center justify-center gap-10">
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 rounded-full ${isPlaying && !isBuffering ? "animate-pulse bg-red-500" : "bg-muted-foreground"}`}
        />
        <span className="text-muted-foreground text-xs font-medium tracking-[0.15em] uppercase">
          {resuming
            ? "Resuming…"
            : needsTap
              ? "Waiting to start"
              : isBuffering
                ? "Buffering…"
                : isPlaying
                  ? "Playing"
                  : "Paused"}
        </span>
      </div>

      <div className="w-full max-w-md px-8">
        <AudioWaveform isPlaying={isPlaying && !isBuffering} />
      </div>

      <CircularProgress
        pct={pct}
        timeLeft={secondsLeft}
        total={Math.ceil(total)}
      />

      <div className="flex flex-col items-center gap-3">
        {needsTap ? (
          <Button size="lg" onClick={play} className="gap-2">
            <Play className="h-4 w-4" />
            {resumed ? "Tap to resume dictation" : "Tap to start dictation"}
          </Button>
        ) : (
          <p className="text-muted-foreground text-xs">
            A break follows once audio ends
          </p>
        )}
        <Button variant="outline" size="sm" onClick={onSkip} className="gap-2">
          <SkipForward className="h-3.5 w-3.5" />
          Skip audio
        </Button>
      </div>

      <audio ref={audioRef} src={src} preload="auto" className="hidden" />
    </div>
  );
}

// ─── Break stage ──────────────────────────────────────────────────────────────

function BreakStage({
  secondsLeft,
  totalSeconds,
  onSkip,
}: {
  secondsLeft: number;
  totalSeconds: number;
  onSkip: () => void;
}) {
  const pct =
    totalSeconds > 0
      ? Math.min(100, ((totalSeconds - secondsLeft) / totalSeconds) * 100)
      : 0;

  return (
    <div className="flex h-full flex-col items-center justify-center gap-8">
      <p className="text-muted-foreground text-xs font-medium tracking-[0.15em] uppercase">
        Break
      </p>

      <CircularProgress
        pct={pct}
        timeLeft={secondsLeft}
        total={totalSeconds}
        size={160}
      />

      <div className="space-y-1 text-center">
        <p className="text-sm font-medium">As the time gets over,</p>
        <p className="text-muted-foreground text-xs">
          your transcription will start automatically.
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={onSkip} className="gap-2">
        <SkipForward className="h-3.5 w-3.5" />
        Skip break
      </Button>
    </div>
  );
}

// ─── Writing stage ────────────────────────────────────────────────────────────
function WritingStage({
  secondsLeft,
  totalSeconds,
  answer,
  onChange,
  onSubmit,
  isSubmitting,
  submitFailed,
  isSyncing,
  lockedCursor = false,
}: {
  secondsLeft: number;
  totalSeconds: number;
  answer: string;
  onChange: (val: string) => void;
  onSubmit: () => void;
  isSubmitting: boolean;
  /** Last submit attempt failed (auto-retry in progress once time is up). */
  submitFailed: boolean;
  isSyncing: boolean;
  lockedCursor?: boolean;
}) {
  const { get: getCookie, set: setCookie } = useCookie();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [fontSize, setFontSize] = useState<number>(() => {
    const stored =
      typeof document !== "undefined" ? getCookie("attempt_font_size") : null;
    const parsed = stored ? parseInt(stored, 10) : NaN;
    return !Number.isNaN(parsed) && parsed >= FONT_MIN && parsed <= FONT_MAX
      ? parsed
      : FONT_DEFAULT;
  });

  const updateFontSize = useCallback(
    (next: number) => {
      setFontSize(next);
      setCookie("attempt_font_size", String(next), { days: 365 });
    },
    [setCookie],
  );

  const moveCursorToEnd = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      // no-op
    }
  }, []);

  // At 0:00 the answer is frozen: no typing, no manual submit — the page
  // submits by itself and keeps retrying until the server accepts it.
  const timeUp = secondsLeft <= 0;

  const handleChange = useCallback(
    (val: string) => {
      if (timeUp) return;
      if (!lockedCursor) {
        onChange(val);
        return;
      }
      if (val.startsWith(answer) || answer.startsWith(val)) {
        onChange(val);
      }
    },
    [answer, lockedCursor, onChange, timeUp],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (!lockedCursor) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        ["v", "x", "z", "y"].includes(e.key.toLowerCase())
      ) {
        e.preventDefault();
      }
    },
    [lockedCursor],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLTextAreaElement>) => {
      if (!lockedCursor) return;
      e.preventDefault();
      textareaRef.current?.focus();
    },
    [lockedCursor],
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLTextAreaElement>) => {
      if (!lockedCursor) return;
      e.preventDefault();
      textareaRef.current?.focus();
    },
    [lockedCursor],
  );

  const handleFocus = useCallback(() => {
    if (!lockedCursor) return;
    moveCursorToEnd();
  }, [lockedCursor, moveCursorToEnd]);

  const isLow = secondsLeft < 60;
  const pct = Math.min(
    100,
    ((totalSeconds - secondsLeft) / totalSeconds) * 100,
  );
  const wordCount = answer.trim() ? answer.trim().split(/\s+/).length : 0;
  const charCount = answer.length;

  const R = 11;
  const circ = 2 * Math.PI * R;

  return (
    <div className="flex h-full flex-col">
      {/* Top bar */}
      <div className="flex shrink-0 items-center justify-between gap-4 border-b px-6 py-2.5">
        <div className="flex items-center gap-1.5">
          <span
            className={`h-1.5 w-1.5 rounded-full transition-colors ${isSyncing ? "animate-pulse bg-amber-400" : "bg-emerald-500"}`}
          />
          <span className="text-muted-foreground text-sm">
            {isSyncing ? "Saving…" : "Saved"}
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <svg width={26} height={26} className="-rotate-90">
            <circle
              cx={13}
              cy={13}
              r={R}
              fill="none"
              stroke="hsl(var(--border))"
              strokeWidth={2}
            />
            <circle
              cx={13}
              cy={13}
              r={R}
              fill="none"
              stroke={isLow ? "hsl(var(--destructive))" : "hsl(var(--primary))"}
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={circ}
              strokeDashoffset={circ * (1 - pct / 100)}
              style={{ transition: "stroke-dashoffset 1s linear" }}
            />
          </svg>

          <span
            className={`text-lg leading-none font-semibold tabular-nums ${isLow ? "text-destructive" : ""}`}
          >
            {formatTime(secondsLeft)}
          </span>

          {isLow && (
            <Badge variant="destructive" className="text-[10px]">
              Low time
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-3">
          <div className="bg-muted/40 flex items-center gap-0.5 rounded-md border p-0.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={() =>
                updateFontSize(Math.max(FONT_MIN, fontSize - FONT_STEP))
              }
              disabled={fontSize <= FONT_MIN}
            >
              <ZoomOut className="h-3 w-3" />
            </Button>

            <span className="text-muted-foreground w-8 text-center text-[10px] tabular-nums">
              {fontSize}px
            </span>

            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={() =>
                updateFontSize(Math.min(FONT_MAX, fontSize + FONT_STEP))
              }
              disabled={fontSize >= FONT_MAX}
            >
              <ZoomIn className="h-3 w-3" />
            </Button>
          </div>

          <Button
            size="sm"
            onClick={onSubmit}
            disabled={isSubmitting || !answer.trim() || timeUp}
            className="gap-1.5"
          >
            <Send className="h-3.5 w-3.5" />
            {isSubmitting || timeUp ? "Submitting…" : "Submit"}
          </Button>
        </div>
      </div>

      {/* Progress line */}
      <div className="bg-border h-0.5 w-full shrink-0">
        <div
          className={`h-full transition-all duration-1000 ${isLow ? "bg-destructive" : "bg-primary"}`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {timeUp && (
        <div
          className={`shrink-0 border-b px-6 py-2 text-center text-sm font-medium ${
            submitFailed
              ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
              : "bg-primary/10 text-primary"
          }`}
        >
          {submitFailed
            ? "Time's up — couldn't reach the server, retrying automatically. Please keep this page open."
            : "Time's up — submitting your transcription…"}
        </div>
      )}

      {/* Writing area */}
      <Textarea
        ref={textareaRef}
        className={`flex-1 resize-none rounded-none border-0 px-8 py-6 leading-8 focus-visible:ring-0 focus-visible:ring-offset-0 ${
          lockedCursor ? "selection:bg-transparent" : ""
        }`}
        style={{
          fontFamily: "'Calibri', 'Carlito', 'Liberation Sans', sans-serif",
          fontSize: `${fontSize}px`,
          lineHeight: "1.8",
        }}
        placeholder="Begin your transcription here…"
        value={answer}
        readOnly={timeUp}
        onChange={(e) => handleChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onTouchStart={handleTouchStart}
        onFocus={handleFocus}
        spellCheck={false}
        autoFocus
      />

      {/* Footer */}
      <div className="flex shrink-0 items-center justify-between border-t px-6 py-2">
        <p className="text-muted-foreground text-[11px]">
          Draft saved automatically · Submit when done
        </p>
        <span className="text-muted-foreground text-xs tabular-nums sm:hidden">
          {wordCount}w · {charCount}c
        </span>
      </div>
    </div>
  );
}

// ─── Live clock ───────────────────────────────────────────────────────────────

function LiveClock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="text-muted-foreground hidden text-xs tabular-nums sm:block">
      {format(now, "do MMMM, yyyy")}
      {" · "}
      {now.toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
      })}
    </span>
  );
}

// ─── Submitted screen ─────────────────────────────────────────────────────────

function SubmittedScreen({
  testId,
  attemptId,
  returnTo,
}: {
  testId: string;
  attemptId: string;
  returnTo: string;
}) {
  const router = useRouter();
  useEffect(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
  }, []);

  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 select-none">
      <div className="bg-primary/10 rounded-full p-5">
        <CheckCircle2 className="text-primary h-10 w-10" />
      </div>
      <div className="space-y-1.5 text-center">
        <h2 className="text-xl font-semibold">Submitted</h2>
        <p className="text-muted-foreground text-sm">
          Your transcription has been recorded. Click on view result.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() => router.push(returnTo)}
        >
          Back to tests
        </Button>
        <Button
          size="sm"
          onClick={() =>
            router.push(
              withReturnTo(
                `/user/tests/${testId}/results?attemptId=${attemptId}`,
                returnTo,
              ),
            )
          }
        >
          View result
        </Button>
      </div>
    </div>
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export default function AttemptPage() {
  const params = useParams<{ test: string; attemptId: string }>();
  const router = useRouter();

  // Where "Back to tests" goes — the filtered list the attempt was started from.
  const returnTo = useReturnTo("/user/tests");

  const { data, isLoading, isError } = trpc.attempt.getResume.useQuery(
    { attemptId: params.attemptId },
    { retry: false, refetchOnWindowFocus: false },
  );

  const [stage, setStage] = useState<Stage>("countdown");
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  const [startClicked, setStartClicked] = useState(false);
  const [timeLeft, setTimeLeft] = useState(0);
  const [answer, setAnswer] = useState("");
  const [isSyncing, setIsSyncing] = useState(false);

  // Retried so a network blip can't leave the server in an older stage (the
  // server ignores repeated/backward stage changes, so retries are safe).
  const syncMutation = trpc.attempt.sync.useMutation({
    retry: 3,
    retryDelay: (n) => 1000 * 2 ** n,
    onMutate: () => setIsSyncing(true),
    onSettled: () => setIsSyncing(false),
  });
  // Submit is idempotent on the server, so retrying after a blip is safe.
  const submitMutation = trpc.attempt.submit.useMutation({
    retry: 3,
    retryDelay: (n) => 1000 * 2 ** n,
    onSuccess: () => setStage("submitted"),
    onError: () => {
      // Time-up failures are shown inline and retried automatically.
      if (
        stageRef.current === "transcription" &&
        deadlineRef.current <= Date.now()
      )
        return;
      toast.error("Submission failed — please try again.");
    },
  });

  const answerRef = useRef("");
  const lastServerSyncRef = useRef("");
  const stageRef = useRef<Stage>("countdown");
  const localSyncTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const serverSyncTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Wall-clock end of the break / transcription stage. Time left is derived
  // from it, so throttled or delayed ticks never make the timer drift.
  const deadlineRef = useRef(0);
  // True when the page (re)loaded straight into the audio stage.
  const resumedAudioRef = useRef(false);
  const resumeAtRef = useRef(0);

  // Keep stageRef in sync so onNavigateAway can read it without stale closure
  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  // The cached dictation is only needed until the audio stage is over.
  useEffect(() => {
    if (
      stage === "break" ||
      stage === "transcription" ||
      stage === "submitted"
    ) {
      void clearDictationAudioCache();
      try {
        localStorage.removeItem(AUDIO_POS_KEY(params.attemptId));
      } catch {}
    }
  }, [stage]);

  // Updates stageRef synchronously so a second trigger in the same tick
  // (e.g. `ended` + safety timeout, or Skip) can't transition twice.
  const goToStage = useCallback((next: Stage) => {
    stageRef.current = next;
    setStage(next);
  }, []);

  const startTimer = useCallback((seconds: number) => {
    deadlineRef.current = Date.now() + seconds * 1000;
    setTimeLeft(seconds);
  }, []);

  const needsAudio =
    data?.attempt.stage === "audio" &&
    (stage === "countdown" || stage === "audio");
  const audio = useAudioPreload(needsAudio ? data.speed.audioUrl : null);

  const saveLocal = useCallback(() => {
    try {
      localStorage.setItem(DRAFT_KEY(params.attemptId), answerRef.current);
    } catch {}
  }, [params.attemptId]);

  const saveServer = useCallback(() => {
    if (answerRef.current === lastServerSyncRef.current) return;
    lastServerSyncRef.current = answerRef.current;
    syncMutation.mutate({
      attemptId: params.attemptId,
      answerDraft: answerRef.current,
    });
  }, [params.attemptId, syncMutation]);

  const startSyncIntervals = useCallback(() => {
    localSyncTimer.current = setInterval(saveLocal, SYNC_LOCAL_MS);
    serverSyncTimer.current = setInterval(saveServer, SYNC_SERVER_MS);
  }, [saveLocal, saveServer]);

  const stopSyncIntervals = useCallback(() => {
    if (localSyncTimer.current) {
      clearInterval(localSyncTimer.current);
      localSyncTimer.current = null;
    }
    if (serverSyncTimer.current) {
      clearInterval(serverSyncTimer.current);
      serverSyncTimer.current = null;
    }
  }, []);

  const handleAnswerChange = useCallback((val: string) => {
    answerRef.current = val;
    setAnswer(val);
  }, []);

  // ── Leave guard ───────────────────────────────────────────────────────────────
  // Reload/close  → browser warning dialog, no auto-submit
  // Navigate away → submit whatever draft we have, fire-and-forget
  const onNavigateAway = useCallback(async () => {
    if (stageRef.current === "submitted") return;
    stopSyncIntervals();
    saveLocal();
    // Only submit if we're in the writing stage — before that there's nothing to submit
    if (stageRef.current === "transcription") {
      await submitMutation
        .mutateAsync({
          attemptId: params.attemptId,
          answerFinal: answerRef.current,
        })
        .catch(() => null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { override: navigateSafe } = useLeaveGuard(
    stage !== "submitted",
    onNavigateAway,
  );

  // ── cleanup on unmount ────────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      stopSyncIntervals();
      saveLocal();
      if (answerRef.current !== lastServerSyncRef.current) {
        void syncMutation
          .mutateAsync({
            attemptId: params.attemptId,
            answerDraft: answerRef.current,
          })
          .catch(() => null);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!data) return;
    const { attempt, secondsLeft } = data;

    const localDraft = (() => {
      try {
        return localStorage.getItem(DRAFT_KEY(params.attemptId));
      } catch {
        return null;
      }
    })();
    const initialAnswer = localDraft ?? attempt.answerDraft ?? "";
    answerRef.current = initialAnswer;
    lastServerSyncRef.current = attempt.answerDraft ?? "";
    setAnswer(initialAnswer);

    if (attempt.stage === "submitted") {
      goToStage("submitted");
      return;
    }

    if (attempt.stage === "audio" && !attempt.stageStartedAt) {
      goToStage("countdown");
      setCountdown(COUNTDOWN_SECONDS);
    } else if (attempt.stage === "audio") {
      resumedAudioRef.current = true;
      // Use whichever is further along: the server's 5s-granular position or
      // this device's 1s-granular one.
      const local = (() => {
        try {
          return Number(localStorage.getItem(AUDIO_POS_KEY(params.attemptId)));
        } catch {
          return 0;
        }
      })();
      resumeAtRef.current = Math.min(
        Math.max(
          attempt.audioProgressSeconds ?? 0,
          Number.isFinite(local) ? local : 0,
        ),
        Math.max(0, data.speed.dictationSeconds - 1),
      );
      goToStage("audio");
    } else if (attempt.stage === "break") {
      goToStage("break");
      startTimer(secondsLeft);
    } else if (attempt.stage === "writing") {
      goToStage("transcription");
      startTimer(secondsLeft);
      startSyncIntervals();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    if (stage === "countdown") {
      document.documentElement.requestFullscreen().catch(() => null);
    }
  }, [stage]);

  useEffect(() => {
    if (stage !== "countdown" || audio.status !== "ready" || !startClicked)
      return;
    if (countdown === 0) {
      goToStage("audio");
      syncMutation.mutate({
        attemptId: params.attemptId,
        stage: "audio",
        markAudioStarted: true,
      });
      return;
    }
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, countdown, audio.status, startClicked]);

  // The click is a user gesture, so fullscreen and audio playback are both
  // allowed by the browser from here on.
  const handleStartClick = useCallback(() => {
    document.documentElement.requestFullscreen().catch(() => null);
    setStartClicked(true);
  }, []);

  const handleStageEnd = useCallback(() => {
    const current = stageRef.current;
    if (current === "audio") {
      const breakTotal = data?.speed.breakSeconds ?? 0;
      goToStage("break");
      startTimer(breakTotal);
      syncMutation.mutate({ attemptId: params.attemptId, stage: "break" });
    } else if (current === "break") {
      const writingTotal = data?.speed.writtenDurationSeconds ?? 0;
      goToStage("transcription");
      startTimer(writingTotal);
      startSyncIntervals();
      syncMutation.mutate({
        attemptId: params.attemptId,
        stage: "writing",
        markWritingStarted: true,
      });
    } else if (current === "transcription") {
      stopSyncIntervals();
      saveLocal();
      submitMutation.mutate({
        attemptId: params.attemptId,
        answerFinal: answerRef.current,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const handleStageEndRef = useRef(handleStageEnd);
  handleStageEndRef.current = handleStageEnd;

  // Break + transcription timers. The audio stage is timed by playback itself
  // (see AudioStage), never by a wall clock.
  useEffect(() => {
    if (stage !== "break" && stage !== "transcription") return;
    const tick = () => {
      const left = Math.max(
        0,
        Math.ceil((deadlineRef.current - Date.now()) / 1000),
      );
      setTimeLeft(left);
      if (left <= 0) {
        clearInterval(t);
        handleStageEndRef.current();
      }
    };
    const t = setInterval(tick, 250);
    tick();
    return () => clearInterval(t);
  }, [stage]);

  // Time is up but the auto-submit failed (after its own retries): keep
  // trying every few seconds until the server accepts it.
  useEffect(() => {
    if (stage !== "transcription" || timeLeft > 0) return;
    if (submitMutation.status !== "error") return;
    const t = setTimeout(() => {
      submitMutation.mutate({
        attemptId: params.attemptId,
        answerFinal: answerRef.current,
      });
    }, TIME_UP_RETRY_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, timeLeft, submitMutation.status]);

  const handleSubmit = useCallback(() => {
    stopSyncIntervals();
    saveLocal();
    submitMutation.mutate({
      attemptId: params.attemptId,
      answerFinal: answerRef.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSkipAudio = useCallback(() => {
    if (stageRef.current !== "audio") return;
    const breakTotal = data?.speed.breakSeconds ?? 0;
    goToStage("break");
    startTimer(breakTotal);
    syncMutation.mutate({
      attemptId: params.attemptId,
      stage: "break",
      audioSkipped: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const handleSkipBreak = useCallback(() => {
    if (stageRef.current !== "break") return;
    const writingTotal = data?.speed.writtenDurationSeconds ?? 0;
    goToStage("transcription");
    startTimer(writingTotal);
    startSyncIntervals();
    syncMutation.mutate({
      attemptId: params.attemptId,
      stage: "writing",
      breakSkipped: true,
      markWritingStarted: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  if (isLoading) {
    return (
      <div className="bg-background fixed inset-0 flex items-center justify-center">
        <p className="text-muted-foreground animate-pulse text-sm">
          Loading test…
        </p>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="bg-background fixed inset-0 flex flex-col items-center justify-center gap-4">
        <p className="font-medium">Test not found</p>
        <Button
          variant="outline"
          onClick={() => navigateSafe(() => router.push(returnTo))}
        >
          Back to tests
        </Button>
      </div>
    );
  }

  return (
    <div className="bg-background fixed inset-0 flex flex-col">
      {stage !== "countdown" && stage !== "submitted" && (
        <div className="flex shrink-0 items-center justify-between border-b px-6 py-3">
          <div className="flex items-center gap-2">
            <p className="truncate text-base font-semibold">
              {data.test.title}
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {data.test.lockedCursor && (
              <Badge variant="outline" className="text-muted-foreground">
                <Lock />
                Locked Cursor
              </Badge>
            )}
            <LiveClock />
            <Badge
              variant={
                data.attempt.type === "assessment" ? "default" : "secondary"
              }
              className="capitalize"
            >
              {data.attempt.type === "assessment" ? "test" : "practise"}
            </Badge>
            <span className="text-muted-foreground text-xs capitalize">
              {stage}
            </span>
            <Badge variant="outline" className="text-[10px] tabular-nums">
              {data.speed.wpm} WPM
            </Badge>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-hidden">
        {stage === "countdown" && (
          <CountdownOverlay
            count={countdown}
            testTitle={data.test.title}
            attemptType={data.attempt.type}
            loadingProgress={
              audio.status === "ready"
                ? null
                : audio.status === "loading"
                  ? audio.progress
                  : 0
            }
            onStart={
              audio.status === "ready" && !startClicked
                ? handleStartClick
                : undefined
            }
          />
        )}

        {stage === "audio" && audio.status !== "ready" && (
          <CountdownOverlay
            count={0}
            testTitle={data.test.title}
            attemptType={data.attempt.type}
            loadingProgress={audio.status === "loading" ? audio.progress : 0}
          />
        )}

        {stage === "audio" && audio.status === "ready" && (
          <AudioStage
            src={audio.src}
            durationSeconds={data.speed.dictationSeconds}
            startAtSeconds={resumeAtRef.current}
            resumed={resumedAudioRef.current}
            positionKey={AUDIO_POS_KEY(params.attemptId)}
            onEnded={handleStageEnd}
            onSkip={handleSkipAudio}
            onProgress={(s) =>
              syncMutation.mutate({
                attemptId: params.attemptId,
                audioProgressSeconds: s,
              })
            }
          />
        )}

        {stage === "break" && (
          <BreakStage
            secondsLeft={timeLeft}
            totalSeconds={data.speed.breakSeconds}
            onSkip={handleSkipBreak}
          />
        )}

        {stage === "transcription" && (
          <WritingStage
            secondsLeft={timeLeft}
            totalSeconds={data.speed.writtenDurationSeconds}
            answer={answer}
            onChange={handleAnswerChange}
            onSubmit={handleSubmit}
            isSubmitting={submitMutation.isPending}
            submitFailed={submitMutation.isError}
            isSyncing={isSyncing}
            lockedCursor={!!data.test.lockedCursor}
          />
        )}

        {stage === "submitted" && (
          <SubmittedScreen
            testId={data.test.id}
            attemptId={data.attempt.id}
            returnTo={returnTo}
          />
        )}
      </div>
    </div>
  );
}
