# DouyinDub Studio Pro

Local Full-Stack Studio trên Windows chuyên tải video Douyin/TikTok/YouTube/Bilibili không watermark, trích xuất phụ đề/lời thoại (RapidOCR + Faster-Whisper), dịch tiếng Việt theo ngữ cảnh & tùy chỉnh xưng hô (`ta`, `ngươi`, `tôi`, `hắn`, `nàng`, `kẻ`...), che mờ phụ đề/logo gốc, lồng tiếng phân vai Nam/Nữ (`edge-tts`) có Auto-Ducking và xuất MP4 sắc nét giữ nguyên độ phân giải gốc.

## Yêu cầu hệ thống

- **Windows 10 / 11**
- **Python 3.10+**
- **Node.js 18+ & npm**
- **FFmpeg & FFprobe** (đã thêm vào `PATH`)

## Cài đặt lần đầu

### 1. Backend (FastAPI)

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

### 2. Frontend (Vite + React + TailwindCSS)

```powershell
cd frontend
npm install
```

## Khởi chạy nhanh

Chạy file **`start.bat`** ở thư mục gốc để mở đồng thời:
- **Backend API**: `http://127.0.0.1:8000`
- **Frontend Studio**: `http://127.0.0.1:5173`

## Tính năng nổi bật

- **Tải video không logo đa tầng:** Tự bóc link share Douyin, hỗ trợ upload MP4/MOV/MKV từ máy và nạp `cookies.txt` trong **Cài đặt**.
- **Tách phụ đề kép (OCR + Whisper):** Ưu tiên quét phụ đề cứng trên khung hình (`rapidocr-onnxruntime`) hoặc nghe giọng (`faster-whisper`), tự đo tần số `F0` đoán giọng Nam/Nữ.
- **Dịch tiếng Việt mượt & chỉnh xưng hô:**
  - Hỗ trợ **Gemini API**, **OpenAI-compatible**, hoặc **Google Dịch miễn phí** kèm gom cụm ngữ cảnh + từ điển Hán-Việt/tiên hiệp + bộ chuẩn hóa xưng hô (`ta · ngươi · hắn · kẻ`, `tôi · bạn · anh ta`, `tao · mày · hắn · tên`, hoặc tự gõ từng đại từ).
- **Che mờ & Ghi đè phụ đề trực quan:** Kéo thả khung che mờ (`boxblur`, `frosted_dark`, `solid`), kéo đặt vị trí phụ đề live, nút 1-click **Ghi đè lên phụ đề gốc**.
- **Lồng tiếng đa giọng & Auto-Ducking:** 8 preset giọng Nam/Nữ `edge-tts` (`vi-VN-HoaiMyNeural`, `vi-VN-NamMinhNeural`), chế độ **Full Nam / Full Nữ / Cùng 1 giọng** hoặc **Phân vai Nam/Nữ**, tự chống tràn câu (`atempo <= 1.32x`), nghe **Live Mix**, tự copy video xuất sang thư mục `Downloads`.
