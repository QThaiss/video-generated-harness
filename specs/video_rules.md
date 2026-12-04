Trả về DUY NHẤT JSON thuần túy (không markdown, không giải thích) dạng `{"scenes":[...]}`.

Quy tắc:
1. Nếu tiêu đề nêu số N (ví dụ "3 sự thật"), viết ĐÚNG N+2 cảnh: 1 mở đầu, N nội dung khác biệt hoàn toàn không trùng ý, 1 kết thúc.
2. Mỗi cảnh gồm đúng 3 trường:
- `displayText`: Phụ đề hiển thị (12–30 từ), giữ chữ số đẹp như `2%`, `20%`, `75%`.
- `ttsText`: Văn bản đọc Edge-TTS, viết số thành chữ tiếng Việt (như `hai phần trăm`, `hai mươi phần trăm`, `bảy mươi lăm phần trăm`).
- `imagePrompt`: Prompt ảnh tiếng Anh điện ảnh, khung dọc 9:16, không chữ, không watermark.
