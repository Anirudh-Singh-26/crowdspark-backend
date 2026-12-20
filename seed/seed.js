/* eslint-disable no-console */
/**
 * Additive, idempotent master data seed script for Fundora.
 *
 * - Leaves ALL existing non-seed MongoDB records untouched.
 * - Reads curated local images from ../../images and uploads them to Cloudinary
 *   (caching uploaded URLs in .uploaded-images.json so re-runs never duplicate uploads).
 * - Creates users, campaigns (with rewardTiers & milestones), transactions spread across
 *   the last 6 months, milestone updates, discussion messages, notifications,
 *   pending role upgrade requests, and saved bookmarks with full relational integrity.
 *
 * Usage:
 *   node seed/seed.js --dry-run   # Validate image paths, totals & distribution without DB/Cloudinary writes
 *   node seed/seed.js             # Upload images & seed master data idempotently
 */

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const cloudinary = require("../middleware/cloudinary");
const User = require("../models/User");
const Campaign = require("../models/Campaign");
const Transaction = require("../models/Transaction");
const RoleRequest = require("../models/RoleRequest");
const CampaignUpdate = require("../models/CampaignUpdate");
const Message = require("../models/Message");
const Notification = require("../models/Notification");

const seedUsers = require("./data/users");
const seedCampaigns = require("./data/campaigns");
const {
  targetFundingRatio,
  supportMessages,
  updateTemplates,
  commentPairs,
} = require("./data/interactions");

const DRY_RUN = process.argv.includes("--dry-run");
const DEMO_PASSWORD = process.env.SEED_DEFAULT_PASSWORD || "123456";
const IMAGES_ROOT = path.resolve(__dirname, "../../images");
const MANIFEST_PATH = path.resolve(__dirname, ".uploaded-images.json");
const DAY_MS = 24 * 60 * 60 * 1000;

// Deterministic PRNG (Mulberry32) so dry-runs and live runs produce identical realistic numbers.
function createRng(seedValue = 20261220) {
  let state = seedValue >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadManifest() {
  try {
    if (!fs.existsSync(MANIFEST_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveManifest(manifest) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), "utf8");
}

function sanitizePublicId(relPath) {
  return relPath
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 72);
}

async function uploadImageIfNeeded(relPath, manifest) {
  const fullPath = path.resolve(IMAGES_ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing image file: ${fullPath}`);
  }

  if (manifest[relPath]) {
    return { url: manifest[relPath], uploaded: false };
  }

  const publicId = `seed_${sanitizePublicId(relPath)}`;
  const res = await cloudinary.uploader.upload(fullPath, {
    folder: "crowdspark_campaigns",
    public_id: publicId,
    overwrite: false,
    resource_type: "image",
  });

  manifest[relPath] = res.secure_url;
  saveManifest(manifest);
  return { url: res.secure_url, uploaded: true };
}

function pickTransactionDate(camp, index, totalTx, now, rng) {
  // Spread transactions naturally across the last 6 months (capped inside campaign window).
  const createdAtMs = now - camp.createdDaysAgo * DAY_MS;
  const maxAllowedMs =
    camp.status === "completed" || camp.status === "cancelled"
      ? Math.min(now - 3 * DAY_MS, now + camp.deadlineOffsetDays * DAY_MS)
      : now - 1 * 60 * 60 * 1000;

  // Ensure valid window even if deadline offset is tight
  const startMs = Math.min(createdAtMs + 6 * 60 * 60 * 1000, maxAllowedMs - DAY_MS);
  const span = Math.max(maxAllowedMs - startMs, DAY_MS);

  // Use linear progress + jitter so charts populate evenly across months
  const frac = Math.min(
    Math.max((index + 0.15 + rng() * 0.7) / Math.max(totalTx, 1), 0),
    1
  );
  let ts = startMs + frac * span;

  // Guarantee recent 5 months receive rich coverage for Monthly Funding Trend bar chart
  if (camp.status === "active" && index % 3 === 0) {
    const monthsAgo = Math.floor(rng() * 5); // 0..4 months back
    const bucketTs = now - (monthsAgo * 28 + Math.floor(rng() * 20) + 1) * DAY_MS;
    if (bucketTs > now - 165 * DAY_MS && bucketTs < now - 2 * 60 * 60 * 1000) {
      ts = Math.max(bucketTs, now - 170 * DAY_MS);
    }
  }

  return new Date(ts);
}

function buildTransactionPlan(campaigns, backerKeys, rng, now) {
  const plan = {};
  const monthBuckets = {};
  let totalTxCount = 0;
  let totalVolume = 0;

  for (const camp of campaigns) {
    const ratio = targetFundingRatio[camp.key] ?? 0.55;
    const targetRaised = Math.round(camp.goalAmount * ratio);
    const desiredCount =
      camp.status === "completed"
        ? 5 + Math.floor(rng() * 3) // 5..7
        : camp.status === "cancelled"
        ? 2
        : 4 + Math.floor(rng() * 4); // 4..7

    const tiers = (camp.rewardTiers || []).map((t, i) => ({
      index: i,
      amount: Number(t.amount),
      maxBackers: t.maxBackers ?? null,
      claimed: 0,
      title: t.title,
    }));

    const txList = [];
    let remaining = targetRaised;

    for (let i = 0; i < desiredCount; i += 1) {
      const left = desiredCount - i;
      const baseAmount =
        left === 1 ? Math.max(remaining, 250) : Math.round((remaining / left) * (0.75 + rng() * 0.55));
      const roundedAmount = Math.max(Math.round(baseAmount / 50) * 50, 250);
      remaining = Math.max(remaining - roundedAmount, 0);

      // Select highest affordable tier with open slots
      const eligible = tiers
        .filter(
          (t) =>
            roundedAmount >= t.amount &&
            (t.maxBackers === null || t.claimed < t.maxBackers)
        )
        .sort((a, b) => b.amount - a.amount);

      const chosenTier = eligible.length > 0 && rng() > 0.2 ? eligible[0] : null;
      if (chosenTier) chosenTier.claimed += 1;

      const userKey = backerKeys[Math.floor(rng() * backerKeys.length)];
      const createdAt = pickTransactionDate(camp, i, desiredCount, now, rng);
      const monthKey = `${createdAt.getFullYear()}-${String(
        createdAt.getMonth() + 1
      ).padStart(2, "0")}`;
      monthBuckets[monthKey] = (monthBuckets[monthKey] || 0) + roundedAmount;

      txList.push({
        paymentId: `pay_seed_${camp.key}_${String(i + 1).padStart(2, "0")}`,
        userKey,
        amount: roundedAmount,
        tierIndex: chosenTier ? chosenTier.index : null,
        tierTitle: chosenTier ? chosenTier.title : "",
        message:
          supportMessages[Math.floor(rng() * supportMessages.length)],
        createdAt,
      });

      totalTxCount += 1;
      totalVolume += roundedAmount;
    }

    plan[camp.key] = txList;
  }

  return { plan, monthBuckets, totalTxCount, totalVolume };
}

function validateMasterData() {
  const userKeys = new Set();
  const userEmails = new Set();
  for (const u of seedUsers) {
    if (userKeys.has(u.key)) throw new Error(`Duplicate user key: ${u.key}`);
    if (userEmails.has(u.email)) throw new Error(`Duplicate user email: ${u.email}`);
    userKeys.add(u.key);
    userEmails.add(u.email);
  }

  const campKeys = new Set();
  const missingImages = [];
  for (const c of seedCampaigns) {
    if (campKeys.has(c.key)) throw new Error(`Duplicate campaign key: ${c.key}`);
    if (!userKeys.has(c.ownerKey)) {
      throw new Error(`Campaign "${c.key}" references unknown owner "${c.ownerKey}"`);
    }
    const fullImg = path.resolve(IMAGES_ROOT, c.imagePath);
    if (!fs.existsSync(fullImg)) {
      missingImages.push(c.imagePath);
    }
    campKeys.add(c.key);
  }

  if (missingImages.length > 0) {
    throw new Error(
      `Missing ${missingImages.length} image file(s):\n- ${missingImages.join("\n- ")}`
    );
  }
}

async function run() {
  const now = Date.now();
  const rng = createRng(20261220);

  console.log(
    DRY_RUN
      ? "=== Fundora Master Seed (DRY RUN - no writes) ==="
      : "=== Fundora Master Seed (LIVE - additive & idempotent) ==="
  );

  validateMasterData();

  const backerPool = seedUsers
    .filter((u) => u.role === "backer" || u.role === "campaignOwner")
    .map((u) => u.key);

  const { plan: txPlan, monthBuckets, totalTxCount, totalVolume } =
    buildTransactionPlan(seedCampaigns, backerPool, rng, now);

  const byCategory = {};
  const byStatus = {};
  for (const c of seedCampaigns) {
    byCategory[c.category] = (byCategory[c.category] || 0) + 1;
    byStatus[c.status] = (byStatus[c.status] || 0) + 1;
  }

  console.log(`Users to seed:     ${seedUsers.length}`);
  console.log(`Campaigns to seed: ${seedCampaigns.length} (all images verified on disk)`);
  console.log("  By category:", byCategory);
  console.log("  By status:  ", byStatus);
  console.log(`Transactions plan: ${totalTxCount} completed pledges (₹${totalVolume.toLocaleString("en-IN")})`);
  console.log("  Monthly volume:", monthBuckets);

  if (DRY_RUN) {
    console.log("\nDry run passed with 0 errors. Run `node seed/seed.js` to upload images & seed MongoDB.");
    return;
  }

  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is missing from backend/.env");
  }
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new Error("Cloudinary environment variables are missing from backend/.env");
  }

  const uri = process.env.MONGO_URI.trim().replace(/^["']|["']$/g, "");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  console.log("Connected to MongoDB.");

  try {
    // 1. Seed Users (skip any email that already exists)
    const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
    const userDocs = {};
    let usersCreated = 0;

    for (const u of seedUsers) {
      let doc = await User.findOne({ email: u.email.toLowerCase() });
      if (!doc) {
        const joinedAt = new Date(now - u.joinedDaysAgo * DAY_MS);
        doc = await User.create({
          username: u.username,
          email: u.email.toLowerCase(),
          password: passwordHash,
          role: u.role,
          bio: u.bio || "",
          avatar: "",
          createdAt: joinedAt,
          updatedAt: joinedAt,
        });
        usersCreated += 1;
      }
      userDocs[u.key] = doc;
    }
    console.log(`Users ready: ${Object.keys(userDocs).length} (${usersCreated} newly created)`);

    // 2. Upload images to Cloudinary (cached in .uploaded-images.json) & seed Campaigns
    const manifest = loadManifest();
    const campaignDocs = {};
    let imagesUploaded = 0;
    let campaignsCreated = 0;

    for (const c of seedCampaigns) {
      const ownerDoc = userDocs[c.ownerKey];
      const { url: imageUrl, uploaded } = await uploadImageIfNeeded(
        c.imagePath,
        manifest
      );
      if (uploaded) imagesUploaded += 1;

      let campDoc = await Campaign.findOne({
        title: c.title.trim(),
        owner: ownerDoc._id,
      });

      if (!campDoc) {
        const createdAt = new Date(now - c.createdDaysAgo * DAY_MS);
        const deadline = new Date(now + c.deadlineOffsetDays * DAY_MS);
        campDoc = await Campaign.create({
          title: c.title.trim(),
          description: c.description.trim(),
          image: imageUrl,
          goalAmount: c.goalAmount,
          raisedAmount: 0,
          deadline,
          owner: ownerDoc._id,
          supporters: [],
          category: c.category,
          status: c.status,
          rewardTiers: (c.rewardTiers || []).map((t) => ({
            title: t.title,
            amount: t.amount,
            description: t.description || "",
            perks: t.perks || [],
            maxBackers: t.maxBackers ?? null,
            claimedCount: 0,
          })),
          milestones: (c.milestones || []).map((m) => ({
            title: m.title,
            targetAmount: m.targetAmount,
            description: m.description || "",
            completed: Boolean(m.completed),
            completedAt: m.completed
              ? new Date(now - (m.completedDaysAgo || 5) * DAY_MS)
              : null,
          })),
          createdAt,
          updatedAt: createdAt,
        });
        campaignsCreated += 1;

        await User.findByIdAndUpdate(ownerDoc._id, {
          $addToSet: { campaigns: campDoc._id },
        });
      }

      campaignDocs[c.key] = campDoc;
    }

    console.log(
      `Campaigns ready: ${Object.keys(campaignDocs).length} (${campaignsCreated} newly created, ${imagesUploaded} images uploaded to Cloudinary)`
    );

    // 3. Seed Transactions + sync campaign raisedAmount / supporters / tier claimedCount + Notifications
    let txCreated = 0;
    let notifsCreated = 0;

    for (const c of seedCampaigns) {
      const campDoc = campaignDocs[c.key];
      const planned = txPlan[c.key] || [];
      let didAddTx = false;

      for (const item of planned) {
        const exists = await Transaction.findOne({ paymentId: item.paymentId });
        if (exists) continue;

        const backerDoc = userDocs[item.userKey];
        const tierSubdoc =
          item.tierIndex !== null && campDoc.rewardTiers?.[item.tierIndex]
            ? campDoc.rewardTiers[item.tierIndex]
            : null;

        const tx = await Transaction.create({
          user: backerDoc._id,
          campaign: campDoc._id,
          amount: item.amount,
          provider: backerDoc.username,
          status: "completed",
          message: item.message,
          paymentId: item.paymentId,
          tierId: tierSubdoc ? tierSubdoc._id : null,
          tierTitle: tierSubdoc ? tierSubdoc.title : "",
          createdAt: item.createdAt,
          updatedAt: item.createdAt,
        });

        await User.findByIdAndUpdate(backerDoc._id, {
          $addToSet: { backedCampaigns: campDoc._id },
        });

        // Create corresponding creator notification (mix of read & unread)
        const existingNotif = await Notification.findOne({ transaction: tx._id });
        if (!existingNotif) {
          const isRecent = now - item.createdAt.getTime() < 21 * DAY_MS;
          await Notification.create({
            recipient: campDoc.owner,
            campaign: campDoc._id,
            campaignTitle: campDoc.title,
            transaction: tx._id,
            backer: backerDoc.username,
            amount: item.amount,
            message: item.message,
            type: "success",
            isRead: !isRecent && rng() > 0.25,
            createdAt: item.createdAt,
            updatedAt: item.createdAt,
          });
          notifsCreated += 1;
        }

        txCreated += 1;
        didAddTx = true;
      }

      // Reconcile campaign totals strictly from ALL completed transactions in DB
      if (didAddTx || campaignsCreated > 0) {
        const allTx = await Transaction.find({
          campaign: campDoc._id,
          status: "completed",
        }).lean();

        const sumRaised = allTx.reduce((s, t) => s + (Number(t.amount) || 0), 0);
        const supporterSet = new Set(allTx.map((t) => String(t.user)));
        const tierCounts = {};
        for (const t of allTx) {
          if (t.tierId) {
            const k = String(t.tierId);
            tierCounts[k] = (tierCounts[k] || 0) + 1;
          }
        }

        const freshCamp = await Campaign.findById(campDoc._id);
        freshCamp.raisedAmount = sumRaised;
        freshCamp.supporters = Array.from(supporterSet);
        freshCamp.rewardTiers.forEach((t) => {
          t.claimedCount = tierCounts[String(t._id)] || 0;
        });
        await freshCamp.save();
        campaignDocs[c.key] = freshCamp;
      }
    }
    console.log(`Transactions created: ${txCreated} | Backing notifications created: ${notifsCreated}`);

    // 4. Seed Campaign Updates + supporter update notifications
    let updatesCreated = 0;
    for (const c of seedCampaigns) {
      if (c.status === "cancelled") continue;
      const campDoc = campaignDocs[c.key];
      const existingCount = await CampaignUpdate.countDocuments({
        campaign: campDoc._id,
      });
      if (existingCount > 0) continue;

      const templates = updateTemplates[c.category] || updateTemplates.Other;
      const updateCount = c.status === "completed" ? templates.length : 1;

      for (let i = 0; i < updateCount; i += 1) {
        const tpl = templates[i];
        const ts = new Date(
          now - Math.max(c.createdDaysAgo - (i + 1) * 14, 3) * DAY_MS
        );
        await CampaignUpdate.create({
          campaign: campDoc._id,
          author: campDoc.owner,
          title: tpl.title,
          body: tpl.body,
          createdAt: ts,
          updatedAt: ts,
        });
        updatesCreated += 1;

        // Notify up to 4 supporters of the milestone update
        const supporters = (campDoc.supporters || []).slice(0, 4);
        for (const supporterId of supporters) {
          if (String(supporterId) === String(campDoc.owner)) continue;
          await Notification.create({
            recipient: supporterId,
            campaign: campDoc._id,
            campaignTitle: campDoc.title,
            backer: userDocs[c.ownerKey].username,
            amount: 0,
            message: `Update: ${tpl.title}`,
            type: "info",
            isRead: c.status === "completed" && rng() > 0.35,
            createdAt: ts,
            updatedAt: ts,
          });
          notifsCreated += 1;
        }
      }
    }
    console.log(`Campaign updates created: ${updatesCreated}`);

    // 5. Seed Discussion Messages on Campaigns
    let messagesCreated = 0;
    for (const c of seedCampaigns) {
      const campDoc = campaignDocs[c.key];
      const existingMsgCount = await Message.countDocuments({
        campaign: campDoc._id,
      });
      if (existingMsgCount > 0) continue;

      const pair = commentPairs[Math.floor(rng() * commentPairs.length)];
      const commenterKey = backerPool.find((k) => k !== c.ownerKey) || backerPool[0];
      const commenter = userDocs[commenterKey];
      const ownerDoc = userDocs[c.ownerKey];
      const qTime = new Date(now - Math.max(Math.min(c.createdDaysAgo - 4, 18), 2) * DAY_MS);
      const aTime = new Date(qTime.getTime() + 6 * 60 * 60 * 1000);

      await Message.create([
        {
          sender: commenter._id,
          recipient: ownerDoc._id,
          campaign: campDoc._id,
          content: pair.q,
          createdAt: qTime,
          updatedAt: qTime,
        },
        {
          sender: ownerDoc._id,
          recipient: commenter._id,
          campaign: campDoc._id,
          content: pair.a,
          createdAt: aTime,
          updatedAt: aTime,
        },
      ]);
      messagesCreated += 2;
    }
    console.log(`Discussion messages created: ${messagesCreated}`);

    // 6. Seed Pending Role Upgrade Requests (4 backers)
    let requestsCreated = 0;
    for (const u of seedUsers.filter((item) => item.requestUpgrade)) {
      const userDoc = userDocs[u.key];
      if (!userDoc || userDoc.role !== "backer") continue;
      const existingReq = await RoleRequest.findOne({
        user: userDoc._id,
        status: "pending",
      });
      if (!existingReq) {
        const reqTime = new Date(now - (4 + Math.floor(rng() * 14)) * DAY_MS);
        await RoleRequest.create({
          user: userDoc._id,
          status: "pending",
          createdAt: reqTime,
          updatedAt: reqTime,
        });
        requestsCreated += 1;
      }
    }
    console.log(`Pending role requests created: ${requestsCreated}`);

    // 7. Seed Saved Bookmarks on Backers & Creators
    const campaignKeyList = seedCampaigns.map((c) => c.key);
    for (const u of seedUsers) {
      if (u.role === "admin") continue;
      const userDoc = userDocs[u.key];
      const picks = [];
      for (let i = 0; i < 4; i += 1) {
        const key = campaignKeyList[Math.floor(rng() * campaignKeyList.length)];
        picks.push(campaignDocs[key]._id);
      }
      await User.findByIdAndUpdate(userDoc._id, {
        $addToSet: { savedCampaigns: { $each: picks } },
      });
    }

    console.log("\n=== Master Seed Complete ===");
    console.log(`Existing live records were preserved untouched.`);
    console.log(`Total notifications created: ${notifsCreated}`);
    console.log(`Demo login password for @fundora.demo accounts: ${DEMO_PASSWORD}`);
    console.log(`Admin login: admin@gmail.com (existing single admin account)`);
    console.log(`Creator login: aarav.mehta@fundora.demo (or meera.nair / rohan.kulkarni / ananya.iyer / vikram.rathore / priya.sharma)`);
    console.log(`Backer login: kabir.sen@fundora.demo`);
  } finally {
    await mongoose.connection.close();
  }
}

run().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});

