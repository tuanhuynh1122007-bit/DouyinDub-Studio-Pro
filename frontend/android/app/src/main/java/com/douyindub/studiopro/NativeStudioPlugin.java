package com.douyindub.studiopro;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.ShortBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

@CapacitorPlugin(name = "NativeStudio")
public class NativeStudioPlugin extends Plugin {

    private final ExecutorService executor = Executors.newCachedThreadPool();

    /** OutOfMemoryError không phải Exception: không bắt ở đây thì cả app tắt ngang. */
    private void runSafe(PluginCall call, Runnable task) {
        executor.execute(() -> {
            try {
                task.run();
            } catch (OutOfMemoryError e) {
                call.reject("Điện thoại hết bộ nhớ khi xử lý video này. Hãy đóng bớt ứng dụng rồi thử lại.");
            } catch (Throwable e) {
                call.reject("Lỗi xử lý trên máy: " + e);
            }
        });
    }

    private final OkHttpClient httpClient = new OkHttpClient.Builder()
            .connectTimeout(25, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(90, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build();

    private final OkHttpClient noRedirectClient = httpClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .build();

    private static final MediaType JSON_UTF8_MEDIA_TYPE = MediaType.parse("application/json; charset=utf-8");

    private static final class DirectByteArrayOutputStream extends ByteArrayOutputStream {
        DirectByteArrayOutputStream(int size) {
            super(size);
        }

        byte[] rawBuffer() {
            return this.buf;
        }

        int rawCount() {
            return this.count;
        }
    }

    private static OkHttpClient buildGeminiBatchClient(OkHttpClient base) {
        okhttp3.Dispatcher dispatcher = new okhttp3.Dispatcher();
        dispatcher.setMaxRequests(24);
        dispatcher.setMaxRequestsPerHost(10);
        return base.newBuilder()
                .dispatcher(dispatcher)
                .connectionPool(new okhttp3.ConnectionPool(8, 2, TimeUnit.MINUTES))
                .connectTimeout(30, TimeUnit.SECONDS)
                .readTimeout(150, TimeUnit.SECONDS)
                .writeTimeout(150, TimeUnit.SECONDS)
                .build();
    }

    private final OkHttpClient geminiBatchHttpClient = buildGeminiBatchClient(httpClient);

    private File resolveSafeFile(String relPath, boolean createParents) throws Exception {
        if (relPath == null || relPath.trim().isEmpty()) {
            throw new IllegalArgumentException("relPath is empty");
        }
        String cleaned = relPath.replace('\\', '/').replaceAll("^/+", "");
        if (cleaned.contains("..")) {
            throw new IllegalArgumentException("Invalid relative path: " + relPath);
        }
        File root = getContext().getFilesDir().getCanonicalFile();
        File target = new File(root, cleaned).getCanonicalFile();
        String rootPrefix = root.getPath() + File.separator;
        if (!target.getPath().equals(root.getPath()) && !target.getPath().startsWith(rootPrefix)) {
            throw new IllegalArgumentException("Path escapes app storage");
        }
        if (createParents && target.getParentFile() != null && !target.getParentFile().exists()) {
            target.getParentFile().mkdirs();
        }
        return target;
    }

    private void applyHeaders(Request.Builder builder, JSObject headersObj) {
        if (headersObj == null) return;
        Iterator<String> keys = headersObj.keys();
        while (keys.hasNext()) {
            String k = keys.next();
            String v = headersObj.getString(k);
            if (k != null && v != null) {
                builder.header(k, v);
            }
        }
    }

    private void emitImportProgress(int progress, String step) {
        JSObject ev = new JSObject();
        ev.put("progress", progress);
        ev.put("step", step);
        notifyListeners("importProgress", ev);
    }

    private void emitTranscribeProgress(int progress, String step) {
        JSObject ev = new JSObject();
        ev.put("progress", progress);
        ev.put("step", step);
        notifyListeners("transcribeProgress", ev);
    }

    private void emitVideoCompatProgress(int progress, String step) {
        JSObject ev = new JSObject();
        ev.put("progress", progress);
        ev.put("step", step);
        notifyListeners("videoCompatProgress", ev);
    }

    @PluginMethod
    public void ensurePlayableVideoNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String dstRelPath = call.getString("dstRelPath", "");
                boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));

                File srcFile = resolveSafeFile(srcRelPath, false);
                if (!srcFile.exists()) {
                    call.reject("Không tìm thấy video nguồn: " + srcRelPath);
                    return;
                }
                if (dstRelPath == null || dstRelPath.trim().isEmpty()) {
                    dstRelPath = srcRelPath.replaceAll("[^/]+$", "playable_h264.mp4");
                }
                File dstFile = resolveSafeFile(dstRelPath, true);

                NativeVideoCompatConverter.CompatResult res =
                        NativeVideoCompatConverter.ensurePlayableH264(
                                srcFile,
                                dstFile,
                                force,
                                (pct, msg) -> emitVideoCompatProgress(pct, msg)
                        );

                JSObject ret = new JSObject();
                ret.put("path", res.playableFile.getAbsolutePath());
                ret.put("transcoded", res.transcoded);
                ret.put("originalMime", res.originalMime);
                ret.put("isDistinctFile", !res.playableFile.getAbsolutePath().equals(srcFile.getAbsolutePath()));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("ensurePlayableVideoNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void probeMediaFileNative(PluginCall call) {
        runSafe(call, () -> {
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String thumbRelPath = call.getString("thumbRelPath", "");
                File srcFile = resolveSafeFile(srcRelPath, false);
                if (!srcFile.exists()) {
                    call.reject("Không tìm thấy video: " + srcRelPath);
                    return;
                }
                mmr.setDataSource(srcFile.getAbsolutePath());
                String wStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
                String hStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
                String rotStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
                String durStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                String audStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO);

                int rawW = wStr != null ? Integer.parseInt(wStr.trim()) : 1080;
                int rawH = hStr != null ? Integer.parseInt(hStr.trim()) : 1920;
                int rot = rotStr != null ? Integer.parseInt(rotStr.trim()) : 0;
                int width = (rot == 90 || rot == 270 || rot == -90 || rot == -270) ? rawH : rawW;
                int height = (rot == 90 || rot == 270 || rot == -90 || rot == -270) ? rawW : rawH;
                double durationSec = durStr != null ? Math.max(0.5, Long.parseLong(durStr.trim()) / 1000.0) : 10.0;
                boolean hasAudio = audStr == null || "yes".equalsIgnoreCase(audStr.trim()) || "true".equalsIgnoreCase(audStr.trim());

                String thumbAbsPath = "";
                if (thumbRelPath != null && !thumbRelPath.trim().isEmpty()) {
                    long seekUs = Math.min(1_000_000L, Math.round(durationSec * 150_000.0));
                    int thumbW = 320;
                    int thumbH = Math.max(180, Math.round((thumbW * (float) height) / Math.max(1, width)));
                    Bitmap bmp = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1
                            ? mmr.getScaledFrameAtTime(seekUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, thumbW, thumbH)
                            : mmr.getFrameAtTime(seekUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                    if (bmp != null) {
                        File thumbFile = resolveSafeFile(thumbRelPath, true);
                        try (FileOutputStream tfos = new FileOutputStream(thumbFile)) {
                            bmp.compress(Bitmap.CompressFormat.JPEG, 82, tfos);
                        }
                        bmp.recycle();
                        thumbAbsPath = thumbFile.getAbsolutePath();
                    }
                }

                JSObject ret = new JSObject();
                ret.put("width", width);
                ret.put("height", height);
                ret.put("duration", durationSec);
                ret.put("hasAudio", hasAudio);
                ret.put("thumbPath", thumbAbsPath);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("probeMediaFileNative failed: " + e.getMessage(), e);
            } finally {
                try { mmr.release(); } catch (Exception ignored) {}
            }
        });
    }

    @PluginMethod
    public void getMediaServerInfo(PluginCall call) {
        LocalMediaServer srv = LocalMediaServer.getInstance(getContext());
        JSObject ret = new JSObject();
        ret.put("url", srv.getBaseUrl());
        ret.put("port", srv.getPort());
        ret.put("token", srv.getToken());
        call.resolve(ret);
    }

    @PluginMethod
    public void analyzeAudioNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String pcmRelPath = call.getString("pcmRelPath", "");
                int thresholdHz = call.getInt("pitchThresholdHz", 165);

                File srcFile = resolveSafeFile(srcRelPath, false);
                if (!srcFile.exists()) {
                    call.reject("Không tìm thấy video nguồn: " + srcRelPath);
                    return;
                }
                File pcmFile = resolveSafeFile(pcmRelPath, true);

                emitTranscribeProgress(6, "Đang giải mã âm thanh 16kHz phần cứng siêu tốc...");
                NativeAudioAnalyzer.ensureDecodedPcm16k(srcFile, pcmFile, (pct, msg) -> {
                    emitTranscribeProgress(4 + (pct * 10) / 100, msg);
                });

                // Chạy nén ADTS AAC 16kHz đa luồng song song ở nền (ghi nguyên tử qua .building)
                // và trả ngay danh sách cụm thoại ở mốc 20% để JS khởi chạy các lô mạng đầu tiên lập tức!
                String adtsRelPath = pcmRelPath.replaceAll("\\.pcm$", ".aac");
                if (adtsRelPath.equals(pcmRelPath)) adtsRelPath = pcmRelPath + ".aac";
                final File adtsFile = resolveSafeFile(adtsRelPath, true);
                if (!NativeAudioAnalyzer.isAdtsCacheReady(pcmFile, adtsFile)) {
                    executor.submit(() -> {
                        try {
                            NativeAudioAnalyzer.ensureEncodedAdts16k(pcmFile, adtsFile, null);
                        } catch (Exception ignored) {
                            // Automatic WAV fallback will handle any device without AAC encoder
                        }
                    });
                }

                emitTranscribeProgress(15, "Đang lọc dải giọng 180Hz–3800Hz & dò mốc 5ms đa nhân...");
                short[] pcmShorts = NativeAudioAnalyzer.loadPcmShorts(pcmFile);
                int totalSamples = pcmShorts.length;
                List<double[]> islands = NativeAudioAnalyzer.detectVocalIslandsNative(pcmShorts);

                emitTranscribeProgress(18, "Đang đo tần số F0 Nam/Nữ (" + islands.size() + " cụm)...");
                JSArray analyzed = NativeAudioAnalyzer.computeGenderBatchParallel(pcmShorts, islands, thresholdHz);
                JSArray faint = NativeAudioAnalyzer.computeGenderBatchParallel(
                        pcmShorts, NativeAudioAnalyzer.detectFaintIslands(pcmShorts, islands), thresholdHz);
                // Free ~115MB PCM heap immediately
                pcmShorts = null;

                emitTranscribeProgress(20, "Đã dò xong " + islands.size() + " cụm thoại, bắt đầu nghe AI Turbo...");

                JSObject ret = new JSObject();
                ret.put("pcmPath", pcmFile.getAbsolutePath());
                ret.put("adtsRelPath", adtsRelPath);
                ret.put("islands", analyzed);
                ret.put("faintIslands", faint);
                ret.put("totalSamples", totalSamples);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("analyzeAudioNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void readAudioSlicesWavBase64(PluginCall call) {
        runSafe(call, () -> {
            try {
                String pcmRelPath = call.getString("pcmRelPath", "");
                JSONArray slicesJson = call.getArray("slices");
                File pcmFile = resolveSafeFile(pcmRelPath, false);
                if (!pcmFile.exists()) {
                    call.reject("Không tìm thấy cache PCM: " + pcmRelPath);
                    return;
                }
                List<double[]> slices = new ArrayList<>();
                if (slicesJson != null) {
                    for (int i = 0; i < slicesJson.length(); i++) {
                        JSONObject o = slicesJson.optJSONObject(i);
                        if (o != null) {
                            slices.add(new double[]{o.optDouble("start", 0.0), o.optDouble("end", 0.5)});
                        }
                    }
                }
                JSArray clips = NativeAudioAnalyzer.readWavSlicesBase64(pcmFile, slices);
                JSObject ret = new JSObject();
                ret.put("clips", clips);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("readAudioSlicesWavBase64 failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void transcribeGeminiBatchNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String pcmRelPath = call.getString("pcmRelPath", "");
                String adtsRelPath = call.getString("adtsRelPath", "");
                String apiKey = call.getString("apiKey", "");
                String modelId = call.getString("modelId", "gemini-3.5-flash-lite");
                String promptText = call.getString("promptText", "");
                JSONArray slicesJson = call.getArray("slices");

                File pcmFile = resolveSafeFile(pcmRelPath, false);
                if (!pcmFile.exists()) {
                    call.reject("Không tìm thấy cache PCM: " + pcmRelPath);
                    return;
                }
                if (adtsRelPath == null || adtsRelPath.trim().isEmpty()) {
                    adtsRelPath = pcmRelPath.replaceAll("\\.pcm$", ".aac");
                    if (adtsRelPath.equals(pcmRelPath)) adtsRelPath = pcmRelPath + ".aac";
                }
                File adtsFile = resolveSafeFile(adtsRelPath, true);

                List<double[]> slices = new ArrayList<>();
                if (slicesJson != null) {
                    for (int i = 0; i < slicesJson.length(); i++) {
                        JSONObject o = slicesJson.optJSONObject(i);
                        if (o != null) {
                            slices.add(new double[]{o.optDouble("start", 0.0), o.optDouble("end", 0.5)});
                        }
                    }
                }

                NativeAudioAnalyzer.EncodedClipBatch batch =
                        NativeAudioAnalyzer.readEncodedSlicesForGemini(pcmFile, adtsFile, slices);

                // Pre-size exact JSON payload capacity & send zero-copy directly from backing buffer!
                int totalRawClipBytes = 0;
                for (int i = 0; i < batch.clips.size(); i++) {
                    totalRawClipBytes += batch.clips.get(i).length;
                }
                int estJsonCap = Math.max(
                        4096,
                        512 + promptText.length() * 3 + ((totalRawClipBytes + 2) / 3) * 4 + batch.clips.size() * 112
                );
                DirectByteArrayOutputStream jsonOut = new DirectByteArrayOutputStream(estJsonCap);
                jsonOut.write("{\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":".getBytes(StandardCharsets.UTF_8));
                jsonOut.write(JSONObject.quote(promptText).getBytes(StandardCharsets.UTF_8));
                jsonOut.write((byte) '}');

                byte[] mimePrefix = (",{\"inlineData\":{\"mimeType\":\"" + batch.mimeType + "\",\"data\":\"").getBytes(StandardCharsets.UTF_8);
                byte[] mimeSuffix = "\"}}".getBytes(StandardCharsets.UTF_8);

                for (int i = 0; i < batch.clips.size(); i++) {
                    double[] sl = slices.get(i);
                    double dur = Math.max(0.2, sl[1] - sl[0]);
                    String label = String.format(java.util.Locale.US, "Clip idx=%d (%.1fs):", i, dur);
                    jsonOut.write(",{\"text\":".getBytes(StandardCharsets.UTF_8));
                    jsonOut.write(JSONObject.quote(label).getBytes(StandardCharsets.UTF_8));
                    jsonOut.write((byte) '}');

                    jsonOut.write(mimePrefix);
                    byte[] b64Bytes = Base64.encode(batch.clips.get(i), Base64.NO_WRAP);
                    jsonOut.write(b64Bytes);
                    jsonOut.write(mimeSuffix);
                }
                boolean supportsStrictJsonMime = modelId != null
                        && modelId.toLowerCase(java.util.Locale.US).contains("flash");
                String genCfgTail = supportsStrictJsonMime
                        ? "]}],\"generationConfig\":{\"temperature\":0,\"responseMimeType\":\"application/json\"}}"
                        : "]}],\"generationConfig\":{\"temperature\":0}}";
                jsonOut.write(genCfgTail.getBytes(StandardCharsets.UTF_8));

                String url = "https://generativelanguage.googleapis.com/v1beta/models/"
                        + Uri.encode(modelId) + ":generateContent?key=" + Uri.encode(apiKey);

                Request req = new Request.Builder()
                        .url(url)
                        .post(RequestBody.create(jsonOut.rawBuffer(), JSON_UTF8_MEDIA_TYPE, 0, jsonOut.rawCount()))
                        .build();

                try (Response resp = geminiBatchHttpClient.newCall(req).execute()) {
                    String respText = resp.body() != null ? resp.body().string() : "";
                    JSObject respHeaders = new JSObject();
                    Headers h = resp.headers();
                    for (int i = 0; i < h.size(); i++) {
                        respHeaders.put(h.name(i).toLowerCase(), h.value(i));
                    }
                    JSObject ret = new JSObject();
                    ret.put("status", resp.code());
                    ret.put("text", respText);
                    ret.put("headers", respHeaders);
                    ret.put("mimeType", batch.mimeType);
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("transcribeGeminiBatchNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void buildDubPreviewWavNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String dstRelPath = call.getString("dstRelPath", "");
                double totalDurationSec = call.getDouble("totalDurationSec", 10.0);
                int sampleRate = call.getInt("sampleRate", 24000);
                JSONArray items = call.getArray("placements");

                File outWav = resolveSafeFile(dstRelPath, true);
                List<NativeAudioAnalyzer.DubPlacement> placements = new ArrayList<>();
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject o = items.optJSONObject(i);
                        if (o == null) continue;
                        String absOrRel = o.optString("path", "");
                        double startSec = Math.max(0.0, o.optDouble("start", 0.0));
                        if (absOrRel.isEmpty()) continue;
                        File wf = absOrRel.startsWith("/") ? new File(absOrRel) : resolveSafeFile(absOrRel, false);
                        if (wf.exists()) {
                            placements.add(new NativeAudioAnalyzer.DubPlacement(wf, Math.round(startSec * sampleRate)));
                        }
                    }
                }

                NativeAudioAnalyzer.buildDubPreviewWavStreaming(outWav, totalDurationSec, sampleRate, placements);
                JSObject ret = new JSObject();
                ret.put("path", outWav.getAbsolutePath());
                ret.put("size", outWav.length());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("buildDubPreviewWavNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void mixFinalAudioWavNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String origRelPath = call.getString("origRelPath", "");
                String dstRelPath = call.getString("dstRelPath", "");
                double totalDurationSec = call.getDouble("totalDurationSec", 10.0);
                int sampleRate = call.getInt("sampleRate", 24000);
                double origVol = call.getDouble("originalVolume", 0.22);
                double dubVol = call.getDouble("dubVolume", 1.05);
                boolean autoDuck = Boolean.TRUE.equals(call.getBoolean("autoDucking", true));
                double duckLvl = call.getDouble("duckingLevel", 0.25);
                JSONArray items = call.getArray("placements");

                File origWav = (origRelPath != null && !origRelPath.isEmpty())
                        ? resolveSafeFile(origRelPath, false) : null;
                File outWav = resolveSafeFile(dstRelPath, true);
                List<NativeAudioAnalyzer.DubPlacement> placements = new ArrayList<>();
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject o = items.optJSONObject(i);
                        if (o == null) continue;
                        String absOrRel = o.optString("path", "");
                        double startSec = Math.max(0.0, o.optDouble("start", 0.0));
                        if (absOrRel.isEmpty()) continue;
                        File wf = absOrRel.startsWith("/") ? new File(absOrRel) : resolveSafeFile(absOrRel, false);
                        if (wf.exists()) {
                            placements.add(new NativeAudioAnalyzer.DubPlacement(wf, Math.round(startSec * sampleRate)));
                        }
                    }
                }

                long totalSamples = NativeAudioAnalyzer.mixFinalAudioWavStreaming(
                        origWav, outWav, totalDurationSec, sampleRate, placements,
                        origVol, dubVol, autoDuck, duckLvl
                );
                JSObject ret = new JSObject();
                ret.put("path", outWav.getAbsolutePath());
                ret.put("totalSamples", totalSamples);
                ret.put("sampleRate", sampleRate);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("mixFinalAudioWavNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void readAudioWavChunkBase64(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                long sampleOffset = call.getData().optLong("sampleOffset", 0L);
                int sampleCount = call.getInt("sampleCount", 240000);
                File wavFile = resolveSafeFile(relPath, false);
                String b64 = NativeAudioAnalyzer.readWavPcm16ChunkBase64(wavFile, sampleOffset, sampleCount);
                JSObject ret = new JSObject();
                ret.put("base64", b64);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("readAudioWavChunkBase64 failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void detectPitchBatchNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String pcmRelPath = call.getString("pcmRelPath", "");
                int thresholdHz = call.getInt("pitchThresholdHz", 165);
                JSONArray intervalsJson = call.getArray("intervals");

                File srcFile = resolveSafeFile(srcRelPath, false);
                File pcmFile = resolveSafeFile(pcmRelPath, true);
                if (!pcmFile.exists() || pcmFile.length() < 32000) {
                    NativeAudioAnalyzer.ensureDecodedPcm16k(srcFile, pcmFile, null);
                }

                List<double[]> intervals = new ArrayList<>();
                if (intervalsJson != null) {
                    for (int i = 0; i < intervalsJson.length(); i++) {
                        JSONObject o = intervalsJson.optJSONObject(i);
                        if (o != null) {
                            intervals.add(new double[]{o.optDouble("start", 0.0), o.optDouble("end", 0.5)});
                        }
                    }
                }

                short[] pcmShorts = NativeAudioAnalyzer.loadPcmShorts(pcmFile);
                JSArray out = NativeAudioAnalyzer.computeGenderBatchParallel(pcmShorts, intervals, thresholdHz);
                JSObject ret = new JSObject();
                ret.put("results", out);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("detectPitchBatchNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void extractOcrSubtitlesNative(PluginCall call) {
        runSafe(call, () -> {
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String language = call.getString("language", "zh");
                double normX0 = call.getDouble("normX0", 0.06);
                double normY0 = call.getDouble("normY0", 0.64);
                double normX1 = call.getDouble("normX1", 0.94);
                double normY1 = call.getDouble("normY1", 0.98);
                JSONArray speechArr = call.getArray("speechIntervals");

                File srcFile = resolveSafeFile(srcRelPath, false);
                if (!srcFile.exists()) {
                    call.reject("Không tìm thấy video nguồn: " + srcRelPath);
                    return;
                }

                List<double[]> speechHints = null;
                if (speechArr != null && speechArr.length() > 0) {
                    speechHints = new ArrayList<>(speechArr.length());
                    for (int i = 0; i < speechArr.length(); i++) {
                        JSONObject o = speechArr.optJSONObject(i);
                        if (o != null) {
                            speechHints.add(new double[]{o.optDouble("start", 0.0), o.optDouble("end", 0.5)});
                        }
                    }
                }

                JSArray segments = NativeVideoOcrEngine.extractSubtitles(
                        srcFile,
                        language,
                        normX0,
                        normY0,
                        normX1,
                        normY1,
                        speechHints,
                        call.getData().optLong("budgetMs", 0L),
                        (pct, msg) -> emitTranscribeProgress(pct, msg)
                );

                JSObject ret = new JSObject();
                ret.put("segments", segments);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("extractOcrSubtitlesNative failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void setPlayerFullscreen(PluginCall call) {
        final boolean fullscreen = Boolean.TRUE.equals(call.getBoolean("fullscreen", false));
        final String orientation = call.getString("orientation", fullscreen ? "sensor" : "unspecified");

        Activity activity = getActivity();
        if (activity == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            call.resolve(ret);
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                Window window = activity.getWindow();
                if (window != null) {
                    View decorView = window.getDecorView();
                    WindowInsetsControllerCompat controller =
                            WindowCompat.getInsetsController(window, decorView);
                    if (fullscreen) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            WindowManager.LayoutParams lp = window.getAttributes();
                            lp.layoutInDisplayCutoutMode =
                                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                            window.setAttributes(lp);
                        }
                        if (controller != null) {
                            controller.setSystemBarsBehavior(
                                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                            );
                            controller.hide(WindowInsetsCompat.Type.systemBars());
                        }
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            WindowManager.LayoutParams lp = window.getAttributes();
                            lp.layoutInDisplayCutoutMode =
                                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                            window.setAttributes(lp);
                        }
                        if (controller != null) {
                            controller.show(WindowInsetsCompat.Type.systemBars());
                        }
                    }
                }

                int reqOrient = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
                if (fullscreen) {
                    if ("landscape".equalsIgnoreCase(orientation)) {
                        reqOrient = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
                    } else if ("portrait".equalsIgnoreCase(orientation)) {
                        reqOrient = ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
                    } else {
                        reqOrient = ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR;
                    }
                }
                activity.setRequestedOrientation(reqOrient);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("fullscreen", fullscreen);
                ret.put("orientation", orientation);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("setPlayerFullscreen failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void pickAndImportVideo(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("video/*");
            intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
            startActivityForResult(call, intent, "handlePickedVideo");
        } catch (Exception fallbackExc) {
            try {
                Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                fallback.addCategory(Intent.CATEGORY_OPENABLE);
                fallback.setType("video/*");
                startActivityForResult(call, fallback, "handlePickedVideo");
            } catch (Exception e) {
                call.reject("Không thể mở Bộ sưu tập video: " + e.getMessage(), e);
            }
        }
    }

    @ActivityCallback
    private void handlePickedVideo(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        final Uri uri = result.getData().getData();
        if (uri == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        emitImportProgress(6, "Đang nhập trực tiếp video gốc tốc độ cao...");

        runSafe(call, () -> {
            String projectId = UUID.randomUUID().toString().replace("-", "").substring(0, 10);
            ContentResolver resolver = getContext().getContentResolver();
            String displayName = "Video từ điện thoại";
            long declaredSize = -1L;

            try (Cursor cursor = resolver.query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        String rawName = cursor.getString(nameIdx);
                        if (rawName != null && !rawName.trim().isEmpty()) {
                            displayName = rawName.replaceAll("\\.[^.]+$", "");
                        }
                    }
                    int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        declaredSize = cursor.getLong(sizeIdx);
                    }
                }
            } catch (Exception ignored) {}

            try {
                File outFile = resolveSafeFile("projects/" + projectId + "/source.mp4", true);
                long copiedBytes = 0L;
                boolean channelCopied = false;

                // Tier 1: Direct Linux Kernel FileChannel DMA zero-copy transfer (~400-1500 MB/s on UFS flash!)
                try (ParcelFileDescriptor pfd = resolver.openFileDescriptor(uri, "r")) {
                    if (pfd != null) {
                        long statSize = pfd.getStatSize();
                        long totalBytes = statSize > 0 ? statSize : declaredSize;
                        if (totalBytes > 0) {
                            try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor());
                                 FileChannel inCh = fis.getChannel();
                                 FileOutputStream fos = new FileOutputStream(outFile);
                                 FileChannel outCh = fos.getChannel()) {
                                long slice = 8L * 1024L * 1024L; // 8MB kernel DMA slices
                                int lastPct = 6;
                                while (copiedBytes < totalBytes) {
                                    long transferred = outCh.transferFrom(inCh, copiedBytes, Math.min(slice, totalBytes - copiedBytes));
                                    if (transferred <= 0) break;
                                    copiedBytes += transferred;
                                    int pct = Math.min(88, Math.max(8, (int) ((copiedBytes * 88L) / totalBytes)));
                                    if (pct >= lastPct + 5) {
                                        lastPct = pct;
                                        double mb = totalBytes / (1024.0 * 1024.0);
                                        emitImportProgress(pct, String.format("Đang nhập siêu tốc (%d%% · %.0f MB)...", pct, mb));
                                    }
                                }
                                outCh.force(false);
                                if (copiedBytes >= totalBytes && copiedBytes > 0) {
                                    channelCopied = true;
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                    // Fall through to 1MB native stream buffer
                }

                // Tier 2: 1MB Native Byte Buffer Stream (for virtual/cloud providers where statSize is unknown)
                if (!channelCopied) {
                    copiedBytes = 0L;
                    try (InputStream in = resolver.openInputStream(uri);
                         FileOutputStream fos = new FileOutputStream(outFile)) {
                        if (in == null) {
                            throw new RuntimeException("Không thể mở luồng đọc video từ Bộ sưu tập.");
                        }
                        byte[] buf = new byte[1024 * 1024]; // 1MB native buffer
                        int n;
                        int lastPct = 6;
                        while ((n = in.read(buf)) != -1) {
                            fos.write(buf, 0, n);
                            copiedBytes += n;
                            if (declaredSize > 0) {
                                int pct = Math.min(88, Math.max(8, (int) ((copiedBytes * 88L) / declaredSize)));
                                if (pct >= lastPct + 5) {
                                    lastPct = pct;
                                    double mb = declaredSize / (1024.0 * 1024.0);
                                    emitImportProgress(pct, String.format("Đang nhập siêu tốc (%d%% · %.0f MB)...", pct, mb));
                                }
                            }
                        }
                        fos.flush();
                    }
                }

                if (copiedBytes <= 0 || !outFile.exists()) {
                    call.reject("File video rỗng hoặc không hợp lệ.");
                    return;
                }

                emitImportProgress(93, "Đang trích xuất độ phân giải gốc & ảnh thu nhỏ...");

                // Native Hardware MediaMetadataRetriever (~50ms via direct OS lseek, even on 1GB+ videos!)
                int width = 1080;
                int height = 1920;
                double durationSec = 10.0;
                boolean hasAudio = true;
                String thumbAbsPath = "";

                MediaMetadataRetriever mmr = new MediaMetadataRetriever();
                try {
                    mmr.setDataSource(outFile.getAbsolutePath());
                    String wStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
                    String hStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
                    String rotStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
                    String durStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                    String audStr = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO);

                    int rawW = wStr != null ? Integer.parseInt(wStr.trim()) : 1080;
                    int rawH = hStr != null ? Integer.parseInt(hStr.trim()) : 1920;
                    int rot = rotStr != null ? Integer.parseInt(rotStr.trim()) : 0;
                    if (rot == 90 || rot == 270 || rot == -90 || rot == -270) {
                        width = rawH;
                        height = rawW;
                    } else {
                        width = rawW;
                        height = rawH;
                    }
                    if (durStr != null) {
                        long durMs = Long.parseLong(durStr.trim());
                        if (durMs > 0) durationSec = durMs / 1000.0;
                    }
                    if (audStr != null) {
                        hasAudio = "yes".equalsIgnoreCase(audStr.trim()) || "true".equalsIgnoreCase(audStr.trim());
                    }

                    long seekUs = Math.min(1_000_000L, Math.round(durationSec * 150_000.0));
                    int thumbW = 320;
                    int thumbH = Math.max(180, Math.round((thumbW * (float) height) / Math.max(1, width)));
                    Bitmap bmp = null;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                        bmp = mmr.getScaledFrameAtTime(seekUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, thumbW, thumbH);
                    }
                    if (bmp == null) {
                        Bitmap rawBmp = mmr.getFrameAtTime(seekUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                        if (rawBmp != null) {
                            bmp = Bitmap.createScaledBitmap(rawBmp, thumbW, thumbH, true);
                            if (bmp != rawBmp) rawBmp.recycle();
                        }
                    }
                    if (bmp != null) {
                        File thumbFile = resolveSafeFile("projects/" + projectId + "/thumb.jpg", true);
                        try (FileOutputStream tfos = new FileOutputStream(thumbFile)) {
                            bmp.compress(Bitmap.CompressFormat.JPEG, 82, tfos);
                            tfos.flush();
                        }
                        bmp.recycle();
                        thumbAbsPath = thumbFile.getAbsolutePath();
                    }
                } catch (Exception ignored) {
                } finally {
                    try { mmr.release(); } catch (Exception ignored) {}
                }

                emitImportProgress(100, "Hoàn tất nhập video!");

                JSObject ret = new JSObject();
                ret.put("cancelled", false);
                ret.put("projectId", projectId);
                ret.put("title", displayName);
                ret.put("path", outFile.getAbsolutePath());
                ret.put("thumbPath", thumbAbsPath);
                ret.put("width", width);
                ret.put("height", height);
                ret.put("duration", durationSec);
                ret.put("hasAudio", hasAudio);
                ret.put("size", copiedBytes);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Lỗi nhập video từ thiết bị: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void httpRequest(PluginCall call) {
        runSafe(call, () -> {
            try {
                String url = call.getString("url", "");
                String method = call.getString("method", "GET").toUpperCase();
                String bodyStr = call.getString("body", null);
                String contentType = call.getString("contentType", "application/json; charset=utf-8");
                boolean followRedirects = call.getBoolean("followRedirects", true);
                JSObject headersObj = call.getObject("headers");

                Request.Builder reqBuilder = new Request.Builder().url(url);
                applyHeaders(reqBuilder, headersObj);

                if ("POST".equals(method) || "PUT".equals(method)) {
                    byte[] payload = bodyStr != null ? bodyStr.getBytes(StandardCharsets.UTF_8) : new byte[0];
                    reqBuilder.method(method, RequestBody.create(payload, MediaType.parse(contentType)));
                } else {
                    reqBuilder.method(method, null);
                }

                OkHttpClient client = followRedirects ? httpClient : noRedirectClient;
                try (Response resp = client.newCall(reqBuilder.build()).execute()) {
                    String respText = "";
                    ResponseBody rb = resp.body();
                    if (rb != null) {
                        respText = rb.string();
                    }
                    JSObject respHeaders = new JSObject();
                    Headers h = resp.headers();
                    for (int i = 0; i < h.size(); i++) {
                        respHeaders.put(h.name(i).toLowerCase(), h.value(i));
                    }

                    JSObject ret = new JSObject();
                    ret.put("status", resp.code());
                    ret.put("url", resp.request().url().toString());
                    ret.put("location", resp.header("Location", ""));
                    ret.put("text", respText);
                    ret.put("headers", respHeaders);
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("HTTP request failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void downloadToAppFile(PluginCall call) {
        runSafe(call, () -> {
            try {
                String url = call.getString("url", "");
                String relPath = call.getString("relPath", "");
                JSObject headersObj = call.getObject("headers");
                File outFile = resolveSafeFile(relPath, true);

                Request.Builder reqBuilder = new Request.Builder().url(url);
                applyHeaders(reqBuilder, headersObj);

                try (Response resp = httpClient.newCall(reqBuilder.build()).execute()) {
                    if (!resp.isSuccessful() || resp.body() == null) {
                        call.reject("Download HTTP " + resp.code());
                        return;
                    }
                    String ctype = resp.header("Content-Type", "");
                    long totalWritten = 0;
                    try (InputStream in = resp.body().byteStream();
                         FileOutputStream fos = new FileOutputStream(outFile)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            fos.write(buf, 0, n);
                            totalWritten += n;
                        }
                        fos.flush();
                    }
                    JSObject ret = new JSObject();
                    ret.put("path", outFile.getAbsolutePath());
                    ret.put("size", totalWritten);
                    ret.put("contentType", ctype);
                    ret.put("finalUrl", resp.request().url().toString());
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("Download failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void writeAppFileAtPosition(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                String b64 = call.getString("base64", "");
                long position = call.getData().optLong("position", 0L);
                boolean truncate = call.getBoolean("truncate", false);
                File outFile = resolveSafeFile(relPath, true);

                int commaIdx = b64.indexOf(',');
                if (commaIdx >= 0 && commaIdx < 128) {
                    b64 = b64.substring(commaIdx + 1);
                }
                byte[] data = b64.isEmpty() ? new byte[0] : Base64.decode(b64, Base64.DEFAULT);

                try (RandomAccessFile raf = new RandomAccessFile(outFile, "rw")) {
                    if (truncate) {
                        raf.setLength(0);
                    }
                    if (data.length > 0) {
                        raf.seek(Math.max(0L, position));
                        raf.write(data);
                    }
                }

                JSObject ret = new JSObject();
                ret.put("path", outFile.getAbsolutePath());
                ret.put("size", outFile.length());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("writeAppFileAtPosition failed: " + e.getMessage(), e);
            }
        });
    }

    private void writeWavHeader(RandomAccessFile raf, long pcmDataBytes, int sampleRate) throws Exception {
        raf.seek(0);
        ByteBuffer hdr = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        long riffSize = Math.min(0xFFFFFFFFL, 36L + pcmDataBytes);
        long dataSize = Math.min(0xFFFFFFFFL, pcmDataBytes);
        hdr.put(new byte[]{'R', 'I', 'F', 'F'});
        hdr.putInt((int) riffSize);
        hdr.put(new byte[]{'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
        hdr.putInt(16);
        hdr.putShort((short) 1); // PCM
        hdr.putShort((short) 1); // Mono
        hdr.putInt(sampleRate);
        hdr.putInt(sampleRate * 2);
        hdr.putShort((short) 2);
        hdr.putShort((short) 16);
        hdr.put(new byte[]{'d', 'a', 't', 'a'});
        hdr.putInt((int) dataSize);
        raf.write(hdr.array());
    }

    @PluginMethod
    public void extractAudioToWav16BitMono(PluginCall call) {
        runSafe(call, () -> {
            MediaExtractor extractor = new MediaExtractor();
            MediaCodec codec = null;
            try {
                String srcRelPath = call.getString("srcRelPath", "");
                String dstRelPath = call.getString("dstRelPath", "");
                int targetSr = call.getInt("targetSampleRate", 16000);
                if (targetSr < 8000 || targetSr > 48000) targetSr = 16000;

                File srcFile = resolveSafeFile(srcRelPath, false);
                if (!srcFile.exists()) {
                    call.reject("Source media not found: " + srcRelPath);
                    return;
                }
                File dstFile = resolveSafeFile(dstRelPath, true);

                // Tái sử dụng ngay cache audio_16k.pcm nếu đã giải mã (tiết kiệm cả phút giải mã lại video 1 tiếng!)
                if (targetSr == 16000 && srcFile.getParentFile() != null) {
                    File cachedPcm = new File(srcFile.getParentFile(), "audio_16k.pcm");
                    if (cachedPcm.exists() && cachedPcm.length() > 32000L
                            && cachedPcm.lastModified() >= srcFile.lastModified()) {
                        long pcmBytes = (cachedPcm.length() / 2L) * 2L;
                        try (RandomAccessFile raf = new RandomAccessFile(dstFile, "rw");
                             FileInputStream fis = new FileInputStream(cachedPcm);
                             FileChannel inCh = fis.getChannel()) {
                            raf.setLength(0);
                            writeWavHeader(raf, pcmBytes, 16000);
                            FileChannel outCh = raf.getChannel();
                            long pos = 0L;
                            while (pos < pcmBytes) {
                                long n = outCh.transferFrom(inCh, 44L + pos, Math.min(8L * 1024L * 1024L, pcmBytes - pos));
                                if (n <= 0) break;
                                pos += n;
                            }
                            JSObject ret = new JSObject();
                            ret.put("path", dstFile.getAbsolutePath());
                            ret.put("samples", pcmBytes / 2L);
                            ret.put("hasAudio", true);
                            call.resolve(ret);
                            return;
                        }
                    }
                }

                extractor.setDataSource(srcFile.getAbsolutePath());
                int audioTrack = -1;
                MediaFormat format = null;
                for (int i = 0; i < extractor.getTrackCount(); i++) {
                    MediaFormat mf = extractor.getTrackFormat(i);
                    String mime = mf.getString(MediaFormat.KEY_MIME);
                    if (mime != null && mime.startsWith("audio/")) {
                        audioTrack = i;
                        format = mf;
                        break;
                    }
                }

                try (RandomAccessFile raf = new RandomAccessFile(dstFile, "rw")) {
                    raf.setLength(0);
                    writeWavHeader(raf, 0, targetSr);

                    if (audioTrack < 0 || format == null) {
                        // Video has no audio track -> write 0.5s silent WAV safely
                        byte[] silence = new byte[targetSr];
                        raf.write(silence);
                        writeWavHeader(raf, silence.length, targetSr);
                        JSObject ret = new JSObject();
                        ret.put("path", dstFile.getAbsolutePath());
                        ret.put("samples", silence.length / 2);
                        ret.put("hasAudio", false);
                        call.resolve(ret);
                        return;
                    }

                    extractor.selectTrack(audioTrack);
                    String mime = format.getString(MediaFormat.KEY_MIME);
                    int srcSr = format.containsKey(MediaFormat.KEY_SAMPLE_RATE)
                            ? format.getInteger(MediaFormat.KEY_SAMPLE_RATE) : 44100;
                    int srcCh = format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)
                            ? Math.max(1, format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)) : 2;

                    try {
                        format.setInteger(MediaFormat.KEY_OPERATING_RATE, Short.MAX_VALUE);
                        format.setInteger(MediaFormat.KEY_PRIORITY, 1);
                    } catch (Exception ignored) {}

                    codec = MediaCodec.createDecoderByType(mime);
                    codec.configure(format, null, null, 0);
                    codec.start();

                    MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                    short[] monoBuf = new short[4096];
                    boolean inputDone = false;
                    boolean outputDone = false;
                    long totalPcmBytes = 0;

                    double step = (double) srcSr / (double) targetSr;
                    double srcPos = 0.0;
                    short prevSample = 0;
                    boolean hasPrev = false;
                    byte[] writeBuf = new byte[65536];
                    int writePos = 0;

                    while (!outputDone) {
                        while (!inputDone) {
                            int inIdx = codec.dequeueInputBuffer(0);
                            if (inIdx < 0) break;
                            ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                            if (inBuf != null) {
                                int sampleSize = extractor.readSampleData(inBuf, 0);
                                if (sampleSize < 0) {
                                    codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                    inputDone = true;
                                } else {
                                    long pts = extractor.getSampleTime();
                                    codec.queueInputBuffer(inIdx, 0, sampleSize, Math.max(0L, pts), 0);
                                    extractor.advance();
                                }
                            }
                        }

                        long waitUs = 1500;
                        while (!outputDone) {
                            int outIdx = codec.dequeueOutputBuffer(info, waitUs);
                            if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) break;
                            waitUs = 0;
                            if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                                MediaFormat outFmt = codec.getOutputFormat();
                                if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                                    srcSr = Math.max(8000, outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE));
                                    step = (double) srcSr / (double) targetSr;
                                }
                                if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                                    srcCh = Math.max(1, outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                                }
                                continue;
                            }
                            if (outIdx >= 0) {
                                ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                                if (outBuf != null && info.size > 0) {
                                    outBuf.position(info.offset);
                                    outBuf.limit(info.offset + info.size);
                                    ShortBuffer sb = outBuf.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer();
                                    int totalShorts = sb.remaining();
                                    int frames = totalShorts / srcCh;

                                    if (frames > 0) {
                                        if (monoBuf.length < frames) monoBuf = new short[frames];
                                        if (srcCh == 1) {
                                            sb.get(monoBuf, 0, frames);
                                        } else {
                                            for (int f = 0; f < frames; f++) {
                                                int sum = 0;
                                                for (int c = 0; c < srcCh; c++) {
                                                    sum += sb.get();
                                                }
                                                monoBuf[f] = (short) (sum / srcCh);
                                            }
                                        }

                                        if (!hasPrev) {
                                            prevSample = monoBuf[0];
                                            hasPrev = true;
                                        }

                                        while (srcPos < frames) {
                                            int idx0 = (int) Math.floor(srcPos);
                                            double frac = srcPos - idx0;
                                            short s0 = idx0 < 0 ? prevSample : monoBuf[idx0];
                                            short s1 = (idx0 + 1 < frames) ? monoBuf[idx0 + 1] : monoBuf[frames - 1];
                                            int interp = (int) Math.round(s0 + (s1 - s0) * frac);
                                            if (interp > 32767) interp = 32767;
                                            else if (interp < -32768) interp = -32768;

                                            writeBuf[writePos++] = (byte) (interp & 0xFF);
                                            writeBuf[writePos++] = (byte) ((interp >> 8) & 0xFF);
                                            if (writePos >= writeBuf.length - 2) {
                                                raf.write(writeBuf, 0, writePos);
                                                totalPcmBytes += writePos;
                                                writePos = 0;
                                            }
                                            srcPos += step;
                                        }
                                        srcPos -= frames;
                                        prevSample = monoBuf[frames - 1];
                                    }
                                }
                                codec.releaseOutputBuffer(outIdx, false);
                                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                    outputDone = true;
                                }
                            }
                        }
                    }

                    if (writePos > 0) {
                        raf.write(writeBuf, 0, writePos);
                        totalPcmBytes += writePos;
                    }
                    writeWavHeader(raf, totalPcmBytes, targetSr);

                    JSObject ret = new JSObject();
                    ret.put("path", dstFile.getAbsolutePath());
                    ret.put("samples", totalPcmBytes / 2);
                    ret.put("hasAudio", true);
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("extractAudioToWav16BitMono failed: " + e.getMessage(), e);
            } finally {
                if (codec != null) {
                    try { codec.stop(); } catch (Exception ignored) {}
                    try { codec.release(); } catch (Exception ignored) {}
                }
                try { extractor.release(); } catch (Exception ignored) {}
            }
        });
    }

    @PluginMethod
    public void writeAppFileBase64(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                String b64 = call.getString("base64", "");
                boolean append = call.getBoolean("append", false);
                File outFile = resolveSafeFile(relPath, true);

                int commaIdx = b64.indexOf(',');
                if (commaIdx >= 0 && commaIdx < 128) {
                    b64 = b64.substring(commaIdx + 1);
                }
                byte[] data = Base64.decode(b64, Base64.DEFAULT);
                try (FileOutputStream fos = new FileOutputStream(outFile, append)) {
                    fos.write(data);
                    fos.flush();
                }

                JSObject ret = new JSObject();
                ret.put("path", outFile.getAbsolutePath());
                ret.put("size", outFile.length());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("writeAppFileBase64 failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void readAppFileBase64(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                File inFile = resolveSafeFile(relPath, false);
                if (!inFile.exists()) {
                    call.reject("File not found: " + relPath);
                    return;
                }
                byte[] bytes = new byte[(int) inFile.length()];
                try (FileInputStream fis = new FileInputStream(inFile)) {
                    int off = 0;
                    while (off < bytes.length) {
                        int r = fis.read(bytes, off, bytes.length - off);
                        if (r <= 0) break;
                        off += r;
                    }
                }
                JSObject ret = new JSObject();
                ret.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                ret.put("size", bytes.length);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("readAppFileBase64 failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void deleteAppPath(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                File target = resolveSafeFile(relPath, false);
                deleteRecursively(target);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("deleteAppPath failed: " + e.getMessage(), e);
            }
        });
    }

    private void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) {
                    deleteRecursively(c);
                }
            }
        }
        f.delete();
    }

    @PluginMethod
    public void edgeTtsSynthesize(PluginCall call) {
        runSafe(call, () -> {
            try {
                String wssUrl = call.getString("wssUrl", "");
                String configMsg = call.getString("configMsg", "");
                String ssmlMsg = call.getString("ssmlMsg", "");
                String relPath = call.getString("relPath", "");
                JSObject headersObj = call.getObject("headers");
                File outFile = resolveSafeFile(relPath, true);

                Request.Builder reqBuilder = new Request.Builder().url(wssUrl);
                applyHeaders(reqBuilder, headersObj);

                ByteArrayOutputStream audioStream = new ByteArrayOutputStream(32768);
                CountDownLatch latch = new CountDownLatch(1);
                AtomicReference<String> errRef = new AtomicReference<>(null);
                AtomicReference<String> serverDateRef = new AtomicReference<>("");

                WebSocket ws = httpClient.newWebSocket(reqBuilder.build(), new WebSocketListener() {
                    @Override
                    public void onOpen(WebSocket webSocket, Response response) {
                        if (response != null) {
                            String d = response.header("Date", "");
                            if (d != null) serverDateRef.set(d);
                        }
                        webSocket.send(configMsg);
                        webSocket.send(ssmlMsg);
                    }

                    @Override
                    public void onMessage(WebSocket webSocket, String text) {
                        if (text != null && text.contains("Path:turn.end")) {
                            webSocket.close(1000, "done");
                            latch.countDown();
                        }
                    }

                    @Override
                    public void onMessage(WebSocket webSocket, ByteString bytes) {
                        if (bytes == null || bytes.size() < 2) return;
                        int headerLen = ((bytes.getByte(0) & 0xFF) << 8) | (bytes.getByte(1) & 0xFF);
                        int audioStart = 2 + headerLen;
                        if (audioStart <= bytes.size()) {
                            String headerText = bytes.substring(2, Math.min(bytes.size(), audioStart)).utf8();
                            if (headerText.contains("Path:audio") && audioStart < bytes.size()) {
                                byte[] chunk = bytes.substring(audioStart).toByteArray();
                                synchronized (audioStream) {
                                    audioStream.write(chunk, 0, chunk.length);
                                }
                            }
                        }
                    }

                    @Override
                    public void onClosing(WebSocket webSocket, int code, String reason) {
                        webSocket.close(code, reason);
                        latch.countDown();
                    }

                    @Override
                    public void onClosed(WebSocket webSocket, int code, String reason) {
                        latch.countDown();
                    }

                    @Override
                    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                        if (response != null) {
                            String d = response.header("Date", "");
                            if (d != null) serverDateRef.set(d);
                        }
                        errRef.set(t != null ? t.getMessage() : "WebSocket failure");
                        latch.countDown();
                    }
                });

                boolean finished = latch.await(25, TimeUnit.SECONDS);
                if (!finished) {
                    ws.cancel();
                    call.reject("Edge-TTS timeout after 25s");
                    return;
                }

                byte[] mp3Bytes;
                synchronized (audioStream) {
                    mp3Bytes = audioStream.toByteArray();
                }

                if (mp3Bytes.length < 128) {
                    JSObject errData = new JSObject();
                    errData.put("serverDate", serverDateRef.get());
                    String detail = errRef.get() != null ? errRef.get() : "No audio bytes received";
                    call.reject("Edge-TTS failed: " + detail + " | serverDate=" + serverDateRef.get());
                    return;
                }

                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                    fos.write(mp3Bytes);
                    fos.flush();
                }

                JSObject ret = new JSObject();
                ret.put("path", outFile.getAbsolutePath());
                ret.put("size", mp3Bytes.length);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("edgeTtsSynthesize error: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void saveFileToPublicDownloads(PluginCall call) {
        runSafe(call, () -> {
            try {
                String relPath = call.getString("relPath", "");
                String fileName = call.getString("fileName", "DouyinDub_Output.mp4");
                String mimeType = call.getString("mimeType", "video/mp4");
                boolean shareAfter = call.getBoolean("share", false);

                File srcFile = resolveSafeFile(relPath, false);
                if (!srcFile.exists()) {
                    call.reject("Source file does not exist: " + relPath);
                    return;
                }

                Uri savedUri = null;
                String displayPath = "Download/DouyinDub/" + fileName;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContext().getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/DouyinDub");
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);

                    Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    savedUri = resolver.insert(collection, values);
                    if (savedUri == null) {
                        throw new RuntimeException("Cannot create MediaStore Downloads entry");
                    }
                    try (InputStream in = new FileInputStream(srcFile);
                         OutputStream out = resolver.openOutputStream(savedUri)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                        }
                        out.flush();
                    }
                    ContentValues doneValues = new ContentValues();
                    doneValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(savedUri, doneValues, null, null);
                } else {
                    File pubDir = new File(
                            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                            "DouyinDub"
                    );
                    if (!pubDir.exists()) pubDir.mkdirs();
                    File dst = new File(pubDir, fileName);
                    try (InputStream in = new FileInputStream(srcFile);
                         OutputStream out = new FileOutputStream(dst)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                        }
                        out.flush();
                    }
                    MediaScannerConnection.scanFile(
                            getContext(),
                            new String[]{dst.getAbsolutePath()},
                            new String[]{mimeType},
                            null
                    );
                    savedUri = Uri.fromFile(dst);
                    displayPath = dst.getAbsolutePath();
                }

                if (shareAfter && savedUri != null) {
                    Intent shareIntent = new Intent(Intent.ACTION_SEND);
                    shareIntent.setType(mimeType);
                    shareIntent.putExtra(Intent.EXTRA_STREAM, savedUri);
                    shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    Intent chooser = Intent.createChooser(shareIntent, "Chia sẻ video DouyinDub");
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(chooser);
                }

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("displayPath", displayPath);
                ret.put("uri", savedUri != null ? savedUri.toString() : "");
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("saveFileToPublicDownloads failed: " + e.getMessage(), e);
            }
        });
    }
}
