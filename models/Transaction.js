const mongoose = require("mongoose");

const transactionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    campaign: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Campaign",
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    provider: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "completed", "failed"],
      default: "pending",
    },
    message: {
      type: String,
    },
    paymentId: {
      type: String,
      required: true,
    },
    tierId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    tierTitle: {
      type: String,
      default: "",
      trim: true,
      maxlength: 80,
    },
  },
  { timestamps: true }
);

transactionSchema.index({ campaign: 1, createdAt: -1 });
transactionSchema.index({ user: 1, createdAt: -1 });
transactionSchema.index({ paymentId: 1 });

module.exports = mongoose.model("Transaction", transactionSchema);
