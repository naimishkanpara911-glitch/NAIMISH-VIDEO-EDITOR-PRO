import express from "express";
import type { Request, Response } from "express";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("./", import.meta.url));
const DEFAULT_SELF_INTRO_FOLDER_ID = "1lFDZd2gfC11JFedB3fEy3r7P1oa69iGP";
const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{10,80}$/;
const VIDEO_EXT_PATTERN = /\.(mp4|mov|m4v|webm|mkv|avi|ogv|3gp)$/i;
const RANGE_HEADER_PATTERN = /^bytes=\d*-\d*$/;
const CACHE_TTL_MS = 30_000;
const REQUEST_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

interface InternalVideoRecord {
  id: string;
  title: string;
  rawFilename: string;
  mimeType: string;
  modifiedLabel: string;
  driveThumbUrl: string | null;
}

interface PublicVideoRecord {
  id: string;
  title: string;
  rawFilename: string;
  mimeType: string;
  modifiedLabel: string;
  thumbnailUrl: string;
  streamUrl: string;
  fallbackEmbedUrl: string;
}

interface FolderSyncResult {
  status: "ready" | "empty" | "restricted" | "error";
  videos: PublicVideoRecord[];
  lastSyncedAt: string;
  errorMessage?: string;
}

interface FolderCache {
  fetchedAt: number;
  folderId: string;
  result: FolderSyncResult;
  byId: Map<string, InternalVideoRecord>;
}

let folderCache: FolderCache | null = null;
let inflightSync: Promise<FolderCache> | null = null;

function extractFolderId(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (DRIVE_ID_PATTERN.test(trimmed)) return trimmed;
  const folderMatch = trimmed.match(/\/folders\/([A-Za-z0-9_-]{10,80})/);
  if (folderMatch) return folderMatch[1];
  const idParamMatch = trimmed.match(/[?&]id=([A-Za-z0-9_-]{10,80})/);
  if (idParamMatch) return idParamMatch[1];
  return null;
}

async function resolveConfiguredFolderId(): Promise<string> {
  const fromEnv = extractFolderId(process.env.SELF_INTRO_DRIVE_FOLDER_ID);
  if (fromEnv) return fromEnv;

  try {
    const raw = await readFile(resolve(rootDir, "portfolio/media.json"), "utf8");
    const parsed = JSON.parse(raw) as { selfIntroFolder?: string };
    const fromConfig = extractFolderId(parsed.selfIntroFolder);
    if (fromConfig) return fromConfig;
  } catch {
    // Fall back to default configured folder ID
  }

  return DEFAULT_SELF_INTRO_FOLDER_ID;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function formatVideoTitle(filename: string): string {
  const withoutExt = filename.replace(VIDEO_EXT_PATTERN, "").trim();
  const normalized = withoutExt.replace(/[_]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return normalized || "Self Introduction";
}

function sanitizeGoogleThumbUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const decoded = decodeHtmlEntities(rawUrl);
  try {
    const parsed = new URL(decoded);
    if (parsed.protocol !== "https:") return null;
    const allowedHost =
      parsed.hostname === "lh3.googleusercontent.com" ||
      parsed.hostname === "drive.google.com" ||
      parsed.hostname.endsWith(".googleusercontent.com");
    if (!allowedHost) return null;
    // Request a crisp high-resolution thumbnail when Google provides a small =s190 variant
    const upgraded = parsed.toString().replace(/=s\d+(-[a-z0-9-]+)?$/i, "=w1280");
    return upgraded;
  } catch {
    return null;
  }
}

function parseEmbeddedFolderHtml(html: string): {
  restricted: boolean;
  records: InternalVideoRecord[];
} {
  const parts = html.split(/<div class="flip-entry" id="entry-/);
  const records: InternalVideoRecord[] = [];
  const seen = new Set<string>();

  for (let i = 1; i < parts.length; i += 1) {
    const chunk = parts[i];
    const idEnd = chunk.indexOf('"');
    if (idEnd <= 0) continue;
    const id = chunk.slice(0, idEnd);
    const block = chunk.slice(idEnd + 1);
    if (!DRIVE_ID_PATTERN.test(id) || seen.has(id)) continue;

    // Ignore subfolders (folder links contain /drive/folders/ instead of /file/d/)
    if (block.includes("/drive/folders/")) continue;

    const titleMatch = block.match(/<div class="flip-entry-title">([\s\S]*?)<\/div>/);
    const rawFilename = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "").trim()) : "";
    if (!rawFilename) continue;

    const mimeMatch = block.match(/drive-thirdparty\.googleusercontent\.com\/\d+\/type\/([a-zA-Z0-9.+/-]+)/);
    const detectedMime = mimeMatch ? mimeMatch[1].toLowerCase() : "";
    const isVideo = detectedMime.startsWith("video/") || VIDEO_EXT_PATTERN.test(rawFilename);
    if (!isVideo) continue;

    const thumbMatch = block.match(/<div class="flip-entry-thumb">\s*<img[^>]+src="([^"]+)"/i);
    const modifiedMatch = block.match(/<div class="flip-entry-last-modified">\s*<div>([\s\S]*?)<\/div>/i);
    const modifiedLabel = modifiedMatch
      ? decodeHtmlEntities(modifiedMatch[1].replace(/<[^>]+>/g, "").trim())
      : "";

    seen.add(id);
    records.push({
      id,
      title: formatVideoTitle(rawFilename),
      rawFilename,
      mimeType: detectedMime.startsWith("video/") ? detectedMime : "video/mp4",
      modifiedLabel,
      driveThumbUrl: sanitizeGoogleThumbUrl(thumbMatch?.[1]),
    });
  }

  const looksLikeLogin =
    records.length === 0 &&
    (/<title>\s*Google Drive:\s*Sign-in\s*<\/title>/i.test(html) ||
      html.includes("show-login-page") ||
      html.includes("accounts.google.com/ServiceLogin") ||
      html.includes("request-storage-access"));

  return { restricted: looksLikeLogin, records };
}

function toPublicRecord(record: InternalVideoRecord): PublicVideoRecord {
  const encodedId = encodeURIComponent(record.id);
  return {
    id: record.id,
    title: record.title,
    rawFilename: record.rawFilename,
    mimeType: record.mimeType,
    modifiedLabel: record.modifiedLabel,
    thumbnailUrl: `/api/self-intro/thumb/${encodedId}`,
    streamUrl: `/api/self-intro/video/${encodedId}`,
    fallbackEmbedUrl: `https://drive.google.com/file/d/${encodedId}/preview`,
  };
}

async function fetchFolderNow(folderId: string): Promise<FolderCache> {
  const now = Date.now();
  const lastSyncedAt = new Date(now).toISOString();
  const listUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;

  try {
    const response = await fetch(listUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": REQUEST_USER_AGENT,
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(12_000),
    });

    const finalUrl = response.url || "";
    const html = await response.text();
    const redirectedToSignIn =
      finalUrl.includes("accounts.google.com") || response.status === 401 || response.status === 403;

    const { restricted, records } = parseEmbeddedFolderHtml(html);

    if (redirectedToSignIn || restricted) {
      return {
        fetchedAt: now,
        folderId,
        byId: new Map(),
        result: {
          status: "restricted",
          videos: [],
          lastSyncedAt,
        },
      };
    }

    if (!response.ok) {
      return {
        fetchedAt: now,
        folderId,
        byId: new Map(),
        result: {
          status: "error",
          videos: [],
          lastSyncedAt,
          errorMessage: "Could not reach the Google Drive folder right now.",
        },
      };
    }

    const byId = new Map<string, InternalVideoRecord>();
    for (const item of records) {
      byId.set(item.id, item);
    }

    return {
      fetchedAt: now,
      folderId,
      byId,
      result: {
        status: records.length > 0 ? "ready" : "empty",
        videos: records.map(toPublicRecord),
        lastSyncedAt,
      },
    };
  } catch {
    return {
      fetchedAt: now,
      folderId,
      byId: folderCache?.byId ?? new Map(),
      result: {
        status: "error",
        videos: folderCache?.result.videos ?? [],
        lastSyncedAt,
        errorMessage: "Unable to sync videos right now. Please try again.",
      },
    };
  }
}

async function syncDriveFolder(forceRefresh = false): Promise<FolderCache> {
  const folderId = await resolveConfiguredFolderId();
  const now = Date.now();

  if (
    !forceRefresh &&
    folderCache &&
    folderCache.folderId === folderId &&
    now - folderCache.fetchedAt < CACHE_TTL_MS
  ) {
    return folderCache;
  }

  if (!inflightSync || forceRefresh) {
    const syncPromise = fetchFolderNow(folderId).then(nextCache => {
      folderCache = nextCache;
      return nextCache;
    });
    inflightSync = syncPromise.finally(() => {
      if (inflightSync === syncPromise) inflightSync = null;
    });
  }

  return inflightSync;
}

async function getVerifiedVideo(fileId: string): Promise<InternalVideoRecord | null> {
  if (!DRIVE_ID_PATTERN.test(fileId)) return null;

  let cache = await syncDriveFolder(false);
  let record = cache.byId.get(fileId);
  if (record) return record;

  // Refresh once in case the video was just uploaded
  cache = await syncDriveFolder(true);
  record = cache.byId.get(fileId);
  return record ?? null;
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable("x-powered-by");

  app.get("/api/self-intro/videos", async (req: Request, res: Response) => {
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
    const cache = await syncDriveFolder(forceRefresh);
    res.setHeader("Cache-Control", "no-store");
    res.json(cache.result);
  });

  app.get("/api/self-intro/thumb/:id", async (req: Request, res: Response) => {
    const rawId = typeof req.params.id === "string" ? req.params.id : "";
    const record = await getVerifiedVideo(rawId);
    if (!record) {
      res.status(404).end();
      return;
    }

    const candidates: string[] = [
      `https://drive.google.com/thumbnail?id=${encodeURIComponent(record.id)}&sz=w1280`,
    ];
    if (record.driveThumbUrl) {
      candidates.push(record.driveThumbUrl);
    }

    for (const targetUrl of candidates) {
      try {
        const upstream = await fetch(targetUrl, {
          method: "GET",
          redirect: "follow",
          headers: { "User-Agent": REQUEST_USER_AGENT },
          signal: AbortSignal.timeout(10_000),
        });

        const contentType = upstream.headers.get("content-type") || "";
        if (!upstream.ok || !contentType.toLowerCase().startsWith("image/")) {
          continue;
        }

        const buffer = Buffer.from(await upstream.arrayBuffer());
        if (buffer.length < 100) continue;

        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "public, max-age=300");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.status(200).send(buffer);
        return;
      } catch {
        // Try next candidate
      }
    }

    res.status(404).end();
  });

  app.get("/api/self-intro/video/:id", async (req: Request, res: Response) => {
    const rawId = typeof req.params.id === "string" ? req.params.id : "";
    const record = await getVerifiedVideo(rawId);
    if (!record) {
      res.status(404).json({ error: "Video not found" });
      return;
    }

    const controller = new AbortController();
    req.on("close", () => controller.abort());

    const upstreamHeaders: Record<string, string> = {
      "User-Agent": REQUEST_USER_AGENT,
    };

    const incomingRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    if (incomingRange && RANGE_HEADER_PATTERN.test(incomingRange)) {
      upstreamHeaders.Range = incomingRange;
    }

    const streamUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(record.id)}&export=download&confirm=t`;

    try {
      const upstream = await fetch(streamUrl, {
        method: "GET",
        redirect: "follow",
        headers: upstreamHeaders,
        signal: controller.signal,
      });

      const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
      if (!upstream.ok || contentType.includes("text/html") || !upstream.body) {
        res.status(422).json({
          fallback: true,
          embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(record.id)}/preview`,
        });
        return;
      }

      const resolvedContentType =
        contentType.startsWith("video/") ? contentType : record.mimeType || "video/mp4";

      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader("Content-Type", resolvedContentType);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("X-Content-Type-Options", "nosniff");

      const contentLength = upstream.headers.get("content-length");
      if (contentLength) res.setHeader("Content-Length", contentLength);

      const contentRange = upstream.headers.get("content-range");
      if (contentRange) res.setHeader("Content-Range", contentRange);

      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on("error", () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(422).json({
          fallback: true,
          embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(record.id)}/preview`,
        });
      }
    }
  });

  const isProd = process.env.NODE_ENV === "production";
  if (isProd) {
    const distDir = resolve(rootDir, "dist");
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(resolve(distDir, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch(err => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
