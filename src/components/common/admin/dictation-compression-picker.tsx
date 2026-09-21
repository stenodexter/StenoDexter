"use client";

import { Upload, X } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  COMPRESSION_OPTIONS,
  estimateSize,
  formatBytes,
  type CompressionLevel,
} from "~/lib/audio-compress";
import { cn } from "~/lib/utils";

/**
 * Shown after a dictation audio file is picked: lets the admin choose how much
 * to compress it (with estimated sizes) before it's uploaded.
 */
export function DictationCompressionPicker({
  file,
  durationSeconds,
  level,
  onLevelChange,
  onUpload,
  onCancel,
  busy,
  status,
}: {
  file: File;
  durationSeconds: number;
  level: CompressionLevel;
  onLevelChange: (level: CompressionLevel) => void;
  onUpload: () => void;
  onCancel: () => void;
  busy: boolean;
  /** e.g. "Compressing… 40%" / "Uploading…" while busy. */
  status?: string;
}) {
  return (
    <div className="bg-background mt-2 space-y-3 rounded-lg border p-3">
      <p className="text-muted-foreground truncate text-xs">
        <span className="text-foreground font-medium">{file.name}</span>
        {" · choose compression"}
      </p>

      <div className="grid grid-cols-3 gap-2">
        {COMPRESSION_OPTIONS.map((opt) => {
          const size = estimateSize(opt.level, file, durationSeconds);
          const selected = opt.level === level;
          return (
            <button
              key={opt.level}
              type="button"
              disabled={busy}
              onClick={() => onLevelChange(opt.level)}
              className={cn(
                "rounded-md border px-3 py-2 text-left transition-colors disabled:opacity-60",
                selected
                  ? "border-primary bg-primary/5 ring-primary/30 ring-1"
                  : "hover:bg-muted/40",
              )}
            >
              <p className="text-sm font-medium">{opt.label}</p>
              <p className="text-muted-foreground text-[11px]">{opt.detail}</p>
              <p className="mt-1 text-xs font-semibold tabular-nums">
                {opt.level === "original" ? "" : "~"}
                {formatBytes(size)}
              </p>
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-end gap-2">
        {busy && status && (
          <span className="text-muted-foreground mr-auto text-xs tabular-nums">
            {status}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          disabled={busy}
          className="gap-1.5"
        >
          <X className="h-3.5 w-3.5" />
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={onUpload}
          disabled={busy}
          className="gap-1.5"
        >
          <Upload className="h-3.5 w-3.5" />
          {busy ? "Working…" : "Upload"}
        </Button>
      </div>
    </div>
  );
}
