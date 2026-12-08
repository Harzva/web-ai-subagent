import path from "node:path";

export const INCOMPLETE_DOWNLOAD_SUFFIXES = Object.freeze([
  ".crdownload",
  ".tmp",
  ".part",
  ".download",
]);

export const EXT_MIME_MAP = Object.freeze({
  ".png": { kind: "image", mime: "image/png" },
  ".jpg": { kind: "image", mime: "image/jpeg" },
  ".jpeg": { kind: "image", mime: "image/jpeg" },
  ".webp": { kind: "image", mime: "image/webp" },
  ".gif": { kind: "image", mime: "image/gif" },
  ".svg": { kind: "image", mime: "image/svg+xml" },
  ".bmp": { kind: "image", mime: "image/bmp" },
  ".pdf": { kind: "document", mime: "application/pdf" },
  ".docx": { kind: "document", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  ".doc": { kind: "document", mime: "application/msword" },
  ".pptx": { kind: "document", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  ".xlsx": { kind: "data", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  ".xls": { kind: "data", mime: "application/vnd.ms-excel" },
  ".csv": { kind: "data", mime: "text/csv" },
  ".tsv": { kind: "data", mime: "text/tab-separated-values" },
  ".json": { kind: "data", mime: "application/json" },
  ".jsonl": { kind: "data", mime: "application/x-ndjson" },
  ".yaml": { kind: "data", mime: "application/yaml" },
  ".yml": { kind: "data", mime: "application/yaml" },
  ".xml": { kind: "data", mime: "application/xml" },
  ".txt": { kind: "document", mime: "text/plain" },
  ".md": { kind: "document", mime: "text/markdown" },
  ".html": { kind: "code", mime: "text/html" },
  ".htm": { kind: "code", mime: "text/html" },
  ".css": { kind: "code", mime: "text/css" },
  ".js": { kind: "code", mime: "text/javascript" },
  ".mjs": { kind: "code", mime: "text/javascript" },
  ".ts": { kind: "code", mime: "text/typescript" },
  ".py": { kind: "code", mime: "text/x-python" },
  ".sh": { kind: "code", mime: "text/x-shellscript" },
  ".sql": { kind: "code", mime: "application/sql" },
  ".zip": { kind: "archive", mime: "application/zip" },
  ".tar": { kind: "archive", mime: "application/x-tar" },
  ".gz": { kind: "archive", mime: "application/gzip" },
  ".mp4": { kind: "media", mime: "video/mp4" },
  ".webm": { kind: "media", mime: "video/webm" },
  ".mp3": { kind: "media", mime: "audio/mpeg" },
  ".wav": { kind: "media", mime: "audio/wav" },
});

export function inferArtifactKindAndMime(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return EXT_MIME_MAP[ext] || { kind: "binary", mime: "application/octet-stream" };
}

export function isIncompleteDownloadName(filename) {
  const lower = String(filename || "").toLowerCase();
  if (!lower || lower.startsWith(".")) return true;
  return INCOMPLETE_DOWNLOAD_SUFFIXES.some((suf) => lower.endsWith(suf));
}
