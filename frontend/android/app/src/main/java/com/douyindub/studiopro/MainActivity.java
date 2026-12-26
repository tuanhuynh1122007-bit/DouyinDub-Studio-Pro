package com.douyindub.studiopro;

import android.os.Bundle;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Start 127.0.0.1 HTTP 206 media server immediately before WebView boots
        LocalMediaServer.getInstance(getApplicationContext());
        registerPlugin(NativeStudioPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        Bridge bridge = getBridge();
        if (bridge != null) {
            if (bridge.getWebView() != null && bridge.getWebView().getSettings() != null) {
                // Allow https://localhost app origin to stream from http://127.0.0.1:<port> loopback media server
                bridge.getWebView().getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            }
            bridge.setWebViewClient(new SafeFileWebViewClient(bridge));
        }
    }

    /**
     * Fallback handler for any /_capacitor_file_/ request:
     * NOTE: Android WebView's native C++ InputStreamReader::Seek() calls InputStream.skip(rangeStart)
     * ITSELF on streams returned by shouldInterceptRequest! Pre-seeking the stream causes double-skip
     * and MEDIA_ERR_NETWORK (code 2). Therefore UnseekedRafStream MUST start at byte 0 and implement
     * fast 64-bit skip() via RandomAccessFile.seek().
     */
    private final class SafeFileWebViewClient extends BridgeWebViewClient {
        private static final String FILE_PREFIX = Bridge.CAPACITOR_FILE_START + "/";

        SafeFileWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) {
                return super.shouldInterceptRequest(view, request);
            }
            String path = request.getUrl().getPath();
            if (path == null || !path.startsWith(FILE_PREFIX)) {
                return super.shouldInterceptRequest(view, request);
            }
            String absPath = Uri.decode(path.substring(Bridge.CAPACITOR_FILE_START.length()));
            File file = resolveAllowedLocalFile(absPath);
            if (file == null || !file.exists() || !file.isFile()) {
                return new WebResourceResponse(
                        "text/plain", "UTF-8", 404, "Not Found",
                        new HashMap<>(), new ByteArrayInputStream(new byte[0])
                );
            }

            long fileLen = file.length();
            String mimeType = LocalMediaServer.guessMimeType(file.getName());
            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Cache-Control", "no-cache");
            headers.put("Access-Control-Allow-Origin", "*");

            int statusCode = 200;
            String reason = "OK";
            Map<String, String> reqHeaders = request.getRequestHeaders();
            String rangeHeader = null;
            if (reqHeaders != null) {
                for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                    if (e.getKey() != null && e.getKey().equalsIgnoreCase("range")) {
                        rangeHeader = e.getValue();
                        break;
                    }
                }
            }

            if (rangeHeader != null && rangeHeader.toLowerCase(Locale.US).startsWith("bytes=") && fileLen > 0) {
                String spec = rangeHeader.substring(6).trim();
                int comma = spec.indexOf(',');
                if (comma >= 0) spec = spec.substring(0, comma).trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    try {
                        String sStr = spec.substring(0, dash).trim();
                        String eStr = spec.substring(dash + 1).trim();
                        long start = sStr.isEmpty() ? Math.max(0L, fileLen - Long.parseLong(eStr)) : Long.parseLong(sStr);
                        long end = (sStr.isEmpty() || eStr.isEmpty()) ? (fileLen - 1L) : Math.min(fileLen - 1L, Long.parseLong(eStr));
                        if (start >= 0 && start < fileLen && end >= start) {
                            statusCode = 206;
                            reason = "Partial Content";
                            headers.put("Content-Range", "bytes " + start + "-" + end + "/" + fileLen);
                        }
                    } catch (NumberFormatException ignored) {
                    }
                }
            }

            try {
                return new WebResourceResponse(mimeType, null, statusCode, reason, headers, new UnseekedRafStream(file));
            } catch (IOException e) {
                return new WebResourceResponse(
                        "text/plain", "UTF-8", 500, "Internal Server Error",
                        new HashMap<>(), new ByteArrayInputStream(new byte[0])
                );
            }
        }

        private File resolveAllowedLocalFile(String absPath) {
            try {
                File filesRoot = getFilesDir().getCanonicalFile();
                File cacheRoot = getCacheDir().getCanonicalFile();
                File extFiles = getExternalFilesDir(null);
                File extRoot = extFiles != null ? extFiles.getCanonicalFile() : null;

                File candidate = new File(absPath).getCanonicalFile();
                if (!candidate.exists()) {
                    int projIdx = absPath.replace('\\', '/').indexOf("/projects/");
                    if (projIdx >= 0) {
                        String relSub = absPath.replace('\\', '/').substring(projIdx + 1);
                        File remapped = new File(filesRoot, relSub).getCanonicalFile();
                        if (remapped.exists()) {
                            candidate = remapped;
                        }
                    }
                }
                if ((!candidate.exists() || candidate.length() < 8192L)
                        && "playable_h264.mp4".equalsIgnoreCase(candidate.getName())
                        && candidate.getParentFile() != null) {
                    File fallbackSrc = new File(candidate.getParentFile(), "source.mp4").getCanonicalFile();
                    if (fallbackSrc.exists() && fallbackSrc.length() > 0) {
                        candidate = fallbackSrc;
                    }
                }

                String candPath = candidate.getPath();
                if (candPath.startsWith(filesRoot.getPath() + File.separator)
                        || candPath.startsWith(cacheRoot.getPath() + File.separator)) {
                    return candidate;
                }
                if (extRoot != null && candPath.startsWith(extRoot.getPath() + File.separator)) {
                    return candidate;
                }
            } catch (IOException ignored) {
            }
            return null;
        }
    }

    private static final class UnseekedRafStream extends InputStream {
        private final RandomAccessFile raf;
        private final long length;
        private boolean closed = false;

        UnseekedRafStream(File file) throws IOException {
            this.raf = new RandomAccessFile(file, "r");
            this.length = this.raf.length();
        }

        @Override
        public int read() throws IOException {
            return raf.read();
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            return raf.read(b, off, len);
        }

        @Override
        public long skip(long n) throws IOException {
            if (n <= 0) return 0L;
            long pos = raf.getFilePointer();
            long avail = Math.max(0L, length - pos);
            long toSkip = Math.min(n, avail);
            raf.seek(pos + toSkip);
            return toSkip;
        }

        @Override
        public int available() throws IOException {
            long rem = Math.max(0L, length - raf.getFilePointer());
            return (int) Math.min(Integer.MAX_VALUE, rem);
        }

        @Override
        public void close() throws IOException {
            if (!closed) {
                closed = true;
                raf.close();
            }
        }
    }
}
