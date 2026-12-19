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
const PDFDocument = require("pdfkit");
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

const uri = process.env.MONGO_URI.trim().replace(/^["']|["']$/g, "");
const connectWithRetry = () => {
  mongoose
    .connect(uri, { serverSelectionTimeoutMS: 5000 })
    .then(() => console.log("MongoDB connected successfully"))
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

  res.status(200).json({ message: "Logged out successfully" });
});

// All Campaigns
app.post("/campaigns", verifyToken, async (req, res) => {
  const { title, description, goalAmount, deadline, category, image } =
    req.body;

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
    });

    const io = req.app.get("io");
    io.emit("new_campaign", {
      title: campaign.title,
      owner: req.user.username,
      category: campaign.category,
      goalAmount: campaign.goalAmount,
    });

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

  const options = {
    amount: Math.round(parsedAmount * 100), // Razorpay accepts amount in paisa
    currency: "INR",
    receipt: `receipt_order_${Date.now()}`,
    payment_capture: 1,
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
  const { campaignId, amount, message, paymentId, orderId, signature } =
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

    const campaign = await Campaign.findOneAndUpdate(
      {
        _id: campaignId,
        status: "active",
        deadline: { $gt: new Date() },
      },
      {
        $inc: { raisedAmount: parsedAmount },
        $addToSet: { supporters: req.user.id },
      },
      { new: true }
    );
    if (!campaign) {
      return res
        .status(404)
        .json({ message: "Campaign not found, inactive, or past deadline" });
    }

    const transaction = await Transaction.create({
      user: req.user.id,
      campaign: campaignId,
      amount: parsedAmount,
      provider: req.user.username,
      status: "completed",
      message: typeof message === "string" ? message.trim() : "",
      paymentId,
    });

    await User.findByIdAndUpdate(req.user.id, {
      $addToSet: { backedCampaigns: campaignId },
    });

    const io = req.app.get("io");
    const room = campaign.owner.toString();

    io.to(room).emit("new_backing", {
      campaignId,
      backer: req.user.username,
      amount: parsedAmount,
      message: transaction.message,
    });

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
    const campaigns = await Campaign.find({ owner: req.user.id }).select(
      "title image goalAmount raisedAmount"
    );

    const safeCampaigns = campaigns.map((c) => ({
      _id: c._id,
      title: c.title || "Untitled Campaign",
      image: c.image || "https://via.placeholder.com/400x200?text=No+Image",
      goalAmount: c.goalAmount ?? 0,
      raisedAmount: c.raisedAmount ?? 0,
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

// Delete user
app.delete("/admin/users/:id", verifyToken, async (req, res) => {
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
app.delete("/admin/campaigns/:id", verifyToken, async (req, res) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ message: "Forbidden" });

  if (!isValidObjectId(req.params.id))
    return res.status(400).json({ message: "Invalid campaign ID" });

  try {
    const deletedCampaign = await Campaign.findByIdAndDelete(req.params.id);
    if (!deletedCampaign) {
      return res.status(404).json({ message: "Campaign not found" });
    }
    await User.updateMany(
      { backedCampaigns: req.params.id },
      { $pull: { backedCampaigns: req.params.id } }
    );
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
});
// -----------------------------------------------------------------------------------

app.set("io", io);

const parseCookies = (cookieHeader = "") => {
  return cookieHeader.split(";").reduce((acc, part) => {
    const [key, ...rest] = part.trim().split("=");
    if (key) acc[key] = decodeURIComponent(rest.join("="));
    return acc;
  }, {});
};

io.use((socket, next) => {
  const cookies = parseCookies(socket.handshake.headers.cookie);
  const token = cookies.token;
  if (!token) {
    return next(new Error("Unauthorized: No token"));
  }
  try {
    socket.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    next(new Error("Unauthorized: Invalid token"));
  }
});

io.on("connection", (socket) => {
  if (socket.user?.id) {
    socket.join(socket.user.id);
  }
});

app.get("/invoice/:transactionId", verifyToken, async (req, res) => {
  if (!isValidObjectId(req.params.transactionId)) {
    return res.status(400).json({ message: "Invalid transaction ID" });
  }

  try {
    const transaction = await Transaction.findById(
      req.params.transactionId
    ).populate("campaign", "title");

    if (!transaction)
      return res.status(404).json({ message: "Transaction not found" });

    if (
      transaction.user.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const doc = new PDFDocument();
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=invoice-${transaction._id}.pdf`
    );

    doc.fontSize(20).text("CrowdSpark - Donation Invoice", { align: "center" });
    doc.moveDown();
    doc.fontSize(12).text(`Transaction ID: ${transaction._id}`);
    doc.text(`Date: ${new Date(transaction.createdAt).toLocaleString()}`);
    doc.text(`Backer: ${transaction.provider}`);
    doc.text(
      `Campaign: ${transaction.campaign?.title || "Campaign Unavailable"}`
    );
    doc.text(`Amount: ₹${transaction.amount}`);
    doc.text(`Message: ${transaction.message || "-"}`);
    doc
      .moveDown()
      .text("Thank you for supporting this cause!", { align: "center" });

    doc.end();
    doc.pipe(res);
  } catch (err) {
    console.error("Invoice error:", err);
    res.status(500).json({ message: "Error generating invoice" });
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
app.delete("/admin/upgrade-requests/:id", verifyToken, async (req, res) => {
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

app.get("/api/ping", (req, res) => {
  res.send("pong");
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`🚀 Server running with Socket.IO on http://localhost:${PORT}`);
});





