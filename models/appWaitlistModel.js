import mongoose from "mongoose";

/**
 * Stores landing-page waitlist / early-access leads for upcoming app releases
 * (e.g., iOS App Store pre-launch) so marketing/sales teams can follow up and track conversions.
 */
const appWaitlistSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    platform: {
      type: String,
      enum: ["ios", "android"],
      default: "ios",
    },
    source: {
      type: String,
      trim: true,
      default: "landing_page",
    },
    status: {
      type: String,
      enum: ["pending", "contacted", "converted"],
      default: "pending",
    },
  },
  { timestamps: true }
);

appWaitlistSchema.index({ email: 1, platform: 1 });

const AppWaitlist =
  mongoose.models.AppWaitlist || mongoose.model("AppWaitlist", appWaitlistSchema);

export default AppWaitlist;

