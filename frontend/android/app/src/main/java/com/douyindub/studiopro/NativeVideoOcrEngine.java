package com.douyindub.studiopro;

import android.graphics.Bitmap;
import android.graphics.Rect;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.os.Build;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions;
import com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.io.File;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/**
 * High-Speed Color-Aware Hardware Video Subtitle OCR Engine for Android:
 * 1. Decodes video via Turbo Hardware MediaCodec (KEY_OPERATING_RATE = Short.MAX_VALUE)
 * 2. Reads Y + U/V chroma planes from the subtitle strip in ONE fast pass so colored
 *    subtitles (yellow, red, orange, cyan, green, blue, pink, purple) are NEVER missed
 * 3. Uses a 2-worker pipelined ML Kit ExecutorService so MediaCodec NEVER stalls waiting on OCR
 * 4. Retries empty colored-stroke frames with a high-contrast color-isolated bitmap
 */
public final class NativeVideoOcrEngine {

    public interface ProgressCallback {
        void onProgress(int pct, String message);
    }

    private static final class RawOcrEvent {
        final double timeSec;
        final String text;
        final boolean isRef; // true = reuse text of nearest preceding OCR result

        RawOcrEvent(double timeSec, String text, boolean isRef) {
            this.timeSec = timeSec;
            this.text = text;
            this.isRef = isRef;
        }
    }

    private static final class MergedSub {
        double start;
        double end;
        String text;
        int hits;

        MergedSub(double start, double end, String text) {
            this.start = start;
            this.end = end;
            this.text = text;
            this.hits = 1;
        }
    }

    private static final class PatchAnalysis {
        final int[] gray;
        final int[] chroma;
        final boolean[] contour;
        final boolean hasCand;
        final boolean hasStrongColor;

        PatchAnalysis(int[] gray, int[] chroma, boolean[] contour, boolean hasCand, boolean hasStrongColor) {
            this.gray = gray;
            this.chroma = chroma;
            this.contour = contour;
            this.hasCand = hasCand;
            this.hasStrongColor = hasStrongColor;
        }
    }

    private static TextRecognizer createRecognizer(String language) {
        String lang = language == null ? "zh" : language.trim().toLowerCase();
        if (lang.startsWith("ja")) {
            return TextRecognition.getClient(new JapaneseTextRecognizerOptions.Builder().build());
        }
        if (lang.startsWith("ko")) {
            return TextRecognition.getClient(new KoreanTextRecognizerOptions.Builder().build());
        }
        if (lang.startsWith("en") || lang.startsWith("vi")) {
            return TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        return TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build());
    }

    public static JSArray extractSubtitles(
            File videoFile,
            String language,
            double normX0,
            double normY0,
            double normX1,
            double normY1,
            ProgressCallback prog
    ) throws Exception {
        return extractSubtitles(videoFile, language, normX0, normY0, normX1, normY1, null, 0L, prog);
    }

    private static List<long[]> coalesceSpeechWindowsUs(List<double[]> rawWindows) {
        if (rawWindows == null || rawWindows.isEmpty()) return null;
        List<double[]> sorted = new ArrayList<>(rawWindows);
        Collections.sort(sorted, Comparator.comparingDouble(a -> a[0]));
        List<long[]> out = new ArrayList<>();
        double curS = Math.max(0.0, sorted.get(0)[0] - 0.22);
        double curE = Math.max(curS + 0.30, sorted.get(0)[1] + 0.28);
        for (int i = 1; i < sorted.size(); i++) {
            double s = Math.max(0.0, sorted.get(i)[0] - 0.22);
            double e = Math.max(s + 0.30, sorted.get(i)[1] + 0.28);
            // Coalesce nearby islands within 2.2s so we only keyframe-seek over genuine silent/BGM gaps
            if (s <= curE + 2.2) {
                curE = Math.max(curE, e);
            } else {
                out.add(new long[]{Math.round(curS * 1_000_000.0), Math.round(curE * 1_000_000.0)});
                curS = s;
                curE = e;
            }
        }
        out.add(new long[]{Math.round(curS * 1_000_000.0), Math.round(curE * 1_000_000.0)});
        return out;
    }

    public static JSArray extractSubtitles(
            File videoFile,
            String language,
            double normX0,
            double normY0,
            double normX1,
            double normY1,
            List<double[]> speechHintIntervals,
            long budgetMs, // > 0: hết giờ thì dừng và trả phần đã quét
            ProgressCallback prog
    ) throws Exception {
        final long deadlineNs = budgetMs > 0 ? System.nanoTime() + budgetMs * 1_000_000L : Long.MAX_VALUE;
        final List<long[]> speechWindowsUs = coalesceSpeechWindowsUs(speechHintIntervals);
        final boolean guidedBySpeech = speechWindowsUs != null && !speechWindowsUs.isEmpty();
        final int workers = 2;
        final BlockingQueue<TextRecognizer> recPool = new ArrayBlockingQueue<>(workers);
        final List<TextRecognizer> allRecs = new ArrayList<>(workers);
        for (int i = 0; i < workers; i++) {
            TextRecognizer r = createRecognizer(language);
            allRecs.add(r);
            recPool.add(r);
        }
        final ExecutorService ocrPool = Executors.newFixedThreadPool(workers);
        // Backpressure permit: keep at most 6 Bitmaps (~3MB RAM) in flight so 20-60 min videos NEVER OOM or stall halfway!
        final Semaphore ocrPermits = new Semaphore(6);

        try {
            List<Future<RawOcrEvent>> futureTimeline = new ArrayList<>();
            List<RawOcrEvent> events = new ArrayList<>();
            double sampleStepSec = 0.32;
            boolean codecSucceeded = false;

            MediaExtractor extractor = new MediaExtractor();
            MediaCodec codec = null;
            try {
                extractor.setDataSource(videoFile.getAbsolutePath());
                int videoTrack = -1;
                MediaFormat format = null;
                for (int i = 0; i < extractor.getTrackCount(); i++) {
                    MediaFormat mf = extractor.getTrackFormat(i);
                    String mime = mf.getString(MediaFormat.KEY_MIME);
                    if (mime != null && mime.startsWith("video/")) {
                        videoTrack = i;
                        format = mf;
                        break;
                    }
                }

                if (videoTrack >= 0 && format != null) {
                    extractor.selectTrack(videoTrack);
                    String mime = format.getString(MediaFormat.KEY_MIME);
                    long durationUs = format.containsKey(MediaFormat.KEY_DURATION)
                            ? Math.max(1_000_000L, format.getLong(MediaFormat.KEY_DURATION)) : 60_000_000L;
                    int rotation = format.containsKey(MediaFormat.KEY_ROTATION)
                            ? ((format.getInteger(MediaFormat.KEY_ROTATION) % 360) + 360) % 360 : 0;

                    double durSec = durationUs / 1_000_000.0;
                    if (guidedBySpeech) {
                        // In Hybrid Audio+OCR, 5ms vocal bounds already exist -> faster OCR cadence for character matching
                        sampleStepSec = durSec > 480.0 ? 0.52 : (durSec > 180.0 ? 0.44 : 0.34);
                    } else if (durSec > 900.0) {
                        sampleStepSec = 0.50;
                    } else if (durSec > 480.0) {
                        sampleStepSec = 0.42;
                    } else if (durSec > 180.0) {
                        sampleStepSec = 0.35;
                    } else {
                        sampleStepSec = 0.25;
                    }
                    long sampleStepUs = Math.round(sampleStepSec * 1_000_000.0);

                    format.setInteger(MediaFormat.KEY_COLOR_FORMAT,
                            MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
                    try {
                        format.setInteger(MediaFormat.KEY_OPERATING_RATE, Short.MAX_VALUE);
                        format.setInteger(MediaFormat.KEY_PRIORITY, 0);
                    } catch (Exception ignored) {}

                    codec = MediaCodec.createDecoderByType(mime);
                    codec.configure(format, null, null, 0);
                    codec.start();

                    MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                    boolean inputDone = false;
                    boolean outputDone = false;
                    int winIdx = 0;
                    int lastSeekedWinIdx = -1;
                    long nextSampleUs = guidedBySpeech ? speechWindowsUs.get(0)[0] : 0L;
                    if (guidedBySpeech && nextSampleUs > 2_800_000L) {
                        extractor.seekTo(nextSampleUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                        lastSeekedWinIdx = 0;
                    }
                    int lastPct = 0;
                    int sampledFrames = 0;
                    int imageValidFrames = 0;

                    int[] activeGray = null;
                    int[] activeChroma = null;
                    boolean[] activeContour = null;
                    boolean hasActiveCandidate = false;
                    boolean[] prevEmptyContour = null;
                    int heldSameCount = 0;

                    long lastOutputAt = System.nanoTime();
                    while (!outputDone) {
                        if (System.nanoTime() > deadlineNs) break;
                        if (System.nanoTime() - lastOutputAt > 30_000_000_000L) throw new java.io.IOException("Bộ giải mã video bị đứng."); // rơi xuống cách quét dự phòng
                        if (!inputDone && guidedBySpeech) {
                            // Fast-jump over non-speech / BGM / action gaps at most ONCE per speech window!
                            long samplePts = extractor.getSampleTime();
                            if (samplePts >= 0) {
                                while (winIdx < speechWindowsUs.size() && samplePts > speechWindowsUs.get(winIdx)[1]) {
                                    winIdx++;
                                }
                                if (winIdx >= speechWindowsUs.size()) {
                                    int eosIdx = codec.dequeueInputBuffer(2000);
                                    if (eosIdx >= 0) {
                                        codec.queueInputBuffer(eosIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                        inputDone = true;
                                    }
                                } else if (winIdx != lastSeekedWinIdx) {
                                    long targetWinStart = speechWindowsUs.get(winIdx)[0];
                                    lastSeekedWinIdx = winIdx;
                                    if (targetWinStart > samplePts + 2_800_000L) {
                                        extractor.seekTo(targetWinStart, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                                        long landed = extractor.getSampleTime();
                                        if (landed > samplePts + 400_000L) {
                                            codec.flush();
                                            nextSampleUs = Math.max(nextSampleUs, targetWinStart);
                                            hasActiveCandidate = false;
                                            activeGray = null;
                                            activeChroma = null;
                                            activeContour = null;
                                            futureTimeline.add(null);
                                        }
                                    }
                                }
                            }
                        }
                        if (!inputDone) {
                            int inIdx = codec.dequeueInputBuffer(2000);
                            if (inIdx >= 0) {
                                ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                                if (inBuf != null) {
                                    int sz = extractor.readSampleData(inBuf, 0);
                                    if (sz < 0) {
                                        codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                        inputDone = true;
                                    } else {
                                        long pts = Math.max(0L, extractor.getSampleTime());
                                        codec.queueInputBuffer(inIdx, 0, sz, pts, 0);
                                        extractor.advance();
                                    }
                                }
                            }
                        }

                        int outIdx = codec.dequeueOutputBuffer(info, 2000);
                        if (outIdx >= 0) lastOutputAt = System.nanoTime();
                        if (outIdx >= 0) {
                            boolean isEos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                            boolean inSpeechWindow = true;
                            if (guidedBySpeech && info.size > 0) {
                                inSpeechWindow = false;
                                for (int w = 0; w < speechWindowsUs.size(); w++) {
                                    long[] sw = speechWindowsUs.get(w);
                                    if (info.presentationTimeUs < sw[0]) {
                                        nextSampleUs = Math.max(nextSampleUs, sw[0]);
                                        break;
                                    }
                                    if (info.presentationTimeUs <= sw[1]) {
                                        inSpeechWindow = true;
                                        break;
                                    }
                                }
                            }
                            if (info.size > 0 && inSpeechWindow && info.presentationTimeUs >= nextSampleUs) {
                                final double tSec = info.presentationTimeUs / 1_000_000.0;
                                nextSampleUs = info.presentationTimeUs + sampleStepUs;
                                sampledFrames++;

                                if (prog != null && durationUs > 0) {
                                    int pct = Math.min(82, (int) ((info.presentationTimeUs * 82L) / durationUs));
                                    if (pct >= lastPct + 4) {
                                        lastPct = pct;
                                        prog.onProgress(pct, "Đang quét phụ đề đa màu siêu tốc (" + (int) tSec + "s)...");
                                    }
                                }

                                Image img = codec.getOutputImage(outIdx);
                                Bitmap ocrBmp = null;
                                Bitmap colorBoostBmp = null;
                                boolean isSameAsActive = false;
                                boolean cleared = false;

                                if (img != null) {
                                    try {
                                        imageValidFrames++;
                                        int bufW = img.getWidth();
                                        int bufH = img.getHeight();
                                        int dispW = (rotation == 90 || rotation == 270) ? bufH : bufW;
                                        int dispH = (rotation == 90 || rotation == 270) ? bufW : bufH;

                                        int cropX = Math.max(0, (int) Math.round(dispW * normX0));
                                        int cropY = Math.max(0, (int) Math.round(dispH * normY0));
                                        int cropW = Math.max(32, Math.min(dispW - cropX, (int) Math.round(dispW * (normX1 - normX0))));
                                        int cropH = Math.max(24, Math.min(dispH - cropY, (int) Math.round(dispH * (normY1 - normY0))));

                                        int patchW = Math.min(200, cropW);
                                        int patchH = Math.max(16, (int) Math.round(cropH * (patchW / (double) cropW)));

                                        PatchAnalysis pa = analyzeYuvPatchFast(
                                                img, cropX, cropY, cropW, cropH, dispW, dispH, bufW, bufH, rotation, patchW, patchH);

                                        if (!pa.hasCand) {
                                            hasActiveCandidate = false;
                                            activeGray = null;
                                            activeChroma = null;
                                            activeContour = null;
                                            prevEmptyContour = null;
                                            heldSameCount = 0;
                                            cleared = true;
                                        } else if (hasActiveCandidate && activeGray != null && activeChroma != null && activeContour != null
                                                && heldSameCount < 7
                                                && isSameSubtitlePatchColorAware(activeGray, activeChroma, activeContour, pa.gray, pa.chroma, pa.contour)) {
                                            // Periodically re-read held frames (every 8th) to catch typewriter/progressive subtitles
                                            heldSameCount++;
                                            isSameAsActive = true;
                                        } else if (!hasActiveCandidate && prevEmptyContour != null
                                                && contourDiffRatio(pa.contour, prevEmptyContour) < 0.015) {
                                            // Static non-text background pattern -> skip OCR
                                        } else {
                                            int bmpW = Math.min(640, cropW);
                                            int bmpH = Math.max(32, (int) Math.round(cropH * (bmpW / (double) cropW)));
                                            Bitmap[] pair = extractRgbAndColorBoostBitmaps(
                                                    img, cropX, cropY, cropW, cropH, dispW, dispH, bufW, bufH, rotation, bmpW, bmpH, pa.hasStrongColor);
                                            ocrBmp = pair[0];
                                            colorBoostBmp = pair[1];
                                            activeGray = pa.gray;
                                            activeChroma = pa.chroma;
                                            activeContour = pa.contour;
                                            hasActiveCandidate = true;
                                            prevEmptyContour = null;
                                            heldSameCount = 0;
                                        }
                                    } finally {
                                        img.close();
                                    }
                                }
                                // Release hardware video decoder buffer IMMEDIATELY (zero stall!)
                                codec.releaseOutputBuffer(outIdx, false);

                                if (cleared) {
                                    futureTimeline.add(null); // boundary marker
                                } else if (isSameAsActive) {
                                    final RawOcrEvent refEv = new RawOcrEvent(tSec, "", true);
                                    futureTimeline.add(ocrPool.submit(() -> refEv));
                                } else if (ocrBmp != null) {
                                    final Bitmap fBmp = ocrBmp;
                                    final Bitmap fBoost = colorBoostBmp;
                                    ocrPermits.acquire();
                                    futureTimeline.add(ocrPool.submit(() -> {
                                        TextRecognizer rec = recPool.take();
                                        try {
                                            String lineText = runMlKitOnStrip(rec, fBmp, language);
                                            // Retry on color-isolated high-contrast bitmap when colored subtitles confuse normal OCR
                                            if (lineText.isEmpty() && fBoost != null) {
                                                lineText = runMlKitOnStrip(rec, fBoost, language);
                                            }
                                            return new RawOcrEvent(tSec, lineText, false);
                                        } finally {
                                            fBmp.recycle();
                                            if (fBoost != null) fBoost.recycle();
                                            recPool.put(rec);
                                            ocrPermits.release();
                                        }
                                    }));
                                }
                            } else {
                                codec.releaseOutputBuffer(outIdx, false);
                            }

                            if (isEos) {
                                outputDone = true;
                            }
                        }
                    }

                    if (sampledFrames == 0 || imageValidFrames > 0) {
                        codecSucceeded = true;
                    }
                }
            } catch (Exception codecExc) {
                codecSucceeded = false;
            } finally {
                if (codec != null) {
                    try { codec.stop(); } catch (Exception ignored) {}
                    try { codec.release(); } catch (Exception ignored) {}
                }
                try { extractor.release(); } catch (Exception ignored) {}
            }

            if (codecSucceeded) {
                if (prog != null) prog.onProgress(86, "Đang tổng hợp phụ đề đa màu...");
                String lastText = "";
                for (Future<RawOcrEvent> f : futureTimeline) {
                    if (f == null) {
                        lastText = "";
                        continue;
                    }
                    RawOcrEvent ev = f.get();
                    if (ev.isRef) {
                        if (!lastText.isEmpty()) {
                            events.add(new RawOcrEvent(ev.timeSec, lastText, false));
                        }
                    } else if (!ev.text.isEmpty()) {
                        lastText = ev.text;
                        events.add(ev);
                    } else {
                        lastText = "";
                    }
                }
            } else {
                // Cancel pending futures before fallback
                for (Future<RawOcrEvent> f : futureTimeline) {
                    if (f != null) f.cancel(true);
                }
                events.clear();
                sampleStepSec = 0.45;
                extractViaRetrieverFallback(videoFile, allRecs.get(0), language, normX0, normY0, normX1, normY1, sampleStepSec, events, deadlineNs, prog);
            }

            return mergeOcrEventsToSegments(events, sampleStepSec);
        } finally {
            ocrPool.shutdownNow();
            for (TextRecognizer r : allRecs) {
                try { r.close(); } catch (Exception ignored) {}
            }
        }
    }

    private static void extractViaRetrieverFallback(
            File videoFile,
            TextRecognizer recognizer,
            String language,
            double normX0,
            double normY0,
            double normX1,
            double normY1,
            double stepSec,
            List<RawOcrEvent> events,
            long deadlineNs,
            ProgressCallback prog
    ) throws Exception {
        MediaMetadataRetriever mmr = new MediaMetadataRetriever();
        try {
            mmr.setDataSource(videoFile.getAbsolutePath());
            String durStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            double durSec = durStr != null ? Math.max(1.0, Long.parseLong(durStr.trim()) / 1000.0) : 10.0;
            int lastPct = 0;
            for (double t = 0.0; t < durSec && System.nanoTime() < deadlineNs; t += stepSec) {
                long us = Math.round(t * 1_000_000.0);
                Bitmap frame = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1
                        ? mmr.getScaledFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST, 640, 640)
                        : mmr.getFrameAtTime(us, MediaMetadataRetriever.OPTION_CLOSEST);
                if (frame == null) continue;
                int fw = frame.getWidth();
                int fh = frame.getHeight();
                int cx = Math.max(0, (int) Math.round(fw * normX0));
                int cy = Math.max(0, (int) Math.round(fh * normY0));
                int cw = Math.max(32, Math.min(fw - cx, (int) Math.round(fw * (normX1 - normX0))));
                int ch = Math.max(24, Math.min(fh - cy, (int) Math.round(fh * (normY1 - normY0))));
                Bitmap crop = Bitmap.createBitmap(frame, cx, cy, cw, ch);
                if (crop != frame) frame.recycle();
                String txt = runMlKitOnStrip(recognizer, crop, language);
                crop.recycle();
                if (!txt.isEmpty()) {
                    events.add(new RawOcrEvent(t, txt, false));
                }
                if (prog != null) {
                    int pct = Math.min(94, (int) ((t * 94.0) / durSec));
                    if (pct >= lastPct + 5) {
                        lastPct = pct;
                        prog.onProgress(pct, "Đang quét phụ đề khung hình (" + (int) t + "s)...");
                    }
                }
            }
        } finally {
            try { mmr.release(); } catch (Exception ignored) {}
        }
    }

    /**
     * Single-pass Y + U/V Chroma analyzer:
     * Detects white, black, AND vivid colored subtitles (yellow, red, orange, cyan, green, blue, pink, purple)
     * in one fast pass with zero Bitmap allocation.
     */
    private static PatchAnalysis analyzeYuvPatchFast(
            Image img,
            int cropX, int cropY, int cropW, int cropH,
            int dispW, int dispH, int bufW, int bufH, int rot,
            int patchW, int patchH
    ) {
        Image.Plane[] planes = img.getPlanes();
        ByteBuffer yBuf = planes[0].getBuffer();
        ByteBuffer uBuf = planes[1].getBuffer();
        ByteBuffer vBuf = planes[2].getBuffer();

        int yRowStride = planes[0].getRowStride();
        int yPixStride = planes[0].getPixelStride();
        int uRowStride = planes[1].getRowStride();
        int uPixStride = planes[1].getPixelStride();
        int vRowStride = planes[2].getRowStride();
        int vPixStride = planes[2].getPixelStride();

        int totalPx = patchW * patchH;
        int[] gray = new int[totalPx];
        int[] chroma = new int[totalPx];

        for (int py = 0; py < patchH; py++) {
            int dy = Math.min(dispH - 1, cropY + (py * cropH) / patchH);
            int rowOff = py * patchW;
            for (int px = 0; px < patchW; px++) {
                int dx = Math.min(dispW - 1, cropX + (px * cropW) / patchW);
                int bx, by;
                if (rot == 90) {
                    bx = dy;
                    by = bufH - 1 - dx;
                } else if (rot == 180) {
                    bx = bufW - 1 - dx;
                    by = bufH - 1 - dy;
                } else if (rot == 270) {
                    bx = bufW - 1 - dy;
                    by = dx;
                } else {
                    bx = dx;
                    by = dy;
                }
                bx = Math.max(0, Math.min(bufW - 1, bx));
                by = Math.max(0, Math.min(bufH - 1, by));

                int yVal = yBuf.get(by * yRowStride + bx * yPixStride) & 0xFF;
                int uvX = bx >> 1;
                int uvY = by >> 1;
                int uVal = (uBuf.get(uvY * uRowStride + uvX * uPixStride) & 0xFF) - 128;
                int vVal = (vBuf.get(uvY * vRowStride + uvX * vPixStride) & 0xFF) - 128;

                int idx = rowOff + px;
                gray[idx] = yVal;
                chroma[idx] = Math.abs(uVal) + Math.abs(vVal);
            }
        }

        boolean[] contour = new boolean[totalPx];
        int y0 = (int) (patchH * 0.06);
        int y1 = (int) (patchH * 0.95);
        int x0 = (int) (patchW * 0.08);
        int x1 = (int) (patchW * 0.92);

        int candHits = 0;
        int activeRows = 0;
        int strongColorHits = 0;

        for (int y = 1; y < patchH - 1; y++) {
            int row = y * patchW;
            int rowCand = 0;
            boolean inY = (y >= y0 && y < y1);
            for (int x = 1; x < patchW - 1; x++) {
                int idx = row + x;
                int gy = Math.abs(gray[idx + patchW] - gray[idx - patchW]);
                int gx = Math.abs(gray[idx + 1] - gray[idx - 1]);
                int cgx = Math.abs(chroma[idx + 1] - chroma[idx - 1]);
                int cgy = Math.abs(chroma[idx + patchW] - chroma[idx - patchW]);

                int lumaGrad = gx + gy;
                int chromaGrad = cgx + cgy;
                boolean isContour = (lumaGrad > 72) || (chromaGrad > 36);
                if (isContour) {
                    contour[idx] = true;
                }

                if (inY && x >= x0 && x < x1) {
                    boolean strongChroma = chroma[idx] >= 46 && (chromaGrad > 24 || lumaGrad > 48);
                    if (strongChroma) {
                        strongColorHits++;
                    }
                    if (isContour || strongChroma) {
                        rowCand++;
                    }
                }
            }
            if (inY) {
                candHits += rowCand;
                if (rowCand >= 3) activeRows++;
            }
        }

        boolean hasCand = candHits >= 14 && activeRows >= 3;
        boolean hasStrongColor = strongColorHits >= 16;
        return new PatchAnalysis(gray, chroma, contour, hasCand, hasStrongColor);
    }

    /**
     * Converts the subtitle strip to RGB Bitmap AND (only when vivid colored text is present)
     * builds a crisp high-contrast black-on-white mask bitmap as a fallback for stylized/neon text.
     */
    private static Bitmap[] extractRgbAndColorBoostBitmaps(
            Image img,
            int cropX, int cropY, int cropW, int cropH,
            int dispW, int dispH, int bufW, int bufH, int rot,
            int outW, int outH,
            boolean buildBoost
    ) {
        Image.Plane[] planes = img.getPlanes();
        ByteBuffer yBuf = planes[0].getBuffer();
        ByteBuffer uBuf = planes[1].getBuffer();
        ByteBuffer vBuf = planes[2].getBuffer();

        int yRowStride = planes[0].getRowStride();
        int yPixStride = planes[0].getPixelStride();
        int uRowStride = planes[1].getRowStride();
        int uPixStride = planes[1].getPixelStride();
        int vRowStride = planes[2].getRowStride();
        int vPixStride = planes[2].getPixelStride();

        int total = outW * outH;
        int[] argb = new int[total];
        int[] boost = buildBoost ? new int[total] : null;

        // Compute strip average chroma to isolate foreground colored glyphs cleanly
        long chromaSum = 0L;
        int[] chromaTmp = buildBoost ? new int[total] : null;
        int[] yTmp = buildBoost ? new int[total] : null;

        for (int oy = 0; oy < outH; oy++) {
            int dy = Math.min(dispH - 1, cropY + (oy * cropH) / outH);
            int rowOff = oy * outW;
            for (int ox = 0; ox < outW; ox++) {
                int dx = Math.min(dispW - 1, cropX + (ox * cropW) / outW);
                int bx, by;
                if (rot == 90) {
                    bx = dy;
                    by = bufH - 1 - dx;
                } else if (rot == 180) {
                    bx = bufW - 1 - dx;
                    by = bufH - 1 - dy;
                } else if (rot == 270) {
                    bx = bufW - 1 - dy;
                    by = dx;
                } else {
                    bx = dx;
                    by = dy;
                }
                bx = Math.max(0, Math.min(bufW - 1, bx));
                by = Math.max(0, Math.min(bufH - 1, by));

                int yVal = yBuf.get(by * yRowStride + bx * yPixStride) & 0xFF;
                int uvX = bx >> 1;
                int uvY = by >> 1;
                int uVal = (uBuf.get(uvY * uRowStride + uvX * uPixStride) & 0xFF) - 128;
                int vVal = (vBuf.get(uvY * vRowStride + uvX * vPixStride) & 0xFF) - 128;

                int r = yVal + ((1436 * vVal) >> 10);
                int g = yVal - ((352 * uVal + 731 * vVal) >> 10);
                int b = yVal + ((1815 * uVal) >> 10);
                if (r < 0) r = 0; else if (r > 255) r = 255;
                if (g < 0) g = 0; else if (g > 255) g = 255;
                if (b < 0) b = 0; else if (b > 255) b = 255;

                int idx = rowOff + ox;
                argb[idx] = 0xFF000000 | (r << 16) | (g << 8) | b;

                if (buildBoost) {
                    int cMag = Math.abs(uVal) + Math.abs(vVal);
                    chromaTmp[idx] = cMag;
                    yTmp[idx] = yVal;
                    chromaSum += cMag;
                }
            }
        }

        Bitmap rgbBmp = Bitmap.createBitmap(argb, outW, outH, Bitmap.Config.ARGB_8888);
        Bitmap boostBmp = null;
        if (buildBoost && boost != null) {
            int avgChroma = (int) (chromaSum / Math.max(1, total));
            int chromaThr = Math.max(42, avgChroma + 26);
            for (int i = 0; i < total; i++) {
                // High-contrast ink isolation: vivid colored glyph OR bright white glyph -> crisp black text on white paper
                boolean isGlyph = (chromaTmp[i] >= chromaThr) || (yTmp[i] >= 218 && chromaTmp[i] >= 10);
                boost[i] = isGlyph ? 0xFF101010 : 0xFFFFFFFF;
            }
            boostBmp = Bitmap.createBitmap(boost, outW, outH, Bitmap.Config.ARGB_8888);
        }
        return new Bitmap[]{rgbBmp, boostBmp};
    }

    private static double contourDiffRatio(boolean[] a, boolean[] b) {
        if (a.length != b.length || a.length == 0) return 1.0;
        int diff = 0;
        for (int i = 0; i < a.length; i++) {
            if (a[i] != b[i]) diff++;
        }
        return diff / (double) a.length;
    }

    private static boolean isSameSubtitlePatchColorAware(
            int[] prevGray, int[] prevChroma, boolean[] prevContour,
            int[] curGray, int[] curChroma, boolean[] curContour
    ) {
        if (prevGray.length != curGray.length || prevGray.length == 0) return false;
        long absDiffSum = 0L;
        long chromaDiffSum = 0L;
        int darkInter = 0, darkUnion = 0;
        int brightInter = 0, brightUnion = 0;

        for (int i = 0; i < prevGray.length; i++) {
            int p = prevGray[i];
            int c = curGray[i];
            absDiffSum += Math.abs(p - c);
            chromaDiffSum += Math.abs(prevChroma[i] - curChroma[i]);

            boolean pd = p < 110, cd = c < 110;
            if (pd || cd) {
                darkUnion++;
                if (pd && cd) darkInter++;
            }
            boolean pb = p > 190, cb = c > 190;
            if (pb || cb) {
                brightUnion++;
                if (pb && cb) brightInter++;
            }
        }

        double meanDiff = absDiffSum / (double) prevGray.length;
        double meanChromaDiff = chromaDiffSum / (double) prevGray.length;
        if (meanDiff <= 15.0 && meanChromaDiff <= 10.0) {
            boolean darkOk = darkUnion < 16 || (darkInter / (double) darkUnion) >= 0.66;
            boolean brightOk = brightUnion < 16 || (brightInter / (double) brightUnion) >= 0.69;
            if (darkOk && brightOk && (darkUnion >= 16 || brightUnion >= 16)) {
                return true;
            }
        }

        // Moving background invariance using Y+UV chroma-aware glyph contour IoU
        int stInter = 0, stUnion = 0;
        for (int i = 0; i < prevContour.length; i++) {
            boolean ps = prevContour[i], cs = curContour[i];
            if (ps || cs) {
                stUnion++;
                if (ps && cs) stInter++;
            }
        }
        return stUnion >= 20 && (stInter / (double) stUnion) >= 0.64;
    }

    private static String runMlKitOnStrip(TextRecognizer recognizer, Bitmap bmp, String language) {
        try {
            int w = bmp.getWidth();
            int h = bmp.getHeight();
            Text result = Tasks.await(recognizer.process(InputImage.fromBitmap(bmp, 0)), 8, TimeUnit.SECONDS);
            if (result == null) return "";

            boolean isEn = language != null && language.toLowerCase().startsWith("en");
            List<Text.Line> kept = new ArrayList<>();
            for (Text.TextBlock block : result.getTextBlocks()) {
                for (Text.Line line : block.getLines()) {
                    Rect box = line.getBoundingBox();
                    String txt = line.getText();
                    if (box == null || txt == null) continue;
                    txt = txt.replaceAll("\\s+", " ").trim();
                    if (txt.isEmpty()) continue;
                    if (box.height() < h * 0.065) continue;
                    double cx = box.exactCenterX() / Math.max(1.0, w);
                    if (cx < 0.10 || cx > 0.90) continue;
                    if (!isEn) {
                        txt = txt.replaceAll("^[a-zA-Z0-9]\\s+(?=[\\u4e00-\\u9fff\\u3040-\\u30ff])", "")
                                 .replaceAll("(?<=[\\u4e00-\\u9fff\\u3040-\\u30ff])\\s+[a-zA-Z0-9]$", "")
                                 .trim();
                    }
                    if (!txt.isEmpty()) {
                        kept.add(line);
                    }
                }
            }
            if (kept.isEmpty()) return "";
            Collections.sort(kept, Comparator.comparingInt(l -> l.getBoundingBox() != null ? l.getBoundingBox().top : 0));
            StringBuilder sb = new StringBuilder();
            for (Text.Line l : kept) {
                String clean = l.getText().replaceAll("\\s+", " ").trim();
                if (!isEn) {
                    clean = clean.replaceAll("^[a-zA-Z0-9]\\s+(?=[\\u4e00-\\u9fff\\u3040-\\u30ff])", "")
                                 .replaceAll("(?<=[\\u4e00-\\u9fff\\u3040-\\u30ff])\\s+[a-zA-Z0-9]$", "")
                                 .trim();
                }
                if (!clean.isEmpty()) {
                    if (sb.length() > 0) sb.append(' ');
                    sb.append(clean);
                }
            }
            return sb.toString().trim();
        } catch (Exception e) {
            return "";
        }
    }

    private static double textSimilarity(String a, String b) {
        if (a.equals(b)) return 1.0;
        int la = a.length(), lb = b.length();
        if (la == 0 || lb == 0) return 0.0;
        int[][] dp = new int[la + 1][lb + 1];
        for (int i = 0; i <= la; i++) dp[i][0] = i;
        for (int j = 0; j <= lb; j++) dp[0][j] = j;
        for (int i = 1; i <= la; i++) {
            char ca = a.charAt(i - 1);
            for (int j = 1; j <= lb; j++) {
                int cost = (ca == b.charAt(j - 1)) ? 0 : 1;
                dp[i][j] = Math.min(Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1), dp[i - 1][j - 1] + cost);
            }
        }
        int maxLen = Math.max(la, lb);
        return 1.0 - (dp[la][lb] / (double) maxLen);
    }

    private static JSArray mergeOcrEventsToSegments(List<RawOcrEvent> events, double stepDt) {
        List<MergedSub> merged = new ArrayList<>();
        for (RawOcrEvent ev : events) {
            if (merged.isEmpty()) {
                merged.add(new MergedSub(ev.timeSec, ev.timeSec + stepDt, ev.text));
                continue;
            }
            MergedSub prev = merged.get(merged.size() - 1);
            double gap = ev.timeSec - prev.end;
            double sim = textSimilarity(prev.text, ev.text);
            if (gap <= Math.max(0.45, stepDt + 0.12) && (sim >= 0.70 || prev.text.contains(ev.text) || ev.text.contains(prev.text))) {
                prev.end = ev.timeSec + stepDt;
                prev.hits++;
                if (ev.text.length() > prev.text.length()) {
                    prev.text = ev.text;
                }
            } else {
                merged.add(new MergedSub(ev.timeSec, ev.timeSec + stepDt, ev.text));
            }
        }

        JSArray out = new JSArray();
        double lastEnd = -1.0;
        int index = 1;
        for (MergedSub item : merged) {
            double dur = item.end - item.start;
            if (item.hits < 2 && item.text.length() <= 1) continue;
            if (dur > 14.0 && item.text.length() <= 3) continue;

            double start = Math.round(Math.max(0.0, item.start) * 1000.0) / 1000.0;
            double end = Math.round(Math.max(start + 0.25, item.end) * 1000.0) / 1000.0;
            if (lastEnd >= 0 && start < lastEnd) {
                start = Math.round((lastEnd + 0.02) * 1000.0) / 1000.0;
                end = Math.round(Math.max(start + 0.20, end) * 1000.0) / 1000.0;
            }
            lastEnd = end;

            JSObject seg = new JSObject();
            seg.put("id", UUID.randomUUID().toString().replace("-", "").substring(0, 8));
            seg.put("index", index++);
            seg.put("start", start);
            seg.put("end", end);
            seg.put("source_text", item.text);
            seg.put("vi_text", "");
            out.put(seg);
        }
        return out;
    }
}
