// Dictation audio is downloaded in full before each attempt starts, so keep
// files in formats every browser decodes and at a size that loads quickly.

const ALLOWED_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
];

export const DICTATION_AUDIO_ACCEPT = ".mp3,.m4a,audio/mpeg,audio/mp4";

const WARN_SIZE_MB = 20;

export function checkDictationAudio(file: File): {
  error?: string;
  warning?: string;
} {
  if (!ALLOWED_TYPES.includes(file.type)) {
    return { error: "Please upload an MP3 or M4A audio file" };
  }
  const sizeMb = file.size / (1024 * 1024);
  if (sizeMb > WARN_SIZE_MB) {
    return {
      warning: `Audio is ${sizeMb.toFixed(1)} MB — students on slow connections will wait longer for it to load. Consider re-exporting as 64–128 kbps MP3.`,
    };
  }
  return {};
}
