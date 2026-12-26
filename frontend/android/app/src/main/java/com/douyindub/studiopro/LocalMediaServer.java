package com.douyindub.studiopro;

import android.content.Context;
import android.net.Uri;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Dedicated 127.0.0.1 loopback HTTP/1.1 206 Range media server for Android WebView <video> & <audio>.
 * Bypasses Android WebView shouldInterceptRequest / InputStreamReader::Seek() quirks completely,
 * enabling instant 64-bit Range scrubbing on 1-hour+ MP4s (500MB - 4GB+) with zero MEDIA_ERR_NETWORK (code 2).
 */
public final class LocalMediaServer {

    private static LocalMediaServer instance;

    public static synchronized LocalMediaServer getInstance(Context context) {
        if (instance == null) {
            instance = new LocalMediaServer(context.getApplicationContext());
        }
        return instance;
    }

    private final Context appContext;
    private final String token = UUID.randomUUID().toString().replace("-", "");
    private final ExecutorService pool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "DouyinDub-LocalMedia");
        t.setDaemon(true);
        return t;
    });
    private ServerSocket serverSocket;
    private volatile int port = 0;

    private LocalMediaServer(Context appContext) {
        this.appContext = appContext;
        start();
    }

    private synchronized void ensureStarted() {
        if (serverSocket != null && !serverSocket.isClosed() && port > 0) return;
        start();
    }

    private synchronized void start() {
        try {
            if (serverSocket != null && !serverSocket.isClosed()) {
                try { serverSocket.close(); } catch (IOException ignored) {}
            }
            serverSocket = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
            port = serverSocket.getLocalPort();
            Thread acceptThread = new Thread(this::acceptLoop, "DouyinDub-MediaAccept");
            acceptThread.setDaemon(true);
            acceptThread.start();
        } catch (IOException e) {
            port = 0;
        }
    }

    public int getPort() {
        ensureStarted();
        return port;
    }

    public String getToken() {
        return token;
    }

    public String getBaseUrl() {
        ensureStarted();
        return port > 0 ? ("http://127.0.0.1:" + port) : "";
    }

    private void acceptLoop() {
        while (serverSocket != null && !serverSocket.isClosed()) {
            try {
                final Socket client = serverSocket.accept();
                pool.execute(() -> handleClient(client));
            } catch (IOException ignored) {
                if (serverSocket == null || serverSocket.isClosed()) break;
            }
        }
    }

    private void handleClient(Socket socket) {
        try {
            socket.setSoTimeout(15_000);
            socket.setTcpNoDelay(true);
            try {
                socket.setSendBufferSize(262144);
            } catch (Exception ignored) {}
            InputStream in = socket.getInputStream();
            OutputStream rawOut = socket.getOutputStream();

            String headerBlock = readHeaderBlock(in, 16384);
            if (headerBlock == null || headerBlock.isEmpty()) return;
            // Allow paused <video> connections to stay open indefinitely without timing out
            socket.setSoTimeout(0);

            String[] lines = headerBlock.split("\r\n");
            if (lines.length == 0) return;
            String[] reqParts = lines[0].split(" ");
            if (reqParts.length < 2) return;

            String method = reqParts[0].trim().toUpperCase(Locale.US);
            String rawTarget = reqParts[1].trim();

            if ("OPTIONS".equals(method)) {
                Map<String, String> pna = new HashMap<>();
                pna.put("Access-Control-Allow-Private-Network", "true");
                writeStatusAndHeaders(rawOut, "204 No Content", "text/plain", 0L, pna);
                rawOut.flush();
                return;
            }

            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeStatusAndHeaders(rawOut, "405 Method Not Allowed", "text/plain", 0L, null);
                rawOut.flush();
                return;
            }

            Uri uri = Uri.parse("http://127.0.0.1" + rawTarget);
            String reqToken = uri.getQueryParameter("token");
            String reqPath = uri.getQueryParameter("path");
            if (reqToken == null || !reqToken.equals(token) || reqPath == null || reqPath.isEmpty()) {
                writeStatusAndHeaders(rawOut, "403 Forbidden", "text/plain", 0L, null);
                rawOut.flush();
                return;
            }

            File file = resolveAllowedFile(reqPath);
            if (file == null || !file.exists() || !file.isFile()) {
                writeStatusAndHeaders(rawOut, "404 Not Found", "text/plain", 0L, null);
                rawOut.flush();
                return;
            }

            String rangeHeader = null;
            String ifRangeHeader = null;
            for (int i = 1; i < lines.length; i++) {
                String line = lines[i];
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim();
                    if ("range".equalsIgnoreCase(k)) {
                        rangeHeader = line.substring(colon + 1).trim();
                    } else if ("if-range".equalsIgnoreCase(k)) {
                        ifRangeHeader = line.substring(colon + 1).trim();
                    }
                }
            }

            long fileLen = file.length();
            long fileMod = file.lastModified();
            String etag = "\"" + fileLen + "-" + fileMod + "\"";
            String mimeType = guessMimeType(file.getName());
            Map<String, String> baseExtra = new HashMap<>();
            baseExtra.put("ETag", etag);

            // RFC 7233: If client sends If-Range with a mismatched ETag, ignore Range and serve full 200 OK
            if (ifRangeHeader != null && !ifRangeHeader.isEmpty()
                    && ifRangeHeader.startsWith("\"") && !ifRangeHeader.equals(etag)) {
                rangeHeader = null;
            }

            if ("HEAD".equals(method)) {
                writeStatusAndHeaders(rawOut, "200 OK", mimeType, fileLen, baseExtra);
                rawOut.flush();
                return;
            }

            long start = 0L;
            long end = fileLen > 0 ? (fileLen - 1L) : 0L;
            boolean isPartial = false;

            if (rangeHeader != null && rangeHeader.toLowerCase(Locale.US).startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                int comma = spec.indexOf(',');
                if (comma >= 0) spec = spec.substring(0, comma).trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    try {
                        String sPart = spec.substring(0, dash).trim();
                        String ePart = spec.substring(dash + 1).trim();
                        if (sPart.isEmpty() && !ePart.isEmpty()) {
                            long suffix = Long.parseLong(ePart);
                            start = Math.max(0L, fileLen - suffix);
                            end = Math.max(0L, fileLen - 1L);
                            isPartial = true;
                        } else if (!sPart.isEmpty()) {
                            start = Long.parseLong(sPart);
                            end = ePart.isEmpty() ? Math.max(0L, fileLen - 1L) : Long.parseLong(ePart);
                            isPartial = true;
                        }
                    } catch (NumberFormatException ignored) {
                        isPartial = false;
                    }
                }

                if (isPartial) {
                    if (fileLen <= 0 || start < 0 || start >= fileLen || end < start) {
                        Map<String, String> extra = new HashMap<>();
                        extra.put("Content-Range", "bytes */" + fileLen);
                        writeStatusAndHeaders(rawOut, "416 Range Not Satisfiable", mimeType, 0L, extra);
                        rawOut.flush();
                        return;
                    }
                    if (end >= fileLen) end = fileLen - 1L;
                }
            }

            long contentLen = fileLen > 0 ? (end - start + 1L) : 0L;
            BufferedOutputStream bos = new BufferedOutputStream(rawOut, 65536);
            if (isPartial) {
                Map<String, String> extra = new HashMap<>(baseExtra);
                extra.put("Content-Range", "bytes " + start + "-" + end + "/" + fileLen);
                writeStatusAndHeaders(bos, "206 Partial Content", mimeType, contentLen, extra);
            } else {
                writeStatusAndHeaders(bos, "200 OK", mimeType, contentLen, baseExtra);
            }

            if (contentLen > 0) {
                try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                    raf.seek(start);
                    byte[] buf = new byte[65536];
                    long rem = contentLen;
                    while (rem > 0) {
                        int toRead = (int) Math.min(buf.length, rem);
                        int n = raf.read(buf, 0, toRead);
                        if (n <= 0) break;
                        bos.write(buf, 0, n);
                        rem -= n;
                    }
                }
            }
            bos.flush();
        } catch (IOException ignored) {
            // Client closed connection early during scrubbing - completely normal for <video> Range streaming
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private String readHeaderBlock(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(512);
        int state = 0;
        while (baos.size() < maxBytes) {
            int b = in.read();
            if (b < 0) break;
            baos.write(b);
            if ((state == 0 || state == 2) && b == '\r') state++;
            else if ((state == 1 || state == 3) && b == '\n') state++;
            else state = (b == '\r') ? 1 : 0;
            if (state == 4) break;
        }
        return new String(baos.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private void writeStatusAndHeaders(
            OutputStream out,
            String status,
            String mimeType,
            long contentLength,
            Map<String, String> extra
    ) throws IOException {
        StringBuilder sb = new StringBuilder(320);
        sb.append("HTTP/1.1 ").append(status).append("\r\n");
        sb.append("Content-Type: ").append(mimeType).append("\r\n");
        sb.append("Content-Length: ").append(contentLength).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        sb.append("Cache-Control: private, max-age=3600\r\n");
        sb.append("Connection: close\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Allow-Private-Network: true\r\n");
        sb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        sb.append("Access-Control-Allow-Headers: Range, If-Range, Content-Type, Access-Control-Request-Private-Network\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Range, Accept-Ranges, Content-Length, ETag\r\n");
        if (extra != null) {
            for (Map.Entry<String, String> e : extra.entrySet()) {
                sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            }
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private File resolveAllowedFile(String absPath) {
        try {
            File filesRoot = appContext.getFilesDir().getCanonicalFile();
            File cacheRoot = appContext.getCacheDir().getCanonicalFile();
            File extFiles = appContext.getExternalFilesDir(null);
            File extRoot = extFiles != null ? extFiles.getCanonicalFile() : null;

            File candidate = new File(absPath).getCanonicalFile();
            // Nếu đường dẫn cũ sau khi cập nhật app/đổi userId không khớp, tự ánh xạ lại về filesDir/projects/...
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
            // Nếu bản playable_h264.mp4 cũ bị thiếu hoặc hỏng (< 8KB), tự rơi về source.mp4 để không báo 404 (mã 4)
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

    static String guessMimeType(String name) {
        String lower = name.toLowerCase(Locale.US);
        if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
        if (lower.endsWith(".webm")) return "video/webm";
        if (lower.endsWith(".mov")) return "video/quicktime";
        if (lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".m4a") || lower.endsWith(".aac")) return "audio/mp4";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".png")) return "image/png";
        String guessed = URLConnection.guessContentTypeFromName(name);
        return guessed != null ? guessed : "application/octet-stream";
    }
}
