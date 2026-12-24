import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { Chessboard } from "./chessboard/Chessboard";

const FIELDS = actionFields<typeof Actions>();

type Workspace = ApiResponse<typeof api, "getWorkspace">;
type EventPage = ApiResponse<typeof api, "getEventPage">;
type EventGame = EventPage["games"][number];
type Game = NonNullable<Workspace["game"]>;
type Move = Game["moves"][number];
type Insight = NonNullable<Game["analysis"]>["highlights"][number];

const LICHESS_ANALYSIS_URL = "https://lichess.org/analysis";
const INITIAL_CHESS_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

type Language = "zh" | "en";
type LanguageContextValue = { language: Language; setLanguage: (language: Language) => void; t: (zh: string, en: string) => string };
const LanguageContext = createContext<LanguageContextValue | null>(null);
function useLanguage() {
  const value = useContext(LanguageContext);
  if (!value) throw new Error("Language context is unavailable.");
  return value;
}
function text(language: Language, zh: string, en: string) { return language === "zh" ? zh : en; }
// The tracked player's name comes from the server (PLAYER_NAME in the
// standalone deployment), so relabeling the app is configuration, not a
// code edit. The fallback only shows before the workspace first loads.
const PlayerNameContext = createContext("Alex");
function usePlayerName() { return useContext(PlayerNameContext); }
function playerNamePattern(name: string) { return new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }
function apiError(raw: string | undefined | null, language: Language, zhFallback: string, enFallback: string) {
  return language === "zh" ? (raw || zhFallback) : enFallback;
}

function cx(...parts: Array<string | false | null | undefined>) { return parts.filter(Boolean).join(" "); }
function formatCompetitionDate(value: string, language: Language) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return text(language, "比赛日期未填", "Date not entered");
  return language === "zh" ? `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日` : `${match[1]}-${match[2]}-${match[3]}`;
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Uint8Array) {
  let value = 0xffffffff;
  for (const byte of bytes) value = (crcTable[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function zipUint16(value: number) { return [value & 0xff, (value >>> 8) & 0xff]; }
function zipUint32(value: number) { return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]; }
function createZip(entries: Array<{ name: string; bytes: Uint8Array }>) {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const checksum = crc32(entry.bytes);
    const local = new Uint8Array([
      ...zipUint32(0x04034b50), ...zipUint16(20), ...zipUint16(0x0800), ...zipUint16(0),
      ...zipUint16(0), ...zipUint16(0), ...zipUint32(checksum), ...zipUint32(entry.bytes.length),
      ...zipUint32(entry.bytes.length), ...zipUint16(name.length), ...zipUint16(0), ...name,
    ]);
    localParts.push(local, entry.bytes);
    centralParts.push(new Uint8Array([
      ...zipUint32(0x02014b50), ...zipUint16(20), ...zipUint16(20), ...zipUint16(0x0800), ...zipUint16(0),
      ...zipUint16(0), ...zipUint16(0), ...zipUint32(checksum), ...zipUint32(entry.bytes.length),
      ...zipUint32(entry.bytes.length), ...zipUint16(name.length), ...zipUint16(0), ...zipUint16(0),
      ...zipUint16(0), ...zipUint16(0), ...zipUint32(0), ...zipUint32(offset), ...name,
    ]));
    offset += local.length + entry.bytes.length;
  }
  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array([
    ...zipUint32(0x06054b50), ...zipUint16(0), ...zipUint16(0), ...zipUint16(entries.length),
    ...zipUint16(entries.length), ...zipUint32(centralSize), ...zipUint32(offset), ...zipUint16(0),
  ]);
  return new Blob([...localParts, ...centralParts, end], { type: "application/zip" });
}
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type DrawableImage = ImageBitmap | HTMLImageElement;

function looksLikeHeic(file: File, bytes: Uint8Array) {
  let brand = "";
  for (let i = 4; i < Math.min(bytes.length, 12); i++) brand += String.fromCharCode(bytes[i]!);
  return /\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type) || /ftyp(?:heic|heix|hevc|hevx|mif1|msf1)/.test(brand);
}

async function normalizeCameraFile(file: File, language: Language): Promise<Blob> {
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (!looksLikeHeic(file, header)) return file;
  try {
    const { default: heic2any } = await import("heic2any");
    const converted = await heic2any({ blob: file, toType: "image/jpeg", quality: 0.9 });
    return Array.isArray(converted) ? converted[0]! : converted;
  } catch {
    throw new Error(text(language, "这张照片是 HEIC 格式，转换没有成功。请在 iPhone 相机设置中选择“兼容性最佳”，或先从相册导出为 JPEG。", "This HEIC photo could not be converted. Choose Most Compatible in iPhone Camera settings, or export it as JPEG first."));
  }
}

async function loadDrawableImage(blob: Blob, language: Language): Promise<{ source: DrawableImage; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // WebKit often rejects iPhone captures here; use the HTML image decoder.
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.decoding = "async";
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error(text(language, "照片解码失败。请重拍，或从相册选择 JPEG/PNG。", "The photo could not be decoded. Retake it or choose a JPEG/PNG from your library.")));
      element.src = url;
    });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number, language: Language) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(
    (value) => value ? resolve(value) : reject(new Error(text(language, "照片转换失败，请重新拍照。", "Photo conversion failed. Please retake the photo."))),
    "image/jpeg",
    quality,
  ));
}

// Client-side photo preparation knobs, in one place. Sizes adapt to the
// photo (content crop) and to the connection (byte budget), instead of one
// fixed size/quality for every upload. maxPages mirrors the server's
// OCR_CONFIG.maxPages (separate bundles; keep in sync).
const PHOTO_CONFIG = {
  maxPages: 6,
  maxFileBytes: 45_000_000,
  // Long-side cap after cropping. A full scoresheet page has ~40 rows;
  // 1600px keeps handwriting legible for OCR while bounding upload size
  // and vision-model cost. Cropping to the paper first means those pixels
  // land on ink, not on the desk around it.
  maxSide: 1600,
  // Byte budget per photo, chosen by connection speed when the browser
  // reports it: a slow uplink gets a smaller file (quality steps down,
  // resolution only as a last resort), a fast one keeps more detail.
  byteBudgetFast: 700_000,
  byteBudgetSlow: 420_000,
  qualitySteps: [0.78, 0.68, 0.58, 0.48] as readonly number[],
  // Content-crop: only crop when it removes at least this fraction of the
  // frame, and keep a generous margin so header fields/faint pencil survive.
  cropMinSaving: 0.15,
  cropMarginFraction: 0.06,
  // Short-call retry (session create / finalize / photo save). These calls
  // are seconds, not minutes, now that OCR runs in the background.
  callAttempts: 3,
  callRetryBaseMs: 700,
  exactConfidence: 0.72, // mirrors server OCR_CONFIG.exactConfidence
} as const;
function photoByteBudget() {
  const connection = (navigator as { connection?: { effectiveType?: string; downlink?: number } }).connection;
  const slow = connection?.effectiveType === "slow-2g" || connection?.effectiveType === "2g" || connection?.effectiveType === "3g"
    || (typeof connection?.downlink === "number" && connection.downlink > 0 && connection.downlink < 1.5);
  return slow ? PHOTO_CONFIG.byteBudgetSlow : PHOTO_CONFIG.byteBudgetFast;
}

// Find the ink bounding box on a downscaled grayscale pass and crop to it
// (with margin). Scoresheet photos usually include desk/table around the
// paper; cropping before upload makes the file smaller and gives the
// vision model more effective resolution on the handwriting itself.
// Conservative: faint content still counts (low threshold), the margin is
// generous, and we only crop when the saving is meaningful.
function contentCrop(source: DrawableImage, width: number, height: number) {
  const probeSide = 400;
  const scale = Math.min(1, probeSide / Math.max(width, height));
  const probe = document.createElement("canvas");
  probe.width = Math.max(1, Math.round(width * scale));
  probe.height = Math.max(1, Math.round(height * scale));
  const context = probe.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!context) return null;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, probe.width, probe.height);
  context.drawImage(source, 0, 0, probe.width, probe.height);
  let pixels: Uint8ClampedArray;
  try { pixels = context.getImageData(0, 0, probe.width, probe.height).data; } catch { return null; }
  let minX = probe.width, minY = probe.height, maxX = -1, maxY = -1;
  for (let y = 0; y < probe.height; y++) {
    for (let x = 0; x < probe.width; x++) {
      const i = (y * probe.width + x) * 4;
      const luminance = 0.2126 * (pixels[i] ?? 255) + 0.7152 * (pixels[i + 1] ?? 255) + 0.0722 * (pixels[i + 2] ?? 255);
      if (luminance < 185) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const marginX = probe.width * PHOTO_CONFIG.cropMarginFraction;
  const marginY = probe.height * PHOTO_CONFIG.cropMarginFraction;
  const x0 = Math.max(0, (minX - marginX) / scale);
  const y0 = Math.max(0, (minY - marginY) / scale);
  const x1 = Math.min(width, (maxX + 1 + marginX) / scale);
  const y1 = Math.min(height, (maxY + 1 + marginY) / scale);
  const cropWidth = x1 - x0, cropHeight = y1 - y0;
  if (cropWidth * cropHeight > width * height * (1 - PHOTO_CONFIG.cropMinSaving)) return null;
  if (cropWidth < width * 0.3 || cropHeight < height * 0.3) return null;
  return { x: x0, y: y0, width: cropWidth, height: cropHeight };
}

async function prepareImage(file: File, language: Language) {
  if (!file.type.startsWith("image/") && !/\.(heic|heif|jpe?g|png)$/i.test(file.name)) throw new Error(text(language, "请选择照片文件。", "Choose an image file."));
  if (file.size > PHOTO_CONFIG.maxFileBytes) throw new Error(text(language, "照片超过 45MB，请降低相机分辨率后重拍。", "The photo is over 45 MB. Lower the camera resolution and retake it."));
  const normalized = await normalizeCameraFile(file, language);
  const decoded = await loadDrawableImage(normalized, language);
  try {
    if (!decoded.width || !decoded.height) throw new Error(text(language, "照片尺寸无效，请重新拍照。", "The photo dimensions are invalid. Please retake it."));
    const crop = contentCrop(decoded.source, decoded.width, decoded.height)
      ?? { x: 0, y: 0, width: decoded.width, height: decoded.height };
    let scale = Math.min(1, PHOTO_CONFIG.maxSide / Math.max(crop.width, crop.height));
    const canvas = document.createElement("canvas");
    const draw = () => {
      canvas.width = Math.max(1, Math.round(crop.width * scale));
      canvas.height = Math.max(1, Math.round(crop.height * scale));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error(text(language, "这台设备暂时无法处理照片。", "This device cannot process the photo right now."));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(decoded.source, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
    };
    draw();
    const budget = photoByteBudget();
    let blob: Blob | null = null;
    for (const quality of PHOTO_CONFIG.qualitySteps) {
      blob = await canvasToJpeg(canvas, quality, language);
      if (blob.size <= budget) break;
    }
    if (blob && blob.size > budget) {
      // Last resort: shrink dimensions proportionally to the overage.
      scale *= Math.sqrt(budget / blob.size);
      draw();
      blob = await canvasToJpeg(canvas, PHOTO_CONFIG.qualitySteps[1] ?? 0.68, language);
    }
    if (!blob?.size) throw new Error(text(language, "照片转换后为空，请重新拍照。", "The converted photo is empty. Please retake it."));
    const encoded = await fileToBase64(blob);
    return { data_base64: encoded.dataBase64, mime_type: "image/jpeg" as const, width: canvas.width, height: canvas.height, filename: (file.name || "camera-photo").replace(/\.[^.]+$/, "") + ".jpg" };
  } finally {
    decoded.close();
  }
}
type PreparedImage = Awaited<ReturnType<typeof prepareImage>>;

type SelectedPhoto = { file: File; preview: string; key: string; source: "camera" | "library" };

function EmptyWorkspace({ onScanned, upload, openedUploads }: { onScanned: (id: number) => void; upload: Workspace["upload"]; openedUploads: Set<string> }) {
  const { language, t } = useLanguage();
  const queryClient = useQueryClient();
  const cameraInput = useRef<HTMLInputElement>(null);
  const libraryInput = useRef<HTMLInputElement>(null);
  const photosRef = useRef<SelectedPhoto[]>([]);
  const [photos, setPhotos] = useState<SelectedPhoto[]>([]);
  const [date, setDate] = useState(""); const [result, setResult] = useState<"1-0" | "0-1" | "1/2-1/2" | "*">("*");
  const [localError, setLocalError] = useState("");
  const [doneCount, setDoneCount] = useState(0);
  const [sessionId, setSessionId] = useState<string | null>(null);
  // Set when the user taps "resume" on an interrupted upload: the next photo
  // selection rejoins that session (pages already recognized are skipped)
  // instead of starting a new one and re-running every page's OCR.
  const resumeRef = useRef<{ sessionId: string; expected: number } | null>(null);
  const [resumeExpected, setResumeExpected] = useState<number | null>(null);
  useEffect(() => { photosRef.current = photos; }, [photos]);
  useEffect(() => () => photosRef.current.forEach((photo) => URL.revokeObjectURL(photo.preview)), []);
  useEffect(() => {
    // Background recognition finished: open the review page once. The
    // opened set lives in the parent so tapping Import afterwards for the
    // next scoresheet does not bounce straight back into this game.
    if (upload?.status === "complete" && upload.game_id && !openedUploads.has(upload.id)) {
      openedUploads.add(upload.id);
      onScanned(upload.game_id);
    }
  }, [upload?.id, upload?.status, upload?.game_id, onScanned, openedUploads]);

  const callWithRetry = async <T,>(call: () => Promise<T>, attempts = PHOTO_CONFIG.callAttempts): Promise<T> => {
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try { return await call(); }
      catch (error) { last = error; if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, PHOTO_CONFIG.callRetryBaseMs * (attempt + 1))); }
    }
    throw last;
  };
  // Photos are decoded/cropped/compressed as soon as they are selected, so
  // submitting only uploads ready bytes. Keyed by photo key; a failed
  // preparation is retried at submit time so its error surfaces there.
  const preparedRef = useRef(new Map<string, Promise<PreparedImage>>());
  const preparePhoto = (photo: SelectedPhoto) => {
    let pending = preparedRef.current.get(photo.key);
    if (!pending) {
      pending = prepareImage(photo.file, language);
      pending.catch(() => preparedRef.current.delete(photo.key));
      preparedRef.current.set(photo.key, pending);
    }
    return pending;
  };

  const scan = useMutation({
    mutationFn: async () => {
      if (!photos.length) throw new Error(t("先拍照或从相册选择至少一张记分纸。", "Take a photo or choose at least one scoresheet image."));
      if (resumeExpected !== null && photos.length !== resumeExpected) {
        throw new Error(t(`这次上传原来有 ${resumeExpected} 张照片，请按相同顺序选择同样数量的原照片，已识别的不会重跑。`, `This upload originally had ${resumeExpected} photos. Choose the same photos in the same order; pages already read will not run again.`));
      }
      setLocalError("");
      const id = sessionId ?? crypto.randomUUID();
      setSessionId(id);
      const sessionArgs = { session_id: id, white_name: "", black_name: "", event_date: date, result, expected_images: photos.length };
      const session = await callWithRetry(() => api.createUploadSession(sessionArgs));
      if (!session.ok) throw new Error(apiError(session.error, language, "没有建立上传任务。", "The upload session could not be created."));
      const recognized = new Set(session.uploaded_indices);
      setDoneCount(0);

      // Upload only: each request just saves the photo (seconds). OCR runs
      // in the background on the server, so this page never holds a
      // minute-long connection that a mobile gateway can kill mid-flight.
      const uploadOne = async (photo: SelectedPhoto, index: number) => {
        const image = await preparePhoto(photo);
        const saved = await callWithRetry(() => api.uploadScoresheetImage({ session_id: id, image_index: index, image }));
        if (!saved.ok) throw new Error(apiError(saved.error, language, `第 ${index + 1} 张照片没有上传成功。`, `Photo ${index + 1} could not be uploaded.`));
      };
      const results = await Promise.allSettled(photos.map(async (photo, i) => {
        if (!recognized.has(i)) await uploadOne(photo, i);
        setDoneCount((count) => count + 1);
      }));
      const failure = results.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
      if (failure) throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
      const finalized = await callWithRetry(() => api.finalizeUploadSession({ session_id: id }));
      if (!finalized.ok) throw new Error(apiError(finalized.error, language, "后台识别没有启动。", "Background recognition could not be started."));
      return finalized;
    },
    onSuccess: async () => { setResumeExpected(null); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      const interrupted = /load failed|failed to fetch|network|connection|timeout/i.test(message);
      setLocalError(interrupted
        ? t("连接中断。已上传的照片不会丢失，点“从断点重试”只继续未上传的照片。", "Connection interrupted. Uploaded photos are safe; resume to continue only the remaining photos.")
        : message || t("上传没有完成。点击重试会从未上传的照片继续。", "Upload did not finish. Retry to continue with the remaining photos."));
    },
  });
  const retryBackground = useMutation({
    mutationFn: () => api.retryUploadSession({ session_id: upload!.id }),
    onSuccess: async (result) => {
      // Photos never all arrived: fall back to reselecting the originals.
      if (result.status === "uploading") resumeUpload();
      await queryClient.invalidateQueries({ queryKey: ["workspace"] });
    },
    onError: () => undefined,
  });
  const addFiles = (list: FileList | null, input: HTMLInputElement | null, source: "camera" | "library") => {
    if (!list?.length) return;
    const incoming = Array.from(list).filter((file) => file.type.startsWith("image/") || /\.(heic|heif|jpe?g|png)$/i.test(file.name)).map((file, index) => ({
      file, preview: URL.createObjectURL(file), key: `${file.name}-${file.size}-${file.lastModified}-${Date.now()}-${index}`, source,
    }));
    const resume = resumeRef.current;
    resumeRef.current = null;
    if (resume) {
      // Rejoin the interrupted session so finished pages are skipped.
      setSessionId(resume.sessionId);
      setResumeExpected(resume.expected);
    } else {
      setSessionId(null);
      setResumeExpected(null);
    }
    setPhotos((current) => {
      const combined = [...current, ...incoming]; const kept = combined.slice(0, PHOTO_CONFIG.maxPages);
      combined.slice(PHOTO_CONFIG.maxPages).forEach((photo) => URL.revokeObjectURL(photo.preview)); return kept;
    });
    // Start decoding/cropping/compressing now, off the submit path.
    incoming.slice(0, PHOTO_CONFIG.maxPages).forEach((photo) => { void preparePhoto(photo).catch(() => undefined); });
    if (!incoming.length) setLocalError(t("请选择照片文件。", "Choose an image file."));
    else if (photos.length + incoming.length > PHOTO_CONFIG.maxPages) setLocalError(t(`最多保留前 ${PHOTO_CONFIG.maxPages} 张照片。`, `Only the first ${PHOTO_CONFIG.maxPages} photos are kept.`));
    else setLocalError("");
    if (input) input.value = "";
  };
  const removePhoto = (key: string) => { setSessionId(null); setResumeExpected(null); setPhotos((current) => current.filter((photo) => { if (photo.key !== key) return true; URL.revokeObjectURL(photo.preview); return false; })); };
  const resumeUpload = () => {
    if (!upload) return;
    resumeRef.current = { sessionId: upload.id, expected: upload.expected_images };
    setSessionId(upload.id);
    setResumeExpected(upload.expected_images);
    libraryInput.current?.click();
  };

  return <main className="capture-page">
    <section className="capture-intro">
      <h1>{t("拍下记分纸", "Photograph scoresheets")}</h1><p>{t(`最多 ${PHOTO_CONFIG.maxPages} 张。上传后在后台识别，可以离开页面，完成后棋局会自动出现。`, `Up to ${PHOTO_CONFIG.maxPages} photos. Recognition runs in the background after upload — you can leave; the game appears when it is ready.`)}</p>
    </section>
    {upload && (upload.status === "uploading" || upload.status === "processing" || upload.status === "failed") && <section className={cx("upload-status", upload.status)} role="status">
      <div><span className={upload.status === "failed" ? "status-alert" : "spinner"} /> <div><b>{upload.status === "processing" ? t(`后台识别中 · 已完成 ${upload.uploaded_count}/${upload.expected_images} 张`, `Recognizing in the background · ${upload.uploaded_count}/${upload.expected_images} done`) : upload.status === "uploading" ? t(`已识别 ${upload.uploaded_count}/${upload.expected_images} 张`, `Read ${upload.uploaded_count}/${upload.expected_images} photos`) : t("这次上传没有完成", "This upload did not finish")}</b><p>{upload.status === "processing" ? t("照片已保存在服务器上，识别在后台进行，通常 1–3 分钟。可以离开这个页面，回来后棋局会自动出现在校对页；留在这里也会自动打开。", "Photos are saved on the server and recognition is running in the background, usually 1–3 minutes. You can leave and come back — the game will be waiting in review — or stay and it opens automatically.") : upload.status === "failed" ? (language === "zh" ? (upload.error || "照片没有传完。重新选择原照片可从断点继续，已识别的不会重跑。") : "Some photos did not arrive. Choose the original photos again to resume; pages already read will not run again.") : t("当前照片仍在本页时可从断点继续；若已刷新，请重新选择原照片。", "Resume while the photos remain on this page; after a refresh, choose the originals again.")}</p></div></div>
      {upload.status === "failed" && <button type="button" onClick={() => { setSessionId(upload.id); retryBackground.mutate(); }} disabled={retryBackground.isPending}>{retryBackground.isPending ? t("正在重试…", "Retrying…") : t("直接重试（照片已保存，不用重选）", "Retry now (photos are saved)")}</button>}
    </section>}
    <form className="capture-form" onSubmit={(e) => { e.preventDefault(); scan.mutate(); }}>
      <section className="photo-picker compact" aria-label={t("添加记分纸照片", "Add scoresheet photos")}><div className="picker-summary"><div><b>{photos.length ? t(`已选 ${photos.length} 张`, `${photos.length} selected`) : t("添加照片", "Add photos")}</b><small>{t("拍照或从相册选择", "Use the camera or photo library")}</small></div></div><div className="picker-actions"><button type="button" className="picker-button camera" onClick={() => cameraInput.current?.click()}><span aria-hidden="true">◉</span>{t("拍照", "Camera")}</button><button type="button" className="picker-button library" onClick={() => libraryInput.current?.click()}><span aria-hidden="true">▧</span>{t("相册", "Library")}</button></div></section>
      <input ref={cameraInput} className="sr-only" type="file" accept="image/*" capture="environment" aria-label={t("使用后置摄像头拍摄记分纸", "Photograph a scoresheet with the rear camera")} onChange={(e) => addFiles(e.target.files, e.currentTarget, "camera")} />
      <input ref={libraryInput} className="sr-only" type="file" accept="image/*,.heic,.heif" multiple aria-label={t("从相册选择记分纸照片", "Choose scoresheet photos from the library")} onChange={(e) => addFiles(e.target.files, e.currentTarget, "library")} />
      {photos.length > 0 && <section className="selected-photos" aria-label={t("已选照片", "Selected photos")}><div className="selected-head"><b>{t("转录顺序", "Transcription order")}</b><span>{t("先第 1 张，再第 2 张", "Photo 1 first, then photo 2")}</span></div><div className="preview-grid">{photos.map((photo, i) => <figure key={photo.key}><img src={photo.preview} alt={t(`待上传记分纸第 ${i + 1} 张`, `Scoresheet ${i + 1} awaiting upload`)} /><figcaption>{i + 1}</figcaption><button type="button" onClick={() => removePhoto(photo.key)} aria-label={t(`移除第 ${i + 1} 张照片`, `Remove photo ${i + 1}`)}>×</button></figure>)}</div></section>}
      <details className="import-options">
        <summary>{t("补充日期或结果（可选）", "Add date or result (optional)")}</summary>
        <div className="meta-grid compact"><label>{t("比赛日期", "Game date")} <small>{t("留空会识别记分纸 DATE 栏", "Leave blank to read the DATE field")}</small><input {...FIELDS.createUploadSession.event_date} type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label><label>{t("结果", "Result")}<select value={result} onChange={(e) => setResult(e.target.value as typeof result)}><option value="*">{t("未完赛 / 未知", "Unfinished / unknown")}</option><option value="1-0">1-0</option><option value="0-1">0-1</option><option value="1/2-1/2">{t("和棋", "Draw")}</option></select></label></div>
      </details>
      {localError && <div className="retry-box" role="alert"><p>{localError}</p><button type="submit" disabled={scan.isPending}>{t("从断点重试", "Resume upload")}</button></div>}
      <button className="primary wide" type="submit" disabled={scan.isPending || photos.length === 0}>{scan.isPending ? <><span className="spinner" />{t(`正在上传，已保存 ${doneCount}/${photos.length} 张…`, `Uploading, ${doneCount}/${photos.length} saved…`)}</> : photos.length ? t(`上传 ${photos.length} 张照片，后台识别`, `Upload ${photos.length} photo${photos.length === 1 ? "" : "s"} for background recognition`) : t("请先添加照片", "Add photos first")}</button>
      {scan.isPending && <p className="process-note">{t("上传只需要几秒；识别在服务器后台并行进行，完成后棋局会自动出现，不需要一直开着页面。", "Upload takes seconds; recognition then runs in parallel on the server and the game appears when ready — no need to keep this page open.")}</p>}
    </form>
  </main>;
}
function PhotoFocus({ image, y, label }: { image?: Game["images"][number]; y: number; label: string }) {
  const { t } = useLanguage();
  const ref = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const position = () => {
    const box = ref.current; const img = box?.querySelector("img");
    if (!box || !img) return;
    box.scrollTop = Math.max(0, img.clientHeight * y - box.clientHeight / 2);
    box.scrollLeft = Math.max(0, (img.clientWidth - box.clientWidth) / 2);
  };
  useEffect(() => { setZoom(1); requestAnimationFrame(position); }, [image?.id, y]);
  useEffect(() => { requestAnimationFrame(position); }, [zoom]);
  if (!image) return <p className="photo-missing">{t("没有找到这一步对应的照片。", "No source photo was found for this move.")}</p>;
  const updateZoom = (next: number) => setZoom(Math.min(2.5, Math.max(1, Number(next.toFixed(2)))));
  return <div className="photo-focus-wrap">
    <span className="focus-dot" aria-hidden="true" />
    <div className="photo-focus" ref={ref}><img src={image.url} alt={t(`${label} 对应的完整记分纸照片`, `Full scoresheet photo for ${label}`)} style={{ width: `${zoom * 100}%` }} onLoad={position} /></div>
    <div className="photo-focus-tools"><span>{t("定位当前行", "Current row")}</span><div aria-label={t("原图缩放", "Source image zoom")}><button type="button" onClick={() => updateZoom(zoom - 0.25)} disabled={zoom <= 1} aria-label={t("缩小原图", "Zoom out")}>−</button><output aria-live="polite">{Math.round(zoom * 100)}%</output><button type="button" onClick={() => updateZoom(zoom + 0.25)} disabled={zoom >= 2.5} aria-label={t("放大原图", "Zoom in")}>＋</button></div></div>
  </div>;
}

function GameMetaReview({ game }: { game: Game }) {
  const { language, t } = useLanguage();
  const queryClient = useQueryClient();
  const [white, setWhite] = useState(game.white_name); const [black, setBlack] = useState(game.black_name); const [eventDate, setEventDate] = useState(game.event_date); const [gameResult, setGameResult] = useState(game.result);
  const [whiteRating, setWhiteRating] = useState(game.white_rating === null ? "" : String(game.white_rating)); const [blackRating, setBlackRating] = useState(game.black_rating === null ? "" : String(game.black_rating));
  const [eventName, setEventName] = useState(game.event_name); const [roundLabel, setRoundLabel] = useState(game.round_label); const [boardLabel, setBoardLabel] = useState(game.board_label);
  const [saveError, setSaveError] = useState("");
  useEffect(() => { setWhite(game.white_name); setBlack(game.black_name); setEventDate(game.event_date); setGameResult(game.result); setWhiteRating(game.white_rating === null ? "" : String(game.white_rating)); setBlackRating(game.black_rating === null ? "" : String(game.black_rating)); setEventName(game.event_name); setRoundLabel(game.round_label); setBoardLabel(game.board_label); }, [game.id, game.white_name, game.black_name, game.event_date, game.result, game.white_rating, game.black_rating, game.event_name, game.round_label, game.board_label]);
  const parseRating = (value: string) => { const trimmed = value.trim(); if (!trimmed) return null; const parsed = Number(trimmed); return Number.isInteger(parsed) && parsed >= 0 && parsed <= 4000 ? parsed : undefined; };
  const changed = !game.names_confirmed || white !== game.white_name || black !== game.black_name || eventDate !== game.event_date || gameResult !== game.result || parseRating(whiteRating) !== game.white_rating || parseRating(blackRating) !== game.black_rating || eventName.trim() !== game.event_name || roundLabel.trim() !== game.round_label || boardLabel.trim() !== game.board_label;
  const save = useMutation({ mutationFn: async () => { const white_rating = parseRating(whiteRating); const black_rating = parseRating(blackRating); if (white_rating === undefined || black_rating === undefined) throw new Error(t("等级分请填 0–4000 的整数，或留空。", "Ratings must be whole numbers from 0 to 4000, or blank.")); const result = await api.updateGameMeta({ game_id: game.id, white_name: white.trim(), black_name: black.trim(), event_date: eventDate, result: gameResult, white_rating, black_rating, event_name: eventName.trim(), round_label: roundLabel.trim(), board_label: boardLabel.trim(), confirm_names: true }); if (!result.ok) throw new Error(apiError(result.error, language, "对局信息没有保存。", "Game details were not saved.")); return result; }, onSuccess: () => { setSaveError(""); return queryClient.invalidateQueries({ queryKey: ["workspace"] }); }, onError: (error) => setSaveError(error instanceof Error ? error.message : t("对局信息没有保存。", "Game details were not saved.")) });
  const hint = (value: string, confidence: number | null) => {
    if (game.names_confirmed && value) return t("已确认", "Confirmed");
    if (!value) return t("识别不清，请填写", "Unreadable — please enter");
    if (confidence !== null && confidence >= PHOTO_CONFIG.exactConfidence) return t(`AI 识别，请确认 · ${Math.round(confidence * 100)}%`, `AI read · confirm · ${Math.round(confidence * 100)}%`);
    return t("已有识别结果，请确认", "Read result available — confirm");
  };
  return <section className="player-review" aria-label={t("编辑对局信息", "Edit game details")}>
    <div className="player-review-head"><div><p className="step-label">{t("记分纸抬头", "Scoresheet header")}</p><h2>{t("对局信息", "Game details")}</h2></div>{game.names_confirmed && !changed && <span className="confirmed-mark">{t("已保存", "Saved")}</span>}</div>
    <div className="player-fields">
      <label><span>{t("白方", "White")} <small>{hint(white, game.white_name_confidence)}</small></span><input {...FIELDS.updateGameMeta.white_name} value={white} onChange={(event) => setWhite(event.target.value)} placeholder={t("请输入白方姓名", "Enter White player")} autoComplete="off" enterKeyHint="next" /></label>
      <label><span>{t("黑方", "Black")} <small>{hint(black, game.black_name_confidence)}</small></span><input {...FIELDS.updateGameMeta.black_name} value={black} onChange={(event) => setBlack(event.target.value)} placeholder={t("请输入黑方姓名", "Enter Black player")} autoComplete="off" enterKeyHint="next" /></label>
      <label className="date-field"><span>{t("比赛日期", "Game date")} <small>{eventDate ? t("棋是哪天下的 · 可修改", "Date played · editable") : t("DATE 栏未识别到 · 请补充", "DATE was not read · please enter")}</small></span><input type="date" value={eventDate} onChange={(event) => setEventDate(event.target.value)} aria-label={t("比赛日期", "Game date")} /></label>
      <label><span>{t("白方等级分", "White rating")}</span><input {...FIELDS.updateGameMeta.white_rating} value={whiteRating} onChange={(event) => setWhiteRating(event.target.value)} placeholder={t("例如 1200", "e.g. 1200")} inputMode="numeric" autoComplete="off" /></label>
      <label><span>{t("黑方等级分", "Black rating")}</span><input {...FIELDS.updateGameMeta.black_rating} value={blackRating} onChange={(event) => setBlackRating(event.target.value)} placeholder={t("例如 1400", "e.g. 1400")} inputMode="numeric" autoComplete="off" /></label>
      <label className="date-field"><span>{t("赛事名称", "Event")}</span><input {...FIELDS.updateGameMeta.event_name} value={eventName} onChange={(event) => setEventName(event.target.value)} placeholder={t("例如：Spring Scholastic Championship", "e.g. Spring Scholastic Championship")} autoComplete="off" /></label>
      <label><span>{t("轮次", "Round")}</span><input {...FIELDS.updateGameMeta.round_label} value={roundLabel} onChange={(event) => setRoundLabel(event.target.value)} placeholder={t("例如 1", "e.g. 1")} autoComplete="off" /></label>
      <label><span>{t("桌号", "Board")}</span><input {...FIELDS.updateGameMeta.board_label} value={boardLabel} onChange={(event) => setBoardLabel(event.target.value)} placeholder={t("例如 12", "e.g. 12")} autoComplete="off" /></label>
      <label className="result-field"><span>{t("比赛结果", "Result")} <small>{t("忘记选结果时可在这里补充", "Add or correct it here")}</small></span><select value={gameResult} onChange={(event) => setGameResult(event.target.value as Game["result"])} aria-label={t("比赛结果", "Game result")}><option value="*">{t("未知 / 未完赛", "Unknown / unfinished")}</option><option value="1-0">1-0</option><option value="0-1">0-1</option><option value="1/2-1/2">{t("和棋 · 1/2-1/2", "Draw · 1/2-1/2")}</option></select></label>
    </div>
    {changed && <button className="name-confirm" type="button" disabled={save.isPending || !white.trim() || !black.trim()} onClick={() => save.mutate()}>{save.isPending ? t("正在保存…", "Saving…") : t("保存对局信息", "Save game details")}</button>}
    {saveError && <p className="inline-error">{saveError}</p>}
  </section>;
}

function OriginalPhotos({ images }: { images: Game["images"] }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState<number | null>(null);
  const image = open === null ? null : images[open];
  if (!images.length) return null;
  return <section className="original-photos" aria-label={t("原始记分纸照片", "Original scoresheet photos")}><div className="original-photos-head"><div><p className="step-label">{t("原始资料", "Source material")}</p><h2>{t("记分纸原图", "Original scoresheets")}</h2></div><span>{t(`${images.length} 张`, `${images.length} photo${images.length === 1 ? "" : "s"}`)}</span></div><p>{t("原始照片会跟这盘棋一起保存。点开可查看完整记分纸。", "Original photos stay with this game. Open one to view the full scoresheet.")}</p><div className="photo-thumbs">{images.map((item, index) => <button type="button" key={item.id} onClick={() => setOpen(index)} aria-label={t(`查看第 ${index + 1} 张原始记分纸`, `View original scoresheet ${index + 1}`)}><img src={item.url} alt={t(`第 ${index + 1} 张原始记分纸缩略图`, `Thumbnail of original scoresheet ${index + 1}`)} /><span>{t(`第 ${index + 1} 张`, `Photo ${index + 1}`)}</span></button>)}</div>{image && <div className="photo-viewer" role="dialog" aria-modal="true" aria-label={t(`第 ${open! + 1} 张原始记分纸`, `Original scoresheet ${open! + 1}`)} onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(null); }}><header><b>{t(`原始记分纸 · ${open! + 1}/${images.length}`, `Original scoresheet · ${open! + 1}/${images.length}`)}</b><button type="button" onClick={() => setOpen(null)} aria-label={t("关闭原图", "Close image")}>×</button></header><div className="photo-viewer-scroll"><img src={image.url} alt={t(`第 ${open! + 1} 张完整原始记分纸`, `Full original scoresheet ${open! + 1}`)} /></div>{images.length > 1 && <nav><button type="button" disabled={open === 0} onClick={() => setOpen((value) => Math.max(0, (value ?? 0) - 1))}>{t("上一张", "Previous")}</button><button type="button" disabled={open === images.length - 1} onClick={() => setOpen((value) => Math.min(images.length - 1, (value ?? 0) + 1))}>{t("下一张", "Next")}</button></nav>}</div>}</section>;
}

function MoveDrawer({ game, move, onClose, onChoose, busy, error, onTruncate, truncateBusy, truncateError }: { game: Game; move: Move; onClose: () => void; onChoose: (san: string, forceRaw?: boolean) => void; busy: boolean; error?: string; onTruncate: (fromPly: number) => void; truncateBusy: boolean; truncateError?: string }) {
  const { t } = useLanguage();
  const sectionRef = useRef<HTMLElement>(null);
  // Phone: the panel opens below the board/list stage, so bring it into view
  // the moment a move is opened — the user never hunts for it by scrolling.
  // Desktop needs no scroll: the panel sits in the right-hand column, already
  // on the same screen as the board and the move list.
  useEffect(() => {
    if (!window.matchMedia("(max-width: 719px)").matches) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    sectionRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }, [move.id]);
  const image = game.images.find((item) => item.id === move.source_image_id);
  // Always open on the saved choice. The paper reading can itself be legal but
  // still be the move the user deliberately replaced; defaulting back to raw
  // made a second review silently undo that correction.
  const initialMove = move.adopted;
  const [selected, setSelected] = useState(initialMove); const [manualOpen, setManualOpen] = useState(false); const [manualValue, setManualValue] = useState(initialMove);
  const [truncateArmed, setTruncateArmed] = useState(false);
  useEffect(() => { const next = move.adopted; setSelected(next); setManualValue(next); setManualOpen(false); setTruncateArmed(false); }, [move.id, move.adopted]);
  const tailCount = game.moves.length - move.ply_index;
  const previousMove = move.ply_index > 0 ? game.moves[move.ply_index - 1] : undefined;
  const previousLabel = previousMove ? `${previousMove.move_number}${previousMove.color === "w" ? "." : "..."}${previousMove.adopted}` : "";
  const selectMove = (san: string) => { setSelected(san); setManualValue(san); };
  const side = move.color === "w" ? t("白方", "White") : t("黑方", "Black");
  return <section ref={sectionRef} className="inline-move-review" aria-label={t(`校对第 ${move.move_number} 回合${side}`, `Review move ${move.move_number}, ${side}`)}>
    <aside className="move-drawer"><div className="drawer-handle" aria-hidden="true" /><header><h2 className="move-review-title"><span>{t("走法校对", "Move review")}</span><b>{t(`第 ${move.move_number} 手`, `Move ${move.move_number}`)}</b><em>{side}</em></h2><div className="drawer-top-actions"><button className="drawer-confirm-top" type="button" disabled={busy || !selected} onClick={() => onChoose(selected)}>{busy ? t("保存中…", "Saving…") : t("确认采用", "Confirm")}</button><button type="button" className="icon-button" onClick={onClose} aria-label={t("关闭校对面板", "Close move review")}>×</button></div></header>
      <div className="review-detail-grid"><div className="review-evidence"><div className="raw-line"><span>{move.is_manual ? t("手动输入", "Entered manually") : t("纸面原文", "On paper")}</span><strong>{move.raw || t("未识别", "Unread")}</strong></div>{move.is_manual ? <div className="raw-illegal manual-note" role="note"><b>{t("这一手是手动添加的", "This move was added manually")}</b><p>{t("添加时已按当时局面校验为合法走法，没有对应的记分纸照片。可以在下方候选中改选，或用“删除此手及之后”去掉它。", "It was validated as legal in the position when added, and has no scoresheet photo. Pick a different candidate below, or remove it with “Delete from this move on”.")}</p></div> : <><div className="evidence-confidence"><b>{t(`识别确信度 ${Math.round(move.confidence * 100)}%`, `Reading confidence ${Math.round(move.confidence * 100)}%`)}</b><span>{t("原图识别", "Source reading")}</span></div><PhotoFocus image={image} y={move.source_y} label={`${move.move_number}${move.color}`} /><p className="confidence-explainer">{t("识别确信度只代表认字把握；候选匹配度表示合法走法与纸面字形有多接近，不是引擎评分。", "Reading confidence measures handwriting recognition. Candidate match compares legal moves to the writing; it is not an engine score.")}</p>{move.chain_break ? <div className="raw-illegal guess-note" role="note"><b>{t("走法链断裂点 · 疑似漏记/记错", "Chain break — a move may be missing or misrecorded")}</b><p>{t("从这里开始，纸面走法和前面组装的局面接不上（常见原因：漏记了一步、多记了一步，或前面某步读错）。系统已从断裂处继续往后组装并标黄待确认，不会整盘卡住。请对照原图核对这一手和它前一手：改对后，后面的走法会自动重新解析。", "From here the written moves stop matching the assembled position (often a missed or extra recorded move, or an earlier misread). Assembly continued past the break and marked it yellow instead of failing the game. Check this move and the one before it against the photo; once corrected, later moves re-derive automatically.")}</p></div> : move.terminal_with_continuation ? <div className="raw-illegal" role="note"><b>{t("此将死之后纸面还有走法，采纳可能有误，请核对", "The scoresheet continues after this checkmate — this reading may be wrong; please check it")}</b><p>{t("这一手把棋走成了将死，但记分纸在它之后还有走法，说明这一步多半读错了。只需把这一手改对，后面冻结的走法会自动按纸面原文重新解析成待确认的猜测，不用一手一手手动补。", "This move ends the game as checkmate, yet the scoresheet has more moves after it, so this reading is probably wrong. Correct just this one move and the frozen moves behind it are re-read from the paper automatically as confirmable guesses — no need to re-enter them one by one.")}</p></div> : move.is_guess ? <div className="raw-illegal guess-note" role="note"><b>{t("这一步是系统猜测 · 待确认", "Best-effort guess — please confirm")}</b><p>{t("纸面原文在当前局面找不到合法走法，已按字迹最接近的合法走法先填上，保证整局完整、能走完。请对照原图核对：对就点“确认采用”，不对就从下方候选中改选。", "The written move has no legal match in this position, so the closest legal move by handwriting was filled in to keep the game complete and playable. Check it against the photo: confirm it if it is right, or pick the correct candidate below.")}</p></div> : !move.raw_legal && <div className="raw-illegal" role="note"><b>{t("纸面原文在当前局面不能走", "The written move is illegal in this position")}</b><p>{t("原文已经保留。可以从候选中选，也可以展开“自己选择或手写”。如果仍不对，请先检查更早的走法。", "The original text is preserved. Choose a candidate or open manual entry. If none fit, check earlier moves first.")}</p></div>}</>}</div>
        <section className="candidate-section"><h3>{t("合法走法", "Legal moves")}</h3><div className="candidate-list">{move.candidates.map((candidate, index) => { const isPaper = move.raw_legal && candidate.san.replace(/0/g, "O") === move.raw.replace(/0/g, "O"); return <button type="button" key={candidate.san} className={cx("candidate", candidate.san === selected && "selected", isPaper && "paper-match")} onClick={() => selectMove(candidate.san)} disabled={busy}><b>{candidate.san}</b><span>{isPaper ? t("纸面原文 · 合法", "Written · legal") : t(`${Math.round(candidate.score)}% 字迹匹配${index === 0 ? " · 最接近" : ""}`, `${Math.round(candidate.score)}% handwriting match${index === 0 ? " · closest" : ""}`)}</span></button>; })}</div></section></div>
      <button className="manual-toggle" type="button" aria-expanded={manualOpen} onClick={() => setManualOpen((open) => !open)}>{manualOpen ? t("收起手动输入", "Hide manual entry") : t("候选都不对？自己选择或手写", "None match? Choose or enter a move")}<span aria-hidden="true">{manualOpen ? "−" : "+"}</span></button>
      {manualOpen && <section className="manual-move" aria-label={t("手动选择走法", "Choose a move manually")}><label><span>{t("从全部合法走法选择", "Choose from all legal moves")}</span><select value={move.all_legal_moves.includes(selected) ? selected : ""} onChange={(event) => selectMove(event.target.value)} disabled={busy}><option value="">{t("请选择", "Choose")}</option>{move.all_legal_moves.map((san) => <option key={san} value={san}>{san}</option>)}</select></label><label><span>{t("或手写 SAN 走法", "Or enter a SAN move")}</span><input {...FIELDS.chooseMove.adopted} value={manualValue} onChange={(event) => { setManualValue(event.target.value); setSelected(event.target.value.trim()); }} placeholder={t("例如：Qe7、Rxe1+、O-O", "Example: Qe7, Rxe1+, O-O")} autoCapitalize="characters" autoCorrect="off" spellCheck={false} disabled={busy} /></label><p>{t("只接受当前局面的合法 SAN 记谱；保存前会自动检查。", "Only legal SAN for the current position is accepted and checked before saving.")}</p></section>}
      {move.ply_index > 0 && <section className="truncate-zone" aria-label={t("删除此手及之后", "Delete this move and everything after it")}>
        <div className="truncate-head"><b>{t("尾巴读多了？", "Extra moves at the end?")}</b><p>{t("将死之后多读出来的走法、或整段读错的尾巴，可以从这一手开始整段删掉，棋局就停在前一手。", "Moves read past the end of the game, or a misread tail, can be removed from this move on; the game then ends at the previous move.")}</p></div>
        {!truncateArmed
          ? <button type="button" className="delete-trigger truncate-trigger" onClick={() => setTruncateArmed(true)} disabled={busy || truncateBusy}>{t(`删除此手及之后（共 ${tailCount} 手）`, `Delete from this move on (${tailCount} move${tailCount === 1 ? "" : "s"})`)}</button>
          : <div className="delete-confirm" role="alert"><div><b>{t("删除这一手及之后？", "Delete from this move on?")}</b><p>{t(`将删除第 ${move.move_number} 手 ${move.adopted} 起的 ${tailCount} 手走法，只保留它之前的 ${move.ply_index} 手，棋局停在 ${previousLabel}。删除后无法恢复；已确认或已分析的棋局会回到校对状态，需要重新确认。`, `This deletes ${tailCount} move${tailCount === 1 ? "" : "s"} starting with move ${move.move_number} (${move.adopted}), keeps the ${move.ply_index} before it, and ends the game at ${previousLabel}. This cannot be undone; a confirmed or analyzed game returns to review.`)}</p></div><div><button type="button" onClick={() => setTruncateArmed(false)} disabled={truncateBusy}>{t("取消", "Cancel")}</button><button type="button" className="danger" disabled={truncateBusy} onClick={() => onTruncate(move.ply_index)}>{truncateBusy ? t("正在删除…", "Deleting…") : t("确认删除", "Delete")}</button></div></div>}
        {truncateError && <p className="manual-error" role="alert">{truncateError}</p>}
      </section>}
      {error && <p className="manual-error" role="alert">{error}</p>}<p className="raw-rule">{t("纸面原文永远保留；确认后只更新采用的合法走法。", "The written text is always preserved; confirming changes only the adopted legal move.")}</p>
    </aside>
  </section>;
}
function MoveList({ moves, selected, onSelect, classes }: { moves: Move[]; selected: number; onSelect: (index: number) => void; classes?: MoveClass[] }) {
  const { language, t } = useLanguage();
  const rowsRef = useRef<HTMLDivElement>(null);
  const grouped = useMemo(() => Array.from({ length: Math.ceil(moves.length / 2) }, (_, i) => [moves[i * 2], moves[i * 2 + 1]]), [moves]);
  useEffect(() => {
    const rows = rowsRef.current;
    if (!rows) return;
    const active = rows.querySelector<HTMLElement>(`[data-ply="${selected}"]`);
    if (!active) {
      if (selected < 0) rows.scrollTo({ top: 0 });
      return;
    }
    // Desktop: the rows container is its own scroller — center the current
    // move inside it without ever dragging the page. Where the container is
    // not a scroller (phone layout), keep the previous minimal reveal.
    if (rows.scrollHeight > rows.clientHeight + 1) {
      const rowsRect = rows.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const target = rows.scrollTop + (activeRect.top - rowsRect.top) - (rows.clientHeight - activeRect.height) / 2;
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      rows.scrollTo({ top: Math.max(0, target), behavior: reduceMotion ? "auto" : "smooth" });
    } else {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [selected]);
  const statusLabel = (move: Move) => move.chain_break ? t("待确认 · 链断裂", "chain break — please confirm") : move.is_guess ? t("待确认 · 系统猜测", "best-effort guess — please confirm") : move.review_status === "green" ? t("合法", "legal") : move.review_status === "yellow" ? t("建议核对", "review suggested") : t("待确认", "confirmation required");
  const passed = moves.filter((move) => move.review_status === "green").length;
  const attention = moves.length - passed;
  const required = moves.filter((move) => move.review_status === "red").length;
  return <div className="score-table" aria-label={t("棋谱走法列表", "Move list")}>
    <div className="move-status-bar" role="status">
      <strong>{attention === 0 ? t(`✓ ${passed}/${moves.length} 通过`, `✓ ${passed}/${moves.length} passed`) : required > 0 ? t(`${required} 步待确认 · ${attention} 步需留意`, `${required} required · ${attention} need attention`) : t(`${attention} 步建议核对`, `${attention} suggested`)}</strong>
      <span className="move-legend" aria-label={t("状态图例：合法、建议、待确认", "Status legend: legal, suggested, confirmation required")}><span className="green">{t("合法", "Legal")}</span><span className="yellow">{t("建议", "Check")}</span><span className="red">{t("待确认", "Confirm")}</span></span>
    </div>
    <div className="score-head"><span>#</span><span>{t("白方", "White")}</span><span>{t("黑方", "Black")}</span></div><div className="score-rows" ref={rowsRef}>{grouped.map(([white, black], row) => <div className="score-row" key={row}><span>{row + 1}</span>{[white, black].map((move, col) => move ? <button type="button" key={move.id} data-ply={move.ply_index} className={cx("move-pill", move.review_status, selected === move.ply_index && "active")} onClick={() => onSelect(move.ply_index)} aria-label={t(`第 ${move.move_number} 回合${move.color === "w" ? "白方" : "黑方"} ${move.adopted}，${statusLabel(move)}`, `Move ${move.move_number}, ${move.color === "w" ? "White" : "Black"}, ${move.adopted}, ${statusLabel(move)}`)}><i /><strong>{move.adopted}</strong>{move.is_manual && <em className="manual-badge">{t("手动", "manual")}</em>}{move.is_guess && <em className="guess-badge">{t("待确认", "Guess")}</em>}{(() => { const entry = classes?.[move.ply_index]; return entry && entry.kind !== "good" && entry.kind !== "excellent" ? <em className={cx("class-badge", entry.kind)} title={language === "zh" ? CLASS_LABEL[entry.kind].zh : CLASS_LABEL[entry.kind].en}>{CLASS_LABEL[entry.kind].symbol}</em> : null; })()}</button> : <span key={col} />)}</div>)}</div></div>;
}

function AddMoveForm({ game, onAdd, busy, error, open, onToggle }: { game: Game; onAdd: (san: string) => void; busy: boolean; error?: string; open: boolean; onToggle: (open: boolean) => void }) {
  const { t } = useLanguage();
  const [value, setValue] = useState("");
  const [localError, setLocalError] = useState("");
  const nextPly = game.moves.length;
  const nextNumber = Math.floor(nextPly / 2) + 1;
  const nextColor = nextPly % 2 === 0 ? "w" : "b";
  const nextLabel = `${nextNumber}${nextColor === "w" ? "." : "..."}`;
  const lastMove = game.moves.at(-1);
  // A successful append grows the move list; clear the box for the next move
  // so several missing moves can be typed in one after another.
  useEffect(() => { setValue(""); setLocalError(""); }, [game.moves.length]);
  const analyzing = game.status === "analyzing";
  const submit = () => {
    const san = value.trim();
    if (!san) { setLocalError(t("先输入一手棋，例如 Qb4、exd5 或 O-O。", "Enter a move first, e.g. Qb4, exd5, or O-O.")); return; }
    setLocalError("");
    onAdd(san);
  };
  // Collapsed by default: one slim toggle row that never covers the board or
  // the move list and never takes height away from them. Expanding restores
  // the full entry form below; the toggle inside the head collapses it again.
  if (!open) return <div className="add-move-collapsed"><button type="button" className="add-move-toggle" aria-expanded={false} onClick={() => onToggle(true)}><span className="add-move-plus" aria-hidden="true">＋</span><span>{t("手动加一手", "Add a move manually")}</span><span className="add-move-next">{t(`下一手 ${nextLabel} ${nextColor === "w" ? "白方" : "黑方"}`, `Next: ${nextLabel} ${nextColor === "w" ? "White" : "Black"}`)}</span></button></div>;
  return <form className="add-move-bar" aria-label={t("手动添加一手棋", "Add a move manually")} onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <div className="add-move-head"><b>{t("最后一步没识别出来？手动加一手", "Last move missed? Add it manually")}</b><span>{t(`下一手是 ${nextLabel} ${nextColor === "w" ? "白方" : "黑方"}`, `Next is ${nextLabel} ${nextColor === "w" ? "White" : "Black"}`)}</span><button type="button" className="add-move-collapse" aria-expanded={true} onClick={() => onToggle(false)}>{t("收起", "Collapse")}</button></div>
    <div className="add-move-row">
      <label className="sr-only" htmlFor="manual-add-san">{t(`输入第 ${nextNumber} 手${nextColor === "w" ? "白方" : "黑方"}走法（SAN 记谱）`, `Enter move ${nextNumber} for ${nextColor === "w" ? "White" : "Black"} in SAN notation`)}</label>
      <input id="manual-add-san" {...FIELDS.appendManualMove.san} value={value} onChange={(event) => setValue(event.target.value)} placeholder={t("例如：Qb4、Qb4#、O-O、exd5", "e.g. Qb4, Qb4#, O-O, exd5")} autoCapitalize="characters" autoCorrect="off" spellCheck={false} enterKeyHint="done" disabled={busy || analyzing} />
      <button type="submit" disabled={busy || analyzing || !value.trim()}>{busy ? t("正在校验…", "Checking…") : t("添加这一手", "Add move")}</button>
    </div>
    <p className="add-move-hint">{analyzing ? t("这盘棋正在分析，暂时不能添加；等分析结束或中断后再试。", "This game is being analyzed; adding is paused until the analysis finishes or stops.") : t("按当前最后一手的局面校验合法性：合法就追加进棋谱，可以接着加下一手；不合法或有歧义会说明原因、不会追加。已确认或已分析的棋局添加后会回到校对状态。", "Checked against the position after the last move: a legal move is appended and you can keep adding; an illegal or ambiguous one is explained and not added. A confirmed or analyzed game returns to review.")}</p>
    {lastMove?.is_manual && <p className="add-move-done" role="status">{t(`上一手 ${lastMove.move_number}${lastMove.color === "w" ? "." : "..."}${lastMove.adopted}（手动添加）已保存，可以继续加下一手。`, `Last move ${lastMove.move_number}${lastMove.color === "w" ? "." : "..."}${lastMove.adopted} (added manually) is saved — keep going if there are more.`)}</p>}
    {(localError || error) && <p className="manual-error" role="alert">{localError || error}</p>}
  </form>;
}

function ExportControls({ game }: { game: Game }) {
  const { language, t } = useLanguage();
  const playerName = usePlayerName();
  const [message, setMessage] = useState("");
  const exportMutation = useMutation({
    mutationFn: async () => { const data = await api.exportGame({ game_id: game.id }); if (!data.ok) throw new Error(apiError(data.error, language, "导出失败", "Export failed")); return data; },
    onError: (error) => setMessage(error instanceof Error ? error.message : t("导出失败", "Export failed")),
  });
  // A failed export is reported by the mutation's onError above; callers
  // simply stop when there is no data.
  const getData = async () => { try { return await exportMutation.mutateAsync(); } catch { return null; } };
  const download = async (kind: "pgn" | "json") => { const data = await getData(); if (!data) return; const exportText = kind === "pgn" ? data.pgn! : data.json_text!; const blob = new Blob([exportText], { type: kind === "pgn" ? "application/x-chess-pgn" : "application/json" }); const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = `${data.filename}.${kind}`; a.click(); URL.revokeObjectURL(url); setMessage(t(`${kind.toUpperCase()} 已下载`, `${kind.toUpperCase()} downloaded`)); };
  const copyPgn = async () => { const data = await getData(); if (!data) return; try { await navigator.clipboard.writeText(data.pgn!); setMessage(t("PGN 已复制，可粘贴到 Lichess", "PGN copied — ready to paste into Lichess")); } catch { setMessage(t("复制失败，请改用下载 PGN。", "Copy failed. Download the PGN instead.")); } };
  const exportReviewPage = async () => {
    if (!game.analysis) { setMessage(t("Stockfish 分析完成后才能导出完整复盘网页。", "Complete the Stockfish analysis before exporting the full review page.")); return; }
    const data = await getData();
    if (!data) return;
    try {
      const html = createGameReviewHtml(game, language, playerName);
      const filename = `${data.filename || `game-${game.id}`}-review.html`;
      const file = new File([html], filename, { type: "text/html;charset=utf-8" });
      const canShareFile = typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
      if (canShareFile) {
        try {
          await navigator.share({ files: [file], title: `${game.white_name} vs ${game.black_name}` });
          setMessage(t("复盘网页已打开系统分享菜单。", "The review page is ready in the system share sheet."));
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
        }
      }
      saveBlob(file, filename);
      setMessage(t("完整复盘网页已下载；把这个 HTML 文件发给别人即可打开。", "The full review page was downloaded. Send the HTML file to anyone who should open it."));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("复盘网页没有生成。", "The review page could not be created."));
    }
  };
  return <section className="export-panel" aria-label={t("导出与分享", "Export and share")}>
    <div className="review-export-card"><div><b>{t("可分享复盘网页", "Shareable review page")}</b><p>{t("一个独立 HTML 文件，包含可走步棋盘、完整棋谱和分析总结。", "One standalone HTML file with a playable board, full notation, and analysis summary.")}</p></div><button type="button" className="review-export-button" onClick={exportReviewPage} disabled={exportMutation.isPending || !game.analysis}>{game.analysis ? t("导出 / 分享网页", "Export / share page") : t("等待分析完成", "Waiting for analysis")}</button></div>
    <div className="export-actions"><button type="button" onClick={() => download("pgn")} disabled={exportMutation.isPending}>{t("下载 PGN", "Download PGN")}</button><button type="button" onClick={() => download("json")} disabled={exportMutation.isPending}>{t("下载 game.json", "Download game.json")}</button></div><div className="lichess-row"><button type="button" onClick={copyPgn}>{t("复制 PGN", "Copy PGN")}</button><a href={LICHESS_ANALYSIS_URL} target="_blank" rel="noreferrer">{t("打开 Lichess ↗", "Open Lichess ↗")}</a></div>{message && <p className={cx("export-message", !game.analysis && "error")} role="status">{message}</p>}</section>;
}

function EvalTooltip({ active, payload }: any) {
  const { t } = useLanguage();
  if (!active || !payload?.[0]?.payload) return null;
  const point = payload[0].payload;
  return <div className="chart-tooltip"><b>{point.label}</b><span>{point.mate !== null ? `${t("将杀", "Mate")} ${point.mate > 0 ? "+" : ""}${point.mate}` : `${point.value > 0 ? "+" : ""}${point.value.toFixed(2)}`}</span></div>;
}

// ---- Professional review layer (deterministic, from stored engine data) ----
// Move classification follows the Chess.com Game Review idea: labels come
// from expected-points (win%) loss, not raw centipawns, so a 1-pawn swing
// in a dead-won position is not called a blunder. Accuracy uses the
// Lichess win%-loss formula. Great/Brilliant need multi-PV / sacrifice
// detection the stored analysis does not have, so they are not claimed.
type MoveClassKind = "book" | "best" | "excellent" | "good" | "inaccuracy" | "mistake" | "miss" | "blunder";
type MoveClass = { ply: number; kind: MoveClassKind; winLoss: number; cpLoss: number; phase: "opening" | "middlegame" | "endgame" };
const CLASS_LABEL: Record<MoveClassKind, { zh: string; en: string; symbol: string }> = {
  book: { zh: "定式", en: "Book", symbol: "📖" },
  best: { zh: "最佳", en: "Best", symbol: "★" },
  excellent: { zh: "优秀", en: "Excellent", symbol: "✓" },
  good: { zh: "不错", en: "Good", symbol: "·" },
  inaccuracy: { zh: "不准确", en: "Inaccuracy", symbol: "?!" },
  mistake: { zh: "失误", en: "Mistake", symbol: "?" },
  miss: { zh: "错过机会", en: "Miss", symbol: "✗" },
  blunder: { zh: "严重失误", en: "Blunder", symbol: "??" },
};
function winPercent(evalCp: number | null | undefined, mate: number | null | undefined) {
  if (mate !== null && mate !== undefined) return mate > 0 ? 100 : 0;
  const cp = Math.max(-1500, Math.min(1500, evalCp ?? 0));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
const OPENING_BOOK: Array<{ name_zh: string; name_en: string; moves: string[] }> = [
  { name_zh: "意大利开局", name_en: "Italian Game", moves: ["e4", "e5", "Nf3", "Nc6", "Bc4"] },
  { name_zh: "西班牙开局", name_en: "Ruy Lopez", moves: ["e4", "e5", "Nf3", "Nc6", "Bb5"] },
  { name_zh: "苏格兰开局", name_en: "Scotch Game", moves: ["e4", "e5", "Nf3", "Nc6", "d4"] },
  { name_zh: "维也纳开局", name_en: "Vienna Game", moves: ["e4", "e5", "Nc3"] },
  { name_zh: "俄罗斯防御", name_en: "Petrov's Defense", moves: ["e4", "e5", "Nf3", "Nf6"] },
  { name_zh: "王翼弃兵", name_en: "King's Gambit", moves: ["e4", "e5", "f4"] },
  { name_zh: "西西里防御", name_en: "Sicilian Defense", moves: ["e4", "c5"] },
  { name_zh: "法兰西防御", name_en: "French Defense", moves: ["e4", "e6"] },
  { name_zh: "卡罗-康防御", name_en: "Caro-Kann Defense", moves: ["e4", "c6"] },
  { name_zh: "斯堪的纳维亚防御", name_en: "Scandinavian Defense", moves: ["e4", "d5"] },
  { name_zh: "皮尔茨防御", name_en: "Pirc Defense", moves: ["e4", "d6"] },
  { name_zh: "后翼弃兵", name_en: "Queen's Gambit", moves: ["d4", "d5", "c4"] },
  { name_zh: "斯拉夫防御", name_en: "Slav Defense", moves: ["d4", "d5", "c4", "c6"] },
  { name_zh: "伦敦体系", name_en: "London System", moves: ["d4", "d5", "Bf4"] },
  { name_zh: "伦敦体系", name_en: "London System", moves: ["d4", "Nf6", "Bf4"] },
  { name_zh: "王翼印度防御", name_en: "King's Indian Defense", moves: ["d4", "Nf6", "c4", "g6"] },
  { name_zh: "英国式开局", name_en: "English Opening", moves: ["c4"] },
  { name_zh: "列蒂开局", name_en: "Réti Opening", moves: ["Nf3", "d5"] },
];
function identifyOpening(game: Game) {
  const sans = game.moves.map((move) => move.adopted.replace(/[+#]+$/, ""));
  let best: { name_zh: string; name_en: string; bookPlies: number } | null = null;
  for (const opening of OPENING_BOOK) {
    if (opening.moves.every((san, i) => sans[i] === san) && (!best || opening.moves.length > best.bookPlies)) {
      best = { name_zh: opening.name_zh, name_en: opening.name_en, bookPlies: opening.moves.length };
    }
  }
  return best;
}
function phaseOf(game: Game, ply: number): MoveClass["phase"] {
  const move = game.moves[ply];
  if (!move || move.move_number <= 10) return "opening";
  const board = (move.fen_after.split(" ")[0] ?? "");
  const nonPawn = board.replace(/[^nbrqNBRQ]/g, "").length;
  return nonPawn <= 8 ? "endgame" : "middlegame";
}
function classifyGame(game: Game): MoveClass[] {
  const analysis = game.analysis;
  if (!analysis) return [];
  const opening = identifyOpening(game);
  const classes: MoveClass[] = analysis.plies.map((ply, i) => {
    const move = game.moves[i];
    const moverSign = move?.color === "b" ? -1 : 1;
    const beforeWin = winPercent(ply.eval_before_cp, ply.mate_before);
    const afterWin = winPercent(ply.eval_cp, ply.mate);
    const winLoss = Math.max(0, (beforeWin - afterWin) * moverSign) / 100;
    const cpBefore = ply.mate_before != null ? (ply.mate_before > 0 ? 1500 : -1500) : (ply.eval_before_cp ?? 0);
    const cpAfter = ply.mate != null ? (ply.mate > 0 ? 1500 : -1500) : (ply.eval_cp ?? 0);
    const cpLoss = Math.min(500, Math.max(0, (cpBefore - cpAfter) * moverSign));
    const bestSan = ply.best_line?.[0]?.replace(/[+#]+$/, "");
    const playedSan = move?.adopted.replace(/[+#]+$/, "");
    let kind: MoveClassKind;
    if (opening && i < opening.bookPlies) kind = "book";
    else if ((bestSan && bestSan === playedSan) || winLoss <= 0.001) kind = "best";
    else if (winLoss <= 0.02) kind = "excellent";
    else if (winLoss <= 0.05) kind = "good";
    else if (winLoss <= 0.10) kind = "inaccuracy";
    else if (winLoss <= 0.20) kind = "mistake";
    else kind = "blunder";
    return { ply: i, kind, winLoss, cpLoss, phase: phaseOf(game, i) };
  });
  // Miss: the opponent just blundered (or a mate was on) and the player's reply
  // gave the chance back. Distinct from a plain mistake — the lesson is
  // "punish", not "don't hang".
  const playerSide = analysis.player_side;
  if (playerSide) {
    for (let i = 1; i < classes.length; i++) {
      const move = game.moves[i];
      const prev = classes[i - 1];
      const current = classes[i];
      if (!move || !prev || !current || move.color !== playerSide) continue;
      const ply = analysis.plies[i];
      const mateWasOn = ply?.mate_before != null && (playerSide === "w" ? ply.mate_before > 0 : ply.mate_before < 0)
        && !(ply.mate != null && (playerSide === "w" ? ply.mate > 0 : ply.mate < 0));
      if ((prev.winLoss > 0.10 || mateWasOn) && current.winLoss > 0.10 && (current.kind === "mistake" || current.kind === "blunder")) {
        current.kind = "miss";
      }
    }
  }
  return classes;
}
function accuracyOf(classes: MoveClass[]) {
  if (!classes.length) return null;
  const perMove = classes.map((entry) => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * entry.winLoss * 100) - 3.1669)));
  return {
    accuracy: perMove.reduce((a, b) => a + b, 0) / perMove.length,
    acpl: classes.reduce((sum, entry) => sum + entry.cpLoss, 0) / classes.length,
    count: classes.length,
  };
}

function ReviewSummary({ game, classes, onJump }: { game: Game; classes: MoveClass[]; onJump: (index: number) => void }) {
  const { language, t } = useLanguage();
  const playerName = usePlayerName();
  const analysis = game.analysis!;
  const opening = identifyOpening(game);
  const playerSide = analysis.player_side;
  const sideStats = (color: "w" | "b") => accuracyOf(classes.filter((entry) => game.moves[entry.ply]?.color === color));
  const white = sideStats("w");
  const black = sideStats("b");
  const phaseStats = (["opening", "middlegame", "endgame"] as const).map((phase) => ({
    phase,
    stats: playerSide ? accuracyOf(classes.filter((entry) => entry.phase === phase && game.moves[entry.ply]?.color === playerSide)) : null,
  }));
  const phaseLabel = (phase: MoveClass["phase"]) => phase === "opening" ? t("开局", "Opening") : phase === "middlegame" ? t("中局", "Middlegame") : t("残局", "Endgame");
  const worstPhase = phaseStats.filter((entry) => entry.stats && entry.stats.count >= 3)
    .sort((a, b) => (a.stats?.accuracy ?? 100) - (b.stats?.accuracy ?? 100))[0];
  // Turning points: largest win% swings, non-adjacent, at most three.
  const swings = classes.map((entry) => ({ ...entry, swing: entry.winLoss }))
    .filter((entry) => entry.swing > 0.08)
    .sort((a, b) => b.swing - a.swing);
  const turning: MoveClass[] = [];
  for (const entry of swings) {
    if (turning.length >= 3) break;
    if (turning.some((picked) => Math.abs(picked.ply - entry.ply) <= 1)) continue;
    turning.push(entry);
  }
  turning.sort((a, b) => a.ply - b.ply);
  const counts = (color: "w" | "b") => {
    const mine = classes.filter((entry) => game.moves[entry.ply]?.color === color);
    const tally = new Map<MoveClassKind, number>();
    mine.forEach((entry) => tally.set(entry.kind, (tally.get(entry.kind) ?? 0) + 1));
    return tally;
  };
  const playerCounts = playerSide ? counts(playerSide) : null;
  const moveLabel = (ply: number) => {
    const move = game.moves[ply];
    return move ? `${move.move_number}${move.color === "w" ? "." : "..."}${move.adopted}` : "";
  };
  const topImprovement = analysis.improvements[0];
  const lessonMotif = topImprovement ? (language === "zh" ? topImprovement.motif_zh : topImprovement.motif_en) : "";
  const lessonDetail = topImprovement ? (language === "zh" ? topImprovement.detail_zh : topImprovement.detail_en) : "";
  const habitMatch = lessonDetail.match(/(?:练习重点：|Practice:)\s*(.+)$/);
  return <section className="review-summary" aria-label={t("复盘总览", "Review summary")}>
    {opening && <p className="opening-line"><b>{language === "zh" ? opening.name_zh : opening.name_en}</b><span>{t(`前 ${opening.bookPlies} 步是定式（Book），第 ${Math.floor(opening.bookPlies / 2) + 1} 回合开始是自己的选择。`, `First ${opening.bookPlies} plies are book; own choices start at move ${Math.floor(opening.bookPlies / 2) + 1}.`)}</span></p>}
    <div className="accuracy-grid">
      {[{ label: game.white_name || t("白方", "White"), stats: white, isPlayer: playerSide === "w" }, { label: game.black_name || t("黑方", "Black"), stats: black, isPlayer: playerSide === "b" }].map((side) => side.stats && <article key={side.label} className={cx(side.isPlayer && "player-side")}>
        <span>{side.label}{side.isPlayer && !playerNamePattern(playerName).test(side.label) ? ` · ${playerName}` : ""}</span>
        <b>{side.stats.accuracy.toFixed(0)}%</b>
        <small>{t(`准确率 · 平均每步损失 ${side.stats.acpl.toFixed(0)} 厘兵`, `accuracy · ACPL ${side.stats.acpl.toFixed(0)}`)}</small>
      </article>)}
    </div>
    {playerSide && <div className="phase-row" aria-label={t(`${playerName} 分阶段准确率`, `${playerName} accuracy by phase`)}>
      {phaseStats.map(({ phase, stats }) => <div key={phase} className={cx(worstPhase?.phase === phase && "worst-phase")}><span>{phaseLabel(phase)}</span><b>{stats ? `${stats.accuracy.toFixed(0)}%` : "—"}</b><small>{stats ? t(`${stats.count} 步`, `${stats.count} moves`) : t("没走到", "not reached")}</small></div>)}
      {worstPhase && <p>{t(`这一盘掉分最多的是${phaseLabel(worstPhase.phase)}，下次复盘先盯这一段。`, `Most points leaked in the ${phaseLabel(worstPhase.phase).toLowerCase()} this game — start the next review there.`)}</p>}
    </div>}
    {playerCounts && <div className="class-counts" aria-label={t(`${playerName} 走法分级统计`, `${playerName} move classification counts`)}>
      {(Object.keys(CLASS_LABEL) as MoveClassKind[]).filter((kind) => playerCounts.get(kind)).map((kind) => <span key={kind} className={cx("class-chip", kind)}>{CLASS_LABEL[kind].symbol} {language === "zh" ? CLASS_LABEL[kind].zh : CLASS_LABEL[kind].en} ×{playerCounts.get(kind)}</span>)}
    </div>}
    {turning.length > 0 && <div className="turning-points"><h3>{t("这盘棋在这里决定的", "Where this game was decided")}</h3>
      {turning.map((entry) => <button type="button" key={entry.ply} onClick={() => onJump(entry.ply)}>
        <b>{moveLabel(entry.ply)}</b>
        <span className={cx("class-chip", entry.kind)}>{CLASS_LABEL[entry.kind].symbol} {language === "zh" ? CLASS_LABEL[entry.kind].zh : CLASS_LABEL[entry.kind].en}</span>
        <small>{t(`胜率摆动约 ${Math.round(entry.winLoss * 100)}%`, `win chance swung ~${Math.round(entry.winLoss * 100)}%`)}</small>
      </button>)}
    </div>}
    {topImprovement && <div className="one-lesson"><h3>{t("这一课只练一件事", "One lesson from this game")}</h3>
      {lessonMotif && <span className="motif-chip">{lessonMotif}</span>}
      <p>{habitMatch?.[1] ?? lessonDetail}</p>
    </div>}
  </section>;
}

function RetryQuiz({ game }: { game: Game }) {
  const { language, t } = useLanguage();
  const analysis = game.analysis!;
  const items = analysis.improvements.filter((item) => item.better_move && item.actual_move);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [flipped, setFlipped] = useState(analysis.player_side === "b");
  if (!items.length) return null;
  const item = items[Math.min(index, items.length - 1)]!;
  const move = game.moves[item.ply_index];
  const beforeFen = item.ply_index === 0 ? INITIAL_CHESS_FEN : game.moves[item.ply_index - 1]?.fen_after ?? INITIAL_CHESS_FEN;
  const options = (() => {
    const pool = [item.better_move!, item.actual_move!];
    const legal = move?.all_legal_moves ?? [];
    for (let step = 0; pool.length < 4 && step < legal.length; step++) {
      const candidate = legal[(item.ply_index * 7 + step * 5) % Math.max(1, legal.length)];
      if (candidate && !pool.includes(candidate)) pool.push(candidate);
    }
    return pool.sort((a, b) => ((a.charCodeAt(0) + item.ply_index) % 5) - ((b.charCodeAt(0) + item.ply_index) % 5));
  })();
  const correct = picked === item.better_move;
  return <section className="retry-quiz" aria-label={t("找更好的一步", "Find a better move")}>
    <h3>{t("Retry · 找更好的一步", "Retry · find a better move")}</h3>
    <p>{t(`第 ${index + 1}/${items.length} 题：回到第 ${move?.move_number} 回合落子前，实战走了 ${item.actual_move}。你能找到引擎喜欢的那步吗？`, `Question ${index + 1}/${items.length}: back before move ${move?.move_number}, the game went ${item.actual_move}. Can you find the engine's move?`)}</p>
    <div className="retry-board"><Chessboard fen={beforeFen} uci="" flipped={flipped} onFlip={() => setFlipped((value) => !value)} language={language} /></div>
    <div className="retry-options">
      {options.map((option) => <button type="button" key={option} disabled={picked !== null}
        className={cx(picked === option && (correct ? "correct" : "wrong"), picked !== null && option === item.better_move && "reveal")}
        onClick={() => setPicked(option)} aria-label={t(`选择 ${option}`, `Choose ${option}`)}>{option}</button>)}
    </div>
    {picked !== null && <div className="retry-result" role="status">
      <b>{correct ? t("找到了！就是这步。", "Found it — that's the move.") : t(`引擎更喜欢 ${item.better_move}。`, `The engine prefers ${item.better_move}.`)}</b>
      {(item.motif_zh || item.motif_en) && <span className="motif-chip">{language === "zh" ? item.motif_zh : item.motif_en}</span>}
    <p>{language === "zh" ? item.detail_zh : item.detail_en}</p>
    {(item.threat_zh || item.threat_en) && <p className="threat-line"><b>{t("对方在威胁什么：", "What the opponent threatens: ")}</b>{language === "zh" ? item.threat_zh : item.threat_en}</p>}
      {item.best_line && item.best_line.length > 1 && <div className="engine-line"><span>{t("引擎主线", "Engine line")}</span><code>{item.best_line.join(" ")}</code></div>}
      {index < items.length - 1
        ? <button type="button" onClick={() => { setIndex(index + 1); setPicked(null); }}>{t("下一题", "Next question")}</button>
        : <button type="button" onClick={() => { setIndex(0); setPicked(null); }}>{t("再练一轮", "Practice again")}</button>}
    </div>}
  </section>;
}

function AnalysisView({ game, selected, onJump }: { game: Game; selected: number; onJump: (index: number) => void }) {
  const { language, t } = useLanguage();
  const playerName = usePlayerName();
  const analysis = game.analysis!;
  const data = analysis.plies.map((ply, i) => ({ index: i, label: `${game.moves[i]?.move_number}${game.moves[i]?.color === "w" ? "." : "..."}${game.moves[i]?.adopted}`, value: ply.mate !== null ? (ply.mate > 0 ? 15 : -15) : (ply.eval_cp ?? 0) / 100, mate: ply.mate }));
  const values = data.map((d) => d.value); const extent = Math.max(2, ...values.map(Math.abs));
  return <section className="analysis-results"><div className="section-heading"><div><p className="step-label">{t("第二步 · 分析完成", "Step 2 · Analysis complete")}</p><h2>{t("评估走势", "Evaluation trend")}</h2></div><span className="engine-label">{analysis.engine} · d{analysis.depth}</span></div>
    <div className="chart-wrap" aria-label={t("Stockfish 白方视角评估曲线", "Stockfish evaluation chart from White's perspective")}><ResponsiveContainer width="100%" height={220}><LineChart data={data} margin={{ top: 12, right: 8, bottom: 8, left: -14 }} onClick={(state: any) => { if (state?.activePayload?.[0]?.payload) onJump(state.activePayload[0].payload.index); }}><CartesianGrid stroke="#243143" vertical={false} /><XAxis dataKey="index" tickFormatter={(v) => `${Math.floor(v / 2) + 1}`} stroke="#758399" tick={{ fontSize: 11 }} /><YAxis domain={[-extent, extent]} stroke="#758399" tick={{ fontSize: 11 }} tickFormatter={(v) => `${v > 0 ? "+" : ""}${v}`} /><ReferenceLine y={0} stroke="#7e8998" /><ReferenceLine x={selected} stroke="#d8b968" strokeDasharray="3 3" /><Tooltip content={<EvalTooltip />} /><Line type="monotone" dataKey="value" stroke="#70a7d8" strokeWidth={2.2} dot={false} activeDot={{ r: 5, fill: "#d8b968" }} isAnimationActive={false} /></LineChart></ResponsiveContainer><p>{t("白方视角，单位为兵；将杀局面显示在 ±15。", "White's perspective in pawns; mating positions are shown at ±15.")}</p></div>
    <ReviewSummary game={game} classes={classifyGame(game)} onJump={onJump} />
    <div className="summary-pair single"><article><span>{analysis.player_side ? t(`${playerName} 复盘结论`, `${playerName}'s review`) : t("复盘结论", "Game review")}</span><p>{language === "zh" ? analysis.summary_zh : analysis.summary_en}</p></article></div>
    {analysis.version < 2 && <div className="analysis-version-note" role="note"><b>{t("这份是旧版分析", "This is an earlier analysis")}</b><p>{t("点上方“重新分析”后，会从落子前的局面计算推荐走法，并把实战走法与更好选择分开写清楚。", "Run the analysis again to calculate recommendations from the position before each move and clearly separate the played move from the better choice.")}</p></div>}
    <InsightGroup title={analysis.player_side ? t(`${playerName} 需要细看的关键失误`, `${playerName}'s key mistakes to study`) : t("关键失误与改进", "Key mistakes and improvements")} items={analysis.improvements} onJump={onJump} tone="improve" />
    <InsightGroup title={t("值得保留的好习惯", "Good decisions to keep")} items={analysis.highlights} onJump={onJump} tone="good" />
    <RetryQuiz game={game} />
    <ExportControls game={game} />
  </section>;
}

function InsightGroup({ title, items, onJump, tone }: { title: string; items: Insight[]; onJump: (index: number) => void; tone: "good" | "improve" }) {
  const { language, t } = useLanguage();
  const severityLabel = (severity: Insight["severity"]) => severity === "critical" ? t("胜负转折", "Critical turn") : severity === "blunder" ? t("严重失误", "Blunder") : severity === "mistake" ? t("失误", "Mistake") : t("不准确", "Inaccuracy");
  if (!items.length) return tone === "improve" ? <section className="insight-group"><h3>{title}</h3><p className="no-mistakes">{t("引擎没有发现评价下降超过 0.35 兵的明显失误。", "The engine found no clear mistake costing more than 0.35 pawns.")}</p></section> : null;
  return <section className={cx("insight-group", tone === "improve" && "priority")}><h3>{title}</h3><div className="insight-list">{items.map((item, i) => <article className={cx("insight", tone)} key={`${item.ply_index}-${i}`}>
    <div><span>{language === "zh" ? item.title_zh : item.title_en}</span>{item.severity && <b className={cx("severity", item.severity)}>{severityLabel(item.severity)}{item.loss_pawns !== undefined ? t(` · 约 ${item.loss_pawns.toFixed(1)} 兵`, ` · ~${item.loss_pawns.toFixed(1)} pawns`) : ""}</b>}</div>
    {item.actual_move && item.better_move && <div className="move-comparison" aria-label={t(`实战 ${item.actual_move}，更好 ${item.better_move}`, `Played ${item.actual_move}; better was ${item.better_move}`)}><span><small>{t("实战", "Played")}</small><b>{item.actual_move}</b></span><i aria-hidden="true">→</i><span className="better"><small>{t("更好", "Better")}</small><b>{item.better_move}</b></span></div>}
    {(item.motif_zh || item.motif_en) && <span className="motif-chip">{language === "zh" ? item.motif_zh : item.motif_en}</span>}
    <p>{language === "zh" ? item.detail_zh : item.detail_en}</p>
    {(item.threat_zh || item.threat_en) && <p className="threat-line"><b>{t("对方在威胁什么：", "What the opponent threatens: ")}</b>{language === "zh" ? item.threat_zh : item.threat_en}</p>}
    {item.best_line && item.best_line.length > 1 && <div className="engine-line"><span>{t("引擎主线", "Engine line")}</span><code>{item.best_line.join(" ")}</code></div>}
    <button type="button" onClick={() => onJump(item.ply_index)}>{item.better_move ? t("回到落子前看", "View before the move") : t("在棋盘上看", "View on board")}</button>
  </article>)}</div></section>;
}
function WorkspaceView({ game, onNew, onPickRecent, recent }: { game: Game; onNew: () => void; onPickRecent: (id: number) => void; recent: Workspace["recent"] }) {
  const { language, t } = useLanguage();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState(Math.min(game.current_ply, Math.max(0, game.moves.length - 1)));
  const [drawer, setDrawer] = useState<number | null>(null); const [flipped, setFlipped] = useState(false); const [runError, setRunError] = useState(""); const [analysisFocus, setAnalysisFocus] = useState<number | null>(null);
  const [addMoveOpen, setAddMoveOpen] = useState(false);
  const [chooseError, setChooseError] = useState(""); const [truncateError, setTruncateError] = useState(""); const [addMoveError, setAddMoveError] = useState("");
  // Follow the persisted position after background refreshes and keep the
  // selection in range if a corrected transcription changes the move count.
  useEffect(() => setSelected(Math.min(game.current_ply, Math.max(0, game.moves.length - 1))), [game.id, game.current_ply, game.moves.length]);
  const current = game.moves[selected];
  const choose = useMutation({ mutationFn: async (input: { ply: number; san: string; forceRaw?: boolean }) => { const result = await api.chooseMove({ game_id: game.id, ply_index: input.ply, adopted: input.san, force_raw: Boolean(input.forceRaw) }); if (!result.ok) throw new Error(apiError(result.error, language, "走法没有保存。", "The move was not saved.")); return result; }, onSuccess: async () => { setChooseError(""); setDrawer(null); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); }, onError: (error) => setChooseError(error instanceof Error ? error.message : "") });
  const truncate = useMutation({ mutationFn: async (fromPly: number) => { const result = await api.truncateMoves({ game_id: game.id, from_ply_index: fromPly }); if (!result.ok) throw new Error(apiError(result.error, language, "删除没有完成。", "The moves were not deleted.")); return result; }, onSuccess: async () => { setTruncateError(""); setDrawer(null); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); }, onError: (error) => setTruncateError(error instanceof Error ? error.message : "") });
  const addMove = useMutation({ mutationFn: async (san: string) => { const result = await api.appendManualMove({ game_id: game.id, san }); if (!result.ok) throw new Error(apiError(result.error, language, "这一手没有添加。", "The move was not added.")); return result; }, onSuccess: async () => { setAddMoveError(""); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); }, onError: (error) => setAddMoveError(error instanceof Error ? error.message : "") });
  const persistPly = useMutation({ mutationFn: (ply: number) => api.setCurrentPly({ game_id: game.id, ply_index: ply }) });
  const selectPly = (ply: number, open = false) => { setAnalysisFocus(null); setSelected(ply); if (ply >= 0) persistPly.mutate(ply); if (open && ply >= 0) { setChooseError(""); setTruncateError(""); setDrawer(ply); } };
  const jumpBeforeMove = (ply: number) => { setDrawer(null); setAnalysisFocus(ply); setSelected(Math.max(-1, ply - 1)); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const confirm = useMutation({ mutationFn: () => api.confirmGame({ game_id: game.id }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workspace"] }) });
  const start = useMutation({ mutationFn: () => api.startAnalysis({ game_id: game.id }), onSuccess: async (result) => { if (!result.ok) setRunError(apiError(result.error, language, "分析无法开始。", "Analysis could not start.")); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); }, onError: () => setRunError(t("后台分析没有启动。请点按钮重试。", "Background analysis did not start. Tap the button to retry.")) });
  const acknowledge = useMutation({ mutationFn: () => api.acknowledgeAnalysis({ game_id: game.id }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workspace"] }) });
  const startAnalysis = () => { setRunError(""); start.mutate(); };
  const issueCount = game.moves.filter((m) => m.review_status !== "green").length;
  const canConfirm = game.names_confirmed && Boolean(game.white_name.trim() && game.black_name.trim()) && game.moves.length > 0 && !game.moves.some((m) => !m.uci || (m.review_status === "red" && !m.user_confirmed));
  const fen = selected >= 0 && game.moves[selected] ? game.moves[selected].fen_after : INITIAL_CHESS_FEN;
  const focusInsight = analysisFocus === null ? null : game.analysis?.improvements.find((item) => item.ply_index === analysisFocus) ?? null;
  const focusMove = analysisFocus === null ? null : game.moves[analysisFocus];
  return <main className="workspace-page">
    <div className={cx("review-stage", addMoveOpen && "with-add-form", drawer !== null && game.moves[drawer] ? "with-correction" : false)}><div className="review-layout"><section className="board-column"><Chessboard fen={fen} uci={analysisFocus === null ? current?.uci || "" : ""} flipped={flipped} onFlip={() => setFlipped((v) => !v)} language={language} /><div className="move-nav"><button type="button" onClick={() => selectPly(Math.max(-1, selected - 1))} disabled={selected <= -1} aria-label={t("上一步", "Previous move")}>‹</button><div><b>{analysisFocus !== null && focusMove ? t(`第 ${focusMove.move_number} 回合落子前`, `Before move ${focusMove.move_number}`) : current ? `${current.move_number}${current.color === "w" ? "." : "..."}${current.adopted}` : t("初始局面", "Starting position")}</b><span>{analysisFocus !== null && focusInsight?.better_move ? t(`实战 ${focusInsight.actual_move} · 更好 ${focusInsight.better_move}`, `Played ${focusInsight.actual_move} · better ${focusInsight.better_move}`) : current ? t(`纸面：${current.raw}`, `Written: ${current.raw}`) : t("白方走棋", "White to move")}</span></div><button type="button" onClick={() => selectPly(Math.min(game.moves.length - 1, selected + 1))} disabled={selected >= game.moves.length - 1} aria-label={t("下一步", "Next move")}>›</button></div>{analysisFocus !== null && focusInsight?.better_move && <div className="board-coaching-note" role="status"><span>{t("从这个局面比较", "Compare from this position")}</span><b>{focusInsight.actual_move} <i aria-hidden="true">→</i> {focusInsight.better_move}</b><button type="button" onClick={() => selectPly(analysisFocus)}>{t("看实战落子后", "Show played move")}</button></div>}</section>
      <section className="notation-column" aria-label={issueCount ? t(`${issueCount} 步需要留意`, `${issueCount} move${issueCount === 1 ? "" : "s"} need attention`) : t("棋谱走法", "Game moves")}><MoveList moves={game.moves} selected={selected} onSelect={(ply) => selectPly(ply, true)} classes={game.analysis ? classifyGame(game) : undefined} /></section></div>
    {drawer !== null && game.moves[drawer] && <MoveDrawer game={game} move={game.moves[drawer]} onClose={() => setDrawer(null)} onChoose={(san, forceRaw) => choose.mutate({ ply: drawer, san, forceRaw })} busy={choose.isPending} error={chooseError || undefined} onTruncate={(fromPly) => truncate.mutate(fromPly)} truncateBusy={truncate.isPending} truncateError={truncateError || undefined} />}
    <AddMoveForm game={game} onAdd={(san) => addMove.mutate(san)} busy={addMove.isPending} error={addMoveError || undefined} open={addMoveOpen} onToggle={setAddMoveOpen} /></div>
    <header className="workspace-head workspace-head-below"><div><p className="step-label">{game.status === "review" ? t("第一步 · 校对", "Step 1 · Review") : game.status === "analyzing" ? t("第二步 · 分析中", "Step 2 · Analyzing") : game.analysis ? t("复盘", "Review") : t("已确认", "Confirmed")}</p><h1>{game.white_name || t("待确认白方", "Confirm White")}{game.white_rating !== null && <span> ({game.white_rating})</span>} <span>vs</span> {game.black_name || t("待确认黑方", "Confirm Black")}{game.black_rating !== null && <span> ({game.black_rating})</span>}</h1>{(game.event_name || game.round_label || game.board_label) && <p>{[game.event_name, game.round_label && t(`第 ${game.round_label} 轮`, `Round ${game.round_label}`), game.board_label && t(`${game.board_label} 号桌`, `Board ${game.board_label}`)].filter(Boolean).join(" · ")}</p>}<p>{game.event_date || t("日期未填", "Date not entered")} · {game.result === "*" ? t("结果未知 / 未完赛", "Unknown / unfinished") : game.result}</p></div><details className="game-menu"><summary aria-label={t("打开棋谱菜单", "Open game menu")}>•••</summary><div><button type="button" onClick={onNew}>{t("新拍一盘", "Scan a new game")}</button>{recent.filter((item) => item.id !== game.id).slice(0, 6).map((item) => <button type="button" key={item.id} onClick={() => onPickRecent(item.id)}>{item.label}<small>{formatCompetitionDate(item.competition_date, language)}</small></button>)}</div></details></header>
    {game.scan_warning && <section className="scan-warning" role="status"><b>{t("识别提醒", "Recognition note")}</b><p>{language === "zh" ? game.scan_warning : "Some pages or moves could not be read cleanly. The game was still assembled as an editable scoresheet: yellow moves are best-effort guesses, and chain-break points are marked. Check them against the original photos."}</p></section>}
    <GameMetaReview game={game} /><OriginalPhotos images={game.images} />
    {game.status === "review" && <section className="confirm-bar"><div><b>{canConfirm ? t("可以确认棋谱", "Ready to confirm") : !game.names_confirmed || !game.white_name || !game.black_name ? t("先确认选手姓名", "Confirm player names first") : t("先处理红色走法", "Resolve red moves first")}</b><p>{t("确认后才会解锁分析；raw 纸面原文不会被改写。", "Analysis unlocks after confirmation; the raw written text is never overwritten.")}</p></div><button className="primary" type="button" disabled={!canConfirm || confirm.isPending} onClick={() => confirm.mutate()}>{confirm.isPending ? t("确认中…", "Confirming…") : t("确认棋谱无误", "Confirm scoresheet")}</button>{confirm.data?.error && <p className="inline-error">{apiError(confirm.data.error, language, confirm.data.error, "The scoresheet could not be confirmed.")}</p>}</section>}
    {(game.status === "confirmed" || game.status === "analyzed") && <section className="analysis-launch"><div><p className="step-label">{t("第二步 · 手动分析", "Step 2 · Manual analysis")}</p><h2>{game.analysis ? t("重新运行 Stockfish", "Run Stockfish again") : t("棋谱已确认", "Scoresheet confirmed")}</h2><p>{t("点击后在服务器后台运行；你可以离开页面，最多两盘同时分析。", "Runs in the background after you tap. You can leave the page; up to two games analyze at once.")}</p></div><button className="primary" type="button" onClick={startAnalysis} disabled={start.isPending}>{start.isPending ? t("正在排队…", "Queuing…") : game.analysis ? t("重新分析", "Analyze again") : game.analysis_progress > 0 ? t("继续分析", "Continue analysis") : t("开始分析", "Start analysis")}</button></section>}
    {game.status === "analyzing" && <section className={cx("analysis-running", game.analysis_stale && "stale")} role="status"><div className="analysis-orbit"><span /></div><div><b>{game.analysis_retry_count > 0 ? t("Stockfish 正在自动恢复", "Stockfish is resuming automatically") : t("Stockfish 正在后台分析", "Stockfish is analyzing in the background")}</b><p>{language === "zh" ? (game.analysis_message || "已进入后台队列") : "In the background queue"} · {game.analysis_progress}%</p><small>{game.analysis_retry_count > 0 ? t("已保存完成的进度；服务端会自动继续，不需要你操作。", "Completed progress is saved; the server will continue automatically.") : t("可以离开这个页面，回来后会看到最新进度。", "You can leave this page and return to the latest progress.")}</small></div><div className="progress-track"><i style={{ width: `${game.analysis_progress}%` }} /></div></section>}
    {game.status === "analyzed" && game.analysis_completed_unseen && <section className="completion-banner" role="status"><div><b>{t("分析完成", "Analysis complete")}</b><p>{t("评估曲线和复盘建议已经准备好。", "The evaluation chart and review notes are ready.")}</p></div><button type="button" onClick={() => acknowledge.mutate()}>{t("知道了", "Got it")}</button></section>}
    {(runError || game.analysis_error) && <div className="analysis-error retry-box" role="alert"><p>{runError || (language === "zh" ? game.analysis_error : "Analysis stopped before completion.")}</p>{game.status !== "analyzing" && <button type="button" onClick={startAnalysis} disabled={start.isPending}>{t("重新分析", "Retry analysis")}</button>}</div>}
    {game.analysis && <AnalysisView game={game} selected={selected} onJump={jumpBeforeMove} />}{!game.analysis && game.confirmed_at && game.status !== "analyzing" && <ExportControls game={game} />}
  </main>;
}
type AppTab = "import" | "analysis" | "player";

function BottomNav({ active, onSelect }: { active: AppTab; onSelect: (tab: AppTab) => void }) {
  const { language, setLanguage, t } = useLanguage();
  const playerName = usePlayerName();
  const items: Array<{ id: AppTab; label: string; icon: string }> = [{ id: "import", label: t("导入", "Import"), icon: "⇩" }, { id: "analysis", label: t("分析", "Analysis"), icon: "⌁" }, { id: "player", label: playerName, icon: "♙" }];
  return <nav className="bottom-nav" aria-label={t("主导航", "Main navigation")}>
    {items.map((item) => <button type="button" key={item.id} className={cx("nav-tab", active === item.id && "active")} onClick={() => onSelect(item.id)} aria-label={item.label}><i aria-hidden="true">{item.icon}</i><span>{item.label}</span></button>)}
    <div className="nav-language" role="group" aria-label={t("界面语言", "Interface language")}>
      <button type="button" className={language === "zh" ? "active" : ""} onClick={() => setLanguage("zh")} aria-pressed={language === "zh"} aria-label="中文">中</button>
      <button type="button" className={language === "en" ? "active" : ""} onClick={() => setLanguage("en")} aria-pressed={language === "en"} aria-label="English">EN</button>
    </div>
  </nav>;
}

function RecordsView({ recent, groups, onOpen }: { recent: Workspace["recent"]; groups: Workspace["groups"]; onOpen: (id: number) => void }) {
  const { language, t } = useLanguage();
  const queryClient = useQueryClient(); const [groupName, setGroupName] = useState(""); const [groupError, setGroupError] = useState(""); const [deleteArmed, setDeleteArmed] = useState<number | null>(null);
  const createGroup = useMutation({ mutationFn: () => api.createGameGroup({ name: groupName.trim() }), onSuccess: async (result) => { if (result.ok) { setGroupName(""); setGroupError(""); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); } } });
  const assignGroup = useMutation({ mutationFn: ({ gameId, groupId }: { gameId: number; groupId: number | null }) => api.assignGameGroup({ game_id: gameId, group_id: groupId }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workspace"] }) });
  const deleteGame = useMutation({ mutationFn: (gameId: number) => api.deleteGame({ game_id: gameId }), onSuccess: async (result) => { if (result.ok) { setDeleteArmed(null); await queryClient.invalidateQueries({ queryKey: ["workspace"] }); } } });
  const statusLabel = (status: string) => status === "analyzed" ? t("已完成", "Complete") : status === "analyzing" ? t("分析中", "Analyzing") : status === "confirmed" ? t("待分析", "Ready to analyze") : t("待确认", "Needs review");
  const renderRecord = (item: Workspace["recent"][number]) => <article className="record-item" key={item.id}><button className="record-open" type="button" onClick={() => onOpen(item.id)} aria-label={t(`打开 ${item.label}`, `Open ${item.label}`)}><div><b>{item.label}</b><span>{formatCompetitionDate(item.competition_date, language)} · {t(`原图 ${item.image_count} 张`, `${item.image_count} source photo${item.image_count === 1 ? "" : "s"}`)}</span></div><em>{statusLabel(item.status)}</em></button><div className="record-tools"><label><span>{t("分组", "Group")}</span><select aria-label={t(`${item.label} 的分组`, `Group for ${item.label}`)} value={item.group_id ?? ""} disabled={assignGroup.isPending} onChange={(event) => assignGroup.mutate({ gameId: item.id, groupId: event.target.value ? Number(event.target.value) : null })}><option value="">{t("未分组", "Ungrouped")}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label><button className="delete-trigger" type="button" onClick={() => setDeleteArmed(item.id)}>{t("删除", "Delete")}</button></div>{deleteArmed === item.id && <div className="delete-confirm" role="alert"><div><b>{t("删除整盘棋谱？", "Delete this game?")}</b><p>{t("原始照片、走法和分析都会一起删除，无法恢复。", "Original photos, moves, and analysis will be permanently deleted.")}</p></div><div><button type="button" onClick={() => setDeleteArmed(null)}>{t("取消", "Cancel")}</button><button className="danger" type="button" disabled={deleteGame.isPending} onClick={() => deleteGame.mutate(item.id)}>{deleteGame.isPending ? t("正在删除…", "Deleting…") : t("确认删除", "Delete")}</button></div>{deleteGame.data && !deleteGame.data.ok && <p className="inline-error">{apiError(deleteGame.data.error, language, "删除失败。", "Delete failed.")}</p>}</div>}</article>;
  const sections = [...groups.map((group) => ({ id: `group-${group.id}`, title: group.name, rows: recent.filter((item) => item.group_id === group.id) })), { id: "ungrouped", title: t("未分组", "Ungrouped"), rows: recent.filter((item) => item.group_id === null) }];
  return <section className="profile-records" aria-labelledby="game-records-title"><p className="step-label">{t("棋谱档案", "Scoresheet archive")}</p><h2 id="game-records-title">{t("比赛记录", "Game records")}</h2><p className="page-lead">{t("按比赛日期排序。可为一次比赛建立分组，原始记分纸会随棋谱保存。", "Sorted by game date. Group games from the same event; original scoresheets stay attached.")}</p><form className="group-creator" onSubmit={(event) => { event.preventDefault(); if (!groupName.trim()) { setGroupError(t("先给分组起个名字。", "Enter a group name first.")); return; } setGroupError(""); createGroup.mutate(); }}><label htmlFor="new-group">{t("新建分组", "New group")}</label><div><input id="new-group" {...FIELDS.createGameGroup.name} value={groupName} onChange={(event) => setGroupName(event.target.value)} placeholder={t("例如：州赛 · 2026 秋季", "Example: State Championship · Fall 2026")} /><button type="submit" disabled={createGroup.isPending}>{createGroup.isPending ? t("创建中…", "Creating…") : t("创建", "Create")}</button></div>{groupError && <p className="inline-error">{groupError}</p>}<small>{t("适合把同一次比赛的多盘棋放在一起。", "Use groups to collect games from the same event.")}</small></form>
    {recent.length || groups.length ? <div className="record-groups">{sections.map((section) => <section className="record-group" key={section.id}><header><h3>{section.title}</h3><span>{t(`${section.rows.length} 盘`, `${section.rows.length} game${section.rows.length === 1 ? "" : "s"}`)}</span></header><div className="record-list">{section.rows.length ? section.rows.map(renderRecord) : <p className="group-empty">{t("还没有棋谱。可用每盘右侧的分组选择加入。", "No games yet. Use each game's group selector to add one.")}</p>}</div></section>)}</div> : <p className="empty-note">{t("还没有棋谱。先从“导入”拍一张记分纸。", "No scoresheets yet. Start in Import and photograph one.")}</p>}
  </section>;
}

function ArchiveBackup({ gameCount }: { gameCount: number }) {
  const { language, t } = useLanguage();
  const [message, setMessage] = useState("");
  const backup = useMutation({
    mutationFn: async () => {
      setMessage(t("正在整理棋谱和原图…", "Preparing games and source photos…"));
      const archive = await api.exportArchive({});
      if (!archive.ok || !archive.manifest_text || !archive.filename) throw new Error(apiError(archive.error, language, "备份没有生成。", "The backup could not be created."));
      const encoder = new TextEncoder();
      const entries: Array<{ name: string; bytes: Uint8Array }> = [{ name: "archive.json", bytes: encoder.encode(archive.manifest_text) }];
      for (let index = 0; index < archive.images.length; index++) {
        const image = archive.images[index];
        if (!image) continue;
        setMessage(t(`正在保存原图 ${index + 1}/${archive.images.length}…`, `Saving source photo ${index + 1}/${archive.images.length}…`));
        const response = await fetch(image.url);
        if (!response.ok) throw new Error(t("有一张原图暂时无法下载，请再试一次。", "One source photo could not be downloaded. Try again."));
        entries.push({ name: image.filename, bytes: new Uint8Array(await response.arrayBuffer()) });
      }
      saveBlob(createZip(entries), archive.filename);
      return { games: gameCount, photos: archive.images.length };
    },
    onSuccess: (result) => setMessage(t(`已下载：${result.games} 盘棋、${result.photos} 张原图和全部分析`, `Downloaded ${result.games} games, ${result.photos} source photos, and all analyses`)),
    onError: (error) => setMessage(error instanceof Error ? error.message : t("备份没有生成。", "The backup could not be created.")),
  });
  return <section className="archive-backup"><div><b>{t("备份全部棋谱", "Back up all games")}</b><p>{t("下载一个 ZIP，包含棋谱、原始照片和分析。", "Download one ZIP with games, source photos, and analyses.")}</p></div><button type="button" disabled={!gameCount || backup.isPending} onClick={() => backup.mutate()}>{backup.isPending ? t("正在整理…", "Preparing…") : t("下载备份", "Download backup")}</button>{message && <p className={cx("archive-status", backup.isError && "error")} role="status">{message}</p>}</section>;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[character] ?? character));
}

function exportAnalysisChart(game: Game) {
  const values = game.analysis?.plies.map((ply) => ply.mate !== null ? (ply.mate > 0 ? 15 : -15) : (ply.eval_cp ?? 0) / 100) ?? [];
  if (values.length < 2) return "";
  const extent = Math.max(2, ...values.map((value) => Math.abs(value)));
  const points = values.map((value, index) => {
    const x = 16 + (index / Math.max(1, values.length - 1)) * 608;
    const y = 12 + ((extent - value) / (extent * 2)) * 146;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  return `<svg class="evaluation-chart" viewBox="0 0 640 170" role="img" aria-label="Evaluation trend"><line x1="16" y1="85" x2="624" y2="85"/><polyline points="${points}"/></svg>`;
}

function exportInsightCards(items: Insight[], language: Language, label: string) {
  if (!items.length) return "";
  return `<section class="insights"><h2>${escapeHtml(label)}</h2><div>${items.map((item) => {
    const title = language === "zh" ? item.title_zh : item.title_en;
    const detail = language === "zh" ? item.detail_zh : item.detail_en;
    const comparison = item.actual_move && item.better_move
      ? `<p class="comparison"><span>${escapeHtml(text(language, "实战", "Played"))} <b>${escapeHtml(item.actual_move)}</b></span><i>→</i><span>${escapeHtml(text(language, "更好", "Better"))} <b>${escapeHtml(item.better_move)}</b></span></p>`
      : "";
    const line = item.best_line?.length ? `<p class="line"><span>${escapeHtml(text(language, "引擎主线", "Engine line"))}</span> ${escapeHtml(item.best_line.join(" "))}</p>` : "";
    return `<article><header><b>${escapeHtml(title)}</b>${item.loss_pawns !== undefined ? `<small>−${item.loss_pawns.toFixed(1)}</small>` : ""}</header>${comparison}<p>${escapeHtml(detail)}</p>${line}<button type="button" data-jump="${item.ply_index}">${escapeHtml(text(language, "在棋盘上看落子前局面", "View the position before this move"))}</button></article>`;
  }).join("")}</div></section>`;
}

function createGameReviewHtml(game: Game, language: Language, playerName: string) {
  const analysis = game.analysis;
  if (!analysis) return "";
  const labels = {
    start: text(language, "初始局面", "Starting position"),
    previous: text(language, "上一步", "Previous move"),
    next: text(language, "下一步", "Next move"),
    flip: text(language, "翻转棋盘", "Flip board"),
    whiteView: text(language, "白方视角", "White's view"),
    blackView: text(language, "黑方视角", "Black's view"),
    position: text(language, "当前棋盘局面", "Current board position"),
  };
  const payload = {
    initialFen: INITIAL_CHESS_FEN,
    initialFlipped: analysis.player_side === "b",
    labels,
    moves: game.moves.map((move) => ({ n: move.move_number, c: move.color, san: move.adopted, fen: move.fen_after, uci: move.uci })),
  };
  const serialized = JSON.stringify(payload).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const moveRows = Array.from({ length: Math.ceil(game.moves.length / 2) }, (_, index) => {
    const white = game.moves[index * 2]; const black = game.moves[index * 2 + 1];
    return `<div class="move-row"><span>${index + 1}</span>${white ? `<button type="button" data-position="${white.ply_index + 1}">${escapeHtml(white.adopted)}</button>` : "<i></i>"}${black ? `<button type="button" data-position="${black.ply_index + 1}">${escapeHtml(black.adopted)}</button>` : "<i></i>"}</div>`;
  }).join("");
  const summary = language === "zh" ? analysis.summary_zh : analysis.summary_en;
  const title = `${game.white_name} vs ${game.black_name}`;
  const date = game.event_date || text(language, "日期未填", "Date not entered");
  const improvements = exportInsightCards(analysis.improvements, language, analysis.player_side ? text(language, `${playerName} 需要细看的关键失误`, `${playerName}'s key mistakes to study`) : text(language, "关键失误与改进", "Key mistakes and improvements"));
  const highlights = exportInsightCards(analysis.highlights, language, text(language, "值得保留的好习惯", "Good decisions to keep"));
  return `<!doctype html>
<html lang="${language === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · ${escapeHtml(text(language, "棋局复盘", "Game review"))}</title>
<style>
:root{color-scheme:dark;--bg:#0b101a;--surface:#111927;--surface2:#151f2d;--text:#e7edf7;--dim:#98a5b8;--line:#2b394d;--green:#8bf0b5;--yellow:#ffd979;--blue:#83b7ff}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif}button{font:inherit;color:inherit}main{width:min(980px,100%);margin:auto;padding:28px 16px 60px}.hero{padding:5px 0 22px;border-bottom:1px solid var(--line)}.hero small{color:var(--green);font-weight:750}.hero h1{margin:7px 0 5px;font-size:clamp(27px,7vw,46px);line-height:1.08;letter-spacing:-.035em}.hero h1 i{color:var(--dim);font-size:.5em;font-style:normal;font-weight:500;text-transform:uppercase}.hero p{margin:0;color:var(--dim)}.review-grid{display:grid;grid-template-columns:minmax(300px,430px) minmax(260px,1fr);gap:24px;align-items:start;margin-top:24px}.board-panel{position:sticky;top:16px}.board-toolbar{min-height:40px;display:flex;align-items:center;justify-content:space-between;gap:12px}.board-toolbar span{color:var(--dim);font-size:12px;font-weight:700}.board-toolbar button,.navigation button{min-height:38px;border:1px solid #42526a;border-radius:8px;background:#172333;padding:7px 11px}.board{display:grid;grid-template-columns:repeat(8,1fr);aspect-ratio:1;border:3px solid #9ca79d;border-radius:6px;overflow:hidden;background:#9ca79d}.square{position:relative;display:grid;place-items:center;aspect-ratio:1}.light{background:#e7e5d8}.dark{background:#66816d}.square.last:after{content:"";position:absolute;inset:2px;border:3px solid #f6cf55;border-radius:3px;background:rgba(255,220,93,.2)}.piece{position:relative;z-index:2;width:92%;height:92%;filter:drop-shadow(0 1.5px 1px rgba(0,0,0,.34))}.piece svg{width:100%;height:100%;display:block}.piece g{stroke-width:1.55;stroke-linecap:round;stroke-linejoin:round}.piece.white g{fill:#f7f3e7;stroke:#263128;color:#38423a}.piece.black g{fill:#152019;stroke:#080d0a;color:#d4ddd1}.piece .detail{fill:none;stroke:currentColor;stroke-width:1.35}.piece .detail-fill{fill:currentColor;stroke:none}.coord{position:absolute;z-index:3;font:800 9px/1 ui-monospace,monospace;color:#334239}.coord.file{right:3px;bottom:2px}.coord.rank{left:3px;top:3px}.dark .coord{color:#f1f3ea;text-shadow:0 1px 1px #000}.navigation{display:grid;grid-template-columns:48px 1fr 48px;gap:8px;align-items:center;margin-top:10px}.navigation button{font-size:23px;padding:0}.navigation button:disabled{opacity:.35}.position-label{text-align:center}.position-label b,.position-label span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.position-label b{font:700 15px/1.4 ui-monospace,monospace}.position-label span{color:var(--dim);font-size:10px}.notation h2,.summary h2,.insights h2{margin:0 0 10px;font-size:18px}.move-list{max-height:520px;overflow:auto;border-top:1px solid var(--line)}.move-head,.move-row{display:grid;grid-template-columns:36px 1fr 1fr;gap:7px;align-items:center}.move-head{min-height:35px;color:var(--dim);font-size:10px}.move-row{min-height:48px;border-top:1px solid rgba(43,57,77,.72)}.move-row>span{color:var(--dim);font:11px ui-monospace,monospace;text-align:center}.move-row button{height:36px;min-width:0;overflow:hidden;border:1px solid #29364a;border-radius:8px;background:#111925;font:650 13px ui-monospace,monospace;text-overflow:ellipsis;white-space:nowrap;text-align:left;padding:0 10px}.move-row button.active{border-color:var(--green);background:#162a23;color:var(--green)}.analysis{margin-top:34px;padding-top:25px;border-top:1px solid var(--line)}.analysis-heading{display:flex;align-items:end;justify-content:space-between;gap:12px}.analysis-heading small{color:var(--dim);font:10px ui-monospace,monospace}.evaluation-chart{display:block;width:100%;height:auto;margin:14px 0 18px;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}.evaluation-chart line{stroke:#526174;stroke-width:1}.evaluation-chart polyline{fill:none;stroke:var(--blue);stroke-width:3;stroke-linejoin:round}.summary{padding:16px;border:1px solid var(--line);border-radius:11px;background:var(--surface)}.summary h2{color:var(--yellow);font-size:13px}.summary p{margin:0;color:#d6deea;line-height:1.65}.insights{margin-top:26px}.insights>div{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.insights article{padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}.insights article header{display:flex;justify-content:space-between;gap:10px}.insights article header>b{color:var(--yellow)}.insights article header small{color:#ffabb0}.insights article>p{color:var(--dim);font-size:13px;line-height:1.55}.comparison{display:grid;grid-template-columns:1fr auto 1fr;gap:8px;padding:10px;border-radius:8px;background:#0b121d}.comparison span{display:grid;gap:3px;color:var(--dim);font-size:9px}.comparison b{color:#ffb0b4;font:700 15px ui-monospace,monospace}.comparison span:last-child b{color:var(--green)}.comparison i{align-self:center;color:var(--dim);font-style:normal}.line{font:11px/1.5 ui-monospace,monospace}.line span{color:var(--text)}.insights button{min-height:38px;padding:7px 0;border:0;background:transparent;color:var(--blue);font-size:12px;font-weight:700;text-align:left}@media(max-width:720px){main{padding-top:18px}.review-grid{grid-template-columns:1fr;gap:22px}.board-panel{position:static}.move-list{max-height:360px}.insights>div{grid-template-columns:1fr}}@media(prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f6f8;--surface:#fff;--surface2:#edf1f5;--text:#152030;--dim:#5e6b7d;--line:#ccd4de;--green:#176d45;--yellow:#8a6310;--blue:#225f9e}.board-toolbar button,.navigation button,.move-row button{background:#fff}.summary,.insights article{box-shadow:0 4px 16px rgba(24,35,49,.06)}}@media print{.board-panel{position:static}.board-toolbar button,.navigation{display:none}.review-grid{grid-template-columns:320px 1fr}.move-list{max-height:none;overflow:visible}.insights article{break-inside:avoid}}
</style></head><body><main><header class="hero"><small>${escapeHtml(date)} · ${escapeHtml(game.result)}</small><h1>${escapeHtml(game.white_name)} <i>vs</i> ${escapeHtml(game.black_name)}</h1><p>${escapeHtml(text(language, `${game.moves.length} 个半回合 · 完整棋谱与 Stockfish 复盘`, `${game.moves.length} plies · full notation and Stockfish review`))}</p></header><section class="review-grid"><div class="board-panel"><div class="board-toolbar"><span id="view-label"></span><button id="flip" type="button">↻ ${escapeHtml(labels.flip)}</button></div><div id="board" class="board" aria-label="${escapeHtml(labels.position)}"></div><div class="navigation"><button id="previous" type="button" aria-label="${escapeHtml(labels.previous)}">‹</button><div class="position-label"><b id="position-title"></b><span id="position-detail"></span></div><button id="next" type="button" aria-label="${escapeHtml(labels.next)}">›</button></div></div><section class="notation"><h2>${escapeHtml(text(language, "完整棋谱", "Full notation"))}</h2><div class="move-list"><div class="move-head"><span>#</span><span>${escapeHtml(text(language, "白方", "White"))}</span><span>${escapeHtml(text(language, "黑方", "Black"))}</span></div>${moveRows}</div></section></section><section class="analysis"><div class="analysis-heading"><h2>${escapeHtml(analysis.player_side ? text(language, `${playerName} 复盘总结`, `${playerName}'s review summary`) : text(language, "复盘总结", "Review summary"))}</h2><small>${escapeHtml(analysis.engine)} · d${analysis.depth}</small></div>${exportAnalysisChart(game)}<div class="summary"><h2>${escapeHtml(text(language, "结论", "Summary"))}</h2><p>${escapeHtml(summary)}</p></div>${improvements}${highlights}</section></main><script id="review-data" type="application/json">${serialized}</script><script>
(function(){var data=JSON.parse(document.getElementById('review-data').textContent);var current=0;var flipped=data.initialFlipped;var files='abcdefgh';var board=document.getElementById('board');var prev=document.getElementById('previous');var next=document.getElementById('next');var title=document.getElementById('position-title');var detail=document.getElementById('position-detail');var view=document.getElementById('view-label');
var shapes={p:'<circle cx="22.5" cy="12.2" r="6.2"/><path d="M17.7 18.1h9.6c-.2 5 2.6 9.3 5.1 13.8H12.6c2.5-4.5 5.3-8.8 5.1-13.8Z"/><path d="M12.5 32h20v4.2h-20z"/>',r:'<path d="M10.3 6.4h5.4v5h4.1v-5h5.4v5h4.1v-5h5.4v9.3l-3.4 3.1H13.7l-3.4-3.1V6.4Z"/><path d="M15.1 18.8h14.8l1.7 14.4H13.4l1.7-14.4Z"/><path d="M12.2 33.2h20.6v3H12.2z"/>',n:'<path d="M13.2 33.2c.5-4.6 2.5-8.8 6.1-12l-4.2-.8-4 1.8-3-3 3.7-4.4 6.5-3.2-1-5.7 5.1 4.2 3.5-5.2 1.8 7.9c2.8 1.3 4.8 3.2 5.9 5.7l3 .5-3.1 2.3 2.3 2.2-3.5 1.5 1.9 2.6-4.4.5c-.8 2.3-1.7 4.2-3 5.8H13.2Z"/><path class="detail" d="M11 18.9c2.3.2 4.4-.1 6.3-.9m-7.4 1.5 5.2.9m2.7-7.3c2-.4 4.1-.1 5.8.8m6.1 1.2c1.3 3.7.9 8.2-1.4 12.1M16 24.5c2.3 1 4.5 2.9 5.8 5.7"/><circle class="detail-fill" cx="19.5" cy="14.6" r="1.15"/><circle class="detail-fill" cx="11.7" cy="17.2" r=".75"/><path d="M12.5 33.2h20v3h-20z"/>',b:'<path d="M22.5 5.1c5 4.3 7.7 7.9 7.7 11.2 0 3.1-1.7 5.8-4.4 7.2l4.5 9.7H14.7l4.5-9.7a8 8 0 0 1-4.4-7.2c0-3.3 2.7-6.9 7.7-11.2Z"/><path class="detail" d="m25.6 10.3-6.4 9.4"/><path d="M13.1 33.2h18.8v3H13.1z"/>',q:'<circle cx="9.8" cy="9" r="2.3"/><circle cx="18.1" cy="6.3" r="2.3"/><circle cx="26.9" cy="6.3" r="2.3"/><circle cx="35.2" cy="9" r="2.3"/><path d="m10.7 11.1 4.6 18.2h14.4l4.6-18.2-7.5 8.1-4.3-10.8-4.3 10.8-7.5-8.1Z"/><path d="M14.4 29.3h16.2l1.5 4.3H12.9l1.5-4.3Z"/><path d="M12.3 33.6h20.4v2.6H12.3z"/>',k:'<path d="M20.6 2.8h3.8l-.5 4.1h4.2v3.7h-4.2l.5 4.2h-3.8l.5-4.2h-4.2V6.9h4.2l-.5-4.1Z"/><circle cx="22.5" cy="16.7" r="2.2"/><path d="M16.8 18.5h11.4l2.3 3.3-2.2 2.4H16.7l-2.2-2.4 2.3-3.3Z"/><path d="M18 24.2h9c-.4 3.1.8 6.1 3.5 9H14.5c2.7-2.9 3.9-5.9 3.5-9Z"/><path class="detail" d="M16.7 24.2h11.6"/><path d="M12.5 33.2h20v3h-20z"/>'};var base='<path d="M11.5 36.2h22l2.6 3.8H8.9l2.6-3.8Z"/><path d="M9.2 40h26.6v2.7H9.2z"/>';
function pieceSvg(code){var side=code===code.toUpperCase()?'white':'black';return '<span class="piece '+side+'"><svg viewBox="0 0 45 45" aria-hidden="true"><g>'+shapes[code.toLowerCase()]+base+'</g></svg></span>'}function cells(fen){var out=[];var rows=(fen.split(' ')[0]||'').split('/');rows.forEach(function(row){row.split('').forEach(function(token){var n=Number(token);if(n>=1&&n<=8){for(var i=0;i<n;i++)out.push(null)}else out.push(token)})});while(out.length<64)out.push(null);return out.slice(0,64)}
function render(){var move=current>0?data.moves[current-1]:null;var fen=move?move.fen:data.initialFen;var pieces=cells(fen);var order=Array.from({length:64},function(_,i){return flipped?63-i:i});board.innerHTML='';order.forEach(function(index){var file=index%8;var rank=Math.floor(index/8);var square=files[file]+String(8-rank);var el=document.createElement('div');el.className='square '+(((file+rank)%2)?'dark':'light')+(move&&(square===move.uci.slice(0,2)||square===move.uci.slice(2,4))?' last':'');if(pieces[index])el.innerHTML=pieceSvg(pieces[index]);var showFile=flipped?rank===0:rank===7;var showRank=flipped?file===7:file===0;if(showFile)el.insertAdjacentHTML('beforeend','<small class="coord file">'+files[file]+'</small>');if(showRank)el.insertAdjacentHTML('beforeend','<small class="coord rank">'+String(8-rank)+'</small>');board.appendChild(el)});title.textContent=move?String(move.n)+(move.c==='w'?'.':'...')+move.san:data.labels.start;detail.textContent=move?String(current)+' / '+String(data.moves.length):'0 / '+String(data.moves.length);view.textContent=flipped?data.labels.blackView:data.labels.whiteView;prev.disabled=current===0;next.disabled=current===data.moves.length;document.querySelectorAll('[data-position]').forEach(function(button){button.classList.toggle('active',Number(button.dataset.position)===current)})}
prev.addEventListener('click',function(){current=Math.max(0,current-1);render()});next.addEventListener('click',function(){current=Math.min(data.moves.length,current+1);render()});document.getElementById('flip').addEventListener('click',function(){flipped=!flipped;render()});document.querySelectorAll('[data-position]').forEach(function(button){button.addEventListener('click',function(){current=Number(button.dataset.position);render();if(window.innerWidth<721)board.scrollIntoView({behavior:'smooth',block:'center'})})});document.querySelectorAll('[data-jump]').forEach(function(button){button.addEventListener('click',function(){current=Math.max(0,Number(button.dataset.jump));render();board.scrollIntoView({behavior:'smooth',block:'center'})})});render()})();
</script></body></html>`;
}

function eventMoves(game: EventGame) {
  const rows: string[] = [];
  for (let index = 0; index < game.moves.length; index += 2) {
    const white = game.moves[index]; const black = game.moves[index + 1];
    if (white) rows.push(`${white.move_number}. ${white.san}${black ? ` ${black.san}` : ""}`);
  }
  return rows.join(" ");
}
function playerOutcome(game: EventGame, language: Language, playerName: string) {
  if (game.result === "1/2-1/2") return text(language, "和棋", "Draw");
  if (game.result === "*") return text(language, "结果待确认", "Result pending");
  const playerWhite = playerNamePattern(playerName).test(game.white_name);
  const won = (playerWhite && game.result === "1-0") || (!playerWhite && game.result === "0-1");
  return won ? text(language, "胜", "Win") : text(language, "负", "Loss");
}
function createEventHtml(data: EventPage, language: Language, playerName: string) {
  const title = `Tournament recap · ${data.event_date}`;
  const games = data.games.map((game, index) => {
    const analysis = game.analysis;
    const summary = analysis ? (language === "zh" ? analysis.summary_zh : analysis.summary_en) : text(language, "这盘棋的 Stockfish 分析尚未完成。", "Stockfish analysis is not complete for this game yet.");
    const improvements = analysis?.improvements.slice(0, 4).map((item) => `<li><b>${escapeHtml(language === "zh" ? item.title_zh : item.title_en)}</b>${item.actual_move && item.better_move ? `<span>${escapeHtml(text(language, `实战 ${item.actual_move} → 更好 ${item.better_move}`, `Played ${item.actual_move} → Better ${item.better_move}`))}</span>` : ""}<p>${escapeHtml(language === "zh" ? item.detail_zh : item.detail_en)}</p></li>`).join("") ?? "";
    return `<article class="game"><header><div><small>${escapeHtml(text(language, `第 ${index + 1} 局`, `Round ${index + 1}`))}</small><h2>${escapeHtml(game.white_name)} <i>vs</i> ${escapeHtml(game.black_name)}</h2></div><strong>${escapeHtml(playerOutcome(game, language, playerName))} · ${escapeHtml(game.result)}</strong></header><section class="moves"><h3>${escapeHtml(text(language, "棋谱", "Moves"))}</h3><p>${escapeHtml(eventMoves(game))}</p></section><section class="review"><h3>${escapeHtml(text(language, `${playerName} 复盘`, `${playerName}'s review`))}</h3><p>${escapeHtml(summary)}</p>${improvements ? `<ol>${improvements}</ol>` : ""}</section></article>`;
  }).join("");
  return `<!doctype html><html lang="${language === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>:root{color-scheme:dark;--bg:#0b101a;--surface:#111a27;--text:#e7edf7;--dim:#98a5b8;--line:#2a3749;--green:#8bf0b5;--yellow:#ffd979}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}main{width:min(860px,100%);margin:auto;padding:32px 18px 56px}.hero{padding:10px 0 24px;border-bottom:1px solid var(--line)}.hero small,.game small{color:var(--green);font-weight:750;letter-spacing:.04em}.hero h1{margin:6px 0;font-size:clamp(30px,7vw,52px);letter-spacing:-.04em}.hero p{margin:0;color:var(--dim)}.game{padding:26px 0;border-bottom:1px solid var(--line)}.game header{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}.game h2{margin:5px 0 0;font-size:clamp(20px,4vw,28px)}.game h2 i{color:var(--dim);font-size:.6em;font-style:normal;font-weight:500;text-transform:uppercase}.game header strong{color:var(--green);white-space:nowrap}.game section{margin-top:20px}.game h3{margin:0 0 8px;font-size:13px;color:var(--yellow)}.moves p{margin:0;padding:14px;background:var(--surface);border:1px solid var(--line);border-radius:10px;font:600 13px/1.9 ui-monospace,SFMono-Regular,monospace}.review>p{margin:0;color:#d6deea;line-height:1.65}.review ol{margin:14px 0 0;padding:0;list-style:none;display:grid;gap:10px}.review li{padding:12px 14px;background:var(--surface);border:1px solid var(--line);border-radius:10px}.review li>b{display:block;color:var(--yellow)}.review li>span{display:block;margin-top:5px;color:var(--green);font:650 12px ui-monospace,monospace}.review li>p{margin:7px 0 0;color:var(--dim);line-height:1.55;font-size:13px}@media print{body{background:white;color:#111}.hero,.game{border-color:#bbb}.moves p,.review li{background:white;border-color:#bbb}.hero p,.review>p,.review li>p{color:#333}.game{break-inside:avoid}}</style></head><body><main><section class="hero"><small>${escapeHtml(playerName.toUpperCase())} · ${escapeHtml(data.event_date)}</small><h1>Tournament recap</h1><p>${escapeHtml(text(language, `${data.games.length} 局比赛 · 棋谱与关键复盘`, `${data.games.length} games · scoresheets and key review notes`))}</p></section>${games}</main></body></html>`;
}

function EventPageView({ eventDate, onBack, onOpen }: { eventDate: string; onBack: () => void; onOpen: (id: number) => void }) {
  const { language, t } = useLanguage();
  const playerName = usePlayerName();
  const event = useQuery({ queryKey: ["event-page", eventDate], queryFn: () => api.getEventPage({ event_date: eventDate, expected_count: 3 }) });
  const [message, setMessage] = useState("");
  if (event.isPending) return <main className="event-page loading-page" role="status"><span className="spinner large" />{t("正在整理三盘棋…", "Preparing the three games…")}</main>;
  if (event.error) return <main className="event-page simple-page"><button className="event-back" type="button" onClick={onBack}>‹ {t(`返回 ${playerName}`, `Back to ${playerName}`)}</button><p className="inline-error">{t("比赛页面暂时没有打开。", "The event page could not be opened.")}</p></main>;
  const data = event.data;
  const download = () => {
    if (!data.complete) { setMessage(t(`当前找到 ${data.games.length}/3 盘，请先确认三盘日期都是 ${eventDate}。`, `Found ${data.games.length}/3 games. Confirm that all three games use the date ${eventDate}.`)); return; }
    saveBlob(new Blob([createEventHtml(data, language, playerName)], { type: "text/html;charset=utf-8" }), `tournament-recap-${eventDate}.html`);
    setMessage(t("三盘棋已导出为一个 HTML 页面。", "All three games were exported as one HTML page."));
  };
  return <main className="event-page"><button className="event-back" type="button" onClick={onBack}>‹ {t(`返回 ${playerName}`, `Back to ${playerName}`)}</button><header className="event-hero"><div><p className="step-label">{playerName} · {eventDate}</p><h1>Tournament recap</h1><p>{t(`${data.games.length} 盘比赛集中在这一页`, `${data.games.length} games together on one page`)}</p></div><button type="button" className="event-export" onClick={download} disabled={!data.complete}>{t("导出单页 HTML", "Export one-page HTML")}</button></header>{!data.complete && <div className="event-warning" role="alert"><b>{t("还不能导出", "Not ready to export")}</b><p>{t(`目前只找到 ${data.games.length}/3 盘日期为 ${eventDate} 的棋谱。请在每盘“对局信息”里确认比赛日期。`, `Only ${data.games.length}/3 games are dated ${eventDate}. Confirm the game date in each game's details.`)}</p></div>}{message && <p className="event-message" role="status">{message}</p>}<div className="event-games">{data.games.map((game, index) => <article className="event-game" key={game.id}><header><div><span>{t(`第 ${index + 1} 局`, `Game ${index + 1}`)}</span><h2>{game.white_name} <i>vs</i> {game.black_name}</h2></div><b>{playerOutcome(game, language, playerName)} · {game.result}</b></header><div className="event-notation"><span>{t(`${game.moves.length} 步`, `${game.moves.length} plies`)}</span><p>{eventMoves(game)}</p></div>{game.analysis ? <section className="event-review"><h3>{t(`${playerName} 复盘`, `${playerName}'s review`)}</h3><p>{language === "zh" ? game.analysis.summary_zh : game.analysis.summary_en}</p>{game.analysis.improvements.slice(0, 3).map((item, itemIndex) => <div className="event-improvement" key={`${item.ply_index}-${itemIndex}`}><b>{language === "zh" ? item.title_zh : item.title_en}</b>{item.actual_move && item.better_move && <code>{t(`实战 ${item.actual_move} → 更好 ${item.better_move}`, `Played ${item.actual_move} → Better ${item.better_move}`)}</code>}<p>{language === "zh" ? item.detail_zh : item.detail_en}</p></div>)}</section> : <p className="event-analysis-pending">{t("这盘棋的 Stockfish 分析尚未完成；棋谱仍会包含在导出页里。", "Stockfish analysis is not complete; the game will still be included in the exported page.")}</p>}<button className="event-open-game" type="button" onClick={() => onOpen(game.id)}>{t("打开完整棋盘复盘", "Open full board review")} →</button></article>)}</div></main>;
}

function PlayerView({ recent, groups, onOpen, onOpenEvent }: { recent: Workspace["recent"]; groups: Workspace["groups"]; onOpen: (id: number) => void; onOpenEvent: (date: string) => void }) {
  const { t } = useLanguage();
  const playerName = usePlayerName();
  const recapDate = recent.find((game) => game.competition_date && recent.filter((other) => other.competition_date === game.competition_date).length >= 3)?.competition_date;
  const recapGames = recapDate ? recent.filter((game) => game.competition_date === recapDate) : [];
  return <main className="simple-page records-page profile-page"><p className="step-label">{t("个人主页", "Profile")}</p><h1>{t(`${playerName} 棋力`, `${playerName}'s chess`)}</h1><p className="page-lead">{t("集中查看等级分、训练重点和历次棋谱。", "See ratings, training focus, and every saved game in one place.")}</p>{recapGames.length > 0 && <button className="featured-event" type="button" onClick={() => onOpenEvent(recapDate!)}><span><small>{t("比赛合集", "Event collection")}</small><b>Tournament recap</b><em>{recapDate} · {t(`${recapGames.length} 盘`, `${recapGames.length} games`)}</em></span><strong>{t("打开单页", "Open page")} →</strong></button>}<section className="rating-card"><div><span>USCF Regular</span><b>1200</b></div><div><span>NWSRS</span><b>1200</b></div></section><section className="goal-card"><div><span>{t("目标", "Goal")}</span><b>1500</b></div><div className="goal-track"><i /></div><p>{t("里程碑：1200 → 1350 → 1500", "Milestones: 1200 → 1350 → 1500")}</p></section><section className="focus-card"><p className="step-label">{t("当前训练重点", "Current training focus")}</p><h2>{t("每步落子前检查三件事", "Check three things before every move")}</h2><p>{t("对手能否将军、吃子，或制造直接威胁。分析会直接指出走错的地方、原因和下一次怎么改。", "Can the opponent check, capture, or create a direct threat? Analysis points out the mistake, why it happened, and what to change next time.")}</p></section><ArchiveBackup gameCount={recent.length} /><RecordsView recent={recent} groups={groups} onOpen={onOpen} /></main>;
}

function AppContent() {
  const { t } = useLanguage();
  const [gameId, setGameId] = useState<number | undefined>(); const [creating, setCreating] = useState(false); const [tab, setTab] = useState<AppTab>("analysis"); const [eventDate, setEventDate] = useState<string | null>(null);
  const openedUploadsRef = useRef(new Set<string>());
  const workspace = useQuery({ queryKey: ["workspace", gameId], queryFn: () => api.getWorkspace({ game_id: gameId }), refetchInterval: (query) => {
    const data = query.state.data;
    if (!(data?.upload?.status === "uploading" || data?.upload?.status === "processing" || data?.game?.status === "analyzing")) return false;
    // Poll briskly at first (most recognitions land quickly), then back
    // off so a long background job does not hammer the server or battery.
    const startedAt = data.upload ? Date.parse(data.upload.updated_at) : Date.now();
    const elapsed = Date.now() - (Number.isNaN(startedAt) ? Date.now() : startedAt);
    return elapsed < 60_000 ? 2_500 : elapsed < 180_000 ? 5_000 : 10_000;
  } });
  useEffect(() => {
    const upload = workspace.data?.upload;
    if (upload?.status === "complete" && upload.game_id && workspace.data?.game?.id === upload.game_id) openedUploadsRef.current.add(upload.id);
  }, [workspace.data?.upload?.id, workspace.data?.upload?.status, workspace.data?.upload?.game_id, workspace.data?.game?.id]);
  if (workspace.isPending) return <div className="loading-page" role="status"><span className="spinner large" />{t("正在打开棋谱…", "Opening scoresheet…")}</div>;
  if (workspace.error) return <div className="loading-page"><p>{t("棋谱暂时没有打开。", "The scoresheet could not be opened.")}</p><button type="button" onClick={() => workspace.refetch()}>{t("重试", "Retry")}</button></div>;
  const game = creating ? null : workspace.data.game;
  const activeTab: AppTab = eventDate ? "player" : !game && tab === "analysis" ? "import" : tab;
  const openGame = (id: number) => { setGameId(id); setCreating(false); setEventDate(null); setTab("analysis"); };
  const selectTab = (next: AppTab) => { setEventDate(null); setTab(next); setCreating(next === "import"); };
  let content;
  if (eventDate) content = <EventPageView eventDate={eventDate} onBack={() => setEventDate(null)} onOpen={openGame} />;
  else if (tab === "player") content = <PlayerView recent={workspace.data.recent} groups={workspace.data.groups} onOpen={openGame} onOpenEvent={setEventDate} />;
  else if (game) content = <WorkspaceView game={game} recent={workspace.data.recent} onNew={() => { setCreating(true); setTab("import"); }} onPickRecent={openGame} />;
  else content = <EmptyWorkspace upload={workspace.data.upload} onScanned={openGame} openedUploads={openedUploadsRef.current} />;
  return <PlayerNameContext.Provider value={workspace.data.player_name || "Alex"}><div className="app-shell"><SafeAreaTopScrim backgroundColor="var(--bg)" />{content}<BottomNav active={activeTab} onSelect={selectTab} /></div></PlayerNameContext.Provider>;
}

export function App() {
  const [language, setLanguageState] = useState<Language>(() => {
    try { return localStorage.getItem("scoresheet-language") === "en" ? "en" : "zh"; } catch { return "zh"; }
  });
  const setLanguage = (next: Language) => { setLanguageState(next); try { localStorage.setItem("scoresheet-language", next); } catch { /* storage can be unavailable in private webviews */ } };
  const value = useMemo<LanguageContextValue>(() => ({ language, setLanguage, t: (zh, en) => text(language, zh, en) }), [language]);
  useEffect(() => { document.documentElement.lang = language === "zh" ? "zh-CN" : "en"; }, [language]);
  return <LanguageContext.Provider value={value}><AppContent /></LanguageContext.Provider>;
}
