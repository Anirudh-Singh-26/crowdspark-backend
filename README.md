# Fundora Backend (formerly CrowdSpark)

Server-side API for the **Fundora** crowdfunding platform, built with **Node.js**, **Express 5**, **MongoDB + Mongoose**, **Socket.IO**, **Razorpay**, **Cloudinary**, and **PDFKit**.

- **Frontend Repository:** [CrowdSpark Frontend Repository](https://github.com/Anirudh-Singh-26/crowdspark-frontend)
- **Live Frontend:** [https://crowdspark-frontend-gamma.vercel.app/](https://crowdspark-frontend-gamma.vercel.app/)
- **Backend API:** [https://crowdspark-backend.onrender.com](https://crowdspark-backend.onrender.com)

---

## Technology Stack

- **Node.js + Express 5** — REST API with `helmet`, rate limiting (`express-rate-limit`), and normalized CORS
- **MongoDB + Mongoose 8** — indexed schemas for users, campaigns (with reward tiers & milestones), transactions, updates, messages, notifications, and role requests
- **JWT + HttpOnly Cookies** — session auth plus 10-minute admin step-up verification cookie (`adminVerifiedToken`)
- **Socket.IO 4** — authenticated real-time backing and campaign milestone update notifications
- **Razorpay** — INR order creation, HMAC-SHA256 verification, payment fetch check, and idempotent `payment.captured` webhook
- **Multer + Cloudinary** — validated image uploads for campaign covers (5 MB) and user avatars (2 MB)
- **PDFKit** — IDOR-protected downloadable INR donation invoices

---

## Key Features & Security Hardening

- **Authentication & RBAC:** `POST /register`, `POST /login`, `GET /me`, `POST /logout`, `PATCH /me`, `PATCH /me/password`, rate-limited auth endpoints (`authLimiter`), and bcrypt password hashing
- **10-Minute Admin Step-Up Verification (Sudo Mode):** Read-only `/admin/*` endpoints stay browsable, while all 8 mutating admin routes enforce an HTTP-only signed `adminVerifiedToken` cookie issued by `POST /admin/verify-password` (checked via `GET /admin/verification-status`, cleared by `POST /admin/lock` and `POST /logout`)
- **Campaigns, Reward Tiers & Milestones:** Full CRUD with validation caps (10 reward tiers, 12 milestones), preserved `claimedCount` on edits, and atomic MongoDB `$elemMatch` conditional increments (`claimedCount < maxBackers`) during checkout to prevent overselling
- **Automated Campaign Expiry Job:** Marks active past-deadline campaigns as `"completed"` on DB connect and every 15 minutes (with graceful `SIGTERM` / `SIGINT` cleanup and manual trigger for admins)
- **Payments & Webhooks:** `POST /create-order`, `POST /transactions` (HMAC signature + Razorpay fetch + replay prevention + closed-campaign rejection), and raw-body `POST /webhooks/razorpay` (fails closed with `503` if `RAZORPAY_WEBHOOK_SECRET` is unset)
- **Community & Engagement:** Campaign milestone updates (`CampaignUpdate`), threaded discussion comments (`Message`), persisted + live notifications, saved campaign bookmarks, and PII-safe public creator directory (`/creators`, `/creators/:id`)
- **Analytics, Exports & Privacy:** Role-scoped `GET /analytics`, formula-injection-safe CSV export (`GET /analytics/export`), self-service `GET /me/export` (`json` / `csv`), and password-confirmed `DELETE /me` (protects the last admin and preserves completed transaction receipts)
- **Reliability:** IPv4-first DNS resolution for Atlas SRV on containerized hosts, automatic MongoDB reconnect loop (`connectWithRetry`), and `503` fast-fail guard while disconnected

---

## API Overview

### Auth, Profile & Privacy
- `POST /register`, `POST /login`, `POST /logout`, `GET /me`
- `PATCH /me`, `PATCH /me/password`
- `GET /me/export` (`?format=json` | `?format=csv`), `DELETE /me`
- `POST /upload/avatar` (2 MB, JPEG/PNG/WEBP)

### Campaigns, Community & Discovery
- `GET /campaigns`, `GET /campaigns/:id`, `GET /campaigns/:id/transactions`
- `POST /campaigns`, `PATCH /campaigns/:id`, `DELETE /campaigns/:id`, `POST /upload` (5 MB)
- `GET /campaigns/:id/updates`, `POST /campaigns/:id/updates`, `DELETE /campaigns/:id/updates/:updateId`
- `GET /campaigns/:id/messages`, `POST /campaigns/:id/messages`, `DELETE /campaigns/:id/messages/:messageId`
- `GET /saved-campaigns`, `POST /campaigns/:id/save`
- `GET /creators`, `GET /creators/:id`
- `GET /my-campaigns`, `GET /my-contributions`

### Payments, Invoices & Analytics
- `POST /create-order`, `POST /transactions`, `POST /webhooks/razorpay`
- `GET /invoice/:transactionId`
- `GET /analytics`, `GET /analytics/export`

### Notifications & Role Requests
- `GET /notifications` (`?filter=all|unread&page=&limit=`), `PATCH /notifications/read-all`, `PATCH /notifications/:id/read`, `DELETE /notifications`
- `GET /check-upgrade-request`, `POST /request-campaign-owner`

### Admin Panel
- `GET /admin/verification-status`, `POST /admin/verify-password`, `POST /admin/lock`
- `GET /admin/users`, `GET /admin/campaigns`, `GET /admin/upgrade-requests`, `GET /admin/backers`, `GET /admin/transactions`
- *(Step-up protected)* `DELETE /admin/users/:id`, `PATCH /admin/users/:id/role`, `DELETE /admin/campaigns/:id`, `PATCH /admin/campaigns/:id/status`, `POST /admin/upgrade-requests/:id/approve`, `DELETE /admin/upgrade-requests/:id`, `PATCH /admin/upgrade-to-campaign-owner/:id`, `POST /admin/maintenance/expire-campaigns`

### Health Check
- `GET /api/ping` → `pong`

---

## Master Data Seed (`seed/`)

An additive, idempotent seed script lives in `backend/seed/` (leaving existing records untouched and uploading curated images from `../images/` directly to Cloudinary with caching in `seed/.uploaded-images.json`). See [`seed/README.md`](seed/README.md) for details and demo accounts.

```bash
node seed/seed.js --dry-run   # Validate image paths, relations & totals (no writes)
node seed/seed.js             # Upload images & seed MongoDB idempotently
```

---

## Getting Started

### 1. Clone the Repository

```bash
git clone https://github.com/Anirudh-Singh-26/crowdspark-backend.git
cd crowdspark-backend
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Setup Environment Variables

Create a `.env` file in the root directory:

```env
PORT=5000
MONGO_URI=your_mongodb_connection_uri
JWT_SECRET=your_jwt_secret
JWT_EXPIRES_IN=7d
NODE_ENV=development

# Single origin or comma-separated list (Vercel preview URLs for crowdspark-frontend*.vercel.app are also supported)
FRONTEND_URL=https://crowdspark-frontend-gamma.vercel.app
# FRONTEND_URLS=http://localhost:5173,https://crowdspark-frontend-gamma.vercel.app

RAZORPAY_KEY_ID=your_razorpay_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret
# Required in production to activate POST /webhooks/razorpay
RAZORPAY_WEBHOOK_SECRET=your_razorpay_webhook_secret

CLOUDINARY_CLOUD_NAME=your_cloud_name
CLOUDINARY_API_KEY=your_api_key
CLOUDINARY_API_SECRET=your_api_secret
```

> **Production reminder:** Set `NODE_ENV=production` on Render so `HttpOnly` auth cookies use `Secure` + `SameSite=None` across Vercel and Render origins, and configure `RAZORPAY_WEBHOOK_SECRET` in both your host environment and the Razorpay Dashboard.

### 4. Start the Server

```bash
npm start
```

Server defaults to `http://localhost:5000` (or the configured `PORT`).

---

## Author

Anirudh Singh Rathore  
[GitHub Profile](https://github.com/Anirudh-Singh-26)

---

## License

MIT © Anirudh Singh Rathore
