# Hướng dẫn Cài đặt, Triển khai & Sử dụng AI DWG-to-Quotation / Addendum (Phase 5A+)

Tài liệu này hướng dẫn cài đặt từ đầu, triển khai sidecar `cad-extractor` (Linux/VPS Docker và Render.com), kiểm tra hệ thống và sử dụng nhanh tính năng **Phase 5A Financial Hardening** cùng **AI DWG-to-Quotation / Phụ lục phát sinh** trên nhánh `main`.

---

## 1. Tổng quan & Trạng thái nhánh (`main`)

Các tính năng đã được hợp nhất lên nhánh `main` của hai repository:

- **`backendConstructorOffice` (NestJS + Prisma + MySQL + Sidecar `cad-extractor`)**:
  - **Phase 5A P0 Financial Hardening**: chuẩn hóa phê duyệt tài chính (`financial-approvals`), phân quyền tài nguyên (`ResourceAuthzService`), tách `subtotalNet` / `vatAmount`, hỗ trợ trạng thái `VOIDED` và chống ghi trùng bút toán chi phí dự án.
  - **AI DWG-to-Quotation & Addendum**:
    - Endpoint SSE tạo nháp báo giá / phụ lục phát sinh bằng AI:
      - `POST /api/project/:projectId/quotations/ai-generate`
      - `GET /api/project/:projectId/quotations/ai-jobs/:jobId`
      - `GET /api/project/:projectId/quotations/ai-jobs/:jobId/stream`
    - Hỗ trợ gắn `parentQuotationId` cho **Phụ lục phát sinh (`ADDENDUM`)** liên kết trực tiếp với báo giá gốc.
    - Client gọi sidecar `cad-extractor` (`CadExtractorClientService`) bóc tách hình học, layer, block, text (kể cả font TCVN3/VNI) từ `.dwg` / `.dxf`.
    - Bộ công cụ MCP cho `/chat`: đọc bản vẽ/BOQ/định mức và tạo nháp báo giá (`create_quotation_draft`, `import_quotation_items`) luôn đi qua bước xác nhận người dùng (HITL).
- **`ClassroomManagement` (React + TypeScript + Vite trong thư mục `client/`)**:
  - Giao diện **Báo giá & Phụ lục phát sinh** với modal **Tạo bằng AI (DWG / Tài liệu)** theo dõi tiến trình SSE trực tiếp, hiển thị `sourceRef` / `confidence` và mở bản `DRAFT` trong BOQ editor.
  - Giao diện `/chat` cho phép gắn Project & Project Files và xác nhận thẻ HITL `ActionApprovalCard` trước khi ghi báo giá vào hệ thống.

---

## 2. Cài đặt & chạy Backend (`backendConstructorOffice`) trên máy mới

### 2.1. Cài đặt dependencies

Yêu cầu: Node.js (khuyến nghị LTS 20+), MySQL 8+.

```bash
cd backendConstructorOffice
npm install
```

### 2.2. Cấu hình file `.env` từ `.env.example`

Tạo file `.env` ở thư mục gốc `backendConstructorOffice`:

```bash
cp .env.example .env
```

Tạo các khóa bí mật mạnh (>= 32 ký tự; `ACCESS_TOKEN_SECRET` **bắt buộc khác** `REFRESH_TOKEN_SECRET`):

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Bảng biến môi trường đầy đủ theo `.env.example`:

| Biến môi trường | Bắt buộc | Mặc định / Ví dụ | Mô tả |
| :--- | :---: | :--- | :--- |
| `PORT` | Có | `3000` | Cổng HTTP cho NestJS API (prefix `/api`, Swagger tại `/docs`). |
| `DATABASE_URL` | Có | `mysql://user:password@localhost:3306/constructor_office` | Chuỗi kết nối MySQL chính. |
| `SHADOWDATABASE_URL` | Khuyên dùng | `mysql://user:password@localhost:3306/constructor_office_shadow` | Shadow DB cho Prisma migrate dev. |
| `ACCESS_TOKEN_SECRET` | Có | *(>= 32 ký tự)* | Khóa ký JWT Access Token (phải khác `REFRESH_TOKEN_SECRET`). |
| `REFRESH_TOKEN_SECRET` | Có | *(>= 32 ký tự)* | Khóa ký JWT Refresh Token. |
| `LLM_KEY_ENCRYPTION_SECRET` | Có | *(>= 32 ký tự)* | Khóa mã hóa BYOK API key của người dùng trong DB. |
| `LLM_KEY_ENCRYPTION_SECRET_PREVIOUS` | Không | *(trống)* | Khóa cũ (read-only fallback) khi xoay vòng `LLM_KEY_ENCRYPTION_SECRET`. |
| `MCP_PUBLIC_URL` | Không | `http://localhost:3000/api/mcp` | URL công khai cho MCP client. |
| `REMOTE_API_URL` | Không | *(trống)* | Backend fallback khi file upload không nằm trên ổ đĩa local. |
| `COMPANY_ID` | Không | `1` | ID công ty mặc định (số nguyên dương, single-tenant). |
| `CAD_EXTRACTOR_URL` | Khi dùng DWG/DXF | `http://127.0.0.1:8090` | Base URL của sidecar `cad-extractor` (không cần `/` ở cuối). |
| `CAD_EXTRACTOR_SECRET` | Khuyên dùng | *(trống)* | Secret gửi qua header `X-Extractor-Secret` (phải trùng sidecar). |
| `CAD_EXTRACTOR_ALLOW_UNAUTHENTICATED` | Không | `false` | Chỉ dùng cho sidecar local dev loopback; **không bật** trên production. |
| `CAD_EXTRACTOR_TIMEOUT_MS` | Không | `90000` | Timeout gọi sidecar (ms). Hợp lệ: `5000`–`300000` (ngoài khoảng sẽ về `90000`). |
| `CAD_EXTRACTOR_MAX_MB` | Không | `50` | Giới hạn dung lượng file CAD (MB). Client nhận `1`–`200`; sidecar clamp `5`–`200`. |
| `QUOTATION_AI_RATE_LIMIT` | Không | `5` | Số request `/quotations/ai-generate` tối đa / user / 60s. |
| `QUOTATION_AI_MAX_USER_CONCURRENCY` | Không | `2` | Số job AI tạo báo giá chạy đồng thời tối đa mỗi user. |
| `QUOTATION_AI_MAX_GLOBAL_CONCURRENCY` | Không | `8` | Tổng số job AI tạo báo giá chạy đồng thời toàn hệ thống. |
| `CHAT_STREAM_RATE_LIMIT` / `CHAT_STREAM_MAX_CONCURRENCY` | Không | `20` / `2` | Rate limit & concurrency cho `/chat` stream. |
| `MODELS_RATE_LIMIT` / `MODELS_MAX_CONCURRENCY` | Không | `10` / `2` | Rate limit & concurrency cho API lấy danh sách model. |
| `MCP_RATE_LIMIT` / `MCP_MAX_CONCURRENCY` / `MCP_IP_RATE_LIMIT` / `MCP_KEYS_CREATE_RATE_LIMIT` / `MCP_MGMT_RATE_LIMIT` | Không | `60` / `5` / `30` / `10` / `60` | Giới hạn tải cho nhóm endpoint MCP. |

### 2.3. Chạy Prisma Migration & Generate Client

Áp dụng toàn bộ migration lên database (ưu tiên `migrate deploy` cho máy mới/production):

```bash
npm run prisma:migrate
# tương đương: npx prisma migrate deploy

npx prisma generate
```

Hai migration mới nhất vừa được bổ sung trong `prisma/migrations/`:

1. `20261228130000_phase5a_p0_financial_hardening` — bổ sung trường & ràng buộc tài chính Phase 5A P0 (`subtotalNet`, `vatAmount`, `VOIDED`, phân quyền/phê duyệt tài chính).
2. `20261231143000_add_quotation_parent_id` — bổ sung cột `parentId` / khóa ngoại cho báo giá phụ lục phát sinh (`ADDENDUM`).

> **Lưu ý quan trọng trên Windows (`EPERM` lock `query_engine-windows.dll.node`):**
> Nếu backend đang chạy ở chế độ watch (`npm run start:dev` / `nest start --watch`), tiến trình Node sẽ giữ khóa tệp `node_modules/.../.prisma/client/query_engine-windows.dll.node`, khiến `npx prisma generate` và `npm run build` thất bại với lỗi:
> `EPERM: operation not permitted, rename '...query_engine-windows.dll.node.tmp...' -> '...query_engine-windows.dll.node'`.
>
> **Cách xử lý:** Dừng tiến trình `nest start --watch` (Ctrl+C hoặc đóng terminal đang chạy dev server), sau đó chạy lại `npx prisma generate` rồi mới khởi động lại server.

### 2.4. Chạy server & Kiểm tra (Verify) Backend

Khởi chạy phát triển:

```bash
npm run start:dev
```

Chạy bộ lệnh kiểm tra đầy đủ sau khi đã chạy `npx prisma generate`:

```bash
npx tsc --noEmit
npm run build
npm run check:phase5a
npm run check:project-quotation
npm run check:quotation-ai
```

Tất cả 5 lệnh phải kết thúc với exit code `0`.

---

## 3. Cài đặt & chạy Frontend (`ClassroomManagement`)

```bash
cd ClassroomManagement/client
npm install
```

Tạo hoặc cập nhật file `ClassroomManagement/client/.env`:

```env
VITE_BACKEND_URL=http://localhost:3000
```

Chạy ở chế độ phát triển hoặc build production:

```bash
# Chạy dev server
npm run dev

# Build production
npm run build
```

Lệnh verify Frontend:

```bash
npx tsc --noEmit
node --test tests/*.test.mjs
```

---

## 4. Dựng Sidecar `cad-extractor` (`LibreDWG 0.13.3 + Python ezdxf`)

Sidecar nằm tại `backendConstructorOffice/cad-extractor/`:

- **Stage 1 (`Dockerfile`)**: biên dịch GNU `LibreDWG 0.13.3` (`dwg2dxf`) từ tarball chính thức có kiểm tra SHA-256 (`./configure --disable-bindings && make -j"$(nproc)" && make install`).
- **Stage 2 (`Dockerfile`)**: Python `3.12-slim-bookworm` + `ezdxf` + FastAPI/Uvicorn, `EXPOSE 8000`, lệnh mặc định `CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]`.
- **Endpoints**:
  - `GET /health` (không yêu cầu auth): trả về `{ "status": "ok", "ezdxf_version": "...", "libredwg_available": true }`.
  - `POST /extract` (yêu cầu header `X-Extractor-Secret` khớp `CAD_EXTRACTOR_SECRET` qua `hmac.compare_digest`; trả `401` nếu sai/thiếu; trả `503` nếu chưa cấu hình `CAD_EXTRACTOR_SECRET` và không bật `CAD_EXTRACTOR_ALLOW_UNAUTHENTICATED=true`).

### Cách A — Docker Compose trên Linux / VPS / Local (Khuyên dùng cho production)

1. Tạo secret dùng chung (đặt cùng giá trị cho cả sidecar và backend `.env`):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

2. Export biến môi trường (hoặc đặt trong `.env` cạnh `docker-compose.cad-extractor.yml`) và dựng container:

```bash
export CAD_EXTRACTOR_SECRET="<secret-manh-cua-ban>"
docker compose -f docker-compose.cad-extractor.yml up -d --build
```

> `docker-compose.cad-extractor.yml` tự động bind cổng về loopback `127.0.0.1:8090:8000` (tên container `myoffice-cad-extractor`), đảm bảo sidecar không lộ trực tiếp ra Internet.

3. Chạy unit test bên trong container và kiểm tra `/health`:

```bash
docker exec myoffice-cad-extractor python -m unittest discover -s tests
curl -fsS http://127.0.0.1:8090/health
```

Kết quả mong đợi từ `/health`:

```json
{"status":"ok","ezdxf_version":"...","libredwg_available":true}
```

4. Cấu hình kết nối trong `backendConstructorOffice/.env`:

```env
CAD_EXTRACTOR_URL="http://127.0.0.1:8090"
CAD_EXTRACTOR_SECRET="<secret-manh-cua-ban>"
CAD_EXTRACTOR_TIMEOUT_MS=90000
CAD_EXTRACTOR_MAX_MB=50
```

### Cách B — Deploy lên Render.com (Docker Web Service)

1. Trong Render Dashboard chọn **New + -> Web Service**, kết nối repository `backendConstructorOffice`:
   - **Root Directory**: `cad-extractor`
   - **Runtime**: `Docker`
   - **Health Check Path**: `/health`
2. Cấu hình **Environment Variables** trên Render:
   - `PORT=8000`
     - *Giải thích:* `cad-extractor/Dockerfile` đang cố định `CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]` và **không tự đọc biến `PORT`**. Việc đặt `PORT=8000` giúp Render định tuyến đúng vào cổng `8000`.
     - *Hoặc* cấu hình **Docker Command** override trong Settings của Render:
       ```sh
       sh -c "uvicorn app:app --host 0.0.0.0 --port ${PORT:-8000}"
       ```
   - `CAD_EXTRACTOR_SECRET=<secret-manh-cua-ban>` (bắt buộc trên mạng công khai).
   - **Không bật** `CAD_EXTRACTOR_ALLOW_UNAUTHENTICATED` (để trống hoặc `false`).
   - *(Tùy chọn)* `CAD_EXTRACTOR_MAX_MB=15` nếu chạy trên gói Free để chặn sớm file quá nặng.
3. Cấu hình trong `backendConstructorOffice/.env`:

```env
CAD_EXTRACTOR_URL="https://<ten-service>.onrender.com"
CAD_EXTRACTOR_SECRET="<trung-voi-Render>"
CAD_EXTRACTOR_TIMEOUT_MS=180000
CAD_EXTRACTOR_MAX_MB=50
```

> Đặt `CAD_EXTRACTOR_TIMEOUT_MS=180000` (180 giây; nằm trong giới hạn tối đa `300000` ms của `CadExtractorClientService`) để chịu được thời gian đánh thức (cold start) ~30–60 giây trên Render Free Tier.

4. Kiểm tra sau khi deploy:

```bash
curl -fsS https://<ten-service>.onrender.com/health
```

5. **Lưu ý giới hạn Render Free Tier:**
   - Tài nguyên: **512 MB RAM / 0.1 CPU**, tự ngủ (spin down) sau 15 phút không có request.
   - Phù hợp cho test hoặc file DWG/DXF nhẹ **< 10–15 MB**. Với bản vẽ kiến trúc/MEP nặng, chuyển đổi `dwg2dxf` + parse `ezdxf` có thể vượt 512 MB RAM gây OOM; khi đó nên dùng **Cách A (VPS Docker)** hoặc nâng cấp gói trả phí trên Render.
   - Lưu ý khi build lần đầu trên Render: `Dockerfile` biên dịch LibreDWG bằng `make -j"$(nproc)"`; lần build đầu có thể mất vài phút (những lần sau được cache layer trừ khi đổi `Dockerfile`).

---

## 5. Hướng dẫn sử dụng nhanh cho QS & `/chat`

### 5.1. Cấu hình BYOK API Key

Trước khi sử dụng tính năng AI tạo báo giá hoặc trợ lý `/chat`:

1. Mở Workspace **`/chat`** trên ứng dụng web.
2. Vào phần cấu hình **API Key (BYOK)** và nhập khóa của một trong các nhà cung cấp được hỗ trợ: **Gemini (Google)**, **OpenAI**, **Anthropic**, hoặc **OpenRouter**.
3. Khóa sẽ được mã hóa lưu trữ bằng `LLM_KEY_ENCRYPTION_SECRET` (hoặc dùng khóa tạm thời theo phiên nếu chọn chế độ ephemeral).

### 5.2. Luồng 1 — Tạo Báo giá / Phụ lục bằng AI trong trang Dự án

1. Mở dự án -> chuyển sang tab **Báo giá & Phụ lục phát sinh** (`/projects/:projectId?tab=quotations`).
2. Nhấn **Tạo bằng AI (DWG / Tài liệu)** và thực hiện 3 bước:
   - **Bước 1 (Chọn nguồn & thiết lập):**
     - Chọn từ danh sách file của dự án hoặc upload mới (**tối đa 8 file** mỗi lượt; hỗ trợ `.dwg`, `.dxf`, `.xlsx`/`.xls`/`.csv`, `.pdf` <= 15 MB, ảnh `.png`/`.jpg`/`.webp` <= 10 MB, file text `.txt`/`.md`/`.json` <= 2 MB).
     - Chọn đơn vị bản vẽ `drawingUnit`: `mm`, `cm`, hoặc `m`.
     - Chọn chế độ **Báo giá mới (`NEW_QUOTATION`)** hoặc **Phụ lục phát sinh (`ADDENDUM`**, chọn báo giá gốc `parentQuotationId`), cùng kiểu định giá (`DETAILED_BREAKDOWN` / `UNIT_RATE` / `AREA_PACKAGE`) và ghi chú hướng dẫn bổ sung cho AI nếu cần.
   - **Bước 2 (Theo dõi tiến trình SSE):**
     - Hệ thống tạo job qua `POST /api/project/:projectId/quotations/ai-generate` và stream trạng thái từng bước (bóc tách CAD/tài liệu -> đối chiếu định mức/vật tư -> sinh cấu trúc BOQ) qua `GET /api/project/:projectId/quotations/ai-jobs/:jobId/stream`.
   - **Bước 3 (Rà soát & Lưu `DRAFT`):**
     - Kiểm tra từng hạng mục sinh ra dựa trên cột **`sourceRef`** (trích dẫn layer/block/sheet/trang nguồn) và **`confidence`** (`HIGH` / `MEDIUM` / `LOW`), chú ý rà kỹ các dòng `LOW` hoặc `MEDIUM`.
     - Nhấn lưu để tạo bản ghi ở trạng thái **`DRAFT`** và mở trực tiếp trong **BOQ editor** để chỉnh sửa khối lượng/đơn giá trước khi trình duyệt.

### 5.3. Luồng 2 — Tạo Báo giá / Phụ lục qua Workspace `/chat` (HITL)

1. Mở **`/chat`**, chọn **Project** mục tiêu và đính kèm **Project Files** cần bóc tách (**tối đa 4 file** mỗi lượt chat).
2. Nhập yêu cầu bằng ngôn ngữ tự nhiên (ví dụ: *"Bóc tách khối lượng phần tường và cửa từ bản vẽ mặt bằng đính kèm, lập nháp báo giá mới cho dự án"* hoặc *"Tạo phụ lục phát sinh bổ sung hạng mục trần thạch cao gắn với báo giá số ..."*).
3. AI sẽ tự động gọi các MCP read tools để đọc file/CAD/định mức, sau đó đề xuất lệnh ghi (`create_quotation_draft` hoặc `import_quotation_items`) và **luôn tạm dừng** hiển thị thẻ xác nhận **HITL `ActionApprovalCard`**.
4. QS kiểm tra nội dung tóm tắt trên thẻ và nhấn **Phê duyệt (Approve)** để lưu bản `DRAFT`, sau đó mở `/projects/:projectId?tab=quotations` để tiếp tục hoàn thiện trong BOQ editor.

### 5.4. Xử lý khi gặp file `.dwg` đời quá mới bị `LibreDWG` từ chối

GNU `LibreDWG 0.13.3` hỗ trợ tốt phần lớn các phiên bản DWG phổ biến, nhưng một số file `.dwg` lưu ở phiên bản AutoCAD quá mới hoặc chứa proxy object đặc thù có thể bị `dwg2dxf` từ chối hoặc mất entity. Khi gặp cảnh báo/lỗi này:

1. Mở bản vẽ bằng AutoCAD (hoặc phần mềm CAD tương thích như BricsCAD / ZWCAD / DraftSight).
2. Chọn **Save As -> AutoCAD DXF (`.dxf`)** (khuyên dùng chuẩn `AutoCAD 2013/2018 DXF`) **hoặc** xuất **`.pdf` vector** (nếu cần AI đọc thêm bản vẽ mặt bằng/bảng thống kê bằng thị giác).
3. Upload lại file `.dxf` / `.pdf` vào dự án và chạy lại luồng **Tạo bằng AI (DWG / Tài liệu)** (file `.dxf` được `ezdxf` đọc trực tiếp mà không cần qua `dwg2dxf`).
