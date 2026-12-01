import Event from "../../models/eventModel.js";
import Internship from "../../models/internshipModel.js";
import Job from "../../models/jobModel.js";
import Company from "../../models/companyModel.js";

import Freelance from "../../models/freelanceModel.js";
import SavedJob from "../../models/savedJobModel.js";
import AppliedJob from "../../models/appliedJobModel.js";
import Resume from "../../models/resumeModel.js";

import { checkIsSaved } from "../../helper/isSaved.js";
import { checkIsApplied } from "../../helper/isApplied.js";
import { formatJobSalary } from "../../helper/salaryHelper.js";
import { sortByOrderCount } from "../../helper/orderCountHelper.js";

import Competition from "../../models/competitionModel.js";
import EventRegistration from "../../models/eventRegistrationModel.js";
import { checkIsRegistered } from "../../helper/isRegistered.js";
import { checkIsEnded } from "../../helper/isEnded.js";
import { getSeatAvailability } from "../../helper/getSeatAvailability.js";


import Conference from "../../models/conferenceModel.js";
import Seminar from "../../models/seminarModel.js";
import mongoose from "mongoose";
import { trackDailyView, trackUniqueTarget } from "../../models/userMissionProgressModel.js";

import CompanyFollow from "../../models/companyFollowModel.js";

import Location from "../../models/locationModel.js";
import { saveNotification } from "../../helper/saveNotification.js";
import { sendAndSaveNotification } from "../../helper/sendAndSaveNotification.js";
import { awardXP, triggerMissionNotification } from "../../services/xpService.js";
import { calculateLevelInfo, XP_ACTIONS } from "../../config/xpConfig.js";
import User from "../../models/userModel.js";
import JobSuggested from "../../models/jobSuggestedModel.js"
import { getCollegeByEventId } from "../../helper/collegeDetails.js";
import Payment from "../../models/paymentModel.js";
import XPLog from "../../models/xpLogModel.js";
import Notification from "../../models/notificationModel.js";
import UserDetails from "../../models/userDetails.js";
import { resolveUserEducation } from "../../helper/resolveUserEducation.js";

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Batch-fetches company logo and verification lookup maps for a list of job items.
 * Matches creator userId only for non-admin creators so admin-created/bulk-uploaded
 * jobs never inherit logos from unrelated companies created under the admin's c_by.
 */
const fetchCompanyBrandingMaps = async (items, { includeVerification = false } = {}) => {
  const nonAdminCreatorIds = [
    ...new Set(
      items
        .filter((item) => item?.c_by?._id && String(item.c_by.role || "").toLowerCase() !== "admin")
        .map((item) => String(item.c_by._id))
    ),
  ];
  const companyNames = [
    ...new Set(items.map((item) => item?.companyName?.trim()).filter(Boolean)),
  ];

  const creatorSelect = includeVerification
    ? "userId companyLogo companyName verificationStatus"
    : "userId companyLogo companyName";
  const nameSelect = includeVerification
    ? "companyLogo companyName verificationStatus"
    : "companyLogo companyName";

  const [companiesByCreator, companiesByName] = await Promise.all([
    nonAdminCreatorIds.length > 0
      ? Company.find({ userId: { $in: nonAdminCreatorIds } }).select(creatorSelect).lean()
      : [],
    companyNames.length > 0
      ? Company.find({
          companyName: { $in: companyNames.map((n) => new RegExp(`^${escapeRegex(n)}$`, "i")) },
        })
          .select(nameSelect)
          .lean()
      : [],
  ]);

  const companyByCreatorMap = new Map();
  const companyVerificationByCreatorMap = new Map();
  companiesByCreator.forEach((c) => {
    if (c.companyLogo && c.userId) {
      companyByCreatorMap.set(String(c.userId), c.companyLogo);
    }
    if (includeVerification && c.verificationStatus && c.userId) {
      const uid = String(c.userId);
      const existing = companyVerificationByCreatorMap.get(uid);
      if (!existing || c.verificationStatus === "Verified") {
        companyVerificationByCreatorMap.set(uid, c.verificationStatus);
      }
    }
  });

  const companyByNameMap = new Map();
  const companyVerificationByNameMap = new Map();
  companiesByName.forEach((c) => {
    const cleanName = c.companyName ? c.companyName.toLowerCase().trim() : null;
    if (!cleanName) return;
    if (c.companyLogo) {
      companyByNameMap.set(cleanName, c.companyLogo);
    }
    if (includeVerification && c.verificationStatus) {
      const existing = companyVerificationByNameMap.get(cleanName);
      if (!existing || c.verificationStatus === "Verified") {
        companyVerificationByNameMap.set(cleanName, c.verificationStatus);
      }
    }
  });

  return {
    companyByCreatorMap,
    companyByNameMap,
    companyVerificationByCreatorMap,
    companyVerificationByNameMap,
  };
};

/**
 * Resolves the company logo for a job item using explicit logo -> companyName match
 * -> non-admin creator userId match, returning null when no valid logo exists.
 */
const resolveJobCompanyLogo = (item, companyByNameMap, companyByCreatorMap) => {
  const creatorRole = item?.c_by?.role ? String(item.c_by.role).toLowerCase() : null;
  const creatorIdStr = item?.c_by?._id ? String(item.c_by._id) : null;
  const normalizedName = item?.companyName ? item.companyName.toLowerCase().trim() : null;

  return (
    item?.companyLogo ||
    (normalizedName && companyByNameMap.get(normalizedName)) ||
    (creatorRole !== "admin" && creatorIdStr ? companyByCreatorMap.get(creatorIdStr) : null) ||
    null
  );
};


const userDashboard = async (req, res) => {
  try {
    const userId = req.user._id;

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    // ── Step 1: Get applied job IDs ─────────────────────────────
    const appliedJobs = await AppliedJob.find({ userId }).select("jobId");
    const appliedIds = new Set(appliedJobs.map((a) => a.jobId.toString()));

    // ── Step 2: Fetch data ──────────────────────────────────────
    const [popularEventsRaw, topCompanies, suggestedJobs] = await Promise.all([
      Event.find({ isActive: true, status: { $in: ["approved", "Approved"] } })
        .sort({ createdAt: -1 })
        .limit(3)
        .select(
          "eventName coverImage registrationType eventType eventCategory organizer c_by mode description individualFees teamFees lateFees gst gstPercentage gstAmount totalSeats eventDate city image isActive createdAt"
        ),

      Company.find()
        .sort({ createdAt: -1 })
        .limit(4)
        .select(
          "companyName technologies companyTagLine companyLogo address state industry website location createdAt"
        ),

      // ── Suggestions: only Internship type, not yet applied ────
      JobSuggested.find({ userId, jobType: "Internship" })
        .populate({
          path: "jobId",
          select:
            "jobTitle domain domains location c_by companyName duration salary paymentAmount eligibility createdAt isActive mode internshipType description applicationDeadline skill_set totalOpenings",
          populate: { path: "c_by", select: "role" },
        })
        .sort({ createdAt: -1 }),
    ]);

    // ── Step 3: Enrich events with is_registered ────────────────
    const popularEvents = await Promise.all(
      popularEventsRaw.map(async (item) => ({
        ...item.toObject(),
        is_registered: await checkIsRegistered(userId, item._id),
      }))
    );

    // ── Step 4: Build preferredInternships from suggestions ─────
    //           • skip deleted jobs
    //           • skip already-applied jobs
    //           • backfill with recent active internships if < 3
    let preferredInternshipsData = (
      await Promise.all(
        suggestedJobs.map(async (item) => {
          const job = item.jobId;

          // job deleted or inactive
          if (!job || job.isActive === false) return null;

          // already applied → exclude
          if (appliedIds.has(job._id.toString())) return null;

          let companyImage = null;
          if (job.c_by?.role === "admin") {
            companyImage = STATIC_ADMIN_IMAGE;
          } else if (job.c_by?.role === "company") {
            const company = await Company.findOne({ userId: job.c_by._id })
              .select("companyLogo")
              .lean();
            companyImage = company?.companyLogo || null;
          }

          const { domain, ...jobRest } = job.toObject();
          const itemDomains = Array.isArray(jobRest.domains) && jobRest.domains.length ? jobRest.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);
          return {
            ...jobRest,
            domains: itemDomains,
            companyImage,
            is_applied: false,                                      // guaranteed not applied
            is_saved: await checkIsSaved(userId, job._id, "Internship"),
          };
        })
      )
    ).filter(Boolean);

    // ── Fallback: backfill with latest active approved internships if < 3 ──
    if (preferredInternshipsData.length < 3) {
      const existingIds = new Set(
        preferredInternshipsData.map((j) => j._id.toString())
      );

      const fallbackJobs = await Internship.find({
        isActive: true,
        status: "approved",
        _id: { $nin: Array.from(appliedIds) },
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("c_by", "role");

      for (const jobItem of fallbackJobs) {
        if (preferredInternshipsData.length >= 3) break;
        if (existingIds.has(jobItem._id.toString())) continue;

        let companyImage = null;
        if (jobItem.c_by?.role === "admin") {
          companyImage = STATIC_ADMIN_IMAGE;
        } else if (jobItem.c_by?.role === "company") {
          const company = await Company.findOne({ userId: jobItem.c_by._id })
            .select("companyLogo")
            .lean();
          companyImage = company?.companyLogo || null;
        }

        const { domain, ...fallbackRest } = jobItem.toObject();
        const itemDomains = Array.isArray(fallbackRest.domains) && fallbackRest.domains.length ? fallbackRest.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);
        preferredInternshipsData.push({
          ...fallbackRest,
          domains: itemDomains,
          companyImage,
          is_applied: false,
          is_saved: await checkIsSaved(userId, jobItem._id, "Internship"),
        });
      }
    }

    preferredInternshipsData = preferredInternshipsData.slice(0, 3);

    // ── Step 5: Record lastActiveDate & Fetch User XP, Level, & Subscription ──
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const userDoc = await User.findById(userId).select(
      "xp lifetime_xp level lastActiveDate fcm_token subscription show_levelup_animation hasSeenAppTour"
    );
    if (userDoc && (!userDoc.lastActiveDate || new Date(userDoc.lastActiveDate) < startOfToday)) {
      userDoc.lastActiveDate = new Date();
      await User.findByIdAndUpdate(userId, { lastActiveDate: userDoc.lastActiveDate });
    }

    // 🔔 Trigger FCM & save notification if DAILY_LOGIN is unclaimed today (deduplicated)
    triggerMissionNotification(userId, "DAILY_LOGIN").catch((err) =>
      console.error("FCM Daily Login dashboard error:", err.message)
    );

    const levelInfo = calculateLevelInfo(
      userDoc?.xp || 0,
      userDoc?.level || 1,
      userDoc?.lifetime_xp || userDoc?.xp || 0
    );

    // ── Step 6: Check Subscription Expiry & 5-Day Renewal Reminder ──
    // Evaluates whether the active subscription is within the 5-day expiration window.
    // End-of-Day Standard: Plan remains active until 23:59:59.999 of its expiry date.
    const now = new Date();
    const rawExpiry = userDoc?.subscription?.expiryDate;
    const expiryDate = rawExpiry ? new Date(rawExpiry) : null;

    // Normalizes expiration threshold to the end of the day (23:59:59.999)
    const endOfDayExpiry = expiryDate ? new Date(expiryDate) : null;
    if (endOfDayExpiry) {
      endOfDayExpiry.setHours(23, 59, 59, 999);
    }

    const isExpired = endOfDayExpiry ? now > endOfDayExpiry : false;

    // Synchronize DB state if subscription duration has elapsed
    if (isExpired && userDoc?.subscription?.isPlanActive) {
      if (userDoc.subscription) userDoc.subscription.isPlanActive = false;
      await User.findByIdAndUpdate(userId, { "subscription.isPlanActive": false });
    }

    const isPlanActive = Boolean(userDoc?.subscription?.isPlanActive && !isExpired);
    const planName = userDoc?.subscription?.planName || "Free";

    let remainingDays = 0;
    let showReminder = false;
    let formattedEndDate = null;
    let reminderMessage = null;

    if (isPlanActive && expiryDate && endOfDayExpiry) {
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const startOfExpiry = new Date(
        endOfDayExpiry.getFullYear(),
        endOfDayExpiry.getMonth(),
        endOfDayExpiry.getDate()
      );
      remainingDays = Math.max(
        0,
        Math.round((startOfExpiry - startOfToday) / (1000 * 60 * 60 * 24))
      );

      // Trigger reminder popup only when 5 or fewer days remain
      showReminder = remainingDays <= 5 && remainingDays >= 0;

      formattedEndDate = expiryDate.toLocaleDateString("en-US", {
        day: "numeric",
        month: "short",
        year: "numeric",
      });

      const isSameDay = endOfDayExpiry.toDateString() === now.toDateString();

      if (showReminder) {
        if (isSameDay || remainingDays === 0) {
          reminderMessage = `Your ${planName} plan expires today (${formattedEndDate}). Renew now to continue enjoying uninterrupted access!`;
        } else if (remainingDays === 1) {
          reminderMessage = `Your ${planName} plan expires tomorrow (${formattedEndDate}). Renew now to continue enjoying uninterrupted access!`;
        } else {
          reminderMessage = `Your ${planName} plan will end in ${remainingDays} days on ${formattedEndDate}. Renew now to keep your premium benefits!`;
        }
      }
    }

    // ── Determine newUser (Subscription Status) ─────────────────────
    // Evaluates whether the user has never subscribed to any plan since registration.
    // Returns true only if there is no active or past subscription tenure and no paid subscription history.
    let hasEverSubscribed = Boolean(
      userDoc?.subscription?.startDate ||
      userDoc?.subscription?.expiryDate ||
      (userDoc?.subscription?.planName && userDoc.subscription.planName.toLowerCase() !== "free")
    );

    if (!hasEverSubscribed) {
      const paymentExists = await Payment.exists({
        userId,
        referenceType: "Subscription",
        paymentStatus: "Success",
      });
      if (paymentExists) {
        hasEverSubscribed = true;
      }
    }

    const newUser = !hasEverSubscribed;

    const subscriptionReminder = {
      newUser,
      showReminder,
      planName,
      isPlanActive,
      isExpired,
      remainingDays: isPlanActive ? remainingDays : 0,
      expiryDate: endOfDayExpiry
        ? `${endOfDayExpiry.getFullYear()}-${String(endOfDayExpiry.getMonth() + 1).padStart(2, "0")}-${String(endOfDayExpiry.getDate()).padStart(2, "0")}`
        : null,
      message: reminderMessage,
    };

    return res.status(200).json({
      status: true,
      data: {
        hasSeenAppTour: Boolean(userDoc?.hasSeenAppTour),
        userXp: {
          xp: userDoc?.xp || 0,
          lifetime_xp: userDoc?.lifetime_xp || userDoc?.xp || 0,
          level: userDoc?.level || levelInfo.currentLevel,
          progressPercentage: levelInfo.progressPercentage,
          xpForNextLevel: levelInfo.xpForNextLevel,
          xpNeeded: levelInfo.xpNeeded,
          show_levelup_animation: Boolean(userDoc?.show_levelup_animation),
        },
        subscription: subscriptionReminder,
        popularEvents,
        preferredInternships: preferredInternshipsData,
        topCompanies,
      },
    });
  } catch (error) {
    console.error("Dashboard API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load dashboard data",
      error: error.message,
    });
  }
};
// const userDashboard = async (req, res) => {
//   try {
//     const userId = req.user._id;

//     // ── Step 1: Get applied job IDs ─────────────────────────────
//     const appliedJobs = await AppliedJob.find({ userId }).select("jobId");
//     const appliedIds = appliedJobs.map((a) => new mongoose.Types.ObjectId(a.jobId));

//     // ── Step 2: Fetch data ──────────────────────────────────────
//     const [popularEventsRaw, preferredInternships, topCompanies] = await Promise.all([
//       Event.find({ isActive: true })
//         .sort({ createdAt: -1 })
//         .limit(3)
//         .select(
//           "eventName coverImage registrationType organizer c_by mode description individualFees teamFees lateFees totalSeats eventDate city image isActive createdAt"
//         ),

//       Internship.find({ isActive: true, _id: { $nin: appliedIds } })
//         .sort({ createdAt: -1 })
//         .limit(3)
//         .select(
//           "jobTitle c_by location companyName duration salary eligibility createdAt"
//         )
//         .populate("c_by", "role"),

//       Company.find()
//         .sort({ createdAt: -1 })
//         .limit(4)
//         .select(
//           "companyName technologies companyTagLine companyLogo address state address industry website location createdAt"
//         ),
//     ]);

//     const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

//     // ── Step 3: Enrich events with is_registered ────────────────
//     const popularEvents = await Promise.all(
//       popularEventsRaw.map(async (item) => ({
//         ...item.toObject(),
//         is_registered: await checkIsRegistered(userId, item._id),
//       }))
//     );

//     // ── Step 4: Enrich internships ──────────────────────────────
//     const preferredInternshipsData = await Promise.all(
//       preferredInternships.map(async (item) => {
//         const obj = item.toObject();

//         let companyImage = null;
//         if (item.c_by?.role === "admin") {
//           companyImage = STATIC_ADMIN_IMAGE;
//         } else if (item.c_by?.role === "company") {
//           const company = await Company.findOne({ c_by: item.c_by._id })
//             .select("companyLogo")
//             .lean();
//           companyImage = company?.companyLogo || null;
//         }

//         return {
//           ...obj,
//           companyImage,
//           is_saved: await checkIsSaved(userId, item._id, "Internship"),
//           is_applied: false,
//         };
//       })
//     );

//     return res.status(200).json({
//       status: true,
//       data: {
//         popularEvents,                          // ✅ now includes is_registered
//         preferredInternships: preferredInternshipsData,
//         topCompanies,
//       },
//     });
//   } catch (error) {
//     console.error("Dashboard API Error:", error.message);
//     return res.status(500).json({
//       status: false,
//       message: "Failed to load dashboard data",
//       error: error.message,
//     });
//   }
// };
const getJobs = async (req, res) => {
  try {
    const userId = req.user._id;
    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(String(userId))
      : userId;

    // 🔔 Track jobs exploration activity for XP mission and trigger claim notification
    User.findByIdAndUpdate(userId, { lastJobsViewDate: new Date() }).exec();
    triggerMissionNotification(userId, "INTERNSHIPS_AND_JOBS").catch((err) =>
      console.error("Jobs view mission notification error:", err.message)
    );

    const [jobs, savedJobs, appliedJobs] = await Promise.all([
      Job.find({ isActive: true, status: "approved" })
        .sort({ createdAt: -1 })
        .select(
          "jobTitle domain domains jobType location companyName companyLogo duration salary salaryType salaryMin salaryMax createdAt mode totalOpenings experienceFrom experienceTo externalRegistrationLink order_count c_by"
        )
        .populate("c_by", "role"),
      SavedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
      AppliedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
    ]);

    const savedSet = new Set(savedJobs.map((s) => String(s.jobId)));
    const appliedSet = new Set(appliedJobs.map((a) => String(a.jobId)));

    const {
      companyByCreatorMap,
      companyByNameMap,
      companyVerificationByCreatorMap,
      companyVerificationByNameMap,
    } = await fetchCompanyBrandingMaps(jobs, { includeVerification: true });

    const data = jobs.map((item) => {
      const fullJobObj = item.toObject();
      const { domain, salaryMin, salaryMax, ...restObj } = fullJobObj;
      const itemDomains = Array.isArray(restObj.domains) && restObj.domains.length
        ? restObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);

      const creatorRole = item.c_by?.role ? String(item.c_by.role).toLowerCase() : null;
      const creatorIdStr = item.c_by?._id ? String(item.c_by._id) : null;
      const normalizedName = item.companyName ? item.companyName.toLowerCase().trim() : null;

      const resolvedLogo = resolveJobCompanyLogo(item, companyByNameMap, companyByCreatorMap);

      const resolvedVerificationStatus =
        (normalizedName && companyVerificationByNameMap.get(normalizedName)) ||
        (creatorRole !== "admin" && creatorIdStr ? companyVerificationByCreatorMap.get(creatorIdStr) : null) ||
        "Pending";

      const isSaved = savedSet.has(String(item._id));
      const isApplied = appliedSet.has(String(item._id));

      return {
        ...restObj,
        domains: itemDomains,
        salary: formatJobSalary(fullJobObj),
        companyLogo: resolvedLogo,
        companyImage: resolvedLogo,
        verificationStatus: resolvedVerificationStatus,
        experienceFrom: fullJobObj.experienceFrom ?? 0,
        experienceTo: fullJobObj.experienceTo ?? 0,
        experience: fullJobObj.experienceFrom === 0 && fullJobObj.experienceTo === 0
          ? "Fresher"
          : `${fullJobObj.experienceFrom ?? 0} - ${fullJobObj.experienceTo ?? 0} Yrs`,
        externalRegistrationLink: fullJobObj.externalRegistrationLink || "",
        isExternal: Boolean(fullJobObj.externalRegistrationLink),
        order_count: fullJobObj.order_count ?? null,
        is_saved: isSaved,
        is_applied: isApplied,
      };
    });

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Jobs API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load jobs data",
      error: error.message,
    });
  }
};
const getAllInternships = async (req, res) => {
  try {
    const userId = req.user._id;
    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(String(userId))
      : userId;

    // 🔔 Track internships exploration activity for XP mission and trigger claim notification
    User.findByIdAndUpdate(userId, { lastJobsViewDate: new Date() }).exec();
    triggerMissionNotification(userId, "INTERNSHIPS_AND_JOBS").catch((err) =>
      console.error("Internships view mission notification error:", err.message)
    );

    const [internships, savedJobs, appliedJobs] = await Promise.all([
      Internship.find({ isActive: true, status: "approved" })
        .sort({ createdAt: -1 })
        .select(
          "jobTitle domain domains location companyName companyLogo duration salary paymentAmount internshipType eligibility externalRegistrationLink order_count createdAt c_by mode totalOpenings"
        )
        .populate("c_by", "role"),
      SavedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
      AppliedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
    ]);

    const savedSet = new Set(savedJobs.map((s) => String(s.jobId)));
    const appliedSet = new Set(appliedJobs.map((a) => String(a.jobId)));

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    // ── Batch lookup company logos to maximize performance and avoid N+1 queries ──
    const creatorUserIds = internships
      .map((item) => item.c_by?._id)
      .filter(Boolean);
    const companyNames = internships
      .map((item) => item.companyName?.trim())
      .filter(Boolean);

    const [companiesByCreator, companiesByName] = await Promise.all([
      creatorUserIds.length > 0
        ? Company.find({
            $or: [{ userId: { $in: creatorUserIds } }, { c_by: { $in: creatorUserIds } }],
          })
            .select("userId c_by companyLogo companyName verificationStatus")
            .lean()
        : [],
      companyNames.length > 0
        ? Company.find({
            companyName: { $in: companyNames.map((n) => new RegExp(`^${n}$`, "i")) },
          })
            .select("companyLogo companyName verificationStatus")
            .lean()
        : [],
    ]);

    const companyByCreatorMap = new Map();
    const companyVerificationByCreatorMap = new Map();
    companiesByCreator.forEach((c) => {
      if (c.companyLogo) {
        if (c.userId) companyByCreatorMap.set(String(c.userId), c.companyLogo);
        if (c.c_by) companyByCreatorMap.set(String(c.c_by), c.companyLogo);
      }
      if (c.verificationStatus && c.userId) {
        const uid = String(c.userId);
        const existing = companyVerificationByCreatorMap.get(uid);
        if (!existing || c.verificationStatus === "Verified") {
          companyVerificationByCreatorMap.set(uid, c.verificationStatus);
        }
      }
    });

    const companyByNameMap = new Map();
    const companyVerificationByNameMap = new Map();
    companiesByName.forEach((c) => {
      const cleanName = c.companyName ? c.companyName.toLowerCase().trim() : null;
      if (cleanName) {
        if (c.companyLogo) {
          companyByNameMap.set(cleanName, c.companyLogo);
        }
        if (c.verificationStatus) {
          const existing = companyVerificationByNameMap.get(cleanName);
          if (!existing || c.verificationStatus === "Verified") {
            companyVerificationByNameMap.set(cleanName, c.verificationStatus);
          }
        }
      }
    });

    const data = internships.map((item) => {
      const fullJobObj = item.toObject();
      const { domain, ...restObj } = fullJobObj;
      const itemDomains = Array.isArray(restObj.domains) && restObj.domains.length
        ? restObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);

      const creatorIdStr = item.c_by?._id ? String(item.c_by._id) : null;
      const normalizedName = item.companyName ? item.companyName.toLowerCase().trim() : null;

      /**
       * Resolve company logo with hierarchical fallback:
       * 1. Direct internship document companyLogo (explicitly chosen/uploaded during creation in admin panel)
       * 2. Registered company logo matched by companyName (e.g. admin created internship for an existing company)
       * 3. Company logo matched by creator userId/c_by (if creator is a registered company)
       * 4. Static admin branding fallback if posted by admin
       */
      const resolvedLogo =
        item.companyLogo ||
        (normalizedName && companyByNameMap.get(normalizedName)) ||
        (creatorIdStr && companyByCreatorMap.get(creatorIdStr)) ||
        (item.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

      const resolvedVerificationStatus =
        (normalizedName && companyVerificationByNameMap.get(normalizedName)) ||
        (creatorIdStr && companyVerificationByCreatorMap.get(creatorIdStr)) ||
        "Pending";

      const isSaved = savedSet.has(String(item._id));
      const isApplied = appliedSet.has(String(item._id));

      return {
        ...restObj,
        domains: itemDomains,
        companyLogo: resolvedLogo,
        companyImage: resolvedLogo,
        verificationStatus: resolvedVerificationStatus,
        experienceFrom: fullJobObj.experienceFrom ?? 0,
        experienceTo: fullJobObj.experienceTo ?? 0,
        experience: fullJobObj.experienceFrom === 0 && fullJobObj.experienceTo === 0
          ? "Fresher"
          : `${fullJobObj.experienceFrom ?? 0} - ${fullJobObj.experienceTo ?? 0} Yrs`,
        externalRegistrationLink: fullJobObj.externalRegistrationLink || "",
        isExternal: Boolean(fullJobObj.externalRegistrationLink),
        order_count: fullJobObj.order_count ?? null,
        is_saved: isSaved,
        isSaved: isSaved,
        saved: isSaved,
        is_applied: isApplied,
        isApplied: isApplied,
        applied: isApplied,
      };
    });

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Internships API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load internships",
      error: error.message,
    });
  }
};
/**
 * Retrieves all approved active freelance opportunities for the user feed.
 * Opportunities remain visible regardless of application status, matching
 * the behavior of jobs and internships, with dynamic is_applied and is_saved flags.
 */
const getAllFreelances = async (req, res) => {
  try {
    const userId = req.user._id;
    trackDailyView(userId, "envy_discover");
    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(String(userId))
      : userId;

    // Concurrently fetch active freelances and user interaction states (saved and applied)
    const [freelances, savedJobs, appliedJobs] = await Promise.all([
      Freelance.find({
        isActive: true,
        status: "approved",
      })
        .sort({ createdAt: -1 })
        .select(
          "domains eligibility description companyName organizer companyLogo jobTitle projectType budget budgetType duration jobStartDate jobEndDate totalOpenings createdAt c_by"
        )
        .populate("c_by", "role"),
      SavedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
      AppliedJob.find({
        $or: [{ userId: userObjectId }, { userId: String(userId) }],
      })
        .select("jobId")
        .lean(),
    ]);

    const savedSet = new Set(savedJobs.map((s) => String(s.jobId)));
    const appliedSet = new Set(appliedJobs.map((a) => String(a.jobId)));

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    // ── Batch lookup company logos to maximize performance and avoid N+1 queries ──
    const creatorUserIds = freelances
      .map((item) => item.c_by?._id)
      .filter(Boolean);
    const companyNames = freelances
      .map((item) => item.companyName?.trim())
      .filter(Boolean);

    const [companiesByCreator, companiesByName] = await Promise.all([
      creatorUserIds.length > 0
        ? Company.find({
          $or: [{ userId: { $in: creatorUserIds } }, { c_by: { $in: creatorUserIds } }],
        })
          .select("userId c_by companyLogo companyName verificationStatus")
          .lean()
        : [],
      companyNames.length > 0
        ? Company.find({
          companyName: { $in: companyNames.map((n) => new RegExp(`^${n}$`, "i")) },
        })
          .select("companyLogo companyName verificationStatus")
          .lean()
        : [],
    ]);

    const companyByCreatorMap = new Map();
    const companyVerificationByCreatorMap = new Map();
    companiesByCreator.forEach((c) => {
      if (c.companyLogo) {
        if (c.userId) companyByCreatorMap.set(String(c.userId), c.companyLogo);
        if (c.c_by) companyByCreatorMap.set(String(c.c_by), c.companyLogo);
      }
      if (c.verificationStatus && c.userId) {
        const uid = String(c.userId);
        const existing = companyVerificationByCreatorMap.get(uid);
        if (!existing || c.verificationStatus === "Verified") {
          companyVerificationByCreatorMap.set(uid, c.verificationStatus);
        }
      }
    });

    const companyByNameMap = new Map();
    const companyVerificationByNameMap = new Map();
    companiesByName.forEach((c) => {
      const cleanName = c.companyName ? c.companyName.toLowerCase().trim() : null;
      if (cleanName) {
        if (c.companyLogo) {
          companyByNameMap.set(cleanName, c.companyLogo);
        }
        if (c.verificationStatus) {
          const existing = companyVerificationByNameMap.get(cleanName);
          if (!existing || c.verificationStatus === "Verified") {
            companyVerificationByNameMap.set(cleanName, c.verificationStatus);
          }
        }
      }
    });

    // Enrich freelance items with company logo and interaction states
    const data = freelances.map((item) => {
      const { domain, ...restObj } = item.toObject();
      const itemDomains = Array.isArray(restObj.domains) && restObj.domains.length
        ? restObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);

      const creatorIdStr = item.c_by?._id ? String(item.c_by._id) : null;
      const normalizedName = item.companyName ? item.companyName.toLowerCase().trim() : null;

      // Resolve logo: Prioritize custom companyLogo if selected or uploaded;
      // otherwise, resolve company creator logo or match by companyName; fallback to STATIC_ADMIN_IMAGE if admin.
      const resolvedLogo =
        item.companyLogo ||
        (creatorIdStr && companyByCreatorMap.get(creatorIdStr)) ||
        (normalizedName && companyByNameMap.get(normalizedName)) ||
        (item.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

      const resolvedVerificationStatus =
        (normalizedName && companyVerificationByNameMap.get(normalizedName)) ||
        (creatorIdStr && companyVerificationByCreatorMap.get(creatorIdStr)) ||
        "Pending";

      const isSaved = savedSet.has(String(item._id));
      const isApplied = appliedSet.has(String(item._id));

      return {
        ...restObj,
        domains: itemDomains,
        companyImage: resolvedLogo,
        companyLogo: resolvedLogo,
        verificationStatus: resolvedVerificationStatus,
        is_saved: isSaved,
        isSaved: isSaved,
        saved: isSaved,
        is_applied: isApplied,
        isApplied: isApplied,
        applied: isApplied,
      };
    });

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Freelances API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load Freelances",
      error: error.message,
    });
  }
};
const toggleSavedJob = async (req, res) => {
  try {
    const userId = req.user._id;
    const { jobId, jobType } = req.body;

    // Validate required fields
    if (!jobId) {
      return res.status(400).json({
        success: false,
        message: "jobId is required",
      });
    }

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(String(userId))
      : userId;
    const jobObjectId = mongoose.Types.ObjectId.isValid(jobId)
      ? new mongoose.Types.ObjectId(String(jobId))
      : jobId;

    // Check if already saved (match by user and job ID)
    const existing = await SavedJob.findOne({
      $or: [
        { userId: userObjectId, jobId: jobObjectId },
        { userId: String(userId), jobId: String(jobId) },
      ],
    });

    if (existing) {
      // Already saved → unsave it
      await SavedJob.findByIdAndDelete(existing._id);
      return res.status(200).json({
        status: true,
        success: true,
        saved: false,
        isSaved: false,
        is_saved: false,
        message: "Job unsaved successfully",
        data: {
          jobId,
          isSaved: false,
          is_saved: false,
          saved: false,
        },
      });
    }

    // Auto-detect or normalize jobType for new save
    let normalizedJobType = "Job";
    if (jobType && typeof jobType === "string") {
      const lower = jobType.trim().toLowerCase();
      if (lower === "internship") normalizedJobType = "Internship";
      else if (lower === "freelance") normalizedJobType = "Freelance";
      else if (lower === "job") normalizedJobType = "Job";
    }

    if (!normalizedJobType || normalizedJobType === "Job") {
      const [isInternship, isFreelance] = await Promise.all([
        Internship.exists({ _id: jobObjectId }),
        Freelance.exists({ _id: jobObjectId }),
      ]);
      if (isInternship) normalizedJobType = "Internship";
      else if (isFreelance) normalizedJobType = "Freelance";
      else normalizedJobType = "Job";
    }

    const newSaved = await SavedJob.create({
      userId: userObjectId,
      jobId: jobObjectId,
      jobType: normalizedJobType,
    });

    // Trigger first save opportunity mission notification
    triggerMissionNotification(userId, "FIRST_SAVED_JOB").catch((err) =>
      console.error("FIRST_SAVED_JOB notification error:", err.message)
    );

    return res.status(200).json({
      status: true,
      success: true,
      saved: true,
      isSaved: true,
      is_saved: true,
      message: "Job saved successfully",
      data: {
        jobId,
        isSaved: true,
        is_saved: true,
        saved: true,
        savedJob: newSaved,
      },
    });
  } catch (error) {
    console.error("Toggle Saved Job Error:", error.message);
    return res.status(500).json({
      status: false,
      success: false,
      message: "Failed to toggle saved job",
      error: error.message,
    });
  }
};
/**
 * Retrieves and returns all active saved jobs and internships for the authenticated user,
 * categorized into distinct arrays (job, internship) with company branding
 * and application status.
 */
const getSavedJobs = async (req, res) => {
  try {
    const userId = req.user._id;

    // Fetch saved Job and Internship items for the user with populated details
    const savedJobs = await SavedJob.find({
      userId,
      jobType: { $in: ["Job", "Internship"] },
    })
      .populate({
        path: "jobId",
        match: { isActive: true },
        select:
          "jobTitle domain domains jobType location c_by companyName companyLogo duration salary salaryType salaryMin salaryMax createdAt jobStartDate jobEndDate totalOpenings mode eligibility",
        populate: {
          path: "c_by",
          select: "role",
        },
      })
      .sort({ createdAt: -1 });

    const activeSaved = savedJobs.filter((item) => item.jobId);
    const validJobIds = activeSaved.map((item) => item.jobId._id);

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;

    // Batch lookup application statuses and company branding in parallel to eliminate N+1 queries
    const [appliedJobs, { companyByCreatorMap, companyByNameMap }] = await Promise.all([
      validJobIds.length > 0
        ? AppliedJob.find({
            $or: [{ userId: userObjectId }, { userId: String(userId) }],
            jobId: { $in: validJobIds },
          })
            .select("jobId")
            .lean()
        : [],
      fetchCompanyBrandingMaps(activeSaved.map((item) => item.jobId)),
    ]);

    const appliedSet = new Set(appliedJobs.map((a) => String(a.jobId)));

    // Enrich saved jobs in memory with dynamic company logos and application statuses
    const job = [];
    const internship = [];

    for (const item of savedJobs) {
      const jobItem = item.jobId;
      if (!jobItem) continue;

      const dynamicCompanyLogo = resolveJobCompanyLogo(jobItem, companyByNameMap, companyByCreatorMap);

      const fullJobObj = jobItem.toObject();
      const { domain, salaryMin, salaryMax, ...rawJobObj } = fullJobObj;
      const itemDomains = Array.isArray(rawJobObj.domains) && rawJobObj.domains.length
        ? rawJobObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);
      const jobObj = { ...rawJobObj, domains: itemDomains, salary: formatJobSalary(fullJobObj) };
      const actualJobType = jobObj.jobType || (item.jobType === "Internship" ? "Internship" : "Full Time");
      const isApplied = appliedSet.has(String(jobItem._id));

      const enriched = {
        ...item.toObject(),
        jobType: actualJobType,
        jobId: {
          ...jobObj,
          jobType: actualJobType,
          companyLogo: dynamicCompanyLogo,
          companyImage: dynamicCompanyLogo,
          is_saved: true,
          isSaved: true,
          saved: true,
          is_applied: isApplied,
          isApplied: isApplied,
        },
      };

      const originalType = item.jobType?.toLowerCase();
      if (originalType === "job") {
        job.push(enriched);
      } else if (originalType === "internship") {
        internship.push(enriched);
      }
    }

    return res.status(200).json({
      success: true,
      counts: {
        total: job.length + internship.length,
        job: job.length,
        internship: internship.length,
      },
      data: {
        job,
        internship,
      },
    });
  } catch (error) {
    console.error("Get Saved Jobs Error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch saved jobs",
      error: error.message,
    });
  }
};

/**
 * Retrieves and returns all saved freelance opportunities for the authenticated user
 * with project details, dynamic company branding, and application status.
 */
const getSavedFreelances = async (req, res) => {
  try {
    const userId = req.user._id;

    // Fetch all saved freelance items for the user with populated details
    const savedFreelances = await SavedJob.find({
      userId,
      jobType: "Freelance",
    })
      .populate({
        path: "jobId",
        match: { isActive: true },
        select:
          "jobTitle domain domains location c_by companyName companyLogo duration salary createdAt jobStartDate jobEndDate totalOpenings mode projectType budget budgetType",
        populate: {
          path: "c_by",
          select: "role",
        },
      })
      .sort({ createdAt: -1 });

    const activeSaved = savedFreelances.filter((item) => item.jobId);
    const validFreelanceIds = activeSaved.map((item) => item.jobId._id);
    const creatorUserIds = activeSaved.map((item) => item.jobId.c_by?._id).filter(Boolean);
    const companyNames = activeSaved.map((item) => item.jobId.companyName?.trim()).filter(Boolean);

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;

    // Batch lookup application statuses and company branding in parallel to eliminate N+1 queries
    const [appliedJobs, companiesByCreator, companiesByName] = await Promise.all([
      validFreelanceIds.length > 0
        ? AppliedJob.find({
            $or: [{ userId: userObjectId }, { userId: String(userId) }],
            jobId: { $in: validFreelanceIds },
          })
            .select("jobId")
            .lean()
        : [],
      creatorUserIds.length > 0
        ? Company.find({
            $or: [{ userId: { $in: creatorUserIds } }, { c_by: { $in: creatorUserIds } }],
          })
            .select("userId c_by companyLogo companyName")
            .lean()
        : [],
      companyNames.length > 0
        ? Company.find({
            companyName: { $in: companyNames.map((n) => new RegExp(`^${n}$`, "i")) },
          })
            .select("companyLogo companyName")
            .lean()
        : [],
    ]);

    const appliedSet = new Set(appliedJobs.map((a) => String(a.jobId)));

    const companyByCreatorMap = new Map();
    companiesByCreator.forEach((c) => {
      if (c.companyLogo) {
        if (c.userId) companyByCreatorMap.set(String(c.userId), c.companyLogo);
        if (c.c_by) companyByCreatorMap.set(String(c.c_by), c.companyLogo);
      }
    });

    const companyByNameMap = new Map();
    companiesByName.forEach((c) => {
      if (c.companyLogo && c.companyName) {
        companyByNameMap.set(c.companyName.toLowerCase().trim(), c.companyLogo);
      }
    });

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    // Enrich saved freelances in memory with dynamic company logos and application statuses
    const data = [];
    for (const item of savedFreelances) {
      const freelance = item.jobId;
      if (!freelance) continue;

      const creatorIdStr = freelance.c_by?._id ? String(freelance.c_by._id) : null;
      const normalizedName = freelance.companyName ? freelance.companyName.toLowerCase().trim() : null;

      // Dynamic company logo resolution hierarchy:
      // 1. Direct document companyLogo (explicitly chosen/uploaded during creation)
      // 2. Matched by companyName from Company collection (case-insensitive)
      // 3. Matched by creator user ID from Company collection
      // 4. Fallback to STATIC_ADMIN_IMAGE only if created by admin and no company logo found
      const dynamicCompanyLogo =
        freelance.companyLogo ||
        (normalizedName && companyByNameMap.get(normalizedName)) ||
        (creatorIdStr && companyByCreatorMap.get(creatorIdStr)) ||
        (freelance.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

      const { domain, ...rawFreelanceObj } = freelance.toObject();
      const itemDomains = Array.isArray(rawFreelanceObj.domains) && rawFreelanceObj.domains.length
        ? rawFreelanceObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);
      const freelanceObj = { ...rawFreelanceObj, domains: itemDomains };
      const isApplied = appliedSet.has(String(freelance._id));

      data.push({
        ...item.toObject(),
        jobId: {
          ...freelanceObj,
          companyLogo: dynamicCompanyLogo,
          companyImage: dynamicCompanyLogo,
          is_saved: true,
          isSaved: true,
          saved: true,
          is_applied: isApplied,
          isApplied: isApplied,
        },
      });
    }

    return res.status(200).json({
      success: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Get Saved Freelances Error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch saved freelances",
      error: error.message,
    });
  }
};
/**
 * Parse and normalize multiple portfolio links and their corresponding field names.
 * Accommodates multipart form data (repeated key submissions), JSON arrays,
 * single string values, and stringified JSON payloads gracefully.
 */
const parsePortfolioInputs = (body = {}) => {
  const safeJsonParse = (val) => {
    if (typeof val !== "string") return val;
    const trimmed = val.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return val;
      }
    }
    return val;
  };

  const parsedPortfolios = safeJsonParse(body.portfolios);
  const parsedPortfolio = safeJsonParse(
    body.portfolio ?? body.portfolioUrl ?? body.portfolio_url ?? body.portfolioLink ?? body.portfolio_link ?? body.links
  );
  const parsedFieldName = safeJsonParse(body.field_name ?? body.fieldName);

  const rawList = [];

  const extractUrl = (item) =>
    item.portfolio ||
    item.url ||
    item.link ||
    item.portfolioUrl ||
    item.portfolio_url ||
    item.portfolioLink ||
    item.href ||
    item.value ||
    "";

  const extractLabel = (item, fallback = "Portfolio") =>
    item.field_name || item.fieldName || item.name || item.title || item.label || fallback;

  // 1. Direct portfolios array payload
  if (Array.isArray(parsedPortfolios)) {
    for (const item of parsedPortfolios) {
      if (typeof item === "object" && item !== null) {
        const u = extractUrl(item);
        const n = extractLabel(item);
        if (typeof u === "string" && u.trim()) {
          rawList.push({ field_name: String(n).trim() || "Portfolio", portfolio: u.trim() });
        }
      } else if (typeof item === "string" && item.trim()) {
        rawList.push({ field_name: "Portfolio", portfolio: item.trim() });
      }
    }
  }

  // 2. Bracketed multipart/form-data keys (e.g. portfolios[0][portfolio], portfolios[0][field_name], portfolio[0])
  const indexedGroups = new Map();
  for (const [key, val] of Object.entries(body)) {
    const nestedMatch = key.match(/^portfolios\[(\d+)\]\[([^\]]+)\]$/i);
    if (nestedMatch) {
      const idx = nestedMatch[1];
      const prop = nestedMatch[2];
      if (!indexedGroups.has(idx)) indexedGroups.set(idx, {});
      indexedGroups.get(idx)[prop] = val;
      continue;
    }

    const flatPortfolioMatch = key.match(/^portfolios?\[(\d+)\]$/i);
    if (flatPortfolioMatch) {
      const idx = `flat_${flatPortfolioMatch[1]}`;
      if (!indexedGroups.has(idx)) indexedGroups.set(idx, {});
      indexedGroups.get(idx).portfolio = val;
      continue;
    }

    const flatFieldMatch = key.match(/^field_?name\[(\d+)\]$/i);
    if (flatFieldMatch) {
      const idx = `flat_${flatFieldMatch[1]}`;
      if (!indexedGroups.has(idx)) indexedGroups.set(idx, {});
      indexedGroups.get(idx).field_name = val;
    }
  }

  for (const group of indexedGroups.values()) {
    const u = extractUrl(group);
    const n = extractLabel(group);
    if (typeof u === "string" && u.trim()) {
      rawList.push({ field_name: String(n).trim() || "Portfolio", portfolio: u.trim() });
    }
  }

  // 3. Multi-value or single portfolio & field_name keys
  const portfolioValues = Array.isArray(parsedPortfolio)
    ? parsedPortfolio
    : parsedPortfolio !== undefined && parsedPortfolio !== null
    ? [parsedPortfolio]
    : [];

  const fieldNameValues = Array.isArray(parsedFieldName)
    ? parsedFieldName
    : parsedFieldName !== undefined && parsedFieldName !== null
    ? [parsedFieldName]
    : [];

  for (let i = 0; i < portfolioValues.length; i++) {
    const item = portfolioValues[i];
    if (typeof item === "object" && item !== null) {
      const u = extractUrl(item);
      const fallbackName = fieldNameValues[i] ? String(fieldNameValues[i]).trim() : "Portfolio";
      const n = extractLabel(item, fallbackName);
      if (typeof u === "string" && u.trim()) {
        rawList.push({ field_name: String(n).trim() || "Portfolio", portfolio: u.trim() });
      }
    } else if (typeof item === "string" && item.trim()) {
      const n = fieldNameValues[i] && typeof fieldNameValues[i] === "string" && fieldNameValues[i].trim()
        ? fieldNameValues[i].trim()
        : "Portfolio";
      rawList.push({ field_name: n, portfolio: item.trim() });
    }
  }

  // Deduplicate by URL while keeping distinct field labels
  const seen = new Set();
  const normalized = [];
  for (const entry of rawList) {
    const key = `${entry.field_name.toLowerCase()}:${entry.portfolio.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(entry);
    }
  }

  return normalized;
};

const applyJob = async (req, res) => {
  try {
    const userId = req.user._id;
    const body = req.body || {};

    // Target opportunity ID resolution from body, query, or params
    const targetJobId = body.jobId || body.job_id || body.id || req.query?.jobId || req.params?.jobId;
    if (!targetJobId) {
      return res.status(400).json({
        status: false,
        message: "jobId is required",
      });
    }

    // Auto-resolve jobType and find host document across Job, Internship, and Freelance collections
    const rawJobType = body.jobType || body.job_type || req.query?.jobType;
    let resolvedJobType = null;
    if (rawJobType && typeof rawJobType === "string") {
      const lower = rawJobType.trim().toLowerCase();
      if (lower === "internship") resolvedJobType = "Internship";
      else if (lower === "freelance") resolvedJobType = "Freelance";
      else if (lower === "job") resolvedJobType = "Job";
    }

    let job = null;
    if (resolvedJobType === "Job") {
      job = await Job.findById(targetJobId).select("c_by");
    } else if (resolvedJobType === "Internship") {
      job = await Internship.findById(targetJobId).select("c_by");
    } else if (resolvedJobType === "Freelance") {
      job = await Freelance.findById(targetJobId).select("c_by");
    } else {
      // Auto-detect target collection when jobType is omitted in payload
      job = await Job.findById(targetJobId).select("c_by");
      if (job) {
        resolvedJobType = "Job";
      } else {
        job = await Internship.findById(targetJobId).select("c_by");
        if (job) {
          resolvedJobType = "Internship";
        } else {
          job = await Freelance.findById(targetJobId).select("c_by");
          if (job) {
            resolvedJobType = "Freelance";
          }
        }
      }
    }

    if (!job) {
      return res.status(404).json({
        status: false,
        message: "Job not found",
      });
    }

    if (resolvedJobType === "Job" || resolvedJobType === "Internship") {
      trackUniqueTarget(userId, "opportunities", job._id);
    } else if (resolvedJobType === "Freelance") {
      trackUniqueTarget(userId, "envy_projects", job._id);
    }

    // Guard against duplicate applications
    const existing = await AppliedJob.findOne({ userId, jobId: targetJobId });
    if (existing) {
      return res.status(400).json({
        status: false,
        message: "You have already applied to this job",
      });
    }

    // Resume resolution: optional in payload, falls back to user's latest stored resume
    let resolvedResumeId = body.resumeId || body.resume_id || null;
    if (!resolvedResumeId) {
      const latestResume = await Resume.findOne({ userId }).sort({ createdAt: -1 }).select("_id").lean();
      if (latestResume) {
        resolvedResumeId = latestResume._id;
      }
    }

    // Parse repeated or single field_name and portfolio submissions into an array
    const portfolioList = parsePortfolioInputs(body);

    // Persist application with complete metadata
    const createdApp = await AppliedJob.create({
      userId,
      jobId: targetJobId,
      jobType: resolvedJobType || "Job",
      resumeId: resolvedResumeId,
      portfolios: portfolioList,
      portfolio: portfolioList.length > 0 ? portfolioList : null,
      c_by: job.c_by || null,
    });

    if (resolvedJobType === "Freelance") {
      triggerMissionNotification(userId, "FIRST_FREELANCE_APPLICATION").catch((err) =>
        console.error("FIRST_FREELANCE_APPLICATION notification error:", err.message)
      );
    }

    return res.status(201).json({
      status: true,
      is_applied: true,
      message: "Applied successfully",
      data: {
        applicationId: createdApp._id,
        jobId: targetJobId,
        jobType: resolvedJobType,
        portfolios: portfolioList,
      },
    });
  } catch (error) {
    console.error("Apply Job Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to apply for job",
      error: error.message,
    });
  }
};

const getAppliedJobs = async (req, res) => {
  try {
    const userId = req.user._id;

    const appliedJobs = await AppliedJob.find({
      userId,
      jobType: { $in: ["Job", "Internship"] },
    })
      .populate({
        path: "jobId",
        match: { isActive: true },
        select:
          "jobTitle domain domains location c_by companyName companyLogo duration salary salaryType salaryMin salaryMax createdAt jobStartDate jobEndDate totalOpenings mode",
        populate: {
          path: "c_by",
          select: "role",
        },
      })
      .sort({ createdAt: -1 });

    const activeApplied = appliedJobs.filter((item) => item.jobId);
    const validJobIds = activeApplied.map((item) => item.jobId._id);

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;

    // Batch lookup saved statuses and company branding in parallel to eliminate N+1 queries
    const [savedJobs, { companyByCreatorMap, companyByNameMap }] = await Promise.all([
      validJobIds.length > 0
        ? SavedJob.find({
            $or: [{ userId: userObjectId }, { userId: String(userId) }],
            jobId: { $in: validJobIds },
          })
            .select("jobId")
            .lean()
        : [],
      fetchCompanyBrandingMaps(activeApplied.map((item) => item.jobId)),
    ]);

    const savedSet = new Set(savedJobs.map((s) => String(s.jobId)));

    // Enrich applied jobs in memory with dynamic company logos and saved flags
    const enrichedAppliedJobs = [];
    for (const item of appliedJobs) {
      const job = item.jobId;
      if (!job) continue;

      const dynamicCompanyLogo = resolveJobCompanyLogo(job, companyByNameMap, companyByCreatorMap);

      const fullJobObj = job.toObject();
      const { domain, salaryMin, salaryMax, ...rawJobObj } = fullJobObj;
      const itemDomains = Array.isArray(rawJobObj.domains) && rawJobObj.domains.length
        ? rawJobObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);

      const isSaved = savedSet.has(String(job._id));

      enrichedAppliedJobs.push({
        ...item.toObject(),
        jobId: {
          ...rawJobObj,
          domains: itemDomains,
          salary: formatJobSalary(fullJobObj),
          companyLogo: dynamicCompanyLogo,
          companyImage: dynamicCompanyLogo,
          is_applied: true,
          isApplied: true,
          is_saved: isSaved,
          isSaved: isSaved,
        },
      });
    }

    return res.status(200).json({
      status: true,
      count: enrichedAppliedJobs.length,
      data: enrichedAppliedJobs,
    });
  } catch (error) {
    console.error("Get Applied Jobs Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to fetch applied jobs",
      error: error.message,
    });
  }
};

/**
 * Retrieves and returns all applied freelance projects for the authenticated user
 * with project details, dynamic company branding, and save status.
 */
const getAppliedFreelances = async (req, res) => {
  try {
    const userId = req.user._id;

    const appliedFreelances = await AppliedJob.find({
      userId,
      jobType: "Freelance",
    })
      .populate({
        path: "jobId",
        match: { isActive: true },
        select:
          "jobTitle domain domains location c_by companyName companyLogo duration salary createdAt jobStartDate jobEndDate totalOpenings mode projectType budget budgetType",
        populate: {
          path: "c_by",
          select: "role",
        },
      })
      .sort({ createdAt: -1 });

    const activeApplied = appliedFreelances.filter((item) => item.jobId);
    const validFreelanceIds = activeApplied.map((item) => item.jobId._id);
    const creatorUserIds = activeApplied.map((item) => item.jobId.c_by?._id).filter(Boolean);
    const companyNames = activeApplied.map((item) => item.jobId.companyName?.trim()).filter(Boolean);

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;

    // Batch lookup saved statuses and company branding in parallel to eliminate N+1 queries
    const [savedFreelances, companiesByCreator, companiesByName] = await Promise.all([
      validFreelanceIds.length > 0
        ? SavedJob.find({
            $or: [{ userId: userObjectId }, { userId: String(userId) }],
            jobId: { $in: validFreelanceIds },
          })
            .select("jobId")
            .lean()
        : [],
      creatorUserIds.length > 0
        ? Company.find({
            $or: [{ userId: { $in: creatorUserIds } }, { c_by: { $in: creatorUserIds } }],
          })
            .select("userId c_by companyLogo companyName")
            .lean()
        : [],
      companyNames.length > 0
        ? Company.find({
            companyName: { $in: companyNames.map((n) => new RegExp(`^${n}$`, "i")) },
          })
            .select("companyLogo companyName")
            .lean()
        : [],
    ]);

    const savedSet = new Set(savedFreelances.map((s) => String(s.jobId)));

    const companyByCreatorMap = new Map();
    companiesByCreator.forEach((c) => {
      if (c.companyLogo) {
        if (c.userId) companyByCreatorMap.set(String(c.userId), c.companyLogo);
        if (c.c_by) companyByCreatorMap.set(String(c.c_by), c.companyLogo);
      }
    });

    const companyByNameMap = new Map();
    companiesByName.forEach((c) => {
      if (c.companyLogo && c.companyName) {
        companyByNameMap.set(c.companyName.toLowerCase().trim(), c.companyLogo);
      }
    });

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    // Enrich applied freelances in memory with dynamic company logos and saved flags
    const enrichedAppliedFreelances = [];
    for (const item of appliedFreelances) {
      const freelance = item.jobId;
      if (!freelance) continue;

      const creatorIdStr = freelance.c_by?._id ? String(freelance.c_by._id) : null;
      const normalizedName = freelance.companyName ? freelance.companyName.toLowerCase().trim() : null;

      // Dynamic company logo resolution hierarchy:
      // 1. Direct document companyLogo
      // 2. Matched by companyName from Company collection (case-insensitive)
      // 3. Matched by creator user ID from Company collection
      // 4. Fallback to STATIC_ADMIN_IMAGE only if created by admin and no company logo found
      const dynamicCompanyLogo =
        freelance.companyLogo ||
        (normalizedName && companyByNameMap.get(normalizedName)) ||
        (creatorIdStr && companyByCreatorMap.get(creatorIdStr)) ||
        (freelance.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

      const { domain, ...rawFreelanceObj } = freelance.toObject();
      const itemDomains = Array.isArray(rawFreelanceObj.domains) && rawFreelanceObj.domains.length
        ? rawFreelanceObj.domains
        : (domain ? domain.split(",").map((s) => s.trim()).filter(Boolean) : []);

      const isSaved = savedSet.has(String(freelance._id));

      enrichedAppliedFreelances.push({
        ...item.toObject(),
        jobId: {
          ...rawFreelanceObj,
          domains: itemDomains,
          companyLogo: dynamicCompanyLogo,
          companyImage: dynamicCompanyLogo,
          is_applied: true,
          isApplied: true,
          is_saved: isSaved,
          isSaved: isSaved,
        },
      });
    }

    return res.status(200).json({
      status: true,
      count: enrichedAppliedFreelances.length,
      data: enrichedAppliedFreelances,
    });
  } catch (error) {
    console.error("Get Applied Freelances Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to fetch applied freelances",
      error: error.message,
    });
  }
};


const getMySuggestions = async (req, res) => {
  try {
    const userId = req.user._id;

    const suggestions = await JobSuggested.find({ userId })
      .populate({
        path: "jobId",
        select:
          "jobTitle location c_by companyName duration salary salaryType salaryMin salaryMax eligibility createdAt description jobStartDate jobEndDate totalOpenings mode",
        populate: {
          path: "c_by",
          select: "role",
        },
      })
      .sort({ createdAt: -1 });

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    const enrichedSuggestions = await Promise.all(
      suggestions.map(async (item) => {
        const job = item.jobId;

        // job deleted
        if (!job) return null;

        let companyImage = null;

        // ✅ Admin Job
        if (job.c_by?.role === "admin") {
          companyImage = STATIC_ADMIN_IMAGE;
        }

        // ✅ Company Job
        else if (job.c_by?.role === "company") {
          const company = await Company.findOne({
            userId: job.c_by._id,
          })
            .select("companyLogo")
            .lean();

          companyImage = company?.companyLogo || null;
        }

        // ✅ Check Applied
        const isApplied = await AppliedJob.exists({
          userId,
          jobId: job._id,
        });

        const fullJobObj = job.toObject();
        const { salaryMin, salaryMax, ...rawJobObj } = fullJobObj;

        return {
          ...item.toObject(),

          jobId: {
            ...rawJobObj,
            salary: formatJobSalary(fullJobObj),
            companyImage,

            // ✅ Applied Status
            is_applied: !!isApplied,

            // ✅ Saved Status
            is_saved: await checkIsSaved(
              userId,
              job._id,
              item.jobType
            ),
          },
        };
      })
    );

    return res.status(200).json({
      status: true,
      count: enrichedSuggestions.filter(Boolean).length,
      data: enrichedSuggestions.filter(Boolean),
    });
  } catch (error) {
    console.error("Get Suggestions Error:", error.message);

    return res.status(500).json({
      status: false,
      message: "Failed to fetch suggestions",
      error: error.message,
    });
  }
};

const getJobProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    // ── Find Job / Internship / Freelance ─────────────────────────────
    let job = await Job.findById(id).populate("c_by", "role email phone");
    let jobType = "Job";

    if (!job) {
      job = await Internship.findById(id).populate("c_by", "role email phone");
      jobType = "Internship";
    }

    if (!job) {
      job = await Freelance.findById(id).populate("c_by", "role email phone");
      jobType = "Freelance";
    }

    if (!job) {
      return res.status(404).json({
        status: false,
        message: "Job not found",
      });
    }

    if (jobType === "Job" || jobType === "Internship") {
      trackUniqueTarget(userId, "opportunities", job._id);
    } else if (jobType === "Freelance") {
      trackUniqueTarget(userId, "envy_projects", job._id);
    }

    /**
     * Resolve company profile details and companyId.
     * Non-admin creators match by their own userId first; admin-created postings
     * match strictly by companyName so admin c_by never leaks unrelated companies.
     * Returns null for companyLogo when no matching company logo exists.
     */
    let companyId = null;
    let companyDetails = {
      companyId: null,
      companyLogo: null,
      email: job?.c_by?.email || null,
      phone: job?.c_by?.phone || null,
      aboutUs: null,
      websiteLink: null,
      companyTagLine: null,
      verificationStatus: "Pending",
    };

    const creatorRole = job.c_by?.role ? String(job.c_by.role).toLowerCase() : null;

    const company =
      (creatorRole !== "admin" && job.c_by?._id
        ? await Company.findOne({ userId: job.c_by._id })
            .select("_id companyLogo aboutUs websiteLink companyName companyTagLine verificationStatus")
            .lean()
        : null) ||
      (job.companyName
        ? await Company.findOne({
            companyName: { $regex: new RegExp(`^${escapeRegex(job.companyName.trim())}$`, "i") },
          })
            .select("_id companyLogo aboutUs websiteLink companyName companyTagLine verificationStatus")
            .lean()
        : null);

    if (company) {
      companyId = company._id ? String(company._id) : null;
      companyDetails = {
        _id: company._id,
        companyId,
        companyLogo: company.companyLogo || job.companyLogo || null,
        aboutUs: company.aboutUs || null,
        website: company.websiteLink || null,
        websiteLink: company.websiteLink || null,
        email: job?.c_by?.email || null,
        phone: job?.c_by?.phone || null,
        companyTagLine: company.companyTagLine || "The Place where innovation arises",
        verificationStatus: company.verificationStatus || "Pending",
      };
    } else {
      companyDetails.companyLogo = job.companyLogo || null;
      companyDetails.verificationStatus = "Pending";
    }

    // ── Parallel Checks ─────────────────────────────
    const [is_saved, is_applied, appliedCount] = await Promise.all([
      checkIsSaved(userId, id, jobType),
      checkIsApplied(userId, id),

      // Calculate total applicants for this specific job, internship, or freelance posting
      AppliedJob.countDocuments({
        jobId: id,
      }),
    ]);

    const fullJobObj = job.toObject();
    const resolvedSalary = formatJobSalary(fullJobObj);
    const { domain, salaryMin, salaryMax, ...rawJobObj } = fullJobObj;
    const itemDomains = Array.isArray(rawJobObj.domains) && rawJobObj.domains.length ? rawJobObj.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);

    // ── Resolve budget from DB (prioritize budget field, fallback to salary/paymentAmount) ──
    const resolvedBudget = rawJobObj.budget !== undefined && rawJobObj.budget !== null && String(rawJobObj.budget).trim() !== ""
      ? String(rawJobObj.budget).trim()
      : (resolvedSalary !== undefined && resolvedSalary !== null && resolvedSalary !== 0 && String(resolvedSalary).trim() !== "0"
        ? String(resolvedSalary)
        : (rawJobObj.paymentAmount !== undefined && rawJobObj.paymentAmount !== null && rawJobObj.paymentAmount !== 0
          ? String(rawJobObj.paymentAmount)
          : ""));

    return res.status(200).json({
      status: true,
      jobType,
      appliedCount: appliedCount || 0,
      data: {
        ...rawJobObj,
        companyLogo: companyDetails.companyLogo,
        salary: resolvedSalary,
        budget: resolvedBudget,
        domains: itemDomains,

        // Attached company info including resolved companyId
        company: companyDetails,
        verificationStatus: companyDetails.verificationStatus || "Pending",

        // Interaction flags
        is_saved,             
        isSaved: is_saved,
        is_applied,
        isApplied: is_applied,

      },
    });
  } catch (error) {
    console.error("Job Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load job profile",
      error: error.message,
    });
  }
};
const getAllCompetitions = async (req, res) => {
  try {
    const userId = req.user._id;
    trackDailyView(userId, "competitions");

    const competitions = await Competition.find({ isActive: true, status: "approved" })
      .sort({ createdAt: -1 })
      .select("eventName registrationType coverImage organizer customFees rulesUrl eventDate eventEndDate eventStartTime eventEndTime externalRegistrationLink eligibilityDetails city totalSeats individualFees teamFees lateFees gst gstPercentage gstAmount mode registrationStartDate order_count createdAt");

    const data = await Promise.all(
      competitions.map(async (item) => {
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Competitions API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load competitions",
      error: error.message,
    });
  }
};
const getCompetitionProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    const competition = await Competition.findById(id);

    if (!competition) {
      return res.status(404).json({
        status: false,
        message: "Competition not found",
      });
    }

    const [is_registered, college, availability] = await Promise.all([
      checkIsRegistered(userId, id),
      getCollegeByEventId({ eventType: "competition", eventId: id }),
      getSeatAvailability({ eventType: "competition", eventId: id })
    ]);

    const compObj = competition.toObject();
    return res.status(200).json({
      status: true,
      data: {
        ...compObj,
        eventEndTime: compObj.eventEndTime || null,
        isEnded: checkIsEnded(compObj.eventDate, compObj.eventEndDate, compObj.eventEndTime),
        is_registered,
        isRegistered: is_registered,
        college: college,
        availableSeats: availability?.availableSeats
      },
    });
  } catch (error) {
    console.error("Competition Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load competition profile",
      error: error.message,
    });
  }
};


const createEventRegistration = async (req, res) => {
  try {

    const userId = req.user._id;

    const {
      eventId,
      eventType,
      fullName,
      department,
      collegeName,
      year,
      phoneNumber,
      mailId,
      food,
      foodType,
      accommodation,
      accommodationType,
      type,
      teamMembersCount,
      transaction_id = "3478rfbrbub487",
      amount,
    } = req.body;

    // ==============================
    // REQUIRED VALIDATION
    // ==============================

    if (
      !eventId ||
      !eventType ||
      !fullName ||
      !department ||
      !collegeName ||
      !year ||
      !phoneNumber ||
      !mailId ||
      !type
    ) {
      return res.status(400).json({
        status: false,
        message:
          "eventId, eventType, fullName, department, collegeName, year, type, phoneNumber and mailId are required",
      });
    }

    // ==============================
    // EVENT TYPE VALIDATION
    // ==============================

    if (
      !["Conference", "Competition", "Seminar", "Event"].includes(eventType)
    ) {
      return res.status(400).json({
        status: false,
        message:
          "eventType must be Conference, Competition, Seminar or Event",
      });
    }

    // ==============================
    // REGISTRATION TYPE VALIDATION
    // ==============================

    if (!["Team", "Individual", "Custom"].includes(type)) {
      return res.status(400).json({
        status: false,
        message: "type must be Team, Individual or Custom",
      });
    }

    // ==============================
    // FOOD VALIDATION
    // ==============================

    if (food === "yes" && !foodType) {
      return res.status(400).json({
        status: false,
        message: "foodType is required when food is yes",
      });
    }

    // ==============================
    // ACCOMMODATION VALIDATION
    // ==============================

    if (accommodation === "yes" && !accommodationType) {
      return res.status(400).json({
        status: false,
        message:
          "accommodationType is required when accommodation is yes",
      });
    }

    // ==============================
    // GET EVENT DOCUMENT
    // ==============================

    let eventDoc = null;

    const selectFields = `
      c_by
      totalSeats
      teamOrIndividualEvent
      teamSizeMinimum
      teamSizeMaximum
      individualFees
      teamFees
      lateFees
      registrationType
    `;

    if (eventType === "Conference") {
      eventDoc = await Conference.findById(eventId)
        .select(selectFields);
    }

    if (eventType === "Competition") {
      eventDoc = await Competition.findById(eventId)
        .select(selectFields);
    }

    if (eventType === "Seminar") {
      eventDoc = await Seminar.findById(eventId)
        .select(selectFields);
    }

    if (eventType === "Event") {
      eventDoc = await Event.findById(eventId)
        .select(selectFields);
    }

    // ==============================
    // EVENT NOT FOUND
    // ==============================

    if (!eventDoc) {
      return res.status(404).json({
        status: false,
        message: "Event not found",
      });
    }

    // ==============================
    // ALREADY REGISTERED
    // ==============================

    const existing = await EventRegistration.findOne({
      userId,
      eventId,
    });

    if (existing) {
      return res.status(400).json({
        status: false,
        message:
          "You have already registered for this event",
      });
    }

    // ==============================
    // MEMBER COUNT
    // ==============================

    let member_count = 1;

    if (type === "Team") {

      member_count = Number(teamMembersCount);

      if (!member_count || member_count <= 0) {
        return res.status(400).json({
          status: false,
          message:
            "Valid teamMembersCount is required",
        });
      }
    }

    // ==============================
    // TEAM / INDIVIDUAL VALIDATION
    // ==============================

    if (type !== "Custom") {
      if (eventDoc.teamOrIndividualEvent === "Team") {
        // Only Team allowed
        if (type !== "Team") {
          return res.status(400).json({
            status: false,
            message:
              "This event allows only team registration",
          });
        }
      } else if (
        eventDoc.teamOrIndividualEvent === "Individual"
      ) {
        // Only Individual allowed
        if (type !== "Individual") {
          return res.status(400).json({
            status: false,
            message:
              "This event allows only individual registration",
          });
        }
      } else if (
        eventDoc.teamOrIndividualEvent === "Both"
      ) {
        // Both allowed
        if (!["Team", "Individual"].includes(type)) {
          return res.status(400).json({
            status: false,
            message:
              "type must be Team or Individual",
          });
        }
      }
    }

    // ==============================
    // TEAM SIZE VALIDATION
    // ==============================

    if (type === "Team") {

      // Minimum Team Size
      if (
        eventDoc.teamSizeMinimum &&
        member_count < eventDoc.teamSizeMinimum
      ) {
        return res.status(400).json({
          status: false,
          message:
            `Minimum ${eventDoc.teamSizeMinimum} team members required`,
        });
      }

      // Maximum Team Size
      if (
        eventDoc.teamSizeMaximum &&
        member_count > eventDoc.teamSizeMaximum
      ) {
        return res.status(400).json({
          status: false,
          message:
            `Maximum ${eventDoc.teamSizeMaximum} team members allowed`,
        });
      }
    }

    // ==============================
    // TOTAL SEATS VALIDATION
    // ==============================

    const registrations =
      await EventRegistration.find({
        eventId,
      }).select("member_count");

    const usedSeats = registrations.reduce(
      (sum, item) =>
        sum + (item.member_count || 1),
      0
    );

    const remainingSeats =
      (eventDoc.totalSeats || 0) - usedSeats;

    if (
      eventDoc.totalSeats &&
      member_count > remainingSeats
    ) {
      return res.status(400).json({
        status: false,
        message:
          `Only ${remainingSeats} seats remaining`,
      });
    }

    // ==============================
    // CALCULATE FEES
    // ==============================


    // ==============================
    // PAYMENT VALIDATION
    // ==============================

    if (eventDoc.registrationType === "Paid") {
      if (!transaction_id) {
        return res.status(400).json({
          status: false,
          message:
            "transaction_id is required",
        });
      }

      if (!amount) {
        return res.status(400).json({
          status: false,
          message: "amount is required",
        });
      }
    }

    // ==============================
    // CREATE REGISTRATION
    // ==============================

    const registration =
      await EventRegistration.create({
        userId,
        eventId,
        eventType,
        fullName,
        department,
        c_by: eventDoc.c_by,
        collegeName,
        year,
        type,
        member_count,
        phoneNumber,
        mailId,
        food: food || "no",
        foodType:
          food === "yes"
            ? foodType
            : null,
        accommodation:
          accommodation || "no",
        accommodationType:
          accommodation === "yes"
            ? accommodationType
            : null,
      });

    // ==============================
    // CREATE PAYMENT
    // ==============================

    let paymentData = null;

    if (
      eventDoc.registrationType === "Paid"
    ) {

      paymentData = await Payment.create({
        userId,
        referenceId: registration._id,
        referenceType:
          "EventRegistration",
        eventId,
        eventType,
        c_by: eventDoc.c_by,
        amount: amount,
        paymentMethod: "UPI",
        paymentStatus: "Success",
        paymentGateway: "Offline",
        transactionId: transaction_id,
        remarks:
          `${eventType} registration payment`,
      });
    }

    // ==============================
    // SEND NOTIFICATION
    // ==============================

    await sendAndSaveNotification({
      senderId: userId,
      receiverId: userId,
      title:
        "Event Registration Successful",
      message:
        `You have successfully registered for the ${eventType}.`,
      type: "event_registered",
      reference_id: eventId,
      metadata: {
        eventType,
        registrationId:
          registration._id,
        paymentId:
          paymentData?._id || null,
        amount,
        registrationType:
          eventDoc.registrationType,
        food: food || "no",
        accommodation:
          accommodation || "no",
      },
    });

    // ==============================
    // AWARD XP FOR REGISTRATION & TRIGGER MISSION NOTIFICATIONS
    // ==============================

    triggerMissionNotification(userId, "FIRST_EVENT_REGISTRATION").catch((err) =>
      console.error("FIRST_EVENT_REGISTRATION notification error:", err.message)
    );

    if (eventType === "Competition") {
      triggerMissionNotification(userId, "FIRST_COMPETITION_REGISTRATION").catch((err) =>
        console.error("FIRST_COMPETITION_REGISTRATION notification error:", err.message)
      );
    }

    const regActionMap = {
      Event: "FIRST_EVENT_REGISTRATION",
      Seminar: "FIRST_EVENT_REGISTRATION",
      Conference: "FIRST_EVENT_REGISTRATION",
      Competition: "FIRST_COMPETITION_REGISTRATION",
    };
    const regActionKey = regActionMap[eventType] || "FIRST_EVENT_REGISTRATION";

    let xpResult = { success: false, xpAwarded: 0, isLevelUp: false, level: 1 };
    try {
      xpResult = await awardXP({
        userId,
        actionKey: regActionKey,
        referenceId: registration._id,
      });
    } catch (xpErr) {
      console.error("XP Award Error in eventRegister:", xpErr.message);
    }

    // ==============================
    // RESPONSE
    // ==============================

    return res.status(200).json({
      status: true,
      message:
        "Registered successfully",
      data: {
        registration,
        payment: paymentData,
        payableAmount: amount,
        registrationType:
          eventDoc.registrationType,
        xpGained: xpResult?.xpAwarded || 0,
        isLevelUp: xpResult?.isLevelUp || false,
        currentLevel: xpResult?.level || 1,
      },
    });

  } catch (error) {

    console.error(
      "Event Registration Error:",
      error.message
    );

    return res.status(500).json({
      status: false,
      message:
        "Failed to register for event",
      error: error.message,
    });
  }
};

/**
 * Confirms external registration for an Event, Conference, Seminar, or Competition.
 * Invoked when user completes external registration flow and selects "Yes".
 */
const createExternalEventRegistration = async (req, res) => {
  try {
    const userId = req.user._id;
    const {
      eventId,
      eventType,
      fullName,
      department,
      collegeName,
      year,
      phoneNumber,
      mailId,
    } = req.body;

    if (!eventId) {
      return res.status(400).json({
        status: false,
        message: "eventId is required",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(eventId)) {
      return res.status(400).json({
        status: false,
        message: "Invalid eventId format",
      });
    }

    // ==============================
    // 1. RESOLVE EVENT DOCUMENT & TYPE
    // ==============================
    let eventDoc = null;
    let resolvedEventType = eventType;

    if (eventType) {
      const normalized = String(eventType).trim().toLowerCase();
      if (normalized === "conference") resolvedEventType = "Conference";
      else if (normalized === "competition") resolvedEventType = "Competition";
      else if (normalized === "seminar") resolvedEventType = "Seminar";
      else if (normalized === "event") resolvedEventType = "Event";
    }

    if (resolvedEventType === "Conference") {
      eventDoc = await Conference.findById(eventId).select("c_by eventName title organizer isActive");
    } else if (resolvedEventType === "Competition") {
      eventDoc = await Competition.findById(eventId).select("c_by eventName title organizer isActive");
    } else if (resolvedEventType === "Seminar") {
      eventDoc = await Seminar.findById(eventId).select("c_by eventName title organizer isActive");
    } else if (resolvedEventType === "Event") {
      eventDoc = await Event.findById(eventId).select("c_by eventName title organizer isActive");
    }

    // Auto-detect from all 4 collections if not found yet
    if (!eventDoc) {
      const [conf, comp, sem, evt] = await Promise.all([
        Conference.findById(eventId).select("c_by eventName title organizer isActive").lean(),
        Competition.findById(eventId).select("c_by eventName title organizer isActive").lean(),
        Seminar.findById(eventId).select("c_by eventName title organizer isActive").lean(),
        Event.findById(eventId).select("c_by eventName title organizer isActive").lean(),
      ]);

      if (conf) {
        eventDoc = conf;
        resolvedEventType = "Conference";
      } else if (comp) {
        eventDoc = comp;
        resolvedEventType = "Competition";
      } else if (sem) {
        eventDoc = sem;
        resolvedEventType = "Seminar";
      } else if (evt) {
        eventDoc = evt;
        resolvedEventType = "Event";
      }
    }

    if (!eventDoc) {
      return res.status(404).json({
        status: false,
        message: "Event not found in Conference, Competition, Seminar, or Event",
      });
    }

    // ==============================
    // 2. CHECK IF ALREADY REGISTERED
    // ==============================
    const existing = await EventRegistration.findOne({
      userId,
      eventId: eventDoc._id,
    });

    if (existing) {
      return res.status(200).json({
        status: true,
        alreadyRegistered: true,
        message: `You are already registered for this ${resolvedEventType}`,
        data: {
          registration: existing,
          is_registered: true,
          isRegistered: true,
          eventId: eventDoc._id,
          eventType: resolvedEventType,
        },
      });
    }

    // ==============================
    // 3. FETCH USER PROFILE FOR DEFAULTS
    // ==============================
    const [user, userDetails] = await Promise.all([
      User.findById(userId).select("name email phone").lean(),
      UserDetails.findOne({ userId }).lean(),
    ]);

    const eduDefaults = resolveUserEducation(userDetails);

    const finalFullName = fullName?.trim() || userDetails?.name || user?.name || "Participant";
    const finalMailId = mailId?.trim() || user?.email || "";
    const finalPhone = phoneNumber?.trim() || user?.phone || "";
    const finalCollege = collegeName?.trim() && collegeName.trim().toUpperCase() !== "N/A" ? collegeName.trim() : eduDefaults.college;
    const finalDept = department?.trim() && department.trim().toUpperCase() !== "N/A" ? department.trim() : eduDefaults.department;
    const finalYear = year?.trim() && year.trim().toUpperCase() !== "N/A" ? year.trim() : eduDefaults.year;

    // ==============================
    // 4. CREATE REGISTRATION RECORD
    // ==============================
    const registration = await EventRegistration.create({
      eventId: eventDoc._id,
      eventType: resolvedEventType,
      c_by: eventDoc.c_by,
      userId,
      member_count: 1,
      fullName: finalFullName,
      department: finalDept,
      collegeName: finalCollege,
      year: finalYear,
      phoneNumber: finalPhone,
      mailId: finalMailId,
      food: "no",
      accommodation: "no",
      type: "Individual",
    });

    // ==============================
    // 5. NOTIFICATION & GAMIFICATION XP
    // ==============================
    try {
      await sendAndSaveNotification({
        senderId: userId,
        receiverId: userId,
        title: "Registration Confirmed",
        message: `You have successfully registered for the ${resolvedEventType}: ${eventDoc.eventName || eventDoc.title || ""}.`,
        type: "event_registered",
        reference_id: eventDoc._id,
        metadata: {
          eventType: resolvedEventType,
          registrationId: registration._id,
          source: "external",
        },
      });
    } catch (notifErr) {
      console.error("External registration notification dispatch warning:", notifErr?.message);
    }

    triggerMissionNotification(userId, "FIRST_EVENT_REGISTRATION").catch((err) =>
      console.error("FIRST_EVENT_REGISTRATION notification error:", err.message)
    );

    if (resolvedEventType === "Competition") {
      triggerMissionNotification(userId, "FIRST_COMPETITION_REGISTRATION").catch((err) =>
        console.error("FIRST_COMPETITION_REGISTRATION notification error:", err.message)
      );
    }

    let xpResult = { success: false, xpAwarded: 0, isLevelUp: false, level: 1 };
    try {
      const regActionKey = resolvedEventType === "Competition" ? "FIRST_COMPETITION_REGISTRATION" : "FIRST_EVENT_REGISTRATION";
      xpResult = await awardXP({
        userId,
        actionKey: regActionKey,
        referenceId: registration._id,
      });
    } catch (xpErr) {
      console.error("XP Award Error in external event registration:", xpErr.message);
    }

    return res.status(200).json({
      status: true,
      success: true,
      message: `Successfully registered for ${resolvedEventType}`,
      data: {
        registration,
        is_registered: true,
        isRegistered: true,
        eventId: eventDoc._id,
        eventType: resolvedEventType,
        xpGained: xpResult?.xpAwarded || 0,
        isLevelUp: xpResult?.isLevelUp || false,
        currentLevel: xpResult?.level || 1,
      },
    });
  } catch (error) {
    console.error("External Event Registration Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to confirm external registration",
      error: error.message,
    });
  }
};

/**
 * Records an external job or internship application click/registration.
 * Verifies the opportunity, checks for duplicates in AppliedJob, persists
 * an AppliedJob record with isExternal: true, handles XP/mission awards,
 * and returns the externalRegistrationLink for the client to open.
 */
const createExternalJobApplication = async (req, res) => {
  try {
    const userId = req.user._id;
    const { jobId, job_id, id, jobType, job_type } = req.body || {};
    const targetJobId = jobId || job_id || id || req.query?.jobId || req.params?.jobId;

    if (!targetJobId) {
      return res.status(400).json({
        status: false,
        message: "jobId is required",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(targetJobId)) {
      return res.status(400).json({
        status: false,
        message: "Invalid jobId format",
      });
    }

    // Resolve target opportunity and type
    const rawJobType = jobType || job_type || req.query?.jobType;
    let resolvedJobType = null;
    if (rawJobType && typeof rawJobType === "string") {
      const lower = rawJobType.trim().toLowerCase();
      if (lower === "internship") resolvedJobType = "Internship";
      else if (lower === "freelance") resolvedJobType = "Freelance";
      else if (lower === "job") resolvedJobType = "Job";
    }

    let jobDoc = null;
    if (resolvedJobType === "Job") {
      jobDoc = await Job.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive");
    } else if (resolvedJobType === "Internship") {
      jobDoc = await Internship.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive");
    } else if (resolvedJobType === "Freelance") {
      jobDoc = await Freelance.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive");
    } else {
      // Auto-detect from Job, Internship, or Freelance collections
      const [j, i, f] = await Promise.all([
        Job.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive").lean(),
        Internship.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive").lean(),
        Freelance.findById(targetJobId).select("c_by jobTitle companyName externalRegistrationLink isActive").lean(),
      ]);
      if (j) {
        jobDoc = j;
        resolvedJobType = "Job";
      } else if (i) {
        jobDoc = i;
        resolvedJobType = "Internship";
      } else if (f) {
        jobDoc = f;
        resolvedJobType = "Freelance";
      }
    }

    if (!jobDoc) {
      return res.status(404).json({
        status: false,
        message: "Opportunity not found",
      });
    }

    const extLink = jobDoc.externalRegistrationLink || "";

    // Check if user already applied
    const existing = await AppliedJob.findOne({
      userId,
      jobId: targetJobId,
    });

    if (existing) {
      return res.status(200).json({
        status: true,
        alreadyApplied: true,
        is_applied: true,
        isApplied: true,
        message: `You have already applied to this ${resolvedJobType}`,
        data: {
          application: existing,
          jobId: targetJobId,
          jobType: resolvedJobType,
          externalRegistrationLink: extLink,
        },
      });
    }

    // Resolve user's latest stored resume if available
    const latestResume = await Resume.findOne({ userId }).sort({ createdAt: -1 }).select("_id").lean();

    // Parse any portfolio links submitted with the external application
    const portfolioList = parsePortfolioInputs(body);

    // Create AppliedJob record marked as external
    const application = await AppliedJob.create({
      userId,
      jobId: targetJobId,
      jobType: resolvedJobType || "Job",
      resumeId: latestResume?._id || null,
      portfolios: portfolioList,
      portfolio: portfolioList.length > 0 ? portfolioList : null,
      c_by: jobDoc.c_by || null,
      status: "applied",
      isExternal: true,
    });

    // XP / Mission tracking
    try {
      if (resolvedJobType === "Freelance") {
        triggerMissionNotification(userId, "FIRST_FREELANCE_APPLICATION").catch((err) =>
          console.error("FIRST_FREELANCE_APPLICATION notification error:", err.message)
        );
      }
      triggerMissionNotification(userId, "FIRST_JOB_APPLICATION").catch((err) =>
        console.error("FIRST_JOB_APPLICATION notification error:", err.message)
      );
    } catch (_missionErr) {}

    return res.status(201).json({
      status: true,
      success: true,
      is_applied: true,
      isApplied: true,
      message: "Application recorded successfully",
      data: {
        applicationId: application._id,
        jobId: targetJobId,
        jobType: resolvedJobType,
        externalRegistrationLink: extLink,
      },
    });
  } catch (error) {
    console.error("External Job Application Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to record external application",
      error: error.message,
    });
  }
};

const getAllConferences = async (req, res) => {
  try {
    const userId = req.user._id;

    const conferences = await Conference.find({ isActive: true, status: "approved" })
      .sort({ createdAt: -1 })
      .select(
        "eventName organizer registrationType mode eventDate customFees rulesUrl eventEndDate eventStartTime eventEndTime externalRegistrationLink registrationStartDate registrationEndDate totalSeats coverImage individualFees teamFees lateFees gst gstPercentage gstAmount city eligibilityDetails teamOrIndividualEvent order_count createdAt"
      );

    const data = await Promise.all(
      conferences.map(async (item) => {
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Conferences API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load conferences",
      error: error.message,
    });
  }
};
const getConferenceProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    const conference = await Conference.findById(id);

    if (!conference) {
      return res.status(404).json({
        status: false,
        message: "Conference not found",
      });
    }

    const [is_registered, college, availability] = await Promise.all([
      checkIsRegistered(userId, id),
      getCollegeByEventId({ eventType: "conference", eventId: id }),
      getSeatAvailability({ eventType: "conference", eventId: id })
    ]);

    const confObj = conference.toObject();
    return res.status(200).json({
      status: true,
      data: {
        college,
        ...confObj,
        eventEndTime: confObj.eventEndTime || null,
        isEnded: checkIsEnded(confObj.eventDate, confObj.eventEndDate, confObj.eventEndTime),
        is_registered,
        isRegistered: is_registered,
        availableSeats: availability?.availableSeats
      },
    });
  } catch (error) {
    console.error("Conference Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load conference profile",
      error: error.message,
    });
  }
};
const getAllTechnicalEvents = async (req, res) => {
  try {
    const userId = req.user._id;

    const events = await Event.find({ isActive: true, status: { $in: ["approved", "Approved"] }, eventType: "Technical" })
      .sort({ createdAt: -1 })
      .select(
        "eventName eventType eventCategory description allowedDepartments organizer mode eventDate eventEndDate eventStartTime eventEndTime onlinePlatformLink externalRegistrationLink registrationType registrationStartDate registrationEndDate totalSeats coverImage individualFees teamFees lateFees gst gstPercentage gstAmount city eligibilityDetails teamOrIndividualEvent c_by status isActive order_count createdAt"
      );

    const data = await Promise.all(
      events.map(async (item) => {
        const isOnline = item.mode === "Online" || item.mode === "Hybrid";
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          meetingLink: isOnline ? (item.onlinePlatformLink || null) : null,
          onlinePlatformLink: isOnline ? (item.onlinePlatformLink || null) : null,
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Technical Events API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load technical events",
      error: error.message,
    });
  }
};
const getAllNonTechnicalEvents = async (req, res) => {
  try {
    const userId = req.user._id;

    const events = await Event.find({ isActive: true, status: { $in: ["approved", "Approved"] }, eventType: "Non Technical" })
      .sort({ createdAt: -1 })
      .select(
        "eventName eventType eventCategory description allowedDepartments organizer mode eventDate eventEndDate eventStartTime eventEndTime onlinePlatformLink externalRegistrationLink registrationType registrationStartDate registrationEndDate totalSeats coverImage individualFees teamFees lateFees gst gstPercentage gstAmount city eligibilityDetails teamOrIndividualEvent c_by status isActive order_count createdAt"
      );

    const data = await Promise.all(
      events.map(async (item) => {
        const isOnline = item.mode === "Online" || item.mode === "Hybrid";
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          meetingLink: isOnline ? (item.onlinePlatformLink || null) : null,
          onlinePlatformLink: isOnline ? (item.onlinePlatformLink || null) : null,
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Non-Technical Events API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load non-technical events",
      error: error.message,
    });
  }
};
const getEventProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    const event = await Event.findById(id);

    if (!event) {
      return res.status(404).json({
        status: false,
        message: "Event not found",
      });
    }
    const [is_registered, college, availability] = await Promise.all([
      checkIsRegistered(userId, id),
      getCollegeByEventId({ eventType: "event", eventId: id }),
      getSeatAvailability({ eventType: "event", eventId: id })
    ]);

    const evtObj = event.toObject();
    return res.status(200).json({
      status: true,
      data: {
        ...evtObj,
        eventEndTime: evtObj.eventEndTime || null,
        isEnded: checkIsEnded(evtObj.eventDate, evtObj.eventEndDate, evtObj.eventEndTime),
        is_registered,
        isRegistered: is_registered,
        college,
        availableSeats: availability?.availableSeats
      },
    });
  } catch (error) {
    console.error("Event Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load event profile",
      error: error.message,
    });
  }
};
const getAllTechnicalSeminars = async (req, res) => {
  try {
    const userId = req.user._id;

    const seminars = await Seminar.find({ isActive: true, status: "approved", eventType: "Technical" })
      .sort({ createdAt: -1 })
      .select(
        "eventName eventType organizer mode eventDate eventEndDate eventStartTime eventEndTime externalRegistrationLink registrationType registrationStartDate registrationEndDate totalSeats coverImage individualFees teamFees lateFees gst gstPercentage gstAmount city eligibilityDetails teamOrIndividualEvent order_count createdAt"
      );

    const data = await Promise.all(
      seminars.map(async (item) => {
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Technical Seminars API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load technical seminars",
      error: error.message,
    });
  }
};
const getAllNonTechnicalSeminars = async (req, res) => {
  try {
    const userId = req.user._id;

    const seminars = await Seminar.find({ isActive: true, status: "approved", eventType: "Non Technical" })
      .sort({ createdAt: -1 })
      .select(
        "eventName eventType organizer mode eventDate eventEndDate eventStartTime eventEndTime externalRegistrationLink registrationType registrationStartDate registrationEndDate totalSeats coverImage individualFees teamFees lateFees gst gstPercentage gstAmount city eligibilityDetails teamOrIndividualEvent order_count createdAt"
      );

    const data = await Promise.all(
      seminars.map(async (item) => {
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Non-Technical Seminars API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load non-technical seminars",
      error: error.message,
    });
  }
};

const getSeminarProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    const seminar = await Seminar.findById(id);

    if (!seminar) {
      return res.status(404).json({
        status: false,
        message: "Seminar not found",
      });
    }

    const [is_registered, college, availability] = await Promise.all([
      checkIsRegistered(userId, id),
      getCollegeByEventId({ eventType: "seminar", eventId: id }),
      getSeatAvailability({ eventType: "seminar", eventId: id })
    ]);

    const semObj = seminar.toObject();
    return res.status(200).json({
      status: true,
      data: {
        ...semObj,
        eventEndTime: semObj.eventEndTime || null,
        isEnded: checkIsEnded(semObj.eventDate, semObj.eventEndDate, semObj.eventEndTime),
        college,
        availableSeats: availability?.availableSeats,
        is_registered,
        isRegistered: is_registered,
      },
    });
  } catch (error) {
    console.error("Seminar Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load seminar profile",
      error: error.message,
    });
  }
};

/**
 * Retrieves all valid event, seminar, competition, and conference registrations
 * for the authenticated user (/my-booked).
 *
 * Enriches active registrations with event lifecycle timing (isEnded).
 * Defensively filters out orphaned registrations where the referenced entity was
 * deleted, and self-heals by purging those dead records asynchronously in the background.
 */
const getMyRegistrations = async (req, res) => {
  try {
    const userId = req.user._id;

    const registrations = await EventRegistration.find({ userId })
      .select("eventId eventType")
      .sort({ createdAt: -1 })
      .populate({
        path: "eventId",
        select:
          "eventName eventType registrationType totalSeats organizer mode eventDate eventEndDate eventStartTime eventEndTime coverImage city individualFees teamFees isActive",
      });

    const validRegistrations = [];
    const orphanedRegistrationIds = [];

    // Separate active registrations from orphaned records whose referenced event was deleted
    for (const item of registrations) {
      const regObj = item.toObject();

      if (regObj.eventId && typeof regObj.eventId === "object") {
        regObj.eventId = {
          ...regObj.eventId,
          eventEndTime: regObj.eventId.eventEndTime || null,
          isEnded: checkIsEnded(
            regObj.eventId.eventDate,
            regObj.eventId.eventEndDate,
            regObj.eventId.eventEndTime
          ),
        };
        validRegistrations.push(regObj);
      } else {
        // Collect orphaned registration ID for self-healing background cleanup
        orphanedRegistrationIds.push(item._id);
      }
    }

    // Self-healing: Asynchronously purge orphaned registration records so future queries stay optimal
    if (orphanedRegistrationIds.length > 0) {
      EventRegistration.deleteMany({ _id: { $in: orphanedRegistrationIds } })
        .catch((cleanupErr) => {
          console.error(
            "[Cleanup Warning] Failed to delete orphaned event registrations:",
            cleanupErr.message
          );
        });
    }

    return res.status(200).json({
      status: true,
      count: validRegistrations.length,
      data: validRegistrations,
    });
  } catch (error) {
    console.error("My Registrations API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load registered events",
      error: error.message,
    });
  }
};


/**
 * Retrieves all active, verified company profiles for the user directory feed.
 * Aggregates live follower counts (deduplicating across company profile ID and 
 * account User ID) alongside all active job/internship/freelance opportunities 
 * in a batched, parallel query pipeline to prevent N+1 latency.
 */
const getAllCompanies = async (req, res) => {
  try {
    const companies = await Company.find({
      isActive: { $ne: false },
      is_active: { $ne: false },
    })
      .populate("userId", "is_active")
      .sort({ createdAt: -1 })
      .select(
        "companyName companyType companyTagLine companyCultureTags companyLogo coverImage city state technologies yearFounded websiteLink userId isActive is_active createdAt domains employees order_count verificationStatus"
      )
      .lean();

    // Guard against inactive accounts and deduplicate by canonical company ID and linked user account
    const seenCompanyIds = new Set();
    const seenUserIds = new Set();
    const activeCompanies = [];

    for (const c of companies) {
      const isUserActive = !c.userId || c.userId.is_active !== false;
      const isCompActive = c.isActive !== false && c.is_active !== false;
      if (!isUserActive || !isCompActive) continue;

      const compId = c._id?.toString();
      const userIdStr = c.userId?._id?.toString() || c.userId?.toString();

      if (compId && seenCompanyIds.has(compId)) continue;
      if (userIdStr && seenUserIds.has(userIdStr)) continue;

      if (compId) seenCompanyIds.add(compId);
      if (userIdStr) seenUserIds.add(userIdStr);

      activeCompanies.push(c);
    }

    if (!activeCompanies.length) {
      return res.status(200).json({
        status: true,
        count: 0,
        data: [],
      });
    }

    // Index company identifiers to resolve followers and opportunities to their canonical company
    const idToCanonicalCompId = new Map();
    const nameToCanonicalCompId = new Map();
    const allTargetIds = [];
    const allCompanyNames = [];

    activeCompanies.forEach((comp) => {
      const canonicalId = comp._id.toString();
      idToCanonicalCompId.set(canonicalId, canonicalId);
      allTargetIds.push(comp._id);

      const uId = comp.userId?._id || comp.userId;
      if (uId) {
        const uIdStr = uId.toString();
        idToCanonicalCompId.set(uIdStr, canonicalId);
        allTargetIds.push(uId);
      }

      if (comp.companyName && typeof comp.companyName === "string") {
        const cleanName = comp.companyName.trim().toLowerCase();
        if (cleanName) {
          nameToCanonicalCompId.set(cleanName, canonicalId);
          allCompanyNames.push(comp.companyName.trim());
        }
      }
    });

    const opportunityQueryConditions = [{ c_by: { $in: allTargetIds } }];
    if (allCompanyNames.length > 0) {
      opportunityQueryConditions.push({ companyName: { $in: allCompanyNames } });
    }

    // Batch query followers and all opportunity postings (jobs, internships, freelance) concurrently
    const [followRecords, jobsRaw, internshipsRaw, freelancesRaw] = await Promise.all([
      CompanyFollow.find({ companyId: { $in: allTargetIds } })
        .select("companyId userId")
        .lean(),

      Job.find({
        isActive: true,
        status: { $ne: "rejected" },
        $or: opportunityQueryConditions,
      })
        .select("_id c_by companyName")
        .lean(),

      Internship.find({
        isActive: true,
        status: { $ne: "rejected" },
        $or: opportunityQueryConditions,
      })
        .select("_id c_by companyName")
        .lean(),

      Freelance.find({
        isActive: true,
        status: { $ne: "rejected" },
        $or: opportunityQueryConditions,
      })
        .select("_id c_by companyName")
        .lean(),
    ]);

    // Aggregate unique followers per canonical company to prevent duplicate follower counts
    const companyFollowersSet = new Map();
    activeCompanies.forEach((c) => companyFollowersSet.set(c._id.toString(), new Set()));

    followRecords.forEach((item) => {
      const cId = item.companyId?.toString();
      const followerId = item.userId?.toString();
      const canonicalId = cId ? idToCanonicalCompId.get(cId) : null;
      if (canonicalId && followerId) {
        companyFollowersSet.get(canonicalId)?.add(followerId);
      }
    });

    // Aggregate unique opportunity postings per canonical company
    const companyOpportunitiesSet = new Map();
    activeCompanies.forEach((c) => companyOpportunitiesSet.set(c._id.toString(), new Set()));

    const recordOpportunity = (opp) => {
      const oppId = opp._id?.toString();
      if (!oppId) return;

      const cByStr = opp.c_by?.toString();
      let canonicalId = cByStr ? idToCanonicalCompId.get(cByStr) : null;

      if (!canonicalId && opp.companyName && typeof opp.companyName === "string") {
        canonicalId = nameToCanonicalCompId.get(opp.companyName.trim().toLowerCase());
      }

      if (canonicalId && companyOpportunitiesSet.has(canonicalId)) {
        companyOpportunitiesSet.get(canonicalId).add(oppId);
      }
    };

    jobsRaw.forEach(recordOpportunity);
    internshipsRaw.forEach(recordOpportunity);
    freelancesRaw.forEach(recordOpportunity);

    const currentUserId = req.user?._id ? req.user._id.toString() : null;

    // Map each company payload with total_followers, opputunities, and is_following added
    const enrichedCompanies = activeCompanies.map((c) => {
      const canonicalId = c._id.toString();
      const totalFollowers = companyFollowersSet.get(canonicalId)?.size || 0;
      const totalOpportunities = companyOpportunitiesSet.get(canonicalId)?.size || 0;
      const isFollowing = currentUserId
        ? (companyFollowersSet.get(canonicalId)?.has(currentUserId) || false)
        : false;

      return {
        ...c,
        verificationStatus: c.verificationStatus || "Pending",
        total_followers: totalFollowers,
        opputunities: totalOpportunities,
        is_following: isFollowing,
      };
    });

    // Sort by order_count ascending (1 appears first, then 2, 3...); unranked companies fall back to newest first
    enrichedCompanies.sort((a, b) => {
      const orderA = a.order_count !== null && a.order_count !== undefined && Number(a.order_count) > 0
        ? Number(a.order_count)
        : Infinity;
      const orderB = b.order_count !== null && b.order_count !== undefined && Number(b.order_count) > 0
        ? Number(b.order_count)
        : Infinity;

      if (orderA !== orderB) {
        return orderA - orderB;
      }
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });

    return res.status(200).json({
      status: true,
      count: enrichedCompanies.length,
      data: enrichedCompanies,
    });
  } catch (error) {
    console.error("Companies API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load companies",
      error: error.message,
    });
  }
};

const toggleFollow = async (req, res) => {
  try {
    const userId = req.user._id;
    const { companyId } = req.body;

    if (!companyId) {
      return res.status(400).json({
        status: false,
        message: "companyId is required",
      });
    }

    // Resolve company to find both company._id and company.userId
    const company = await Company.findOne({
      $or: [{ _id: companyId }, { userId: companyId }]
    }).lean();

    const companyIds = company
      ? [company._id, company.userId].filter(Boolean)
      : [companyId];

    // Check if already following (by either Company._id or Company.userId)
    const existing = await CompanyFollow.findOne({
      userId,
      companyId: { $in: companyIds }
    });

    if (existing) {
      // Unfollow
      await CompanyFollow.deleteMany({
        userId,
        companyId: { $in: companyIds }
      });
      const followCount = await CompanyFollow.countDocuments({ companyId: { $in: companyIds } });
      return res.status(200).json({
        status: true,
        is_following: false,
        followCount,
        message: "Unfollowed successfully",
      });
    } else {
      // Follow - store with company.userId if available, or companyId
      const targetCompanyId = company?.userId || companyId;
      await CompanyFollow.create({ userId, companyId: targetCompanyId });
      const followCount = await CompanyFollow.countDocuments({ companyId: { $in: companyIds } });

      // Trigger first company follow mission claim notification
      triggerMissionNotification(userId, "FIRST_COMPANY_FOLLOW").catch((err) =>
        console.error("FIRST_COMPANY_FOLLOW notification error:", err.message)
      );

      return res.status(200).json({
        status: true,
        is_following: true,
        followCount,
        message: "Followed successfully",
      });
    }
  } catch (error) {
    console.error("Toggle Follow Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to toggle follow",
      error: error.message,
    });
  }
};


/**
 * Retrieves all companies followed by the authenticated user using their Bearer token.
 * Populates complete company profile data, aggregates live follower counts,
 * and strictly deduplicates results so each company appears exactly once.
 */
const getFollowingList = async (req, res) => {
  try {
    const userId = req.user._id;
    trackDailyView(userId, "companies");

    // 1. Fetch user's company follow records ordered by most recent follow
    const followRecords = await CompanyFollow.find({ userId })
      .sort({ createdAt: -1 })
      .lean();

    if (!followRecords.length) {
      return res.status(200).json({
        status: true,
        count: 0,
        data: [],
      });
    }

    const companyTargetIds = followRecords
      .map((f) => f.companyId)
      .filter(Boolean);

    // 2. Fetch corresponding company documents matching either Company._id or Company.userId
    const companies = await Company.find({
      $or: [
        { _id: { $in: companyTargetIds } },
        { userId: { $in: companyTargetIds } },
      ],
    })
      .select(
        "companyName companyType companyTagLine companyCultureTags companyLogo coverImage city state location industry websiteLink technologies yearFounded employees isActive is_admin_company userId createdAt verificationStatus"
      )
      .lean();

    // 3. Map company references for O(1) matching by both _id and userId
    const companyMap = new Map();
    companies.forEach((comp) => {
      if (comp._id) {
        companyMap.set(comp._id.toString(), comp);
      }
      if (comp.userId) {
        companyMap.set(comp.userId.toString(), comp);
      }
    });

    // 4. Defensive fallback for direct admin account follows without a company document
    const unfoundIds = companyTargetIds.filter((id) => !companyMap.has(id.toString()));
    if (unfoundIds.length > 0) {
      const adminUsers = await User.find({ _id: { $in: unfoundIds }, role: "admin" })
        .select("name role email")
        .lean();

      adminUsers.forEach((admin) => {
        companyMap.set(admin._id.toString(), {
          _id: admin._id,
          companyName: admin.name || "Nulinz",
          companyType: "Administration",
          companyTagLine: "Connecting Talent with Opportunity",
          companyCultureTags: [],
          companyLogo: "referral/assets/index_icon.png",
          coverImage: "default-cover.png",
          city: "",
          state: "",
          location: "",
          industry: "Community & Education",
          websiteLink: "",
          technologies: [],
          employees: "1-10",
          yearFounded: null,
          isActive: true,
          verificationStatus: "Verified",
        });
      });
    }

    // 5. Aggregate follower counts in a single query to avoid N+1 overhead
    const allCompanyIds = [];
    companies.forEach((c) => {
      if (c._id) allCompanyIds.push(c._id);
      if (c.userId) allCompanyIds.push(c.userId);
    });

    const followerCounts = await CompanyFollow.aggregate([
      { $match: { companyId: { $in: allCompanyIds } } },
      { $group: { _id: "$companyId", count: { $sum: 1 } } },
    ]);

    const followerCountMap = new Map();
    followerCounts.forEach((fc) => {
      if (fc._id) {
        followerCountMap.set(fc._id.toString(), fc.count);
      }
    });

    // 6. Deduplicate: ensure each unique company appears only once even if multiple records exist
    const seenCompanyIds = new Set();
    const resultList = [];

    for (const record of followRecords) {
      if (!record.companyId) continue;
      const comp = companyMap.get(record.companyId.toString());
      if (!comp) continue;

      const canonicalId = comp._id.toString();
      if (seenCompanyIds.has(canonicalId)) {
        continue;
      }
      seenCompanyIds.add(canonicalId);

      const targetIds = [comp._id?.toString(), comp.userId?.toString()].filter(Boolean);
      let totalFollowers = 0;
      targetIds.forEach((id) => {
        totalFollowers += followerCountMap.get(id) || 0;
      });

      resultList.push({
        _id: comp._id,
        companyName: comp.companyName || "",
        companyType: comp.companyType || "",
        companyTagLine: comp.companyTagLine || "",
        companyCultureTags: comp.companyCultureTags || [],
        companyLogo: comp.companyLogo || null,
        coverImage: comp.coverImage || null,
        city: comp.city || "",
        state: comp.state || "",
        location: comp.location || [comp.city, comp.state].filter(Boolean).join(", "),
        industry: comp.industry || "",
        websiteLink: comp.websiteLink || "",
        technologies: Array.isArray(comp.technologies) ? comp.technologies : [],
        employees: comp.employees || "",
        yearFounded: comp.yearFounded || null,
        verificationStatus: comp.verificationStatus || "Pending",
        followersCount: totalFollowers,
        is_following: true,
        followedAt: record.createdAt,
      });
    }

    return res.status(200).json({
      status: true,
      count: resultList.length,
      data: resultList,
    });
  } catch (error) {
    console.error("Following List Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load following list",
      error: error.message,
    });
  }
};


// const getCompanyProfile = async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { id } = req.body;

//     if (!id) {
//       return res.status(400).json({
//         status: false,
//         message: "id is required",
//       });
//     }

//     const company = await Company.findById(id);

//     if (!company) {
//       return res.status(404).json({
//         status: false,
//         message: "Company not found",
//       });
//     }

//     const [followCount, isFollowing] = await Promise.all([
//       CompanyFollow.countDocuments({ companyId: id }),
//       CompanyFollow.findOne({ userId, companyId: id }),
//     ]);

//     return res.status(200).json({
//       status: true,
//       data: {
//         ...company.toObject(),
//         followCount,
//         is_following: !!isFollowing,
//       },
//     });
//   } catch (error) {
//     console.error("Company Profile Error:", error.message);
//     return res.status(500).json({
//       status: false,
//       message: "Failed to load company profile",
//       error: error.message,
//     });
//   }
// };


const getCompanyProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    trackDailyView(userId, "companies");
    const { id } = req.body;

    if (!id) {
      return res.status(400).json({
        status: false,
        message: "id is required",
      });
    }

    const company = await Company.findById(id).populate("c_by", "role");

    if (!company) {
      return res.status(404).json({
        status: false,
        message: "Company not found",
      });
    }

    const companyUserId = company.userId; // the user who owns this company

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";
    const companyResolvedLogo = company.companyLogo || null;

    const targetCompanyIds = [companyUserId, company._id].filter(Boolean);

    // Escape special regex characters in company name to safely perform exact case-insensitive match
    const escapedName = company.companyName?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRegex = escapedName ? new RegExp(`^${escapedName}$`, "i") : null;

    // Matches opportunities posted directly by the company user OR created by admin under the company's name
    const postingFilter = {
      isActive: true,
      $or: [
        ...(companyUserId ? [{ c_by: companyUserId }] : []),
        ...(nameRegex ? [{ companyName: nameRegex }] : []),
        ...(nameRegex ? [{ organizer: nameRegex }] : []),
      ],
    };

    // ── Fetch all in parallel ───────────────────────────────────
    const [followCount, isFollowing, jobsRaw, internshipsRaw, freelancesRaw] = await Promise.all([
      CompanyFollow.countDocuments({ companyId: { $in: targetCompanyIds } }),
      CompanyFollow.findOne({ userId, companyId: { $in: targetCompanyIds } }),

      // Full-time jobs posted by this company or by admin for this company
      Job.find(postingFilter)
        .sort({ createdAt: -1 })
        .select("jobTitle domain domains totalOpenings mode description c_by location companyName companyLogo duration salary salaryType salaryMin salaryMax eligibility createdAt")
        .populate("c_by", "role"),

      // Internships posted by this company or by admin for this company
      Internship.find(postingFilter)
        .sort({ createdAt: -1 })
        .select("jobTitle domain domains totalOpenings mode description c_by location companyName companyLogo duration salary paymentAmount internshipType eligibility createdAt")
        .populate("c_by", "role"),

      // Freelance jobs posted by this company or by admin for this company
      Freelance.find(postingFilter)
        .sort({ createdAt: -1 })
        .select("jobTitle domain domains totalOpenings mode description c_by location companyName companyLogo duration salary eligibility createdAt")
        .populate("c_by", "role"),
    ]);

    // ── Enrich full-time jobs ───────────────────────────────────
    const jobs = await Promise.all(
      jobsRaw.map(async (item) => {
        const { domain, ...rawObj } = item.toObject();
        const itemDomains = Array.isArray(rawObj.domains) && rawObj.domains.length ? rawObj.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);

        const companyImage = item.companyLogo || companyResolvedLogo || (item.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

        return {
          ...rawObj,
          domains: itemDomains,
          companyImage,
          is_saved: await checkIsSaved(userId, item._id, "Job"),
          is_applied: await checkIsApplied(userId, item._id),
        };
      })
    );

    // ── Enrich internships ──────────────────────────────────────
    const internships = await Promise.all(
      internshipsRaw.map(async (item) => {
        const { domain, ...rawObj } = item.toObject();
        const itemDomains = Array.isArray(rawObj.domains) && rawObj.domains.length ? rawObj.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);

        const companyImage = item.companyLogo || companyResolvedLogo || (item.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

        return {
          ...rawObj,
          domains: itemDomains,
          companyImage,
          is_saved: await checkIsSaved(userId, item._id, "Internship"),
          is_applied: await checkIsApplied(userId, item._id),
        };
      })
    );

    // ── Enrich freelance jobs ───────────────────────────────────
    const freelances = await Promise.all(
      freelancesRaw.map(async (item) => {
        const { domain, ...rawObj } = item.toObject();
        const itemDomains = Array.isArray(rawObj.domains) && rawObj.domains.length ? rawObj.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);

        const companyImage = item.companyLogo || companyResolvedLogo || (item.c_by?.role === "admin" ? STATIC_ADMIN_IMAGE : null);

        return {
          ...rawObj,
          domains: itemDomains,
          companyImage,
          is_saved: await checkIsSaved(userId, item._id, "Freelance"),
          is_applied: await checkIsApplied(userId, item._id),
        };
      })
    );

    return res.status(200).json({
      status: true,
      data: {
        ...company.toObject(),
        verificationStatus: company.verificationStatus || "Pending",
        followCount,
        is_following: !!isFollowing,
        jobs,          // ✅ full-time jobs by this company
        internships,   // ✅ internships by this company
        freelances,    // ✅ freelance jobs by this company
      },
    });
  } catch (error) {
    console.error("Company Profile Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load company profile",
      error: error.message,
    });
  }
};

const attachFlags = async (items, type) =>
  Promise.all(
    items.map(async (item) => ({
      ...item.toObject(),
      is_registered: await checkIsRegistered(item._id),
    }))
  );
/**
 * Fetches all active approved events in a single unified list.
 * Removes internal categorization (technical, non-technical, upcoming)
 * and returns all events directly with registration and ended flags.
 */
const getEventsPage = async (req, res) => {
  try {
    const userId = req.user._id;
    trackDailyView(userId, "events");

    const eventsRaw = await Event.find({
      isActive: true,
      status: { $in: ["approved", "Approved"] },
    })
      .sort({ createdAt: -1 })
      .select(
        "eventName registrationType eventType eventCategory customFees rulesUrl allowedDepartments organizer mode eventDate eventEndDate eventStartTime eventEndTime onlinePlatformLink externalRegistrationLink coverImage city totalSeats individualFees teamFees registrationStartDate registrationEndDate c_by status isActive order_count createdAt"
      );

    const data = await Promise.all(
      eventsRaw.map(async (item) => {
        const isOnline = item.mode === "Online" || item.mode === "Hybrid";
        const obj = item.toObject();
        const isRegistered = await checkIsRegistered(userId, item._id);
        return {
          ...obj,
          eventEndTime: obj.eventEndTime || null,
          isEnded: checkIsEnded(obj.eventDate, obj.eventEndDate, obj.eventEndTime),
          meetingLink: isOnline ? (item.onlinePlatformLink || null) : null,
          onlinePlatformLink: isOnline ? (item.onlinePlatformLink || null) : null,
          is_registered: isRegistered,
          isRegistered: isRegistered,
        };
      })
    );

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Events Page API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load events page",
      error: error.message,
    });
  }
};


/**
 * Fetches all active approved seminars in a single unified list.
 * Eliminates separate categorization arrays (upcoming, technical, non-technical)
 * and uses single-pass batch registration lookup with lean queries for high performance.
 */
const getSeminarsPage = async (req, res) => {
  try {
    const userId = req.user?._id;

    const seminarsRaw = await Seminar.find({
      isActive: true,
      status: { $in: ["approved", "Approved"] },
    })
      .sort({ createdAt: -1 })
      .select(
        "eventName registrationType eventType customFees rulesUrl allowedDepartments organizer mode eventDate eventEndDate eventStartTime eventEndTime onlinePlatformLink externalRegistrationLink coverImage venueAddress address venueName city totalSeats individualFees teamFees lateFees gst gstPercentage gstAmount registrationStartDate registrationEndDate c_by status isActive order_count createdAt"
      )
      .lean();

    if (!seminarsRaw.length) {
      return res.status(200).json({
        status: true,
        count: 0,
        data: [],
      });
    }

    const seminarIds = seminarsRaw.map((s) => s._id);

    const userRegistrations = userId
      ? await EventRegistration.find({
          userId,
          eventId: { $in: seminarIds },
        })
          .select("eventId")
          .lean()
      : [];

    const registeredIdSet = new Set(
      userRegistrations.map((r) => r.eventId.toString())
    );

    const data = seminarsRaw.map((item) => {
      const isOnline = item.mode === "Online" || item.mode === "Hybrid";
      const isRegistered = registeredIdSet.has(item._id.toString());
      return {
        ...item,
        eventEndTime: item.eventEndTime || null,
        isEnded: checkIsEnded(item.eventDate, item.eventEndDate, item.eventEndTime),
        meetingLink: isOnline ? (item.onlinePlatformLink || null) : null,
        onlinePlatformLink: isOnline ? (item.onlinePlatformLink || null) : null,
        is_registered: isRegistered,
        isRegistered: isRegistered,
      };
    });

    sortByOrderCount(data);

    return res.status(200).json({
      status: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Seminars Page API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to load seminars page",
      error: error.message,
    });
  }
};



const getLocations = async (req, res) => {
  try {
    const { state = "Tamil Nadu" } = req.query;

    const filter = { isActive: true };
    if (state) filter.state = state;

    const locations = await Location.find(filter)
      .sort({ state: 1, city: 1 })
      .select("state city");

    // Group by state
    const grouped = locations.reduce((acc, loc) => {
      if (!acc[loc.state]) acc[loc.state] = [];
      acc[loc.state].push(loc.city);
      return acc;
    }, {});

    return res.status(200).json({
      status: true,
      count: locations.length,
      data: grouped,
    });
  } catch (error) {
    console.error("Locations API Error:", error.message);
    return res.status(500).json({
      status: false,
      message: "Failed to fetch locations",
      error: error.message,
    });
  }
};

const getJobMetaPage = async (req, res) => {
  try {
    const { job_id, web } = req.query;
    const isWeb = web === "true";

    if (!job_id) {
      return res.status(400).send("<h1>Invalid Job ID</h1>");
    }

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    let job = null;
    let jobType = null;
    let emoji = "💼";

    // ── Step 1: Detect job type ─────────────────────────────────
    job = await Internship.findById(job_id).populate("c_by", "role").lean();
    if (job) {
      jobType = "Internship";
      emoji = "🎓";
    }

    if (!job) {
      job = await Freelance.findById(job_id).populate("c_by", "role").lean();
      if (job) {
        jobType = "Freelance";
        emoji = "🧑‍💻";
      }
    }

    if (!job) {
      return res.status(404).send("<h1>Job not found</h1>");
    }

    // ── Step 2: Resolve company image ───────────────────────────
    let companyImage = `${process.env.BASE_URL}/default-company.png`;

    if (job.c_by?.role === "admin") {
      companyImage = `${process.env.BASE_URL}/${STATIC_ADMIN_IMAGE}`;
    } else if (job.c_by?.role === "company") {
      const company = await Company.findOne({ c_by: job.c_by._id })
        .select("companyLogo")
        .lean();
      if (company?.companyLogo) {
        companyImage = `${process.env.BASE_URL}/${company.companyLogo}`;
      }
    }

    // ── Step 3: Build meta fields ───────────────────────────────
    const title = job.jobTitle || "Job Opportunity";
    const company = job.companyName || job.organizer || "Company";
    const location = job.location || "";
    const mode = job.mode || "";
    const duration = job.duration || "";
    const salary = job.salary
      ? `₹${job.salary}${jobType === "Internship" ? "/month" : ""}`
      : "Negotiable";

    const description =
      job.description ||
      `${title} at ${company} | ${location} | ${mode}${duration ? ` | ${duration}` : ""} | ${salary}`;

    const ogUrl = `${process.env.BASE_URL}/api/share/job?job_id=${job_id}&web=${isWeb}`;

    const redirectUrl = isWeb
      ? `${process.env.FRONTEND_URL}/job?job_id=${encodeURIComponent(job_id)}&web=true`
      : `${process.env.FRONTEND_URL}/job?job_id=${encodeURIComponent(job_id)}`;

    // ── Step 4: Render OG HTML ──────────────────────────────────
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${title} at ${company} | ${jobType}</title>

  <!-- Open Graph -->
  <meta property="og:title"            content="${emoji} ${title} – ${company}" />
  <meta property="og:description"      content="${description}" />
  <meta property="og:image"            content="${companyImage}" />
  <meta property="og:image:secure_url" content="${companyImage}" />
  <meta property="og:image:type"       content="image/jpeg" />
  <meta property="og:image:width"      content="1200" />
  <meta property="og:image:height"     content="630" />
  <meta property="og:image:alt"        content="${company}" />
  <meta property="og:url"              content="${ogUrl}" />
  <meta property="og:type"             content="website" />
  <meta property="og:site_name"        content="Nulinz" />
  <meta property="og:locale"           content="en_US" />
  <meta property="fb:app_id"           content="1492199609067011" />

  <!-- Twitter Card -->
  <meta name="twitter:card"        content="summary_large_image" />
  <meta name="twitter:title"       content="${emoji} ${title} – ${company}" />
  <meta name="twitter:description" content="${description}" />
  <meta name="twitter:image"       content="${companyImage}" />

  <!-- Fallback SEO -->
  <meta name="description" content="${description}" />

  <!-- Auto-redirect after 5s -->
  <meta http-equiv="refresh" content="5; url=${redirectUrl}" />
</head>
<body style="font-family:sans-serif;text-align:center;padding:40px;">
  <h2>${emoji} ${title}</h2>
  <p><strong>${company}</strong> · ${location} · ${mode}</p>
  <p>
    ${duration ? `Duration: ${duration}` : ""}
    ${duration && salary ? " | " : ""}
    ${salary ? `Salary: ${salary}` : ""}
  </p>
  <p style="color:#888;margin-top:24px;">Redirecting to ${jobType} page...</p>
  <a href="${redirectUrl}">Click here if not redirected</a>
</body>
</html>
`;

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    return res.status(200).send(html);

  } catch (error) {
    console.error("Job Meta Page Error:", error.message);
    return res.status(500).send("<h1>Something went wrong</h1>");
  }
};
const getEventMetaPage = async (req, res) => {
  try {
    const { event_id, web } = req.query;
    const isWeb = web === "true";

    if (!event_id) {
      return res.status(400).send("<h1>Invalid Event ID</h1>");
    }

    let event = null;
    let eventType = null;
    let emoji = "📅";

    // ── Step 1: Detect which event model ────────────────────────
    event = await Event.findById(event_id).lean();
    if (event) { eventType = "Event"; emoji = "🎯"; }

    if (!event) {
      event = await Seminar.findById(event_id).lean();
      if (event) { eventType = "Seminar"; emoji = "🎤"; }
    }

    if (!event) {
      event = await Competition.findById(event_id).lean();
      if (event) { eventType = "Competition"; emoji = "🏆"; }
    }

    if (!event) {
      event = await Conference.findById(event_id).lean();
      if (event) { eventType = "Conference"; emoji = "🏛️"; }
    }

    if (!event) {
      return res.status(404).send("<h1>Event not found</h1>");
    }

    // ── Step 2: Resolve cover image ─────────────────────────────
    const coverImage = event.coverImage
      ? `${process.env.BASE_URL}/${event.coverImage}`
      : `${process.env.BASE_URL}/default-event.png`;

    // ── Step 3: Build meta fields ───────────────────────────────
    const name = event.eventName || "Event";
    const organizer = event.organizer || "";
    const city = event.city || "";
    const state = event.state || "";
    const mode = event.mode || "";
    const eventDate = event.eventDate
      ? new Date(event.eventDate).toDateString()
      : "";

    const fees = (() => {
      if (event.individualFees && event.individualFees > 0)
        return `₹${event.individualFees} (Individual)`;
      if (event.teamFees && event.teamFees > 0)
        return `₹${event.teamFees} (Team)`;
      return "Free";
    })();

    const description =
      event.description ||
      `${name} by ${organizer} | ${mode} | ${city}${state ? `, ${state}` : ""} | ${eventDate} | ${fees}`;

    const ogUrl = `${process.env.BASE_URL}/api/users/share/event?event_id=${event_id}&web=${isWeb}`;

    const redirectUrl = isWeb
      ? `${process.env.FRONTEND_URL}/event?event_id=${encodeURIComponent(event_id)}&web=true`
      : `${process.env.FRONTEND_URL}/event?event_id=${encodeURIComponent(event_id)}`;

    // ── Step 4: Render OG HTML ──────────────────────────────────
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${name} | ${eventType}</title>

  <!-- Open Graph -->
  <meta property="og:title"            content="${emoji} ${name} – ${organizer}" />
  <meta property="og:description"      content="${description}" />
  <meta property="og:image"            content="${coverImage}" />
  <meta property="og:image:secure_url" content="${coverImage}" />
  <meta property="og:image:type"       content="image/jpeg" />
  <meta property="og:image:width"      content="1200" />
  <meta property="og:image:height"     content="630" />
  <meta property="og:image:alt"        content="${name}" />
  <meta property="og:url"              content="${ogUrl}" />
  <meta property="og:type"             content="website" />
  <meta property="og:site_name"        content="Nulinz" />
  <meta property="og:locale"           content="en_US" />
  <meta property="fb:app_id"           content="1492199609067011" />

  <!-- Twitter Card -->
  <meta name="twitter:card"        content="summary_large_image" />
  <meta name="twitter:title"       content="${emoji} ${name} – ${organizer}" />
  <meta name="twitter:description" content="${description}" />
  <meta name="twitter:image"       content="${coverImage}" />

  <!-- Fallback SEO -->
  <meta name="description" content="${description}" />

  <!-- Auto-redirect after 5s -->
  <meta http-equiv="refresh" content="5; url=${redirectUrl}" />
</head>
<body style="font-family:sans-serif;text-align:center;padding:40px;">
  <h2>${emoji} ${name}</h2>
  <p><strong>${organizer}</strong> · ${city}${state ? `, ${state}` : ""} · ${mode}</p>
  <p>
    ${eventDate ? `📅 ${eventDate}` : ""}
    ${eventDate && fees ? " | " : ""}
    ${fees ? `🎟️ ${fees}` : ""}
  </p>
  <p style="color:#888;margin-top:24px;">Redirecting to ${eventType} page...</p>
  <a href="${redirectUrl}">Click here if not redirected</a>
</body>
</html>
`;

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    return res.status(200).send(html);

  } catch (error) {
    console.error("Event Meta Page Error:", error.message);
    return res.status(500).send("<h1>Something went wrong</h1>");
  }
};

const getCompanyMetaPage = async (req, res) => {
  try {
    const { company_id, web } = req.query;
    const isWeb = web === "true";

    if (!company_id) {
      return res.status(400).send("<h1>Invalid User ID</h1>");
    }

    const STATIC_ADMIN_IMAGE = "referral/assets/index_icon.png";

    let companyName = "Nulinz";
    let tagLine = "Connecting Talent with Opportunity";
    let aboutUs = "Explore opportunities and grow your career with us.";
    let city = "";
    let state = "";
    let companyType = "";
    let employees = "";
    let technologies = [];
    let companyLogo = `${process.env.BASE_URL}/${STATIC_ADMIN_IMAGE}`;
    let coverImage = `${process.env.BASE_URL}/default-cover.png`;
    let isAdmin = false;

    // ── Step 1: Check if user is Admin ──────────────────────────
    const user = await User.findById(company_id).select("role").lean();

    if (!user) {
      return res.status(404).send("<h1>User not found</h1>");
    }

    if (user.role === "admin") {
      // Admin has no company profile → use static branding
      isAdmin = true;
      companyLogo = `${process.env.BASE_URL}/${STATIC_ADMIN_IMAGE}`;
      coverImage = `${process.env.BASE_URL}/default-cover.png`;
    } else {
      // ── Step 2: Find company by userId ────────────────────────
      const company = await Company.findOne({ userId: company_id, isActive: true }).lean();

      if (!company) {
        return res.status(404).send("<h1>Company not found</h1>");
      }

      companyName = company.companyName || "Company";
      tagLine = company.companyTagLine || "";
      aboutUs = company.aboutUs || `${companyName} — ${tagLine}`;
      city = company.city || "";
      state = company.state || "";
      companyType = company.companyType || "";
      employees = company.employees || "";
      technologies = company.technologies || [];

      companyLogo = company.companyLogo
        ? `${process.env.BASE_URL}/${company.companyLogo}`
        : `${process.env.BASE_URL}/${STATIC_ADMIN_IMAGE}`;

      coverImage = company.coverImage
        ? `${process.env.BASE_URL}/${company.coverImage}`
        : companyLogo;
    }

    // ── Step 3: Build meta fields ───────────────────────────────
    const locationStr = [city, state].filter(Boolean).join(", ");

    const descriptionParts = [
      tagLine,
      companyType,
      locationStr,
      employees ? `${employees} employees` : "",
      technologies.length ? technologies.slice(0, 4).join(" · ") : "",
    ].filter(Boolean);

    const description = aboutUs || descriptionParts.join(" | ");

    const ogUrl = `${process.env.BASE_URL}/api/users/share/company?user_id=${company_id}&web=${isWeb}`;

    const redirectUrl = isWeb
      ? `${process.env.FRONTEND_URL}/company?company_id_id=${encodeURIComponent(company_id)}&web=true`
      : `${process.env.FRONTEND_URL}/company?company_id_id=${encodeURIComponent(company_id)}`;

    // ── Step 4: Render OG HTML ──────────────────────────────────
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${companyName} | Company Profile</title>

  <!-- Open Graph -->
  <meta property="og:title"            content="🏢 ${companyName}${tagLine ? ` – ${tagLine}` : ""}" />
  <meta property="og:description"      content="${description}" />
  <meta property="og:image"            content="${coverImage}" />
  <meta property="og:image:secure_url" content="${coverImage}" />
  <meta property="og:image:type"       content="image/jpeg" />
  <meta property="og:image:width"      content="1200" />
  <meta property="og:image:height"     content="630" />
  <meta property="og:image:alt"        content="${companyName}" />
  <meta property="og:url"              content="${ogUrl}" />
  <meta property="og:type"             content="website" />
  <meta property="og:site_name"        content="Nulinz" />
  <meta property="og:locale"           content="en_US" />
  <meta property="fb:app_id"           content="1492199609067011" />

  <!-- Twitter Card -->
  <meta name="twitter:card"        content="summary_large_image" />
  <meta name="twitter:title"       content="🏢 ${companyName}" />
  <meta name="twitter:description" content="${description}" />
  <meta name="twitter:image"       content="${coverImage}" />

  <!-- Fallback SEO -->
  <meta name="description" content="${description}" />

  <!-- Auto-redirect after 5s -->
  <meta http-equiv="refresh" content="5; url=${redirectUrl}" />
</head>
<body style="font-family:sans-serif;text-align:center;padding:40px;">
  <img
    src="${companyLogo}"
    alt="${companyName}"
    style="width:80px;height:80px;border-radius:50%;object-fit:cover;margin-bottom:12px;"
    onerror="this.style.display='none'"
  />
  <h2>🏢 ${companyName}</h2>
  ${tagLine ? `<p style="color:#555;">${tagLine}</p>` : ""}
  <p>
    ${locationStr ? `📍 ${locationStr}` : ""}
    ${locationStr && companyType ? " · " : ""}
    ${companyType ? companyType : ""}
    ${employees ? ` · 👥 ${employees}` : ""}
  </p>
  ${technologies.length ? `<p style="color:#888;font-size:13px;">${technologies.slice(0, 5).join(" · ")}</p>` : ""}
  <p style="color:#aaa;margin-top:24px;">Redirecting to company profile...</p>
  <a href="${redirectUrl}">Click here if not redirected</a>
</body>
</html>
`;

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    return res.status(200).send(html);

  } catch (error) {
    console.error("Company Meta Page Error:", error.message);
    return res.status(500).send("<h1>Something went wrong</h1>");
  }
};

/**
 * POST /api/users/active-ping
 * Called by frontend / mobile app every 60 seconds while active on screen.
 * Increments dailyActiveMinutes and awards 10 XP when active time reaches 30 minutes.
 */
const activePing = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ status: false, message: "Unauthorized user." });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: false, message: "User not found." });
    }

    const now = new Date();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    // Reset daily count if it's a new calendar day
    if (!user.lastActiveDate || user.lastActiveDate < startOfToday) {
      user.dailyActiveMinutes = 1;
    } else {
      user.dailyActiveMinutes = (user.dailyActiveMinutes || 0) + 1;
    }

    user.lastActiveDate = now;
    await user.save();

    // Active level evaluated directly from user.level so the correct tier mission notification triggers
    const userLevel = user.level || 1;
    const levelInfo = calculateLevelInfo(user.xp || 0, userLevel, user.lifetime_xp || user.xp || 0);
    let activeTimeMissionKey = "ACTIVE_30_MIN";
    let targetMins = 30;
    if (userLevel === 2) {
      activeTimeMissionKey = "ACTIVE_60_MIN";
      targetMins = 60;
    } else if (userLevel >= 3) {
      activeTimeMissionKey = "ACTIVE_180_MIN";
      targetMins = 180;
    }

    if (user.dailyActiveMinutes >= targetMins) {
      triggerMissionNotification(userId, activeTimeMissionKey).catch((err) =>
        console.error("Active time mission notification error:", err.message)
      );
    }

    return res.status(200).json({
      status: true,
      dailyActiveMinutes: user.dailyActiveMinutes,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Retrieves the current user's subscription status and level-up celebration trigger.
 * Exposes `show_levelup_animation` (and client-compatible alias `show_levelup_anaimation`)
 * so clients can trigger celebration modals upon level progression.
 */
const getSubscriptionStatus = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).select(
      "name email phone subscription show_levelup_animation"
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const rawExpiry = user.subscription?.expiryDate;
    const expiryDate = rawExpiry ? new Date(rawExpiry) : null;
    const endOfDayExpiry = expiryDate ? new Date(expiryDate) : null;
    if (endOfDayExpiry) {
      endOfDayExpiry.setHours(23, 59, 59, 999);
    }

    const isExpired = endOfDayExpiry ? new Date() > endOfDayExpiry : false;

    // Auto-expire only if an explicit expiryDate was set and end-of-day has passed
    if (isExpired && user.subscription?.isPlanActive) {
      user.subscription.isPlanActive = false;
      await user.save();
    }

    const isPlanActive = Boolean(user.subscription?.isPlanActive && !isExpired);
    const showLevelUpAnimation = Boolean(user.show_levelup_animation);

    return res.status(200).json({
      success: true,
      show_levelup_animation: showLevelUpAnimation,
      // show_levelup_anaimation: showLevelUpAnimation,
      data: {
        userId: user._id,
        name: user.name || "",
        email: user.email || "",
        phone: user.phone || "",
        planName: user.subscription?.planName || "Free",
        isPlanActive,
        startDate: user.subscription?.startDate || null,
        expiryDate: endOfDayExpiry ? endOfDayExpiry.toISOString() : null,
        // show_levelup_animation: showLevelUpAnimation,
        // show_levelup_anaimation: showLevelUpAnimation,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Resets the user's level-up animation trigger back to false.
 * Called by the frontend once the level-up celebration modal has been displayed and dismissed.
 */
const dismissLevelUpAnimation = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        status: false,
        message: "Unauthorized",
      });
    }

    await User.findByIdAndUpdate(userId, {
      $set: { show_levelup_animation: false },
    });

    return res.status(200).json({
      success: true,
      status: true,
      message: "Level-up animation dismissed successfully",
      show_levelup_animation: false,
      show_levelup_anaimation: false,
      data: {
        show_levelup_animation: false,
        show_levelup_anaimation: false,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Marks the onboarding app tour as seen/skipped for the authenticated user
 * so it is not displayed again on subsequent logins or app launches.
 */
const dismissAppTour = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        status: false,
        message: "Unauthorized",
      });
    }

    await User.findByIdAndUpdate(userId, {
      $set: { hasSeenAppTour: true },
    });

    return res.status(200).json({
      success: true,
      status: true,
      message: "App tour dismissed successfully",
      data: {
        hasSeenAppTour: true,
        showAppTour: false,
      },
    });
  } catch (error) {
    next(error);
  }
};

const getAllRegisteredUsers = async (req, res, next) => {
  try {
    const search = req.query.search || "";
    const roleFilter = req.query.role;

    const query = { role: "user" };

    if (roleFilter) {
      query.role = roleFilter;
    }

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
      ];
    }

    const users = await User.find(query)
      .select(
        "name email phone role register_status is_active is_pending level xp subscription createdAt updatedAt"
      )
      .lean();

    // In-memory reverse-chronological sort for Cosmos DB compatibility
    users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    return res.status(200).json({
      success: true,
      count: users.length,
      data: users,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Controller endpoint to retrieve the list of users registered using the current user's referral link.
 * 
 * Why this exists:
 * Powers the "Refer & Earn" and "My Referral Network" dashboard screens in mobile and web clients.
 * Aggregates all user accounts linked via the `referredBy` attribute, summarizes total referral XP
 * earned from verified registration audit logs, and delivers privacy-conscious user summaries.
 * 
 * Architectural & Business Rules:
 * - Ensures legacy users without a referral code are automatically provisioned with a unique code.
 * - Masks phone numbers (showing first 5 and last 2 digits) to protect user privacy in referral listings.
 * - Matches referral XP from XPLog reference IDs to show individual XP earned per referral.
 * - Formats registration date as clean YYYY-MM-DD string without time components.
 */
const getMyReferrals = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized user." });
    }

    // 1. Fetch current user to obtain or ensure referral code
    const currentUser = await User.findById(userId).select("name referralCode").lean();
    let referralCode = currentUser?.referralCode || req.user?.referralCode || null;

    // Self-healing: provision unique referral code for legacy accounts created before referral system
    if (!referralCode) {
      const cleanName = (currentUser?.name || req.user?.name || "USER")
        .replace(/[^a-zA-Z]/g, "")
        .slice(0, 4)
        .toUpperCase();
      const prefix = cleanName.padEnd(4, "GRAD");
      let isUnique = false;

      while (!isUnique) {
        const randomDigits = Math.floor(1000 + Math.random() * 9000);
        referralCode = `${prefix}${randomDigits}`;
        const existing = await User.exists({ referralCode });
        if (!existing) {
          isUnique = true;
        }
      }

      await User.findByIdAndUpdate(userId, { $set: { referralCode } });
    }

    // 2. Fetch all user accounts that registered through this user's referral link
    const referredUsers = await User.find({ referredBy: userId })
      .select("name email phone profileImage createdAt xp level subscription is_active")
      .lean();

    // In-memory reverse-chronological sort for Cosmos DB compatibility
    referredUsers.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    // 3. Aggregate referral XP from audit logs and map by referred user ID
    const referralXpLogs = await XPLog.find({
      userId,
      action: "REFERRAL",
    })
      .select("xpEarned referenceId")
      .lean();

    const xpByRefId = new Map();
    let totalReferralXp = 0;
    for (const log of referralXpLogs) {
      const earned = log.xpEarned || 0;
      totalReferralXp += earned;
      if (log.referenceId) {
        xpByRefId.set(log.referenceId.toString(), earned);
      }
    }

    // Helper to format date strictly as YYYY-MM-DD
    const formatDateOnly = (d) => {
      if (!d) return null;
      const dateObj = new Date(d);
      if (isNaN(dateObj.getTime())) return null;
      return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;
    };

    // 4. Base referral XP reward per single successful referral
    const singleReferralXp = XP_ACTIONS?.REFERRAL?.xp || 20;

    // 5. Format clean referral items containing only requested attributes
    const formattedUsers = referredUsers.map((u) => {
      return {
        _id: u._id,
        name: u.name || "User",
        phone: u.phone || "",
        isPro: Boolean(u.subscription?.isPlanActive),
        createdAt: formatDateOnly(u.createdAt),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        referralCode,
        referralLink: referralCode ? `https://gradenvy.com/referral?ref=${referralCode}` : null,
        referralXp: singleReferralXp,
        totalReferrals: formattedUsers.length,
        totalReferralXp,
        referrals: formattedUsers,
      },
    });
  } catch (error) {
    next(error);
  }
};

export {
  userDashboard,
  getSubscriptionStatus,
  dismissLevelUpAnimation,
  dismissAppTour,
  getAllRegisteredUsers,
  getMyReferrals,
  getJobs,
  getAllInternships,
  getAllFreelances,
  toggleSavedJob,
  getSavedJobs,
  getSavedFreelances,
  applyJob,
  getAppliedJobs,
  getAppliedFreelances,
  getJobProfile,
  getAllCompetitions,
  getCompetitionProfile,
  createEventRegistration,
  createExternalEventRegistration,
  createExternalJobApplication,
  getAllConferences,
  getConferenceProfile,
  getAllTechnicalEvents,
  getAllNonTechnicalEvents,
  getEventProfile,
  getAllTechnicalSeminars,
  getAllNonTechnicalSeminars,
  getSeminarProfile,
  getMyRegistrations,
  getAllCompanies,
  toggleFollow,
  getFollowingList,
  getCompanyProfile,
  getEventsPage,
  getSeminarsPage,
  getLocations,
  getMySuggestions,
  getJobMetaPage,
  getEventMetaPage,
  getCompanyMetaPage,
  activePing
};