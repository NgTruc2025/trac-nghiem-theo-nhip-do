# Trắc nghiệm theo nhịp độ — ghi chú kĩ thuật

Ứng dụng ôn tập đồng bộ cả lớp do giáo viên giữ nhịp. Frontend tĩnh một tệp
(`index.html`) trên GitHub Pages + backend Google Apps Script (`Code.gs`) +
Google Sheet lưu dữ liệu. Học sinh không cần tài khoản (mã phòng/QR + tên +
lớp + avatar con vật).

## Kiến trúc

- `index.html`: toàn bộ UI + logic. CDN duy nhất: `qrcode` (vẽ QR) và
  `xlsx`/SheetJS (đọc Excel), đều có thông báo dự phòng nếu CDN bị chặn.
  `CONFIG.BACKEND_URL` ở đầu script; ô cài đặt ở trang chủ ghi đè qua
  `localStorage` (`tnnd_backend`).
- `Code.gs`: Web app Apps Script. POST body `text/plain` chứa JSON để tránh
  CORS preflight; GET cho `state`/`teacherState`/`ping`. Lần chạy đầu tự tạo
  spreadsheet "Trắc nghiệm theo nhịp độ - Dữ liệu", lưu ID trong Script
  Properties (`SS_ID`). Sheets: `Phong` (snapshot phòng, JSON cắt khúc
  45.000 kí tự/ô từ cột H), `HocSinh`, `TraLoi`, `KetQua`.
- Trạng thái phòng: CacheService `room_<code>` (TTL 6 giờ, bỏ qua cache nếu
  JSON ≥ 95 KB vì giới hạn 100 KB/giá trị) là đường đọc chính khi polling;
  ghi xuyên xuống sheet `Phong` khi tạo phòng/điều khiển/kết thúc; cache miss
  thì dựng lại từ sheet. `LockService` bao mọi mutation
  (createRoom/join/answer/leave/control).
- Polling: học sinh ~3 s + jitter, giáo viên 2 s. `studentState_` cắt đáp án
  đúng phía máy chủ trước khi reveal (chỉ sau reveal mới có
  `correct`/`answers`/`explanation`/`myPoints`). Endpoint giáo viên bắt buộc
  `teacherKey` (UUID trả một lần khi tạo phòng, lưu localStorage máy giáo viên).
- Mã phòng 6 số, duy nhất trong các phòng chưa kết thúc.
- Xáo trộn phương án phía học sinh: seed `playerId|qIndex` (FNV-1a +
  mulberry32), ổn định khi tải lại; đáp án gửi về là chỉ số gốc. Ý a/b/c/d
  câu Đúng/Sai không xáo trộn. Chấm: MCQ 1 điểm, TF 0,25/ý,
  `score10 = points/total*10` 1 chữ số thập phân, không điểm tốc độ,
  có ghi `responseMs`.
- Rời màn hình: `visibilitychange` -> `sendBeacon` action `leave`, tăng
  `leaveCount`, hiện cho giáo viên, không trừ điểm.
- Demo mode: chạy hoàn toàn cục bộ trong `index.html`, 12 học sinh mô phỏng
  (vào phòng dần, trả lời trễ 2,5–11,5 s, độ chính xác 45–95%, 2 em có
  leaveCount), dùng chung UI/render với chế độ thật qua cùng hình dạng state.
- Đồng hồ mỗi câu: `deadlineTs` từ máy chủ (thật) hoặc cục bộ (demo); hết
  giờ máy giáo viên tự gửi `reveal` — thẻ giáo viên phải đang mở.

## API

| Action | Method | Payload | Trả về |
|---|---|---|---|
| `ping` | GET | — | `{ok}` |
| `createRoom` | POST | `{title, questions, timePerQuestion}` | `{roomCode, teacherKey}` |
| `join` | POST | `{room, name, className, avatar}` | `{playerId}` |
| `state` | GET | `room, playerId` | state học sinh (không đáp án trước reveal; `leaderboard` khi finished) |
| `answer` | POST | `{room, playerId, qIndex, choice}` — MCQ: chỉ số gốc 0–3; TF: mảng 4 boolean | `{ok}` (đổi đáp án được tới khi reveal) |
| `leave` | POST | `{room, playerId}` | `{ok}` |
| `teacherState` | GET | `room, key` | players (answered/leaveCount/score/answers), stats từng phương án/ý, leaderboard |
| `control` | POST | `{room, key, cmd: start\|reveal\|next\|finish}` | `{state}`; `finish` ghi `KetQua` + `TraLoi` một lần (`resultsWritten`) |

Mọi response JSON `{ok:true,...}` hoặc `{ok:false,error:"..."}` tiếng Việt.

## Định dạng câu hỏi

```json
{"type":"mcq","text":"...","options":["A","B","C","D"],"correct":1,"explanation":"..."}
{"type":"tf","text":"...","statements":["a","b","c","d"],"answers":[true,false,true,false],"explanation":"..."}
```

Nhập hàng loạt Excel/CSV/TSV: cột `Loai,CauHoi,A,B,C,D,DapAn,GiaiThich`;
`TN` + DapAn A–D; `DS` + A–D là ý a–d, DapAn 4 chữ D/S (vd `DSDS`, chấp nhận
Đ/S, T/F, 1/0). JSON import/export cùng schema trên. Văn bản câu hỏi giữ
xuống dòng, escape HTML, khối ` ``` ` render `<pre>` monospace, `` `mã` ``
render `<code>`.

Báo cáo CSV xuất từ máy giáo viên: UTF-8 BOM, mỗi học sinh một dòng (điểm
thang 10 dùng dấu phẩy thập phân, đáp án + điểm từng câu, leaveCount) +
phần tổng kết từng câu.

## Giới hạn đã biết

- Độ trễ polling 2–4 s; thiết kế ~40 học sinh/phòng (chặn cứng 80).
- Auto-reveal hết giờ phụ thuộc thẻ giáo viên đang mở.
- Snapshot phòng rất lớn (nhiều câu + nhiều học sinh) vượt cache 100 KB sẽ
  đọc từ sheet mỗi lần poll — chậm hơn nhưng vẫn chạy; sheet cell cắt khúc
  45.000 kí tự nên không mất dữ liệu.
- Chưa kiểm chứng được CORS/tải polling thật của Apps Script cho tới khi
  triển khai; cần chạy thử 2–3 máy thật sau khi deploy.
- Công cụ ôn tập, không phải hệ thi lấy điểm chính thức (tên tự do, không
  mã đề, không khoá toàn màn hình phía học sinh).

## Kiểm thử

Xem báo cáo bàn giao: `node --check` script trích xuất, parse `Code.gs` bằng
`node vm`, unit test hàm thuần (shuffle/import/scoring/CSV), Playwright +
Chromium headless lái demo mode trọn quy trình và đo tràn ngang ở
390×844 / 820×1180 / 1920×1080.
