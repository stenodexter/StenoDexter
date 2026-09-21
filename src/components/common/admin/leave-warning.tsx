"use client";

import { Loader2 } from "lucide-react";

export const UPLOAD_IN_PROGRESS_MESSAGE =
  "A file is still uploading. If you leave now, the upload stops and you'll have to start it again. Leave anyway?";

export const UNSAVED_CHANGES_MESSAGE =
  "You have unsaved changes to this test. If you leave now, they'll be lost. Leave anyway?";

/** Picks the leave warning for an admin test form, or null if it's safe to leave. */
export function testFormLeaveMessage(uploading: boolean, unsaved: boolean) {
  if (uploading) return UPLOAD_IN_PROGRESS_MESSAGE;
  if (unsaved) return UNSAVED_CHANGES_MESSAGE;
  return null;
}

/** Sticky bar shown while a file is compressing/uploading. */
export function UploadInProgressBanner() {
  return (
    <div className="sticky top-0 z-30 flex items-center gap-2 border-b border-amber-500/30 bg-amber-50 px-6 py-2.5 text-sm font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
      Uploading — please don&apos;t leave or refresh this page, or the upload
      will stop and you&apos;ll have to start it again.
    </div>
  );
}
