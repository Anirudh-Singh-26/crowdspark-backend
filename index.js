const express = require("express");
const mongoose = require("mongoose");
const dns = require("dns");
const dotenv = require("dotenv");

// Prefer IPv4 for MongoDB Atlas SRV DNS resolution in containerized hosts (e.g. Render)
dns.setDefaultResultOrder("ipv4first");
const cors = require("cors");
const helmet = require("helmet");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
const { verifyToken } = require("./middleware/verifyToken");

const User = require("./models/User");
const Campaign = require("./models/Campaign");
const Transaction = require("./models/Transaction");
const Notification = require("./models/Notification");
const Message = require("./models/Message");
const CampaignUpdate = require("./models/CampaignUpdate");
const PDFDocument = require("pdfkit");
const {
  buildReceiptNumber,
  buildCsvBuffer,
  dateStamp,
  renderContributionReceiptPDF,
  renderAnalyticsReportPDF,
} = require("./utils/exportHelpers");
const multer = require("multer");
const cloudinary = require("./middleware/cloudinary");
const { Readable } = require("stream");

dotenv.config();
if (!process.env.JWT_SECRET || !process.env.MONGO_URI) {
  throw new Error("Missing critical environment variables");
}

// Razor Pay intigration
const Razorpay = require("razorpay");

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const app = express();
app.set("trust proxy", 1);
app.use(helmet());

// Razorpay webhook MUST receive raw body before express.json() parses it
app.post(
  "/webhooks/razorpay",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return res
        .status(503)
        .json({ message: "Webhook secret is not configured" });
    }

    const signature = req.headers["x-razorpay-signature"];
    if (typeof signature !== "string" || !signature) {
      return res.status(400).json({ message: "Missing webhook signature" });
    }

    const expected = crypto
      .createHmac("sha256", webhookSecret)
      .update(req.body)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (
      sigBuf.length !== expBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expBuf)
    ) {
      return res.status(400).json({ message: "Invalid webhook signature" });
    }

    try {
      const event = JSON.parse(req.body.toString("utf8"));
      if (event?.event !== "payment.captured") {
        return res.status(200).json({ received: true });
      }

      const payment = event?.payload?.payment?.entity;
      if (!payment?.id || !payment?.amount) {
        return res.status(200).json({ received: true });
      }

      const existing = await Transaction.findOne({ paymentId: payment.id });
      if (existing) {
        return res.status(200).json({ received: true, duplicate: true });
      }

      const notes = payment.notes || {};
      const campaignId = notes.campaignId;
      const userId = notes.userId;
      const parsedAmount = Number(payment.amount) / 100;

      if (
        !isValidObjectId(campaignId) ||
        !isValidObjectId(userId) ||
        !Number.isFinite(parsedAmount) ||
        parsedAmount <= 0
      ) {
        return res.status(200).json({ received: true, skipped: true });
      }

      const backerName =
        typeof notes.username === "string" && notes.username.trim()
          ? notes.username.trim()
          : "Supporter";
      const noteMsg =
        typeof notes.message === "string" ? notes.message.trim().slice(0, 240) : "";
      const webhookTierId = isValidObjectId(notes.tierId) ? notes.tierId : null;

      let campaign = null;
      let resolvedTierId = null;
      let resolvedTierTitle = "";

      if (webhookTierId) {
        const preCheck = await Campaign.findById(campaignId).lean();
        const tier = preCheck?.rewardTiers?.find(
          (t) => String(t._id) === String(webhookTierId)
        );
        if (tier && parsedAmount >= Number(tier.amount)) {
          const tierFilter =
            tier.maxBackers === null || tier.maxBackers === undefined
              ? { _id: campaignId, "rewardTiers._id": tier._id }
              : {
                  _id: campaignId,
                  rewardTiers: {
                    $elemMatch: {
                      _id: tier._id,
                      claimedCount: { $lt: tier.maxBackers },
                    },
                  },
                };
          campaign = await Campaign.findOneAndUpdate(
            tierFilter,
            {
              $inc: {
                raisedAmount: parsedAmount,
                "rewardTiers.$.claimedCount": 1,
              },
              $addToSet: { supporters: userId },
            },
            { new: true }
          );
          if (campaign) {
            resolvedTierId = tier._id;
            resolvedTierTitle = tier.title || "";
          }
        }
      }

      if (!campaign) {
        campaign = await Campaign.findOneAndUpdate(
          { _id: campaignId },
          {
            $inc: { raisedAmount: parsedAmount },
            $addToSet: { supporters: userId },
          },
          { new: true }
        );
      }

      if (!campaign) {
        return res.status(200).json({ received: true, skipped: true });
      }

      const tx = await Transaction.create({
        user: userId,
        campaign: campaignId,
        amount: parsedAmount,
        provider: backerName,
        status: "completed",
        message: noteMsg,
        paymentId: payment.id,
        tierId: resolvedTierId,
        tierTitle: resolvedTierTitle,
      });

      await User.findByIdAndUpdate(userId, {
        $addToSet: { backedCampaigns: campaignId },
      });

      try {
        const notif = await Notification.create({
          recipient: campaign.owner,
          campaign: campaign._id,
          campaignTitle: campaign.title || "Campaign",
          transaction: tx._id,
          backer: backerName,
          amount: parsedAmount,
          message: noteMsg,
          type: "success",
          isRead: false,
        });
        const io = req.app.get("io");
        if (io) {
          io.to(campaign.owner.toString()).emit("new_backing", {
            _id: notif._id.toString(),
            campaignId: campaign._id.toString(),
            campaignTitle: notif.campaignTitle,
            transactionId: tx._id.toString(),
            backer: notif.backer,
            amount: notif.amount,
            message: notif.message,
            type: notif.type,
            isRead: false,
            createdAt: notif.createdAt,
          });
        }
      } catch (notifErr) {
        console.error("Webhook notification error:", notifErr.message);
      }

      return res.status(200).json({ received: true, recorded: true });
    } catch (err) {
      console.error("Razorpay webhook error:", err.message);
      return res.status(500).json({ message: "Webhook processing error" });
    }
  }
);

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// --------------------- CORS CONFIG (ALLOW SPECIFIC ORIGINS + CREDENTIALS) ---------------------
const normalizeOrigin = (val) =>
  typeof val === "string"
    ? val.trim().replace(/^["']|["']$/g, "").replace(/\/$/, "")
    : "";

const extraOrigins = (process.env.FRONTEND_URLS || "")
  .split(",")
  .map(normalizeOrigin)
  .filter(Boolean);

const allowedOrigins = [
  normalizeOrigin(process.env.FRONTEND_URL) || "http://localhost:5173",
  "https://crowdspark-frontend-gamma.vercel.app",
  ...extraOrigins,
];

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (allowedOrigins.includes(normalized)) return true;
  if (/^https:\/\/crowdspark-frontend[a-z0-9-]*\.vercel\.app$/i.test(normalized)) {
    return true;
  }
  return false;
};

app.use(
  cors({
    origin: function (origin, callback) {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      console.warn("CORS blocked origin:", origin);
      return callback(null, false);
    },
    credentials: true, // enable Access-Control-Allow-Credentials
    exposedHeaders: ["Content-Disposition"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "X-Requested-With",
    ],
    optionsSuccessStatus: 200,
  })
);
// -----------------------------------------------------------------------------------------------

const EXPIRY_INTERVAL_MS = 15 * 60 * 1000;
let isExpiringCampaigns = false;
let expiryInterval = null;

const expireEndedCampaigns = async () => {
  if (isExpiringCampaigns || mongoose.connection.readyState !== 1) return 0;
  isExpiringCampaigns = true;
  try {
    const result = await Campaign.updateMany(
      { status: "active", deadline: { $lte: new Date() } },
      { $set: { status: "completed" } }
    );
    if (result.modifiedCount > 0) {
      console.log(`Marked ${result.modifiedCount} expired campaign(s) completed`);
    }
    return result.modifiedCount || 0;
  } catch (err) {
    console.error("Campaign expiry job error:", err.message);
    return 0;
  } finally {
    isExpiringCampaigns = false;
  }
};

const startExpiryScheduler = () => {
  if (expiryInterval) return;
  expireEndedCampaigns();
  expiryInterval = setInterval(expireEndedCampaigns, EXPIRY_INTERVAL_MS);
  if (typeof expiryInterval.unref === "function") {
    expiryInterval.unref();
  }
};

const uri = process.env.MONGO_URI.trim().replace(/^["']|["']$/g, "");
const connectWithRetry = () => {
  mongoose
    .connect(uri, { serverSelectionTimeoutMS: 5000 })
    .then(() => {
      console.log("MongoDB connected successfully");
      startExpiryScheduler();
    })
    .catch((err) => {
      console.error("MongoDB connection failed:", err.message);
      setTimeout(connectWithRetry, 5000);
    });
};
connectWithRetry();

app.use((req, res, next) => {
  if (req.path === "/api/ping" || mongoose.connection.readyState === 1) {
    return next();
  }
  return res.status(503).json({ message: "Database temporarily unavailable" });
});

const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const getCookieOptions = (maxAge = COOKIE_MAX_AGE_MS) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  path: "/",
  maxAge,
});

const generateToken = (user) => {
  return jwt.sign(
    { id: user._id, username: user.username, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
};

const ADMIN_SUDO_COOKIE = "adminVerifiedToken";
const ADMIN_SUDO_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

const getVerifiedAdminExpiry = (req) => {
  const token = req.cookies?.[ADMIN_SUDO_COOKIE];
  if (!token || !req.user?.id || req.user.role !== "admin") return null;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (
      decoded?.purpose !== "admin_sudo" ||
      String(decoded.id) !== String(req.user.id) ||
      !decoded.exp
    ) {
      return null;
    }
    const expiresAt = decoded.exp * 1000;
    return expiresAt > Date.now() ? expiresAt : null;
  } catch {
    return null;
  }
};

const verifyAdminStepUp = (req, res, next) => {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  const expiresAt = getVerifiedAdminExpiry(req);
  if (!expiresAt) {
    return res.status(403).json({
      message: "Admin verification required. Please re-enter your password.",
      code: "ADMIN_REAUTH_REQUIRED",
    });
  }
  return next();
};

const isNonEmptyString = (val) =>
  typeof val === "string" && val.trim().length > 0;

const isValidEmail = (val) =>
  typeof val === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim());

const isValidHttpUrl = (val) => {
  if (typeof val !== "string") return false;
  try {
    const parsed = new URL(val);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const normalizeRewardTiers = (input, existingTiers = []) => {
  if (input === undefined) return { value: undefined };
  if (!Array.isArray(input)) {
    return { error: "Reward tiers must be an array" };
  }
  if (input.length > 10) {
    return { error: "Maximum 10 reward tiers allowed per campaign" };
  }

  const existingById = new Map(
    (existingTiers || []).map((t) => [String(t._id), t])
  );
  const normalized = [];

  for (let i = 0; i < input.length; i += 1) {
    const raw = input[i] || {};
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const amount = Number(raw.amount);
    const description =
      typeof raw.description === "string" ? raw.description.trim() : "";

    if (!title || title.length > 80) {
      return { error: `Reward tier ${i + 1}: title is required (max 80 chars)` };
    }
    if (!Number.isFinite(amount) || amount < 1) {
      return { error: `Reward tier ${i + 1}: amount must be at least ₹1` };
    }
    if (description.length > 300) {
      return {
        error: `Reward tier ${i + 1}: description must be 300 chars or fewer`,
      };
    }

    const rawPerks = Array.isArray(raw.perks)
      ? raw.perks
      : typeof raw.perks === "string"
      ? raw.perks.split("\n")
      : [];
    const perks = rawPerks
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter(Boolean)
      .slice(0, 6)
      .map((p) => p.slice(0, 100));

    let maxBackers = null;
    if (
      raw.maxBackers !== undefined &&
      raw.maxBackers !== null &&
      raw.maxBackers !== ""
    ) {
      const parsedCap = Number(raw.maxBackers);
      if (!Number.isInteger(parsedCap) || parsedCap < 1) {
        return {
          error: `Reward tier ${i + 1}: max backers must be a positive whole number`,
        };
      }
      maxBackers = parsedCap;
    }

    const match =
      raw._id && isValidObjectId(raw._id)
        ? existingById.get(String(raw._id))
        : null;
    const claimedCount = match ? Number(match.claimedCount) || 0 : 0;

    if (maxBackers !== null && maxBackers < claimedCount) {
      return {
        error: `Reward tier "${title}": limit (${maxBackers}) cannot be below already claimed count (${claimedCount})`,
      };
    }

    normalized.push({
      ...(match ? { _id: match._id } : {}),
      title,
      amount: Math.round(amount * 100) / 100,
      description,
      perks,
      maxBackers,
      claimedCount,
    });
  }

  return { value: normalized };
};

const normalizeMilestones = (input, existingMilestones = []) => {
  if (input === undefined) return { value: undefined };
  if (!Array.isArray(input)) {
    return { error: "Milestones must be an array" };
  }
  if (input.length > 12) {
    return { error: "Maximum 12 milestones allowed per campaign" };
  }

  const existingById = new Map(
    (existingMilestones || []).map((m) => [String(m._id), m])
  );
  const normalized = [];

  for (let i = 0; i < input.length; i += 1) {
    const raw = input[i] || {};
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const targetAmount = Number(raw.targetAmount);
    const description =
      typeof raw.description === "string" ? raw.description.trim() : "";

    if (!title || title.length > 100) {
      return { error: `Milestone ${i + 1}: title is required (max 100 chars)` };
    }
    if (!Number.isFinite(targetAmount) || targetAmount < 1) {
      return {
        error: `Milestone ${i + 1}: target amount must be at least ₹1`,
      };
    }
    if (description.length > 300) {
      return {
        error: `Milestone ${i + 1}: description must be 300 chars or fewer`,
      };
    }

    const match =
      raw._id && isValidObjectId(raw._id)
        ? existingById.get(String(raw._id))
        : null;
    const completed = Boolean(raw.completed);
    const completedAt = completed
      ? match?.completed && match.completedAt
        ? match.completedAt
        : new Date()
      : null;

    normalized.push({
      ...(match ? { _id: match._id } : {}),
      title,
      targetAmount: Math.round(targetAmount * 100) / 100,
      description,
      completed,
      completedAt,
    });
  }

  normalized.sort((a, b) => a.targetAmount - b.targetAmount);
  return { value: normalized };
};

const rateLimit = require("express-rate-limit");

const limiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 200, // limit each IP to 200 requests per windowMs
  message: "Too many requests, please try again later.",
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // limit auth attempts per IP
  message: { message: "Too many authentication attempts, please try again later." },
});

app.use(limiter);

//  Routes

// Register
app.post("/register", authLimiter, async (req, res) => {
  const { username, email, password, role } = req.body;

  if (
    !isNonEmptyString(username) ||
    username.trim().length < 2 ||
    !isValidEmail(email) ||
    typeof password !== "string" ||
    password.length < 6
  ) {
    return res.status(400).json({
      message:
        "Valid username (min 2 chars), email, and password (min 6 chars) are required",
    });
  }

  // Allow only specific roles to be assigned manually (safe fallback)
  const allowedRoles = ["backer", "campaignOwner"];
  if (!allowedRoles.includes(role)) {
    return res.status(400).json({ message: "Invalid role selected" });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedUsername = username.trim();

  try {
    const exists = await User.findOne({
      $or: [{ email: normalizedEmail }, { username: normalizedUsername }],
    });
    if (exists) {
      return res
        .status(400)
        .json({ message: "Email or username already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await User.create({
      username: normalizedUsername,
      email: normalizedEmail,
      password: hashedPassword,
      role,
    });

    const token = generateToken(user);

    res.cookie("token", token, getCookieOptions());

    res.status(201).json({ message: "Registered successfully" });
  } catch (err) {
    console.error("Register error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// Login
app.post("/login", authLimiter, async (req, res) => {
  const { email, password } = req.body;

  if (!isValidEmail(email) || typeof password !== "string" || !password) {
    return res.status(400).json({ message: "Invalid email or password" });
  }

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() });
    if (!user)
      return res.status(400).json({ message: "Invalid email or password" });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch)
      return res.status(400).json({ message: "Invalid email or password" });

    const token = generateToken(user);

    res.cookie("token", token, getCookieOptions());

    res.status(200).json({ message: "Login successful" });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// MULTER AND CLOUDINARY
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
  fileFilter: (req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPEG, PNG, WEBP, and GIF images are allowed"));
    }
  },
});

app.post(
  "/upload",
  verifyToken,
  (req, res, next) => {
    if (!["campaignOwner", "admin"].includes(req.user.role)) {
      return res.status(403).json({
        message: "Only campaign owners or admins can upload images",
      });
    }
    upload.single("image")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ message: err.message || "Invalid file" });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file)
        return res.status(400).json({ message: "No image provided" });

      const bufferStream = new Readable();
      bufferStream.push(req.file.buffer);
      bufferStream.push(null);

      let cld_upload_stream = cloudinary.uploader.upload_stream(
        { folder: "crowdspark_campaigns" },
        (error, result) => {
          if (error) {
            console.error("Cloudinary upload error:", error);
            return res.status(500).json({ message: "Upload failed" });
          }
          return res.status(200).json({ imageUrl: result.secure_url });
        }
      );

      bufferStream.pipe(cld_upload_stream);
    } catch (err) {
      console.error("Image upload error:", err);
      res.status(500).json({ message: "Error uploading image" });
    }
  }
);

// Protected route
app.get("/me", verifyToken, async (req, res) => {
  console.log("👤 [Auth] /me hit with user id:", req.user?.id);
  try {
    const user = await User.findById(req.user.id).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });

    res.json(user);
  } catch (err) {
    console.error("❌ [Auth] Error in /me:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// Logout
app.post("/logout", (req, res) => {
  res.cookie("token", "", {
    ...getCookieOptions(0),
    expires: new Date(0),
  });
  res.cookie(ADMIN_SUDO_COOKIE, "", {
    ...getCookieOptions(0),
    expires: new Date(0),
  });

  res.status(200).json({ message: "Logged out successfully" });
});

// All Campaigns
app.post("/campaigns", verifyToken, async (req, res) => {
  const {
    title,
    description,
    goalAmount,
    deadline,
    category,
    image,
    rewardTiers,
    milestones,
  } = req.body;

  try {
    if (!["campaignOwner", "admin"].includes(req.user.role)) {
      return res.status(403).json({
        message: "Only campaign owners or admins can create campaigns",
      });
    }

    const parsedGoal = Number(goalAmount);
    if (
      !isNonEmptyString(title) ||
      !isNonEmptyString(description) ||
      !isNonEmptyString(category) ||
      !Number.isFinite(parsedGoal) ||
      parsedGoal <= 0 ||
      !deadline ||
      !isValidHttpUrl(image)
    ) {
      return res
        .status(400)
        .json({ message: "All required fields must be valid" });
    }

    const deadlineDate = new Date(deadline);
    if (isNaN(deadlineDate.getTime()) || deadlineDate < new Date()) {
      return res.status(400).json({ message: "Invalid or past deadline" });
    }

    const tiersResult = normalizeRewardTiers(rewardTiers ?? []);
    if (tiersResult.error) {
      return res.status(400).json({ message: tiersResult.error });
    }
    const milestonesResult = normalizeMilestones(milestones ?? []);
    if (milestonesResult.error) {
      return res.status(400).json({ message: milestonesResult.error });
    }

    const exists = await Campaign.findOne({
      title: title.trim(),
      owner: req.user.id,
    });
    if (exists) {
      return res
        .status(409)
        .json({ message: "Campaign with this title already exists" });
    }

    const campaign = await Campaign.create({
      title: title.trim(),
      description: description.trim(),
      goalAmount: parsedGoal,
      raisedAmount: 0,
      deadline: deadlineDate,
      category: category.trim(),
      image,
      status: "active",
      owner: req.user.id,
      rewardTiers: tiersResult.value || [],
      milestones: milestonesResult.value || [],
    });

    try {
      const io = req.app.get("io");
      if (io) {
        io.emit("new_campaign", {
          title: campaign.title,
          owner: req.user.username,
          category: campaign.category,
          goalAmount: campaign.goalAmount,
        });
      }
    } catch (emitErr) {
      console.error("Socket emit error (new_campaign):", emitErr.message);
    }

    res
      .status(201)
      .json({ message: "Campaign created successfully", campaign });
  } catch (err) {
    console.error("Error creating campaign:", err.message);
    res.status(500).json({ message: "Server error while creating campaign" });
  }
});

// Razor pay Routes
app.post("/create-order", verifyToken, async (req, res) => {
  const parsedAmount = Number(req.body.amount);

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ message: "Invalid amount" });
  }

  const { campaignId, message, tierId } = req.body || {};
  let validatedTierId = "";

  if (campaignId !== undefined && campaignId !== "") {
    if (!isValidObjectId(campaignId)) {
      return res.status(400).json({ message: "Invalid campaign ID" });
    }
    const camp = await Campaign.findById(campaignId).lean();
    if (!camp || camp.status !== "active" || new Date(camp.deadline) <= new Date()) {
      return res
        .status(400)
        .json({ message: "Campaign is inactive or past its deadline" });
    }
    if (tierId !== undefined && tierId !== null && tierId !== "") {
      if (!isValidObjectId(tierId)) {
        return res.status(400).json({ message: "Invalid reward tier ID" });
      }
      const tier = (camp.rewardTiers || []).find(
        (t) => String(t._id) === String(tierId)
      );
      if (!tier) {
        return res.status(404).json({ message: "Selected reward tier not found" });
      }
      if (parsedAmount < Number(tier.amount)) {
        return res.status(400).json({
          message: `Minimum amount for "${tier.title}" is ₹${Number(tier.amount).toLocaleString("en-IN")}`,
        });
      }
      if (
        tier.maxBackers !== null &&
        tier.maxBackers !== undefined &&
        (Number(tier.claimedCount) || 0) >= Number(tier.maxBackers)
      ) {
        return res.status(409).json({
          message: `Reward tier "${tier.title}" is already sold out`,
        });
      }
      validatedTierId = String(tier._id);
    }
  }

  const options = {
    amount: Math.round(parsedAmount * 100), // Razorpay accepts amount in paisa
    currency: "INR",
    receipt: `receipt_order_${Date.now()}`,
    payment_capture: 1,
    notes: {
      campaignId: isValidObjectId(campaignId) ? String(campaignId) : "",
      userId: String(req.user.id || ""),
      username: String(req.user.username || "").slice(0, 60),
      message: typeof message === "string" ? message.trim().slice(0, 240) : "",
      tierId: validatedTierId,
    },
  };

  try {
    const order = await razorpay.orders.create(options);
    res.status(201).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    console.error("Failed to create Razorpay order:", err);
    res.status(500).json({ message: "Failed to create order" });
  }
});

// All Transactions
app.post("/transactions", verifyToken, async (req, res) => {
  const { campaignId, amount, message, paymentId, orderId, signature, tierId } =
    req.body;

  if (!req.user || !req.user.id) {
    return res.status(401).json({ message: "Unauthorized. Invalid token." });
  }

  const parsedAmount = Number(amount);
  if (
    !isValidObjectId(campaignId) ||
    !Number.isFinite(parsedAmount) ||
    parsedAmount <= 0 ||
    !isNonEmptyString(paymentId) ||
    !isNonEmptyString(orderId) ||
    !isNonEmptyString(signature)
  ) {
    return res.status(400).json({ message: "Invalid payment payload" });
  }

  try {
    // 1. Verify Razorpay HMAC signature
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    const sigBuffer = Buffer.from(signature, "utf8");
    const expectedBuffer = Buffer.from(expectedSignature, "utf8");

    if (
      sigBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(sigBuffer, expectedBuffer)
    ) {
      return res.status(400).json({ message: "Invalid payment signature" });
    }

    // 2. Verify payment status & amount directly with Razorpay
    const payment = await razorpay.payments.fetch(paymentId);
    if (
      !payment ||
      payment.order_id !== orderId ||
      !["captured", "authorized"].includes(payment.status) ||
      payment.amount !== Math.round(parsedAmount * 100)
    ) {
      return res
        .status(400)
        .json({ message: "Payment verification failed with Razorpay" });
    }

    // 3. Prevent duplicate replay of the same paymentId
    const existingTx = await Transaction.findOne({ paymentId });
    if (existingTx) {
      return res
        .status(409)
        .json({ message: "Payment has already been recorded" });
    }

    let resolvedTierId = null;
    let resolvedTierTitle = "";
    let campaignFilter = {
      _id: campaignId,
      status: "active",
      deadline: { $gt: new Date() },
    };
    let campaignUpdate = {
      $inc: { raisedAmount: parsedAmount },
      $addToSet: { supporters: req.user.id },
    };

    if (tierId !== undefined && tierId !== null && tierId !== "") {
      if (!isValidObjectId(tierId)) {
        return res.status(400).json({ message: "Invalid reward tier ID" });
      }
      const preCheck = await Campaign.findById(campaignId).lean();
      if (!preCheck) {
        return res.status(404).json({ message: "Campaign not found" });
      }
      const tier = (preCheck.rewardTiers || []).find(
        (t) => String(t._id) === String(tierId)
      );
      if (!tier) {
        return res.status(404).json({ message: "Selected reward tier not found" });
      }
      if (parsedAmount < Number(tier.amount)) {
        return res.status(400).json({
          message: `Contribution must be at least ₹${Number(tier.amount).toLocaleString("en-IN")} for "${tier.title}"`,
        });
      }
      if (
        tier.maxBackers !== null &&
        tier.maxBackers !== undefined &&
        (Number(tier.claimedCount) || 0) >= Number(tier.maxBackers)
      ) {
        return res.status(409).json({
          message: `Reward tier "${tier.title}" is sold out`,
        });
      }

      resolvedTierId = tier._id;
      resolvedTierTitle = tier.title || "";
      campaignFilter =
        tier.maxBackers === null || tier.maxBackers === undefined
          ? {
              ...campaignFilter,
              "rewardTiers._id": tier._id,
            }
          : {
              ...campaignFilter,
              rewardTiers: {
                $elemMatch: {
                  _id: tier._id,
                  claimedCount: { $lt: tier.maxBackers },
                },
              },
            };
      campaignUpdate = {
        $inc: { raisedAmount: parsedAmount, "rewardTiers.$.claimedCount": 1 },
        $addToSet: { supporters: req.user.id },
      };
    }

    const campaign = await Campaign.findOneAndUpdate(
      campaignFilter,
      campaignUpdate,
      { new: true }
    );
    if (!campaign) {
      return res.status(resolvedTierId ? 409 : 404).json({
        message: resolvedTierId
          ? "Campaign is inactive, past deadline, or the selected tier just sold out"
          : "Campaign not found, inactive, or past deadline",
      });
    }

    const transaction = await Transaction.create({
      user: req.user.id,
      campaign: campaignId,
      amount: parsedAmount,
      provider: req.user.username,
      status: "completed",
      message: typeof message === "string" ? message.trim() : "",
      paymentId,
      tierId: resolvedTierId,
      tierTitle: resolvedTierTitle,
    });

    await User.findByIdAndUpdate(req.user.id, {
      $addToSet: { backedCampaigns: campaignId },
    });

    // Persist notification & emit live update without risking the completed payment response
    try {
      const ownerRoom = campaign.owner.toString();
      const notification = await Notification.create({
        recipient: campaign.owner,
        campaign: campaign._id,
        campaignTitle: campaign.title || "Campaign",
        transaction: transaction._id,
        backer: req.user.username,
        amount: parsedAmount,
        message: transaction.message || "",
        type: "success",
        isRead: false,
      });

      const io = req.app.get("io");
      if (io) {
        io.to(ownerRoom).emit("new_backing", {
          _id: notification._id.toString(),
          campaignId: campaign._id.toString(),
          campaignTitle: notification.campaignTitle,
          transactionId: transaction._id.toString(),
          backer: notification.backer,
          amount: notification.amount,
          message: notification.message,
          type: notification.type,
          isRead: false,
          createdAt: notification.createdAt,
        });
      }
    } catch (notifErr) {
      console.error("Notification error (new_backing):", notifErr.message);
    }

    res.status(201).json({
      message: "Transaction successful",
      transaction,
    });
  } catch (err) {
    console.error("❌ Transaction error:", err);
    res.status(500).json({ message: "Server error during transaction" });
  }
});

// /my-campaigns
app.get("/my-campaigns", verifyToken, async (req, res) => {
  try {
    const campaigns = await Campaign.find({ owner: req.user.id })
      .select("title image goalAmount raisedAmount status deadline category createdAt")
      .sort({ createdAt: -1 });

    const safeCampaigns = campaigns.map((c) => ({
      _id: c._id,
      title: c.title || "Untitled Campaign",
      image: c.image || "",
      goalAmount: c.goalAmount ?? 0,
      raisedAmount: c.raisedAmount ?? 0,
      status: c.status || "active",
      deadline: c.deadline || null,
      category: c.category || "General",
    }));

    res.json(safeCampaigns);
  } catch (err) {
    console.error("❌ Failed to fetch campaigns:", err.message);
    res.status(500).json({ message: "Failed to fetch campaigns" });
  }
});

// /my-contributions
app.get("/my-contributions", verifyToken, async (req, res) => {
  try {
    const transactions = await Transaction.find({
      user: req.user.id,
      status: "completed",
    })
      .populate("campaign", "title")
      .sort({ createdAt: -1 });

    const contributions = transactions
      .filter((t) => t.campaign)
      .map((t) => ({
        id: t._id,
        campaignId: t.campaign._id,
        title: t.campaign.title,
        amount: t.amount,
        date: t.createdAt ? t.createdAt.toISOString().split("T")[0] : "N/A",
      }));

    res.json(contributions);
  } catch (err) {
    console.error("❌ Failed to fetch contributions:", err.message);
    res.status(500).json({ message: "Failed to fetch contributions" });
  }
});

// Get all users
app.get("/admin/users", verifyToken, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  try {
    const users = await User.find({}, "-password");
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: "Failed to fetch users" });
  }
});

// Admin step-up verification (10-minute sudo mode)
app.get("/admin/verification-status", verifyToken, (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  const expiresAt = getVerifiedAdminExpiry(req);
  return res.json({ verified: Boolean(expiresAt), expiresAt });
});

app.post("/admin/verify-password", verifyToken, authLimiter, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }

  const { password } = req.body || {};
  if (typeof password !== "string" || !password) {
    return res.status(400).json({ message: "Admin password is required" });
  }

  try {
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || adminUser.role !== "admin") {
      return res.status(403).json({ message: "Forbidden" });
    }

    const ok = await bcrypt.compare(password, adminUser.password);
    if (!ok) {
      return res.status(401).json({ message: "Incorrect admin password" });
    }

    const expiresAt = Date.now() + ADMIN_SUDO_MAX_AGE_MS;
    const sudoToken = jwt.sign(
      { id: adminUser._id, purpose: "admin_sudo" },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    );

    res.cookie(ADMIN_SUDO_COOKIE, sudoToken, getCookieOptions(ADMIN_SUDO_MAX_AGE_MS));
    return res.json({
      verified: true,
      expiresAt,
      message: "Admin actions unlocked for 10 minutes",
    });
  } catch (err) {
    console.error("Admin step-up verify error:", err.message);
    return res.status(500).json({ message: "Verification failed" });
  }
});

app.post("/admin/lock", verifyToken, (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  res.cookie(ADMIN_SUDO_COOKIE, "", {
    ...getCookieOptions(0),
    expires: new Date(0),
  });
  return res.json({ verified: false, expiresAt: null, message: "Admin actions locked" });
});

// Delete user
app.delete("/admin/users/:id", verifyToken, verifyAdminStepUp, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  if (!isValidObjectId(req.params.id))
    return res.status(400).json({ message: "Invalid user ID" });

  if (req.params.id === req.user.id)
    return res
      .status(400)
      .json({ message: "Cannot delete your own admin account" });

  try {
    const deletedUser = await User.findByIdAndDelete(req.params.id);
    if (!deletedUser) {
      return res.status(404).json({ message: "User not found" });
    }
    await Promise.all([
      RoleRequest.deleteMany({ user: req.params.id }),
      Campaign.deleteMany({ owner: req.params.id }),
      Notification.deleteMany({ recipient: req.params.id }),
    ]);
    res.json({ message: "User deleted" });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete user" });
  }
});

// Get all campaigns
app.get("/admin/campaigns", verifyToken, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  try {
    const campaigns = await Campaign.find().populate("owner", "username");
    res.json(campaigns);
  } catch (err) {
    res.status(500).json({ message: "Failed to fetch campaigns" });
  }
});

// Delete campaign
app.delete("/admin/campaigns/:id", verifyToken, verifyAdminStepUp, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  if (!isValidObjectId(req.params.id))
    return res.status(400).json({ message: "Invalid campaign ID" });

  try {
    const deletedCampaign = await Campaign.findByIdAndDelete(req.params.id);
    if (!deletedCampaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    await Promise.all([
      User.updateMany(
        {
          $or: [
            { backedCampaigns: req.params.id },
            { savedCampaigns: req.params.id },
          ],
        },
        {
          $pull: {
            backedCampaigns: req.params.id,
            savedCampaigns: req.params.id,
          },
        }
      ),
      Notification.deleteMany({ campaign: req.params.id }),
      CampaignUpdate.deleteMany({ campaign: req.params.id }),
      Message.deleteMany({ campaign: req.params.id }),
    ]);
    res.json({ message: "Campaign deleted" });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete campaign" });
  }
});

app.get("/campaigns", async (req, res) => {
  try {
    const campaigns = await Campaign.find().populate("owner", "username");
    res.status(200).json(campaigns);
  } catch (err) {
    console.error("Error fetching campaigns:", err.message);
    res.status(500).json({ message: "Failed to fetch campaigns" });
  }
});

app.get("/campaigns/:id", async (req, res) => {
  const { id } = req.params;

  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID format" });
  }

  try {
    const campaign = await Campaign.findById(id).populate("owner", "username");

    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }

    res.status(200).json(campaign);
  } catch (error) {
    console.error("Error fetching campaign details:", error.message);
    res.status(500).json({ message: "Internal server error" });
  }
});

// Get all transactions for a specific campaign
app.get("/campaigns/:id/transactions", async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid campaign ID format" });
  }

  try {
    const transactions = await Transaction.find({ campaign: req.params.id })
      .select("amount provider message createdAt")
      .sort({ createdAt: -1 });
    res.json(transactions);
  } catch (err) {
    console.error("Error fetching campaign transactions:", err.message);
    res.status(500).json({ message: "Failed to fetch transactions" });
  }
});

const http = require("http");
const { Server } = require("socket.io");

const server = http.createServer(app);

// --------------------- SOCKET.IO (CORS uses same allowedOrigins) ---------------------
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  },
  transports: ["polling", "websocket"],
  pingInterval: 25000,
  pingTimeout: 20000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
  },
});
// -----------------------------------------------------------------------------------

app.set("io", io);

const parseCookies = (cookieHeader = "") => {
  if (typeof cookieHeader !== "string" || !cookieHeader) return {};
  return cookieHeader.split(";").reduce((acc, part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) return acc;
    try {
      acc[key] = decodeURIComponent(rawVal);
    } catch {
      acc[key] = rawVal;
    }
    return acc;
  }, {});
};

io.use(async (socket, next) => {
  try {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const token = cookies.token;
    if (!token) {
      return next(new Error("Unauthorized: No token"));
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded?.id || !isValidObjectId(decoded.id)) {
      return next(new Error("Unauthorized: Invalid token payload"));
    }

    if (mongoose.connection.readyState !== 1) {
      return next(new Error("Service unavailable: Database disconnected"));
    }

    const user = await User.findById(decoded.id).select("_id role username");
    if (!user) {
      return next(new Error("Unauthorized: User no longer exists"));
    }

    socket.user = {
      id: user._id.toString(),
      role: user.role,
      username: user.username,
    };
    return next();
  } catch {
    return next(new Error("Unauthorized: Invalid token"));
  }
});

io.on("connection", (socket) => {
  if (socket.user?.id) {
    socket.join(socket.user.id);
  }
});

// --------------------- NOTIFICATION ROUTES (AUTH + IDOR-SAFE) ---------------------
app.get("/notifications", verifyToken, async (req, res) => {
  try {
    const filterParam = req.query.filter === "unread" ? "unread" : "all";
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 50);
    const skip = (page - 1) * limit;

    const query = { recipient: req.user.id };
    if (filterParam === "unread") {
      query.isRead = false;
    }

    const [items, total, unreadCount] = await Promise.all([
      Notification.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments(query),
      Notification.countDocuments({ recipient: req.user.id, isRead: false }),
    ]);

    const notifications = items.map((n) => ({
      _id: n._id.toString(),
      campaignId: n.campaign ? n.campaign.toString() : null,
      campaignTitle: n.campaignTitle || "",
      transactionId: n.transaction ? n.transaction.toString() : null,
      backer: n.backer || "",
      amount: n.amount || 0,
      message: n.message || "",
      type: n.type || "info",
      isRead: Boolean(n.isRead),
      createdAt: n.createdAt,
    }));

    res.json({
      notifications,
      unreadCount,
      total,
      page,
      totalPages: Math.max(Math.ceil(total / limit), 1),
    });
  } catch (err) {
    console.error("Error fetching notifications:", err.message);
    res.status(500).json({ message: "Failed to fetch notifications" });
  }
});

app.patch("/notifications/read-all", verifyToken, async (req, res) => {
  try {
    await Notification.updateMany(
      { recipient: req.user.id, isRead: false },
      { $set: { isRead: true } }
    );
    res.json({ message: "All notifications marked as read" });
  } catch (err) {
    console.error("Error marking notifications read:", err.message);
    res.status(500).json({ message: "Failed to update notifications" });
  }
});

app.patch("/notifications/:id/read", verifyToken, async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid notification ID" });
  }

  try {
    const updated = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user.id },
      { $set: { isRead: true } },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ message: "Notification not found" });
    }
    res.json({ message: "Notification marked as read" });
  } catch (err) {
    console.error("Error marking notification read:", err.message);
    res.status(500).json({ message: "Failed to update notification" });
  }
});

app.delete("/notifications", verifyToken, async (req, res) => {
  try {
    await Notification.deleteMany({ recipient: req.user.id });
    res.json({ message: "Notifications cleared" });
  } catch (err) {
    console.error("Error clearing notifications:", err.message);
    res.status(500).json({ message: "Failed to clear notifications" });
  }
});
// ----------------------------------------------------------------------------------

app.get("/invoice/:transactionId", verifyToken, async (req, res) => {
  if (!isValidObjectId(req.params.transactionId)) {
    return res.status(400).json({ message: "Invalid transaction ID" });
  }

  try {
    const transaction = await Transaction.findById(req.params.transactionId)
      .populate("campaign", "title category owner")
      .populate("user", "username email")
      .lean();

    if (!transaction) {
      return res.status(404).json({ message: "Transaction not found" });
    }

    const backerId = transaction.user?._id?.toString() || transaction.user?.toString();
    const campaignOwnerId = transaction.campaign?.owner?.toString() || "";
    const isBacker = backerId && backerId === req.user.id;
    const isCampaignOwner = campaignOwnerId && campaignOwnerId === req.user.id;
    const isAdmin = req.user.role === "admin";

    if (!isBacker && !isCampaignOwner && !isAdmin) {
      return res.status(403).json({ message: "Forbidden" });
    }

    let owner = null;
    if (campaignOwnerId && isValidObjectId(campaignOwnerId)) {
      owner = await User.findById(campaignOwnerId).select("username").lean();
    }

    const receiptNo = buildReceiptNumber(transaction);
    const filename = `fundora-receipt-${receiptNo}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      bufferPages: true,
      info: {
        Title: `Fundora Receipt ${receiptNo}`,
        Author: "Fundora",
        Subject: "Official Contribution Receipt",
      },
    });

    doc.on("error", (streamErr) => {
      console.error("Invoice stream error:", streamErr.message);
      if (!res.headersSent) {
        res.status(500).json({ message: "Error generating invoice" });
      } else {
        res.end();
      }
    });

    // Always pipe BEFORE writing content and ending the document
    doc.pipe(res);
    renderContributionReceiptPDF(doc, {
      transaction,
      campaign: transaction.campaign,
      backer: transaction.user,
      owner,
    });
    doc.end();
  } catch (err) {
    console.error("Invoice error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ message: "Error generating invoice" });
    }
  }
});

const RoleRequest = require("./models/RoleRequest");

app.get("/check-upgrade-request", verifyToken, async (req, res) => {
  try {
    const existing = await RoleRequest.findOne({
      user: req.user.id,
      status: "pending",
    });
    res.json({ requested: Boolean(existing) });
  } catch (err) {
    console.error("Check upgrade request error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

app.post("/request-campaign-owner", verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);

    if (!user || user.role !== "backer") {
      return res
        .status(403)
        .json({ message: "Only backers can request upgrade" });
    }

    const existing = await RoleRequest.findOne({
      user: user._id,
      status: "pending",
    });

    if (existing) {
      return res
        .status(400)
        .json({ message: "You already have a pending request" });
    }

    const request = new RoleRequest({ user: user._id });
    await request.save();

    res.status(200).json({ message: "Request sent to admin" });
  } catch (err) {
    console.error("Request error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// GET all upgrade requests
app.get("/admin/upgrade-requests", verifyToken, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  try {
    const requests = await RoleRequest.find({ status: "pending" }).populate(
      "user",
      "username email role"
    );
    res.json(requests);
  } catch (err) {
    console.error("Fetch requests error:", err.message);
    res.status(500).json({ message: "Failed to fetch requests" });
  }
});

// APPROVE a request
app.post(
  "/admin/upgrade-requests/:id/approve",
  verifyToken,
  verifyAdminStepUp,
  async (req, res) => {
    if (req.user.role !== "admin")
      return res.status(403).json({ message: "Forbidden" });

    if (!isValidObjectId(req.params.id))
      return res.status(400).json({ message: "Invalid request ID" });

    try {
      const request = await RoleRequest.findById(req.params.id);
      if (!request || request.status !== "pending") {
        return res.status(404).json({ message: "Request not found" });
      }

      const user = await User.findById(request.user);
      if (!user) return res.status(404).json({ message: "User not found" });

      user.role = "campaignOwner";
      await user.save();

      request.status = "approved";
      await request.save();

      res.json({ message: "Request approved" });
    } catch (err) {
      console.error("Approval error:", err.message);
      res.status(500).json({ message: "Failed to approve request" });
    }
  }
);

// DELETE (Reject) a request
app.delete("/admin/upgrade-requests/:id", verifyToken, verifyAdminStepUp, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  if (!isValidObjectId(req.params.id))
    return res.status(400).json({ message: "Invalid request ID" });

  try {
    const request = await RoleRequest.findById(req.params.id);
    if (!request) {
      return res.status(404).json({ message: "Request not found" });
    }

    request.status = "rejected";
    await request.save();

    res.json({ message: "Request rejected" });
  } catch (err) {
    console.error("Rejection error:", err.message);
    res.status(500).json({ message: "Failed to reject request" });
  }
});

app.get("/admin/backers", verifyToken, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  try {
    const backers = await User.find({ role: "backer" }).select(
      "username email _id"
    );
    res.json(backers);
  } catch (err) {
    console.error("Fetch backers error:", err.message);
    res.status(500).json({ message: "Failed to fetch backers" });
  }
});

app.patch(
  "/admin/upgrade-to-campaign-owner/:id",
  verifyToken,
  verifyAdminStepUp,
  async (req, res) => {
    if (req.user.role !== "admin")
      return res.status(403).json({ message: "Forbidden" });

    if (!isValidObjectId(req.params.id))
      return res.status(400).json({ message: "Invalid user ID" });

    try {
      const user = await User.findById(req.params.id);
      if (!user || user.role !== "backer") {
        return res.status(400).json({ message: "User is not a backer" });
      }

      user.role = "campaignOwner";
      await user.save();

      res.json({ message: "User upgraded to Campaign Owner successfully" });
    } catch (err) {
      console.error("Upgrade error:", err.message);
      res.status(500).json({ message: "Failed to upgrade user" });
    }
  }
);

app.patch("/admin/users/:id/role", verifyToken, verifyAdminStepUp, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid user ID" });
  }

  const { role } = req.body || {};
  if (!["backer", "campaignOwner", "admin"].includes(role)) {
    return res.status(400).json({ message: "Invalid role specified" });
  }

  if (String(req.params.id) === String(req.user.id)) {
    return res
      .status(400)
      .json({ message: "Cannot change your own administrator role" });
  }

  try {
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (targetUser.role === "admin" && role !== "admin") {
      const adminCount = await User.countDocuments({ role: "admin" });
      if (adminCount <= 1) {
        return res
          .status(409)
          .json({ message: "Cannot demote the last remaining administrator" });
      }
    }

    targetUser.role = role;
    await targetUser.save();

    if (role !== "backer") {
      await RoleRequest.deleteMany({ user: targetUser._id });
    }

    const safeUser = await User.findById(targetUser._id).select("-password");
    return res.json({ message: `Updated role to ${role}`, user: safeUser });
  } catch (err) {
    console.error("Admin role update error:", err.message);
    return res.status(500).json({ message: "Failed to update user role" });
  }
});

app.patch("/admin/campaigns/:id/status", verifyToken, verifyAdminStepUp, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  const { status } = req.body || {};
  if (!["active", "completed", "cancelled"].includes(status)) {
    return res.status(400).json({ message: "Invalid campaign status" });
  }

  try {
    const campaign = await Campaign.findByIdAndUpdate(
      req.params.id,
      { $set: { status } },
      { new: true }
    ).populate("owner", "username");

    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    return res.json({ message: `Campaign marked as ${status}`, campaign });
  } catch (err) {
    console.error("Admin campaign status error:", err.message);
    return res.status(500).json({ message: "Failed to update campaign status" });
  }
});

app.get("/admin/transactions", verifyToken, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }

  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    const transactions = await Transaction.find()
      .populate("campaign", "title category status")
      .populate("user", "username email")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return res.json(transactions);
  } catch (err) {
    console.error("Admin transactions error:", err.message);
    return res.status(500).json({ message: "Failed to fetch transactions" });
  }
});

app.post(
  "/admin/maintenance/expire-campaigns",
  verifyToken,
  verifyAdminStepUp,
  async (req, res) => {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Forbidden" });
    }
    try {
      const modifiedCount = await expireEndedCampaigns();
      return res.json({
        message:
          modifiedCount > 0
            ? `Marked ${modifiedCount} expired campaign(s) as completed`
            : "No expired active campaigns found",
        modifiedCount,
      });
    } catch (err) {
      console.error("Manual expiry error:", err.message);
      return res.status(500).json({ message: "Expiry sweep failed" });
    }
  }
);

// --------------------- AVATAR UPLOAD (ANY AUTH USER, 2 MB MAX) ---------------------
const avatarUpload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPEG, PNG, and WEBP avatars are allowed"));
    }
  },
});

app.post(
  "/upload/avatar",
  verifyToken,
  (req, res, next) => {
    avatarUpload.single("image")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ message: err.message || "Invalid file" });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file)
        return res.status(400).json({ message: "No image provided" });

      const bufferStream = new Readable();
      bufferStream.push(req.file.buffer);
      bufferStream.push(null);

      const cldStream = cloudinary.uploader.upload_stream(
        { folder: "crowdspark_avatars" },
        (error, result) => {
          if (error) {
            console.error("Avatar upload error:", error);
            return res.status(500).json({ message: "Avatar upload failed" });
          }
          return res.status(200).json({ imageUrl: result.secure_url });
        }
      );

      bufferStream.pipe(cldStream);
    } catch (err) {
      console.error("Avatar upload error:", err);
      res.status(500).json({ message: "Error uploading avatar" });
    }
  }
);

// --------------------- PROFILE & PASSWORD SETTINGS ---------------------
app.patch("/me", verifyToken, async (req, res) => {
  const { username, bio, avatar } = req.body || {};

  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    if (username !== undefined) {
      if (!isNonEmptyString(username) || username.trim().length < 2) {
        return res
          .status(400)
          .json({ message: "Username must be at least 2 characters" });
      }
      const trimmed = username.trim();
      if (trimmed !== user.username) {
        const taken = await User.findOne({
          username: trimmed,
          _id: { $ne: user._id },
        });
        if (taken) {
          return res.status(409).json({ message: "Username is already taken" });
        }
        user.username = trimmed;
      }
    }

    if (bio !== undefined) {
      if (typeof bio !== "string" || bio.length > 400) {
        return res
          .status(400)
          .json({ message: "Bio must be 400 characters or fewer" });
      }
      user.bio = bio.trim();
    }

    if (avatar !== undefined) {
      if (avatar === "" || avatar === null) {
        user.avatar = "";
      } else if (isValidHttpUrl(avatar)) {
        user.avatar = avatar.trim();
      } else {
        return res
          .status(400)
          .json({ message: "Avatar must be a valid HTTP(S) URL" });
      }
    }

    await user.save();
    const safeUser = await User.findById(user._id).select("-password");
    res.json({ message: "Profile updated successfully", user: safeUser });
  } catch (err) {
    console.error("Profile update error:", err.message);
    res.status(500).json({ message: "Failed to update profile" });
  }
});

app.patch("/me/password", verifyToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  if (
    typeof currentPassword !== "string" ||
    !currentPassword ||
    typeof newPassword !== "string" ||
    newPassword.length < 6
  ) {
    return res.status(400).json({
      message: "Current password and new password (min 6 chars) are required",
    });
  }

  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    res.json({ message: "Password updated successfully" });
  } catch (err) {
    console.error("Password change error:", err.message);
    res.status(500).json({ message: "Failed to update password" });
  }
});

// --------------------- SELF-SERVICE DATA EXPORT & ACCOUNT DELETION ---------------------
app.get("/me/export", verifyToken, async (req, res) => {
  const format = req.query.format === "csv" ? "csv" : "json";

  try {
    const user = await User.findById(req.user.id)
      .select("-password")
      .populate("savedCampaigns", "title category status goalAmount raisedAmount deadline")
      .lean();
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const [ownedCampaigns, contributions, notifications] = await Promise.all([
      Campaign.find({ owner: req.user.id })
        .select(
          "title description category status goalAmount raisedAmount deadline rewardTiers milestones createdAt updatedAt"
        )
        .lean(),
      Transaction.find({ user: req.user.id })
        .populate("campaign", "title category")
        .sort({ createdAt: -1 })
        .lean(),
      Notification.find({ recipient: req.user.id })
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    if (format === "csv") {
      const headers = [
        "Receipt No",
        "Transaction ID",
        "Payment ID",
        "Campaign",
        "Category",
        "Tier",
        "Amount (INR)",
        "Status",
        "Message",
        "Date (ISO)",
      ];

      const rows = contributions.map((tx) => [
        buildReceiptNumber(tx),
        tx._id,
        tx.paymentId,
        tx.campaign?.title || "Unavailable Campaign",
        tx.campaign?.category || "",
        tx.tierTitle || "",
        Number(tx.amount || 0).toFixed(2),
        tx.status,
        tx.message || "",
        tx.createdAt ? new Date(tx.createdAt).toISOString() : "",
      ]);

      const csvBuffer = buildCsvBuffer(headers, rows);
      const filename = `fundora-my-contributions-${dateStamp()}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(csvBuffer);
    }

    const payload = {
      exportedAt: new Date().toISOString(),
      account: {
        _id: user._id,
        username: user.username,
        email: user.email,
        role: user.role,
        bio: user.bio || "",
        avatar: user.avatar || "",
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      ownedCampaigns,
      contributions: contributions.map((tx) => ({
        _id: tx._id,
        paymentId: tx.paymentId,
        campaignTitle: tx.campaign?.title || "Unavailable Campaign",
        campaignCategory: tx.campaign?.category || "",
        tierTitle: tx.tierTitle || "",
        amount: tx.amount,
        status: tx.status,
        message: tx.message || "",
        createdAt: tx.createdAt,
      })),
      savedCampaigns: user.savedCampaigns || [],
      notifications: notifications.map((n) => ({
        _id: n._id,
        campaignTitle: n.campaignTitle || "",
        amount: n.amount || 0,
        message: n.message || "",
        type: n.type || "info",
        isRead: Boolean(n.isRead),
        createdAt: n.createdAt,
      })),
    };

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="fundora-my-data.json"'
    );
    return res.send(JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error("Account export error:", err.message);
    return res.status(500).json({ message: "Failed to export account data" });
  }
});

app.delete("/me", verifyToken, authLimiter, async (req, res) => {
  const { currentPassword, confirmText } = req.body || {};

  if (confirmText !== "DELETE") {
    return res
      .status(400)
      .json({ message: 'Please type "DELETE" to confirm account deletion' });
  }
  if (typeof currentPassword !== "string" || !currentPassword) {
    return res
      .status(400)
      .json({ message: "Current password is required to delete your account" });
  }

  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    if (user.role === "admin") {
      const adminCount = await User.countDocuments({ role: "admin" });
      if (adminCount <= 1) {
        return res.status(409).json({
          message:
            "Cannot delete the last remaining administrator account. Promote another admin first.",
        });
      }
    }

    const userId = user._id;
    const ownedCampaigns = await Campaign.find({ owner: userId })
      .select("_id")
      .lean();
    const ownedIds = ownedCampaigns.map((c) => c._id);

    const campaignsWithTx =
      ownedIds.length > 0
        ? await Transaction.distinct("campaign", {
            campaign: { $in: ownedIds },
            status: "completed",
          })
        : [];
    const protectedSet = new Set(campaignsWithTx.map((cid) => String(cid)));
    const deletableIds = ownedIds.filter(
      (cid) => !protectedSet.has(String(cid))
    );
    const cancellableIds = ownedIds.filter((cid) =>
      protectedSet.has(String(cid))
    );

    await Promise.all([
      User.findByIdAndDelete(userId),
      RoleRequest.deleteMany({ user: userId }),
      Notification.deleteMany({ recipient: userId }),
      Message.deleteMany({ sender: userId }),
      Campaign.updateMany(
        { supporters: userId },
        { $pull: { supporters: userId } }
      ),
      ...(deletableIds.length > 0
        ? [
            Campaign.deleteMany({ _id: { $in: deletableIds } }),
            CampaignUpdate.deleteMany({ campaign: { $in: deletableIds } }),
            Message.deleteMany({ campaign: { $in: deletableIds } }),
            Notification.deleteMany({ campaign: { $in: deletableIds } }),
            User.updateMany(
              {
                $or: [
                  { backedCampaigns: { $in: deletableIds } },
                  { savedCampaigns: { $in: deletableIds } },
                ],
              },
              {
                $pull: {
                  backedCampaigns: { $in: deletableIds },
                  savedCampaigns: { $in: deletableIds },
                },
              }
            ),
          ]
        : []),
      ...(cancellableIds.length > 0
        ? [
            Campaign.updateMany(
              { _id: { $in: cancellableIds } },
              { $set: { status: "cancelled" } }
            ),
          ]
        : []),
    ]);

    res.clearCookie("token", getCookieOptions(0));
    return res.json({ message: "Your account has been permanently deleted." });
  } catch (err) {
    console.error("Account deletion error:", err.message);
    return res.status(500).json({ message: "Failed to delete account" });
  }
});

// --------------------- EDIT / DELETE OWN CAMPAIGN ---------------------
app.patch("/campaigns/:id", verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  try {
    const campaign = await Campaign.findById(id);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }

    if (
      campaign.owner.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const {
      title,
      description,
      goalAmount,
      deadline,
      category,
      image,
      status,
      rewardTiers,
      milestones,
    } = req.body || {};

    if (title !== undefined) {
      if (!isNonEmptyString(title)) {
        return res.status(400).json({ message: "Title cannot be empty" });
      }
      campaign.title = title.trim();
    }

    if (description !== undefined) {
      if (!isNonEmptyString(description)) {
        return res.status(400).json({ message: "Description cannot be empty" });
      }
      campaign.description = description.trim();
    }

    if (category !== undefined) {
      if (!isNonEmptyString(category)) {
        return res.status(400).json({ message: "Category cannot be empty" });
      }
      campaign.category = category.trim();
    }

    if (goalAmount !== undefined) {
      const parsedGoal = Number(goalAmount);
      if (!Number.isFinite(parsedGoal) || parsedGoal <= 0) {
        return res
          .status(400)
          .json({ message: "Goal amount must be a positive number" });
      }
      campaign.goalAmount = parsedGoal;
    }

    if (deadline !== undefined) {
      const deadlineDate = new Date(deadline);
      if (isNaN(deadlineDate.getTime())) {
        return res.status(400).json({ message: "Invalid deadline date" });
      }
      campaign.deadline = deadlineDate;
    }

    if (image !== undefined) {
      if (!isValidHttpUrl(image)) {
        return res.status(400).json({ message: "Invalid image URL" });
      }
      campaign.image = image.trim();
    }

    if (status !== undefined) {
      if (!["active", "completed", "cancelled"].includes(status)) {
        return res.status(400).json({ message: "Invalid campaign status" });
      }
      campaign.status = status;
    }

    if (rewardTiers !== undefined) {
      const tiersResult = normalizeRewardTiers(
        rewardTiers,
        campaign.rewardTiers || []
      );
      if (tiersResult.error) {
        return res.status(400).json({ message: tiersResult.error });
      }
      campaign.rewardTiers = tiersResult.value;
    }

    if (milestones !== undefined) {
      const milestonesResult = normalizeMilestones(
        milestones,
        campaign.milestones || []
      );
      if (milestonesResult.error) {
        return res.status(400).json({ message: milestonesResult.error });
      }
      campaign.milestones = milestonesResult.value;
    }

    await campaign.save();
    res.json({ message: "Campaign updated successfully", campaign });
  } catch (err) {
    console.error("Error updating campaign:", err.message);
    res.status(500).json({ message: "Failed to update campaign" });
  }
});

app.delete("/campaigns/:id", verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  try {
    const campaign = await Campaign.findById(id);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }

    if (
      campaign.owner.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({ message: "Forbidden" });
    }

    await Campaign.findByIdAndDelete(id);
    await Promise.all([
      User.updateMany(
        { $or: [{ backedCampaigns: id }, { savedCampaigns: id }] },
        { $pull: { backedCampaigns: id, savedCampaigns: id } }
      ),
      Notification.deleteMany({ campaign: id }),
      CampaignUpdate.deleteMany({ campaign: id }),
      Message.deleteMany({ campaign: id }),
    ]);

    res.json({ message: "Campaign deleted successfully" });
  } catch (err) {
    console.error("Error deleting campaign:", err.message);
    res.status(500).json({ message: "Failed to delete campaign" });
  }
});

// --------------------- CAMPAIGN MILESTONE UPDATES ---------------------
app.get("/campaigns/:id/updates", async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }
  try {
    const updates = await CampaignUpdate.find({ campaign: req.params.id })
      .sort({ createdAt: -1 })
      .populate("author", "username avatar role");
    res.json(updates);
  } catch (err) {
    console.error("Fetch updates error:", err.message);
    res.status(500).json({ message: "Failed to load updates" });
  }
});

app.post("/campaigns/:id/updates", verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  const { title, body } = req.body || {};
  if (
    !isNonEmptyString(title) ||
    title.trim().length > 140 ||
    !isNonEmptyString(body) ||
    body.trim().length > 2500
  ) {
    return res.status(400).json({
      message: "Valid title (max 140 chars) and body (max 2500 chars) required",
    });
  }

  try {
    const campaign = await Campaign.findById(id);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    if (
      campaign.owner.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({
        message: "Only the campaign owner or admin can post updates",
      });
    }

    const update = await CampaignUpdate.create({
      campaign: campaign._id,
      author: req.user.id,
      title: title.trim(),
      body: body.trim(),
    });

    await update.populate("author", "username avatar role");

    // Notify unique campaign supporters
    try {
      const supporterIds = Array.from(
        new Set((campaign.supporters || []).map((s) => s.toString()))
      ).filter((sid) => sid !== req.user.id);

      if (supporterIds.length > 0) {
        const docs = supporterIds.map((recipientId) => ({
          recipient: recipientId,
          campaign: campaign._id,
          campaignTitle: campaign.title,
          backer: req.user.username,
          amount: 0,
          message: `Update posted: ${update.title}`,
          type: "info",
          isRead: false,
        }));
        const created = await Notification.insertMany(docs);
        const io = req.app.get("io");
        if (io) {
          created.forEach((n) => {
            io.to(n.recipient.toString()).emit("new_backing", {
              _id: n._id.toString(),
              campaignId: campaign._id.toString(),
              campaignTitle: n.campaignTitle,
              backer: n.backer,
              amount: 0,
              message: n.message,
              type: "info",
              isRead: false,
              createdAt: n.createdAt,
            });
          });
        }
      }
    } catch (notifErr) {
      console.error("Update notification error:", notifErr.message);
    }

    res.status(201).json({ message: "Update posted", update });
  } catch (err) {
    console.error("Post update error:", err.message);
    res.status(500).json({ message: "Failed to post update" });
  }
});

app.delete("/campaigns/:id/updates/:updateId", verifyToken, async (req, res) => {
  const { id, updateId } = req.params;
  if (!isValidObjectId(id) || !isValidObjectId(updateId)) {
    return res.status(400).json({ message: "Invalid ID format" });
  }
  try {
    const campaign = await Campaign.findById(id);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    if (
      campaign.owner.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({ message: "Forbidden" });
    }

    await CampaignUpdate.findOneAndDelete({ _id: updateId, campaign: id });
    res.json({ message: "Update deleted" });
  } catch (err) {
    console.error("Delete update error:", err.message);
    res.status(500).json({ message: "Failed to delete update" });
  }
});

// --------------------- CAMPAIGN DISCUSSION / Q&A (USES Message MODEL) ---------------------
app.get("/campaigns/:id/messages", async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }
  try {
    const messages = await Message.find({ campaign: req.params.id })
      .sort({ createdAt: -1 })
      .limit(100)
      .populate("sender", "username avatar role");
    res.json(messages);
  } catch (err) {
    console.error("Fetch messages error:", err.message);
    res.status(500).json({ message: "Failed to load discussion" });
  }
});

app.post("/campaigns/:id/messages", verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  const { content } = req.body || {};
  if (!isNonEmptyString(content) || content.trim().length > 1000) {
    return res
      .status(400)
      .json({ message: "Message must be between 1 and 1000 characters" });
  }

  try {
    const campaign = await Campaign.findById(id);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }

    const msg = await Message.create({
      sender: req.user.id,
      recipient: campaign.owner,
      campaign: campaign._id,
      content: content.trim(),
    });
    await msg.populate("sender", "username avatar role");

    res.status(201).json({ message: "Comment posted", comment: msg });
  } catch (err) {
    console.error("Post message error:", err.message);
    res.status(500).json({ message: "Failed to post comment" });
  }
});

app.delete(
  "/campaigns/:id/messages/:messageId",
  verifyToken,
  async (req, res) => {
    const { id, messageId } = req.params;
    if (!isValidObjectId(id) || !isValidObjectId(messageId)) {
      return res.status(400).json({ message: "Invalid ID format" });
    }
    try {
      const [campaign, msg] = await Promise.all([
        Campaign.findById(id),
        Message.findOne({ _id: messageId, campaign: id }),
      ]);
      if (!campaign || !msg) {
        return res.status(404).json({ message: "Message not found" });
      }

      const isAllowed =
        msg.sender.toString() === req.user.id ||
        campaign.owner.toString() === req.user.id ||
        req.user.role === "admin";
      if (!isAllowed) {
        return res.status(403).json({ message: "Forbidden" });
      }

      await Message.findByIdAndDelete(messageId);
      res.json({ message: "Comment deleted" });
    } catch (err) {
      console.error("Delete message error:", err.message);
      res.status(500).json({ message: "Failed to delete comment" });
    }
  }
);

// --------------------- PUBLIC CREATORS DIRECTORY & PROFILE ---------------------
app.get("/creators", async (req, res) => {
  try {
    const campaigns = await Campaign.find()
      .select("owner raisedAmount status deadline supporters category")
      .lean();

    const ownerIdSet = new Set();
    const statsByOwner = {};
    const now = Date.now();

    campaigns.forEach((c) => {
      if (!c.owner) return;
      const oid = c.owner.toString();
      ownerIdSet.add(oid);
      if (!statsByOwner[oid]) {
        statsByOwner[oid] = {
          totalCampaigns: 0,
          activeCampaigns: 0,
          totalRaised: 0,
          supporters: new Set(),
        };
      }
      statsByOwner[oid].totalCampaigns += 1;
      statsByOwner[oid].totalRaised += Number(c.raisedAmount) || 0;
      if (
        c.status === "active" &&
        (!c.deadline || new Date(c.deadline).getTime() > now)
      ) {
        statsByOwner[oid].activeCampaigns += 1;
      }
      (c.supporters || []).forEach((s) =>
        statsByOwner[oid].supporters.add(String(s))
      );
    });

    const users = await User.find({
      $or: [
        { role: { $in: ["campaignOwner", "admin"] } },
        { _id: { $in: Array.from(ownerIdSet) } },
      ],
    })
      .select("username role bio avatar createdAt")
      .lean();

    const creators = users
      .map((u) => {
        const st = statsByOwner[u._id.toString()] || {
          totalCampaigns: 0,
          activeCampaigns: 0,
          totalRaised: 0,
          supporters: new Set(),
        };
        return {
          _id: u._id.toString(),
          username: u.username,
          role: u.role,
          bio: u.bio || "",
          avatar: u.avatar || "",
          createdAt: u.createdAt,
          stats: {
            totalCampaigns: st.totalCampaigns,
            activeCampaigns: st.activeCampaigns,
            totalRaised: st.totalRaised,
            uniqueSupporters: st.supporters.size,
          },
        };
      })
      .sort(
        (a, b) =>
          b.stats.totalRaised - a.stats.totalRaised ||
          b.stats.totalCampaigns - a.stats.totalCampaigns
      );

    res.json(creators);
  } catch (err) {
    console.error("Creators directory error:", err.message);
    res.status(500).json({ message: "Failed to load creators" });
  }
});

app.get("/creators/:id", async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid creator ID" });
  }

  try {
    const creator = await User.findById(req.params.id).select(
      "username role bio avatar createdAt"
    );
    if (!creator) {
      return res.status(404).json({ message: "Creator not found" });
    }

    const campaigns = await Campaign.find({ owner: creator._id })
      .populate("owner", "username")
      .sort({ createdAt: -1 });

    const totalRaised = campaigns.reduce(
      (sum, c) => sum + (Number(c.raisedAmount) || 0),
      0
    );
    const activeCampaigns = campaigns.filter(
      (c) =>
        c.status === "active" &&
        (!c.deadline || new Date(c.deadline).getTime() > Date.now())
    ).length;
    const supporterIds = new Set();
    campaigns.forEach((c) => {
      (c.supporters || []).forEach((s) => supporterIds.add(String(s)));
    });

    res.json({
      creator,
      stats: {
        totalCampaigns: campaigns.length,
        activeCampaigns,
        totalRaised,
        uniqueSupporters: supporterIds.size,
      },
      campaigns,
    });
  } catch (err) {
    console.error("Creator profile error:", err.message);
    res.status(500).json({ message: "Failed to load creator profile" });
  }
});

// --------------------- SAVED / BOOKMARKED CAMPAIGNS ---------------------
app.get("/saved-campaigns", verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate({
      path: "savedCampaigns",
      populate: { path: "owner", select: "username" },
    });
    if (!user) return res.status(404).json({ message: "User not found" });

    res.json((user.savedCampaigns || []).filter(Boolean));
  } catch (err) {
    console.error("Saved campaigns error:", err.message);
    res.status(500).json({ message: "Failed to load saved campaigns" });
  }
});

app.post("/campaigns/:id/save", verifyToken, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: "Invalid campaign ID" });
  }

  try {
    const [campaign, user] = await Promise.all([
      Campaign.findById(id).select("_id"),
      User.findById(req.user.id).select("savedCampaigns"),
    ]);
    if (!campaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    if (!user) return res.status(404).json({ message: "User not found" });

    const alreadySaved = (user.savedCampaigns || []).some(
      (cid) => cid.toString() === id
    );

    const updated = await User.findByIdAndUpdate(
      req.user.id,
      alreadySaved
        ? { $pull: { savedCampaigns: id } }
        : { $addToSet: { savedCampaigns: id } },
      { new: true }
    ).select("savedCampaigns");

    res.json({
      saved: !alreadySaved,
      savedCampaigns: (updated.savedCampaigns || []).map((cid) => cid.toString()),
    });
  } catch (err) {
    console.error("Toggle save error:", err.message);
    res.status(500).json({ message: "Failed to update saved campaigns" });
  }
});

// --------------------- CREATOR & ADMIN ANALYTICS + PDF/CSV EXPORTS ---------------------
const CANONICAL_CATEGORY_MAP = new Map([
  ["health", "Health"],
  ["education", "Education"],
  ["environment", "Environment"],
  ["technology", "Technology"],
  ["community", "Community"],
  ["arts", "Arts"],
  ["other", "Other"],
]);

const normalizeAnalyticsCategory = (raw) =>
  CANONICAL_CATEGORY_MAP.get(String(raw || "").trim().toLowerCase()) || "Other";

async function computeAnalyticsPayload(user) {
  const campaignFilter = user.role === "admin" ? {} : { owner: user.id };
  const campaigns = await Campaign.find(campaignFilter).lean();
  const campaignIds = campaigns.map((c) => c._id);

  const transactions =
    campaignIds.length > 0
      ? await Transaction.find({
          campaign: { $in: campaignIds },
          status: "completed",
        })
          .sort({ createdAt: -1 })
          .lean()
      : [];

  const totalRaised = campaigns.reduce(
    (sum, c) => sum + (Number(c.raisedAmount) || 0),
    0
  );
  const totalGoal = campaigns.reduce(
    (sum, c) => sum + (Number(c.goalAmount) || 0),
    0
  );
  const totalTxAmount = transactions.reduce(
    (sum, t) => sum + (Number(t.amount) || 0),
    0
  );
  const avgPledge =
    transactions.length > 0 ? Math.round(totalTxAmount / transactions.length) : 0;

  const supporterIds = new Set();
  campaigns.forEach((c) =>
    (c.supporters || []).forEach((sid) => supporterIds.add(String(sid)))
  );

  const now = Date.now();
  const activeCampaigns = campaigns.filter(
    (c) =>
      c.status === "active" &&
      (!c.deadline || new Date(c.deadline).getTime() > now)
  ).length;
  const completedCampaigns = campaigns.filter(
    (c) => c.status === "completed"
  ).length;
  const cancelledCampaigns = campaigns.filter(
    (c) => c.status === "cancelled"
  ).length;

  // Goal attainment health buckets
  let fullyFundedCount = 0;
  let halfwayCount = 0;
  let earlyCount = 0;
  campaigns.forEach((c) => {
    const goal = Number(c.goalAmount) || 0;
    const ratio = goal > 0 ? (Number(c.raisedAmount) || 0) / goal : 0;
    if (ratio >= 1) fullyFundedCount += 1;
    else if (ratio >= 0.5) halfwayCount += 1;
    else earlyCount += 1;
  });

  // Median pledge calculation
  const sortedAmounts = transactions
    .map((t) => Number(t.amount) || 0)
    .sort((a, b) => a - b);
  const medianPledge =
    sortedAmounts.length === 0
      ? 0
      : sortedAmounts.length % 2 === 1
      ? Math.round(sortedAmounts[Math.floor(sortedAmounts.length / 2)])
      : Math.round(
          (sortedAmounts[sortedAmounts.length / 2 - 1] +
            sortedAmounts[sortedAmounts.length / 2]) /
            2
        );

  const goalAttainmentPct =
    totalGoal > 0 ? Math.min(Math.round((totalRaised / totalGoal) * 100), 100) : 0;

  // Contribution size brackets
  const pledgeBuckets = [
    { label: "Under ₹1,000", count: 0, amount: 0 },
    { label: "₹1,000–₹4,999", count: 0, amount: 0 },
    { label: "₹5,000–₹14,999", count: 0, amount: 0 },
    { label: "₹15,000+", count: 0, amount: 0 },
  ];
  transactions.forEach((tx) => {
    const amt = Number(tx.amount) || 0;
    const idx = amt < 1000 ? 0 : amt < 5000 ? 1 : amt < 15000 ? 2 : 3;
    pledgeBuckets[idx].count += 1;
    pledgeBuckets[idx].amount += amt;
  });

  // Category breakdown (strictly folds unknown/custom categories into "Other")
  const catMap = {};
  const titleById = {};
  campaigns.forEach((c) => {
    titleById[c._id.toString()] = c.title || "Campaign";
    const cat = normalizeAnalyticsCategory(c.category);
    if (!catMap[cat]) catMap[cat] = { category: cat, raised: 0, count: 0 };
    catMap[cat].raised += Number(c.raisedAmount) || 0;
    catMap[cat].count += 1;
  });
  const categoryBreakdown = Object.values(catMap).sort((a, b) => {
    if (a.category === "Other" && b.category !== "Other") return 1;
    if (b.category === "Other" && a.category !== "Other") return -1;
    return b.raised - a.raised;
  });

  // Last 6 months funding series
  const monthBuckets = [];
  const monthLookup = {};
  const refDate = new Date();
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(refDate.getFullYear(), refDate.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const label = d.toLocaleDateString("en-IN", {
      month: "short",
      year: "2-digit",
    });
    const entry = { key, month: label, amount: 0, count: 0 };
    monthBuckets.push(entry);
    monthLookup[key] = entry;
  }

  transactions.forEach((tx) => {
    if (!tx.createdAt) return;
    const d = new Date(tx.createdAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    if (monthLookup[key]) {
      monthLookup[key].amount += Number(tx.amount) || 0;
      monthLookup[key].count += 1;
    }
  });

  const topCampaigns = [...campaigns]
    .sort((a, b) => (Number(b.raisedAmount) || 0) - (Number(a.raisedAmount) || 0))
    .slice(0, 6)
    .map((c) => ({
      _id: c._id.toString(),
      title: c.title,
      category: normalizeAnalyticsCategory(c.category),
      raisedAmount: Number(c.raisedAmount) || 0,
      goalAmount: Number(c.goalAmount) || 0,
      supportersCount: Array.isArray(c.supporters) ? c.supporters.length : 0,
      status: c.status,
    }));

  const recentTransactions = transactions.slice(0, 8).map((tx) => ({
    _id: tx._id.toString(),
    campaignId: tx.campaign ? tx.campaign.toString() : "",
    campaignTitle: titleById[tx.campaign?.toString()] || "Unavailable Campaign",
    backer: tx.provider || "Supporter",
    tierTitle: tx.tierTitle || "",
    amount: Number(tx.amount) || 0,
    createdAt: tx.createdAt || null,
  }));

  return {
    scope: user.role === "admin" ? "platform" : "owner",
    summary: {
      totalRaised,
      totalGoal,
      goalAttainmentPct,
      avgPledge,
      medianPledge,
      totalTransactions: transactions.length,
      uniqueSupporters: supporterIds.size,
      totalCampaigns: campaigns.length,
      activeCampaigns,
      completedCampaigns,
      cancelledCampaigns,
      fullyFundedCount,
    },
    goalBuckets: {
      fullyFunded: fullyFundedCount,
      halfway: halfwayCount,
      early: earlyCount,
    },
    pledgeBuckets,
    categoryBreakdown,
    monthlySeries: monthBuckets.map(({ month, amount, count }) => ({
      month,
      amount,
      count,
    })),
    topCampaigns,
    recentTransactions,
  };
}

app.get("/analytics", verifyToken, async (req, res) => {
  if (!["campaignOwner", "admin"].includes(req.user.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  try {
    const payload = await computeAnalyticsPayload(req.user);
    res.json(payload);
  } catch (err) {
    console.error("Analytics error:", err.message);
    res.status(500).json({ message: "Failed to load analytics" });
  }
});

app.get("/analytics/report-pdf", verifyToken, async (req, res) => {
  if (!["campaignOwner", "admin"].includes(req.user.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  try {
    const payload = await computeAnalyticsPayload(req.user);
    const filename =
      payload.scope === "platform"
        ? `fundora-platform-report-${dateStamp()}.pdf`
        : `fundora-creator-report-${dateStamp()}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      bufferPages: true,
      info: {
        Title: "Fundora Performance Report",
        Author: "Fundora",
        Subject: "Funding Analytics Summary",
      },
    });

    doc.on("error", (streamErr) => {
      console.error("Analytics PDF error:", streamErr.message);
      if (!res.headersSent) {
        res.status(500).json({ message: "Failed to generate PDF report" });
      } else {
        res.end();
      }
    });

    doc.pipe(res);
    renderAnalyticsReportPDF(doc, { ...payload, user: req.user });
    doc.end();
  } catch (err) {
    console.error("Analytics PDF route error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ message: "Failed to generate PDF report" });
    }
  }
});

app.get("/analytics/export", verifyToken, async (req, res) => {
  if (!["campaignOwner", "admin"].includes(req.user.role)) {
    return res.status(403).json({ message: "Forbidden" });
  }

  try {
    const campaignFilter =
      req.user.role === "admin" ? {} : { owner: req.user.id };

    if (req.query.campaignId && isValidObjectId(req.query.campaignId)) {
      campaignFilter._id = req.query.campaignId;
    }

    const campaigns = await Campaign.find(campaignFilter)
      .select("_id title category")
      .lean();
    const campaignIds = campaigns.map((c) => c._id);
    const metaMap = {};
    campaigns.forEach((c) => {
      metaMap[c._id.toString()] = {
        title: c.title,
        category: normalizeAnalyticsCategory(c.category),
      };
    });

    const txFilter = {
      campaign: { $in: campaignIds },
    };

    const allowedStatuses = ["completed", "pending", "failed"];
    if (req.query.status && allowedStatuses.includes(req.query.status)) {
      txFilter.status = req.query.status;
    } else {
      txFilter.status = "completed";
    }

    if (req.query.from || req.query.to) {
      txFilter.createdAt = {};
      if (req.query.from) {
        const fromDate = new Date(req.query.from);
        if (!Number.isNaN(fromDate.getTime())) txFilter.createdAt.$gte = fromDate;
      }
      if (req.query.to) {
        const toDate = new Date(req.query.to);
        if (!Number.isNaN(toDate.getTime())) txFilter.createdAt.$lte = toDate;
      }
      if (Object.keys(txFilter.createdAt).length === 0) {
        delete txFilter.createdAt;
      }
    }

    const transactions =
      campaignIds.length > 0
        ? await Transaction.find(txFilter).sort({ createdAt: -1 }).lean()
        : [];

    const headers = [
      "Receipt No",
      "Transaction ID",
      "Payment ID",
      "Campaign",
      "Category",
      "Backer",
      "Tier",
      "Amount (INR)",
      "Status",
      "Message",
      "Date (ISO)",
    ];

    const rows = transactions.map((t) => {
      const meta = metaMap[t.campaign?.toString()] || { title: "", category: "" };
      return [
        buildReceiptNumber(t),
        t._id,
        t.paymentId || "",
        meta.title,
        meta.category,
        t.provider || "",
        t.tierTitle || "",
        Number(t.amount || 0).toFixed(2),
        t.status || "completed",
        t.message || "",
        t.createdAt ? new Date(t.createdAt).toISOString() : "",
      ];
    });

    const csvBuffer = buildCsvBuffer(headers, rows);
    const prefix =
      req.user.role === "admin"
        ? "fundora-platform-contributions"
        : "fundora-contributions";
    const filename = `${prefix}-${dateStamp()}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(csvBuffer);
  } catch (err) {
    console.error("CSV export error:", err.message);
    res.status(500).json({ message: "Failed to export CSV" });
  }
});

app.get("/api/ping", (req, res) => {
  res.send("pong");
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`🚀 Server running with Socket.IO on http://localhost:${PORT}`);
});

const shutdown = (signal) => {
  if (expiryInterval) {
    clearInterval(expiryInterval);
    expiryInterval = null;
  }
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    mongoose.connection.close(false).finally(() => process.exit(0));
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));





