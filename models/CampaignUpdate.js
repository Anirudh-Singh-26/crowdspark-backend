const mongoose = require("mongoose");

const campaignUpdateSchema = new mongoose.Schema(
  {
    campaign: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Campaign",
      required: true,
      index: true,
    },
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    body: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2500,
    },
  },
  { timestamps: true }
);

campaignUpdateSchema.index({ campaign: 1, createdAt: -1 });

module.exports = mongoose.model("CampaignUpdate", campaignUpdateSchema);

