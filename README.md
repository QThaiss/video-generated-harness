# Zero-Touch Video Harness (9:16 Studio & CLI)

Hệ thống tự động biên kịch, đọc giọng nói tiếng Việt (`edge-tts`), tải & kiểm định ảnh dọc 9:16, và dựng video MP4 bằng **Remotion** — hỗ trợ điều khiển qua **Local Web UI (`http://localhost:3456`)** lẫn **CLI** với cơ chế nghiệm thu (`acceptance_ledger.json`), `ownershipHash`, và chỉnh sửa thủ công (`--checkpoint` / `--resume`).

---

## 1. Yêu cầu môi trường

Trước khi chạy lần đầu, hãy đảm bảo máy bạn đã cài đặt các công cụ sau trên `PATH`:

| Công cụ | Cách cài đặt nhanh (Windows) | Cách cài đặt nhanh (macOS) |
| :--- | :--- | :--- |
| **Node.js (LTS v18+)** | `winget install OpenJS.NodeJS.LTS` | `brew install node` |
| **FFmpeg & FFprobe** | `winget install Gyan.FFmpeg` | `brew install ffmpeg` |
| **Python Edge-TTS** | `pip install edge-tts` | `pip install edge-tts` |
| **Gemini CLI** | `npm install -g @google/gemini-cli` | `npm install -g @google/gemini-cli` |

### Đăng nhập Gemini CLI bằng tài khoản Google
1. Mở Terminal và chạy: `gemini`
2. Chọn **Login with Google** rồi xác nhận đăng nhập trên trình duyệt.
3. *(Tùy chọn dự phòng)* Copy `.env.example` thành `.env` nếu bạn muốn cấu hình thêm OpenAI-compatible router (`NINEROUTER_*` / `GEMINI_API_KEY`).

### Nguồn tạo ảnh (Chạy ngay không cần API Key)
Hệ thống tự động tìm ảnh theo thứ tự ưu tiên hoàn toàn miễn phí:
1. **Cloudflare Workers AI** *(tùy chọn, nếu bạn điền `CF_ACCOUNT_ID` & `CF_API_TOKEN` miễn phí trong `.env` — nhanh nhất với FLUX.1 Schnell)*.
2. **Pollinations** (`gen.pollinations.ai` nếu có `POLLINATIONS_API_KEY`, mặc định thử endpoint công khai).
3. **AI Horde (`aihorde.net`)** — chạy ngay không cần đăng ký với key ẩn danh `0000000000` (tự động bỏ qua nếu hàng đợi > 45 giây để không bị treo).
4. **Openverse & Wikimedia Commons** — tự động tìm ảnh CC/khoa học miễn phí, crop chuẩn `1080x1920` và kiểm định chất lượng qua `verifyImage`.

---

## 2. Chạy nhanh 1-Click (Local Web UI)

1. Clone repository về máy và mở thư mục dự án.
2. **Windows:** Nhấp đúp vào **`start.bat`**.  
   **macOS / Linux:** Chạy `chmod +x start.sh && ./start.sh`.
3. Script sẽ tự kiểm tra `node_modules` (tự chạy `npm install` nếu thiếu), khởi động server tại `http://localhost:3456` và tự mở trình duyệt.

### Các tab chức năng trên Web UI
- **Tab 1 — Kiểm tra & Cài đặt:** Kiểm tra đèn trạng thái Node.js, FFmpeg, Edge-TTS, Gemini CLI kèm nút copy lệnh cài đặt nhanh.
- **Tab 2 — Studio Tạo Video:** Nhập chủ đề, bật/tắt `--checkpoint` & `--force`, xem log real-time qua SSE và phát video thành phẩm ngay trên web.
- **Tab 3 — Bảng Nghiệm thu & Sửa tay:** Xem ảnh preview, chỉ số `colorStdDev`, thời lượng audio từng cảnh; sửa trực tiếp `displayText`/`ttsText` hoặc upload ảnh thay thế (kích hoạt `manualOverride: true`) trước khi nhấn **Tiếp tục Render (`--resume`)**.
- **Tab 4 — Luật & Cấu hình:** Chỉnh sửa trực tiếp `specs/video_rules.md` (kèm bộ đếm `< 120` từ) và `specs/work_contract.json` (model `gemini-3.8-flash` / `gemini-4-hydrogen`, giọng đọc Nam/Nữ).

---

## 3. Chế độ dòng lệnh (CLI)

```bash
# Kiểm tra sức khỏe hệ thống & sổ cái nghiệm thu (Exit 0 / 1 / 2)
npm run check

# Chạy tự kiểm thử các guard & cơ chế harness
npm test

# Dựng video hoàn chỉnh 1 bước
node harness.js "3 sự thật thú vị về bộ não con người"

# Chế độ Checkpoint -> cho phép kiểm tra/thay file trong ./public/temp -> Resume render
node harness.js --checkpoint "3 sự thật thú vị về bộ não con người"
node harness.js --resume

# Bỏ qua script cache (MD5) để AI viết kịch bản mới
node harness.js --force "3 sự thật thú vị về bộ não con người"

# Chế độ demo nhanh (bỏ qua sinh ảnh AI chậm, tải thẳng ảnh stock Openverse/Wikimedia)
node harness.js --fast --force "3 sự thật thú vị về bộ não con người"
```

---

## 4. Cấu trúc chính

```text
harness/
├── specs/
│   ├── video_rules.md        # Luật biên kịch nén (< 120 từ)
│   └── work_contract.json    # Model, giọng đọc TTS & ngưỡng kiểm định
├── guards/verify.js          # verifyScript, verifyImage (sharp), SHA-256
├── tools/
│   ├── llm_cli.js            # Gemini CLI (cwd cô lập + MD5 cache + retry)
│   ├── image_tool.js         # Cloudflare AI / Pollinations / AI Horde + Openverse/Wikimedia
│   └── check_harness.js      # CLI kiểm định độc lập (Exit 0/1/2)
├── ui/index.html             # Local Web UI SPA (Tailwind CDN + SSE)
├── server.js                 # Express API & SSE backend (port 3456)
├── harness.js / pipeline.js  # Điều phối biên kịch, TTS, ảnh & Remotion
├── start.bat / start.sh      # Script khởi chạy 1-click
└── src/                      # Remotion composition (1080x1920, 30fps)
```

---

## 5. Công dụng từng công cụ & module

| Công cụ / Module | Công dụng trong dự án |
| :--- | :--- |
| **LLM (`pipeline.js` / `tools/llm_cli.js`)** | Viết kịch bản JSON theo luật `< 120` từ (`specs/video_rules.md`), tự fallback qua 9Router / Gemini API / Gemini CLI / `fallback_script.json` và cache MD5 (`script_cache.json`). |
| **`edge-tts` + Google TTS & `ffprobe`** | Đọc thuyết minh tiếng Việt giữ cố định 1 giọng (`--rate=+15%`), tự fallback sang Google TTS nếu `edge-tts` lỗi, và dùng `ffprobe` đo đúng độ dài từng câu. |
| **`tools/image_tool.js`** | Tìm/tạo ảnh theo từng cảnh (Cloudflare AI, Pollinations, AI Horde, Openverse, Wikimedia); hỗ trợ `--fast` để tải thẳng ảnh stock khi cần demo nhanh. |
| **`sharp` & `guards/verify.js`** | Crop/resize ảnh chuẩn dọc `1080x1920`, kiểm định chất lượng ảnh (`colorStdDev`), kiểm tra kịch bản và đối chiếu SHA-256 (`acceptance_ledger.json`). |
| **Remotion (`src/Root.tsx`, `src/VideoTemplate.tsx`)** | Dựng video MP4 bằng React (`1080x1920`, `30` FPS), gắn hiệu ứng Ken Burns, phụ đề và ghép voiceover + nhạc nền (`bgm.mp3`). |
| **Express + SSE (`server.js`, `ui/index.html`)** | Chạy Local Web UI (`http://localhost:3456`), stream log real-time (SSE), hỗ trợ sửa chữ / thay ảnh thủ công (`--checkpoint` / `--resume`). |
| **`tools/check_harness.js`** | Kiểm định độc lập môi trường và sổ cái nghiệm thu trước khi xuất video (`npm run check`). |
