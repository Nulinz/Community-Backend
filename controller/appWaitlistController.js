import AppWaitlist from "../models/appWaitlistModel.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Public endpoint to capture waitlist / conversion leads (name, phone, email)
 * when visitors click upcoming app store badges on the landing page.
 * Upserts by (email, platform) to prevent duplicate entries on repeated submissions.
 */
export const submitAppWaitlist = async (req, res, next) => {
  try {
    const rawName = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const rawPhone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const platform = req.body?.platform === "android" ? "android" : "ios";
    const source = typeof req.body?.source === "string" && req.body.source.trim()
      ? req.body.source.trim()
      : "landing_page";

    if (!rawName) {
      return res.status(400).json({ success: false, message: "Name is required" });
    }

    const digitsOnly = rawPhone.replace(/\D/g, "");
    if (digitsOnly.length < 10) {
      return res.status(400).json({ success: false, message: "Please enter a valid phone number" });
    }

    if (!EMAIL_REGEX.test(rawEmail)) {
      return res.status(400).json({ success: false, message: "Please enter a valid email address" });
    }

    const lead = await AppWaitlist.findOneAndUpdate(
      { email: rawEmail, platform },
      {
        $set: {
          name: rawName,
          phone: rawPhone,
          source,
        },
        $setOnInsert: {
          status: "pending",
        },
      },
      { upsert: true, new: true }
    );

    return res.status(201).json({
      success: true,
      message: "You're on the list! We'll notify you as soon as the app launches.",
      data: {
        id: lead._id,
        name: lead.name,
        email: lead.email,
        platform: lead.platform,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin endpoint to retrieve captured waitlist leads sorted newest-first in JS
 * so queries remain compatible with Azure Cosmos DB without extra composite indexes.
 */
export const getAppWaitlistLeads = async (req, res, next) => {
  try {
    const filter = {};
    if (req.query?.platform && ["ios", "android"].includes(req.query.platform)) {
      filter.platform = req.query.platform;
    }
    if (req.query?.status && ["pending", "contacted", "converted"].includes(req.query.status)) {
      filter.status = req.query.status;
    }

    const leads = await AppWaitlist.find(filter).lean();
    leads.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    return res.status(200).json({
      success: true,
      count: leads.length,
      data: leads,
    });
  } catch (error) {
    next(error);
  }
};

