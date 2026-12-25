package com.douyindub.studiopro;

import android.graphics.ImageFormat;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;

/**
 * On-Device Hardware Video Compatibility Converter for Android WebView <video>.
 *
 * Why needed:
 * Some Douyin / Bilibili / phone-gallery MP4s use ByteVC1 HEVC ("hev1" box tag), 10-bit HEVC/AVC,
 * MPEG-4 Part 2 ("mp4v"), or 4K Level 5.2 streams. Android WebView's <video> demuxer drops those
 * video tracks WITHOUT throwing onerror while still playing the AAC audio track — causing
 * subtitles & clock to advance ("chỉ chạy mỗi chữ") while the video screen stays frozen or black!
 *
 * This engine probes the stream in ~3ms; if already standard 8-bit H.264 ("avc1" <= 2560px) and
 * forceTranscode is false, it returns immediately. Otherwise it hardware-transcodes video to
 * universal 8-bit H.264 (avc1) via COLOR_FormatYUV420Flexible while copying original audio packets 1:1.
 */
public final class NativeVideoCompatConverter {

    public interface ProgressCallback {
        void onProgress(int pct, String message);
    }

    public static final class CompatResult {
        public final File playableFile;
        public final boolean transcoded;
        public final String originalMime;

        public CompatResult(File playableFile, boolean transcoded, String originalMime) {
            this.playableFile = playableFile;
            this.transcoded = transcoded;
            this.originalMime = originalMime;
        }
    }

    private static boolean is10BitAvcProfile(int profile) {
        return profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh10
                || profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh422
                || profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh444;
    }

    private static boolean containsHev1TagQuick(File mp4File) {
        // Scan first 512KB & last 512KB (where moov/stsd lives) for "hev1" sample entry FourCC
        long len = mp4File.length();
        if (len < 32) return false;
        int window = (int) Math.min(512 * 1024L, len);
        byte[] buf = new byte[window];
        try (RandomAccessFile raf = new RandomAccessFile(mp4File, "r")) {
            raf.seek(0);
            int n1 = raf.read(buf);
            if (n1 > 4 && indexOfFourCc(buf, n1, "hev1") >= 0) return true;
            if (len > window) {
                raf.seek(len - window);
                int n2 = raf.read(buf);
                if (n2 > 4 && indexOfFourCc(buf, n2, "hev1") >= 0) return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private static int indexOfFourCc(byte[] data, int len, String fourCc) {
        byte[] pat = fourCc.getBytes(StandardCharsets.US_ASCII);
        for (int i = 0; i <= len - 4; i++) {
            if (data[i] == pat[0] && data[i + 1] == pat[1] && data[i + 2] == pat[2] && data[i + 3] == pat[3]) {
                return i;
            }
        }
        return -1;
    }

    /** synchronized: hai lượt cùng video không ghi chồng lên một file tạm; lượt sau dùng luôn kết quả lượt trước. */
    public static synchronized CompatResult ensurePlayableH264(
            File srcFile,
            File outH264File,
            boolean forceTranscode,
            ProgressCallback prog
    ) throws Exception {
        if (outH264File.exists()
                && outH264File.length() > 16384L
                && outH264File.lastModified() >= srcFile.lastModified()) {
            return new CompatResult(outH264File, false, "video/avc");
        }

        MediaExtractor probe = new MediaExtractor();
        String videoMime = "";
        int srcW = 1080;
        int srcH = 1920;
        int profile = 0;
        int rotation = 0;
        int fps = 30;
        long durationUs = 0L;
        int videoTrack = -1;
        int audioTrack = -1;
        MediaFormat videoFmt = null;
        MediaFormat audioFmt = null;

        try {
            probe.setDataSource(srcFile.getAbsolutePath());
            for (int i = 0; i < probe.getTrackCount(); i++) {
                MediaFormat mf = probe.getTrackFormat(i);
                String m = mf.getString(MediaFormat.KEY_MIME);
                if (m == null) continue;
                if (videoTrack < 0 && m.startsWith("video/")) {
                    videoTrack = i;
                    videoFmt = mf;
                    videoMime = m;
                    if (mf.containsKey(MediaFormat.KEY_WIDTH)) srcW = Math.max(64, mf.getInteger(MediaFormat.KEY_WIDTH));
                    if (mf.containsKey(MediaFormat.KEY_HEIGHT)) srcH = Math.max(64, mf.getInteger(MediaFormat.KEY_HEIGHT));
                    if (mf.containsKey(MediaFormat.KEY_PROFILE)) profile = mf.getInteger(MediaFormat.KEY_PROFILE);
                    if (mf.containsKey(MediaFormat.KEY_ROTATION)) rotation = mf.getInteger(MediaFormat.KEY_ROTATION);
                    if (mf.containsKey(MediaFormat.KEY_FRAME_RATE)) {
                        try {
                            fps = mf.getInteger(MediaFormat.KEY_FRAME_RATE);
                        } catch (Exception ignored) {
                            fps = Math.round(mf.getFloat(MediaFormat.KEY_FRAME_RATE));
                        }
                    }
                    if (mf.containsKey(MediaFormat.KEY_DURATION)) durationUs = mf.getLong(MediaFormat.KEY_DURATION);
                } else if (audioTrack < 0 && m.startsWith("audio/")) {
                    audioTrack = i;
                    audioFmt = mf;
                    if (durationUs <= 0 && mf.containsKey(MediaFormat.KEY_DURATION)) {
                        durationUs = mf.getLong(MediaFormat.KEY_DURATION);
                    }
                }
            }
        } finally {
            probe.release();
        }

        if (videoTrack < 0 || videoFmt == null) {
            throw new IOException("Không tìm thấy luồng hình ảnh trong file video.");
        }

        boolean isStandardAvc = "video/avc".equalsIgnoreCase(videoMime)
                && !is10BitAvcProfile(profile)
                && Math.max(srcW, srcH) <= 2560
                && !containsHev1TagQuick(srcFile);

        if (!forceTranscode && isStandardAvc) {
            return new CompatResult(srcFile, false, videoMime);
        }

        if (outH264File.getParentFile() != null && !outH264File.getParentFile().exists()) {
            outH264File.getParentFile().mkdirs();
        }

        // Compute safe even output dimensions (<= 1080p for short videos, <= 960p for long videos)
        int maxEdge = durationUs > 480_000_000L ? 960 : 1080;
        double scale = Math.min(1.0, maxEdge / (double) Math.max(srcW, srcH));
        int outW = Math.max(64, ((int) Math.round(srcW * scale) / 2) * 2);
        int outH = Math.max(64, ((int) Math.round(srcH * scale) / 2) * 2);
        int safeFps = Math.max(15, Math.min(30, fps > 0 ? fps : 30));

        File staging = new File(outH264File.getPath() + ".building.mp4");
        if (staging.exists()) staging.delete();

        if (prog != null) {
            prog.onProgress(5, "Đang chuyển luồng hình sang chuẩn H.264 tương thích phần cứng...");
        }

        MediaExtractor vExtractor = new MediaExtractor();
        MediaExtractor aExtractor = audioTrack >= 0 ? new MediaExtractor() : null;
        MediaCodec decoder = null;
        MediaCodec encoder = null;
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        int pendingDecOutIdx = -1;

        try {
            vExtractor.setDataSource(srcFile.getAbsolutePath());
            vExtractor.selectTrack(videoTrack);

            MediaFormat decFmt = vExtractor.getTrackFormat(videoTrack);
            decFmt.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
            try {
                decFmt.setInteger(MediaFormat.KEY_OPERATING_RATE, Short.MAX_VALUE);
                decFmt.setInteger(MediaFormat.KEY_PRIORITY, 1);
            } catch (Exception ignored) {}

            decoder = MediaCodec.createDecoderByType(videoMime);
            decoder.configure(decFmt, null, null, 0);
            decoder.start();

            MediaFormat encFmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, outW, outH);
            encFmt.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
            int bitrate = (outW * outH >= 750_000) ? 2_800_000 : 1_800_000;
            encFmt.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
            encFmt.setInteger(MediaFormat.KEY_FRAME_RATE, safeFps);
            encFmt.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
            try {
                encFmt.setInteger(MediaFormat.KEY_OPERATING_RATE, Short.MAX_VALUE);
                encFmt.setInteger(MediaFormat.KEY_PRIORITY, 1);
            } catch (Exception ignored) {}

            encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            encoder.configure(encFmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            encoder.start();

            muxer = new MediaMuxer(staging.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            if (rotation != 0) {
                int normRot = ((rotation % 360) + 360) % 360;
                if (normRot == 90 || normRot == 180 || normRot == 270) {
                    muxer.setOrientationHint(normRot);
                }
            }

            int muxVideoTrack = -1;
            int muxAudioTrack = -1;
            if (aExtractor != null && audioFmt != null) {
                aExtractor.setDataSource(srcFile.getAbsolutePath());
                aExtractor.selectTrack(audioTrack);
            }

            MediaCodec.BufferInfo decInfo = new MediaCodec.BufferInfo();
            MediaCodec.BufferInfo encInfo = new MediaCodec.BufferInfo();
            boolean extractorDone = false;
            boolean decoderDone = false;
            boolean encoderDone = false;
            boolean encoderEosSent = false;
            long pendingPtsUs = 0L;
            int lastPct = 5;
            long lastActiveNs = System.nanoTime();

            int[] xLutY = buildAxisLut(outW, srcW);
            int[] yLutY = buildAxisLut(outH, srcH);
            int[] xLutC = buildAxisLut(outW / 2, srcW / 2);
            int[] yLutC = buildAxisLut(outH / 2, srcH / 2);

            while (!encoderDone) {
                if (System.nanoTime() - lastActiveNs > 45_000_000_000L) {
                    throw new IOException("Bộ chuyển mã H.264 phần cứng quá thời gian chờ.");
                }

                // 1. Feed compressed video packets into hardware decoder
                while (!extractorDone) {
                    int inIdx = decoder.dequeueInputBuffer(0);
                    if (inIdx < 0) break;
                    ByteBuffer inBuf = decoder.getInputBuffer(inIdx);
                    if (inBuf != null) {
                        int sz = vExtractor.readSampleData(inBuf, 0);
                        if (sz < 0) {
                            decoder.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            extractorDone = true;
                        } else {
                            long pts = Math.max(0L, vExtractor.getSampleTime());
                            decoder.queueInputBuffer(inIdx, 0, sz, pts, 0);
                            vExtractor.advance();
                        }
                    }
                }

                // 2. Pull decoded YUV frame if none waiting
                if (!decoderDone && pendingDecOutIdx < 0) {
                    int outIdx = decoder.dequeueOutputBuffer(decInfo, 1000);
                    if (outIdx >= 0) {
                        lastActiveNs = System.nanoTime();
                        boolean isEos = (decInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                        if (decInfo.size > 0) {
                            pendingDecOutIdx = outIdx;
                            pendingPtsUs = Math.max(0L, decInfo.presentationTimeUs);
                            if (isEos) decoderDone = true;
                        } else {
                            decoder.releaseOutputBuffer(outIdx, false);
                            if (isEos) decoderDone = true;
                        }
                    } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        MediaFormat newDecFmt = decoder.getOutputFormat();
                        // Khổ khung giải mã có thể được làm tròn (1080 -> 1088); vùng crop mới là hình thật
                        int nw = newDecFmt.containsKey("crop-right") && newDecFmt.containsKey("crop-left")
                                ? newDecFmt.getInteger("crop-right") - newDecFmt.getInteger("crop-left") + 1
                                : newDecFmt.containsKey(MediaFormat.KEY_WIDTH) ? newDecFmt.getInteger(MediaFormat.KEY_WIDTH) : srcW;
                        int nh = newDecFmt.containsKey("crop-bottom") && newDecFmt.containsKey("crop-top")
                                ? newDecFmt.getInteger("crop-bottom") - newDecFmt.getInteger("crop-top") + 1
                                : newDecFmt.containsKey(MediaFormat.KEY_HEIGHT) ? newDecFmt.getInteger(MediaFormat.KEY_HEIGHT) : srcH;
                        if (nw > 0 && nh > 0 && (nw != srcW || nh != srcH)) {
                            srcW = nw;
                            srcH = nh;
                            xLutY = buildAxisLut(outW, srcW);
                            yLutY = buildAxisLut(outH, srcH);
                            xLutC = buildAxisLut(outW / 2, srcW / 2);
                            yLutC = buildAxisLut(outH / 2, srcH / 2);
                        }
                    }
                }

                // 3. Transfer waiting decoded YUV frame into H.264 hardware encoder
                if (pendingDecOutIdx >= 0) {
                    int encInIdx = encoder.dequeueInputBuffer(1000);
                    if (encInIdx >= 0) {
                        lastActiveNs = System.nanoTime();
                        Image decImg = decoder.getOutputImage(pendingDecOutIdx);
                        Image encImg = encoder.getInputImage(encInIdx);
                        int queuedBytes = 0;
                        if (decImg != null && encImg != null && decImg.getFormat() == ImageFormat.YUV_420_888) {
                            try {
                                copyYuv420Image(decImg, srcW, srcH, encImg, outW, outH, xLutY, yLutY, xLutC, yLutC);
                                queuedBytes = (outW * outH * 3) / 2;
                            } finally {
                                decImg.close();
                                encImg.close();
                            }
                        } else {
                            if (decImg != null) decImg.close();
                            if (encImg != null) encImg.close();
                        }
                        decoder.releaseOutputBuffer(pendingDecOutIdx, false);
                        pendingDecOutIdx = -1;

                        int flags = decoderDone ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0;
                        encoder.queueInputBuffer(encInIdx, 0, queuedBytes, pendingPtsUs, flags);
                        if (decoderDone) encoderEosSent = true;

                        if (prog != null && durationUs > 0) {
                            int pct = 6 + (int) Math.min(86L, (pendingPtsUs * 86L) / durationUs);
                            if (pct >= lastPct + 4) {
                                lastPct = pct;
                                prog.onProgress(pct, "Đang đồng bộ hình H.264 phần cứng (" + pct + "%)...");
                            }
                        }
                    }
                }

                // Hết khung hình: báo bộ nén kết thúc, thử lại mỗi vòng cho tới khi nó có chỗ nhận
                if (decoderDone && pendingDecOutIdx < 0 && !encoderEosSent) {
                    int eosIdx = encoder.dequeueInputBuffer(1000);
                    if (eosIdx >= 0) {
                        encoder.queueInputBuffer(eosIdx, 0, 0, pendingPtsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                        encoderEosSent = true;
                    }
                }

                // 4. Drain encoded H.264 NAL packets into MediaMuxer
                while (!encoderDone) {
                    int encOutIdx = encoder.dequeueOutputBuffer(encInfo, 500);
                    if (encOutIdx == MediaCodec.INFO_TRY_AGAIN_LATER) break;
                    if (encOutIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        if (!muxerStarted) {
                            muxVideoTrack = muxer.addTrack(encoder.getOutputFormat());
                            if (audioFmt != null) {
                                try {
                                    muxAudioTrack = muxer.addTrack(audioFmt);
                                } catch (Exception ignored) {
                                    muxAudioTrack = -1;
                                }
                            }
                            muxer.start();
                            muxerStarted = true;
                        }
                        continue;
                    }
                    if (encOutIdx >= 0) {
                        lastActiveNs = System.nanoTime();
                        ByteBuffer encBuf = encoder.getOutputBuffer(encOutIdx);
                        if ((encInfo.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                            encInfo.size = 0;
                        }
                        if (encInfo.size > 0 && muxerStarted && encBuf != null) {
                            encBuf.position(encInfo.offset);
                            encBuf.limit(encInfo.offset + encInfo.size);
                            muxer.writeSampleData(muxVideoTrack, encBuf, encInfo);
                        }
                        encoder.releaseOutputBuffer(encOutIdx, false);
                        if ((encInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            encoderDone = true;
                        }
                    }
                }
            }

            // 5. Direct 1:1 zero-reencode copy of original audio packets
            if (muxerStarted && muxAudioTrack >= 0 && aExtractor != null) {
                if (prog != null) prog.onProgress(95, "Đang ghép nguyên vẹn luồng âm thanh gốc...");
                ByteBuffer aBuf = ByteBuffer.allocateDirect(262144);
                MediaCodec.BufferInfo aInfo = new MediaCodec.BufferInfo();
                while (true) {
                    aBuf.clear();
                    int sz = aExtractor.readSampleData(aBuf, 0);
                    if (sz < 0) break;
                    aInfo.offset = 0;
                    aInfo.size = sz;
                    aInfo.presentationTimeUs = Math.max(0L, aExtractor.getSampleTime());
                    int sampleFlags = aExtractor.getSampleFlags();
                    aInfo.flags = (sampleFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0
                            ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
                    muxer.writeSampleData(muxAudioTrack, aBuf, aInfo);
                    aExtractor.advance();
                }
            }

            if (muxerStarted) {
                muxer.stop();
                muxerStarted = false;
            }
            muxer.release();
            muxer = null;

            if (!staging.exists() || staging.length() < 8192L) {
                throw new IOException("File H.264 tạo ra không hợp lệ.");
            }
            if (outH264File.exists()) outH264File.delete();
            if (!staging.renameTo(outH264File)) {
                try (FileInputStream fis = new FileInputStream(staging);
                     FileChannel inCh = fis.getChannel();
                     FileOutputStream fos = new FileOutputStream(outH264File);
                     FileChannel outCh = fos.getChannel()) {
                    long sz = inCh.size();
                    long pos = 0L;
                    while (pos < sz) {
                        long n = outCh.transferFrom(inCh, pos, sz - pos);
                        if (n <= 0) break;
                        pos += n;
                    }
                }
                staging.delete();
            }
            if (prog != null) prog.onProgress(100, "Đã đồng bộ xong chuẩn phát video!");
            return new CompatResult(outH264File, true, videoMime);
        } finally {
            if (pendingDecOutIdx >= 0 && decoder != null) {
                try { decoder.releaseOutputBuffer(pendingDecOutIdx, false); } catch (Exception ignored) {}
            }
            if (decoder != null) {
                try { decoder.stop(); } catch (Exception ignored) {}
                try { decoder.release(); } catch (Exception ignored) {}
            }
            if (encoder != null) {
                try { encoder.stop(); } catch (Exception ignored) {}
                try { encoder.release(); } catch (Exception ignored) {}
            }
            if (muxer != null) {
                if (muxerStarted) {
                    try { muxer.stop(); } catch (Exception ignored) {}
                }
                try { muxer.release(); } catch (Exception ignored) {}
            }
            try { vExtractor.release(); } catch (Exception ignored) {}
            if (aExtractor != null) {
                try { aExtractor.release(); } catch (Exception ignored) {}
            }
            if (staging.exists()) staging.delete();
        }
    }

    private static int[] buildAxisLut(int dstLen, int srcLen) {
        int[] lut = new int[dstLen];
        for (int i = 0; i < dstLen; i++) {
            lut[i] = Math.min(srcLen - 1, (int) (((long) i * srcLen) / Math.max(1, dstLen)));
        }
        return lut;
    }

    private static void copyYuv420Image(
            Image src, int srcW, int srcH,
            Image dst, int dstW, int dstH,
            int[] xLutY, int[] yLutY,
            int[] xLutC, int[] yLutC
    ) {
        Image.Plane[] sp = src.getPlanes();
        Image.Plane[] dp = dst.getPlanes();
        copyPlane(sp[0], srcW, srcH, dp[0], dstW, dstH, xLutY, yLutY);
        copyPlane(sp[1], srcW / 2, srcH / 2, dp[1], dstW / 2, dstH / 2, xLutC, yLutC);
        copyPlane(sp[2], srcW / 2, srcH / 2, dp[2], dstW / 2, dstH / 2, xLutC, yLutC);
    }

    private static void copyPlane(
            Image.Plane sPlane, int sW, int sH,
            Image.Plane dPlane, int dW, int dH,
            int[] xLut, int[] yLut
    ) {
        ByteBuffer sBuf = sPlane.getBuffer();
        ByteBuffer dBuf = dPlane.getBuffer();
        int sRowStride = sPlane.getRowStride();
        int sPixStride = sPlane.getPixelStride();
        int dRowStride = dPlane.getRowStride();
        int dPixStride = dPlane.getPixelStride();

        int sCap = sBuf.capacity();
        int dCap = dBuf.capacity();

        if (sW == dW && sH == dH && sPixStride == 1 && dPixStride == 1) {
            byte[] row = new byte[dW];
            for (int y = 0; y < dH; y++) {
                int sOff = y * sRowStride;
                int dOff = y * dRowStride;
                if (sOff + dW <= sCap && dOff + dW <= dCap) {
                    sBuf.position(sOff);
                    sBuf.get(row, 0, dW);
                    dBuf.position(dOff);
                    dBuf.put(row, 0, dW);
                }
            }
            return;
        }

        for (int y = 0; y < dH; y++) {
            int sy = yLut[y];
            int sRow = sy * sRowStride;
            int dRow = y * dRowStride;
            for (int x = 0; x < dW; x++) {
                int sx = xLut[x];
                int sIdx = sRow + sx * sPixStride;
                int dIdx = dRow + x * dPixStride;
                if (sIdx < sCap && dIdx < dCap) {
                    dBuf.put(dIdx, sBuf.get(sIdx));
                }
            }
        }
    }
}
