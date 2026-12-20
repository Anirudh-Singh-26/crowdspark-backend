const mongoose = require("mongoose");

const rewardTierSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 80,
  },
  amount: {
    type: Number,
    required: true,
    min: 1,
  },
  description: {
    type: String,
    default: "",
    trim: true,
    maxlength: 300,
  },
  perks: [
    {
      type: String,
      trim: true,
      maxlength: 100,
    },
  ],
  maxBackers: {
    type: Number,
    default: null,
    min: 1,
  },
  claimedCount: {
    type: Number,
    default: 0,
    min: 0,
  },
});

const milestoneSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100,
  },
  targetAmount: {
    type: Number,
    required: true,
    min: 1,
  },
  description: {
    type: String,
    default: "",
    trim: true,
    maxlength: 300,
  },
  completed: {
    type: Boolean,
    default: false,
  },
  completedAt: {
    type: Date,
    default: null,
  },
});

const campaignSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      required: true,
    },
    image: {
      type: String,
      required: true,
    },
    goalAmount: {
      type: Number,
      required: true,
    },
    raisedAmount: {
      type: Number,
      default: 0,
    },
    deadline: {
      type: Date,
      required: true,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    supporters: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    category: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ["active", "completed", "cancelled"],
      default: "active",
    },
    rewardTiers: {
      type: [rewardTierSchema],
      default: [],
    },
    milestones: {
      type: [milestoneSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

campaignSchema.index({ status: 1, deadline: 1 });
campaignSchema.index({ category: 1 });
campaignSchema.index({ owner: 1 });

module.exports = mongoose.model("Campaign", campaignSchema);
