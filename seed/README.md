# Fundora Master Data Seed

Additive, idempotent seed script that uploads visually verified campaign images from `../../images/` to Cloudinary (`crowdspark_campaigns` folder) and populates complete relational demo data across all collections **without deleting or modifying existing records**.

## Files
- `data/users.js` — 15 demo users (`@fundora.demo`): 8 creators, 7 backers (4 with pending upgrade requests). Uses the existing single admin account (`admin@gmail.com`).
- `data/campaigns.js` — 33 curated campaigns mapped 1:1 to visually inspected images across all 7 categories (`Education`, `Health`, `Environment`, `Technology`, `Community`, `Arts`, `Other`), including `rewardTiers`, `milestones`, and realistic `active` / `completed` / `cancelled` statuses.
- `data/interactions.js` — Target funding ratios, support notes, update templates, and discussion Q&A templates.
- `seed.js` — Main runner with `--dry-run`, Cloudinary upload caching (`.uploaded-images.json`), and strict total reconciliation (`raisedAmount`, `supporters`, `claimedCount`).

## Usage

From `backend/`:

```bash
# 1. Validate all image paths, relationships, and totals (no DB/Cloudinary writes)
node seed/seed.js --dry-run

# 2. Upload images to Cloudinary & seed MongoDB (safe to re-run)
node seed/seed.js
```

Optionally override the demo account password with `SEED_DEFAULT_PASSWORD` in your environment.

## Seeded Accounts (default password: `123456`)
| Role | Email | Notes |
|---|---|---|
| Admin (existing) | `admin@gmail.com` | Single admin account for `/admin` & `/analytics` |
| Campaign Owner | `aarav.mehta@fundora.demo` | Education & library campaigns |
| Campaign Owner | `meera.nair@fundora.demo` | Health, nutrition & screening campaigns |
| Campaign Owner | `rohan.kulkarni@fundora.demo` | Environment & green tech campaigns |
| Campaign Owner | `ananya.iyer@fundora.demo` | Technology & open-source campaigns |
| Campaign Owner | `vikram.rathore@fundora.demo` | Community kitchens & relief campaigns |
| Campaign Owner | `priya.sharma@fundora.demo` | Arts, theater, dance & murals campaigns |
| Backer | `kabir.sen@fundora.demo` | Pending Campaign Owner upgrade request |

*(Plus `siddharth.verma`, `neha.joshi`, `ishita.banerjee`, `arjun.malhotra`, `diya.patel`, `nikhil.rao`, `sanya.kapoor`, `devika.menon` on `@fundora.demo`.)*

