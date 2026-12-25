# ONLYOFFICE Document Server (Separate-Site Setup)

This guide configures ONLYOFFICE Document Server on a separate site/server (for example `https://office.yourdomain.com`) connected to `backendConstructorOffice` (`https://api.yourdomain.com`) and the frontend (`https://app.yourdomain.com`).

## 1. Start ONLYOFFICE Container

Generate a strong shared HS256 secret (minimum 32 characters):

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Create a `.env` next to `docker-compose.onlyoffice.yml`:

```env
ONLYOFFICE_JWT_SECRET=<your-96-char-hex-secret>
```

Start Document Server bound to localhost (`127.0.0.1:8080`) behind Nginx HTTPS:

```bash
docker compose -f docker-compose.onlyoffice.yml up -d
```

## 2. Nginx Reverse Proxy (WebSocket + HTTPS)

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    listen 443 ssl http2;
    server_name office.yourdomain.com;

    # ssl_certificate / ssl_certificate_key ...

    client_max_body_size 150m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $http_host;
    }
}
```

## 3. Configure `backendConstructorOffice` `.env`

```env
ONLYOFFICE_PUBLIC_URL="https://office.yourdomain.com"
ONLYOFFICE_INTERNAL_URL="https://office.yourdomain.com"
ONLYOFFICE_BACKEND_URL="https://api.yourdomain.com"
ONLYOFFICE_JWT_SECRET="<exact-same-secret-as-documentserver>"
```

- **Local dev note:** If `backendConstructorOffice` runs on the host (`http://localhost:3000`) and ONLYOFFICE runs in Docker (`http://localhost:8080`), set:
  - `ONLYOFFICE_PUBLIC_URL="http://localhost:8080"`
  - `ONLYOFFICE_INTERNAL_URL="http://localhost:8080"`
  - `ONLYOFFICE_BACKEND_URL="http://host.docker.internal:3000"`
- **Leave `ONLYOFFICE_PUBLIC_URL` empty** to disable ONLYOFFICE cleanly (`GET /api/onlyoffice/config/:fileId` returns `{ configured: false }`).

## 4. Security Notes

- `ONLYOFFICE_JWT_SECRET` must be >= 32 characters whenever `ONLYOFFICE_PUBLIC_URL` is set.
- `GET /api/onlyoffice/file/:fileToken` validates a 15-minute `onlyoffice_file` / `public_onlyoffice_file` JWT and re-verifies `User.isActive === true` + `ResourceAuthzService` (or active `FileShareLink`).
- `POST /api/onlyoffice/callback` requires a valid HS256 ONLYOFFICE JWT, verifies `url` matches `ONLYOFFICE_INTERNAL_URL`'s origin (blocks SSRF), enforces `assertFileAccess(..., 'write')`, caps download bytes at `MAX_UPLOAD_MB`, and writes atomically inside `uploads/`.
