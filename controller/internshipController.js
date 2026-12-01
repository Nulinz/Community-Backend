import mongoose from "mongoose";
import path from "path";
import Internship from "../models/internshipModel.js";
import AppliedJob from "../models/appliedJobModel.js";
import Attendance from "../models/attendanceModel.js";
import UserDetails from "../models/userDetails.js";
import PerformanceEvaluation from "../models/performanceEvaluationModel.js";
import { notifyJobAudience } from "../helper/jobNotification.js";
import { notifyCompanyFollowers } from "../helper/companyFollowNotification.js";
import { applyOrderCount, buildStatusQuery, sortByOrderCount } from "../helper/orderCountHelper.js";
import Company from "../models/companyModel.js";
import User from "../models/userModel.js";
import Resume from "../models/resumeModel.js";
import { trackUniqueTarget } from "../models/userMissionProgressModel.js";

const toCleanString = (value) =>
  typeof value === "string" ? value.trim() : "";

const getUploadedFilePath = (file) => {
  if (!file?.path) return "";
  return path.relative(process.cwd(), file.path).replace(/\\/g, "/");
};




export const createInternshipForm = async (req, res, next) => {
  try {
    const { id, _id, ...rest } = req.body;
    const targetId = id || _id || req.params?.id;;
    const isUpdate = !!targetId;
    const status = req?.user?.role === "admin" ? "approved" : "pending"
    const {
      internshipType,
      jobTitle,
      domain,
      domains,
      organizer,
      companyName,
      location,
      mode,
      totalOpenings,
      duration,
      internStartDate,
      applicationDeadline,
      salary,
      paymentAmount,
      responsibilities,
      eligibility,
      description,
      certificateAvailability,
      skill_set,
      benefits,
      learning_outcomes,
      development_benefits,
      development_resources,
      externalRegistrationLink,
    } = rest;

    // Validation
    if (!internshipType) throw Object.assign(new Error("Internship Type is required"), { status: 400 });
    if (!jobTitle) throw Object.assign(new Error("Job Title is required"), { status: 400 });
    const resolvedOrganizer = toCleanString(organizer || companyName);

    if (!resolvedOrganizer) throw Object.assign(new Error("Organizer is required"), { status: 400 });
    if (!mode) throw Object.assign(new Error("Mode is required"), { status: 400 });
    const cleanMode = toCleanString(mode);
    if ((cleanMode === "On-site" || cleanMode === "Hybrid" || cleanMode === "Offline") && !location) {
      throw Object.assign(new Error("Location is required for On-site or Hybrid mode"), { status: 400 });
    }

    // Handle dynamic arrays (sent as JSON strings or raw arrays depending on frontend)
    const parseArray = (val) => {
      if (Array.isArray(val)) return val;
      if (typeof val === "string") {
        try { return JSON.parse(val); } catch (e) { return [val]; }
      }
      return [];
    };

    let internship;

    if (isUpdate) {
      internship = await Internship.findById(targetId);
      if (!internship) {
        throw Object.assign(new Error("Internship not found"), { status: 404 });
      }
      if (req.user?.role === "company" && internship.c_by?.toString() !== req.user._id?.toString()) {
        throw Object.assign(new Error("Not authorized to update this internship"), { status: 403 });
      }
    } else {
      internship = new Internship({ c_by: req.user._id });
      internship.status = status
    }
    const resolvedDomains = parseArray(domains || domain);

    // Update fields
    const cleanType = toCleanString(internshipType);
    internship.internshipType = cleanType;
    internship.jobTitle = toCleanString(jobTitle);
    internship.domains = resolvedDomains;
    internship.organizer = resolvedOrganizer;
    internship.companyName = resolvedOrganizer;

    // ── Handle Custom Company Logo / Dropdown Selection ──────────
    let customCompanyLogo = internship.companyLogo || null;
    if (req.files?.companyLogo?.[0]) {
      const relPath = getUploadedFilePath(req.files.companyLogo[0]);
      customCompanyLogo = relPath ? (relPath.startsWith("/") ? relPath : `/${relPath}`) : null;
    } else if (req.body.companyLogo && typeof req.body.companyLogo === "string" && req.body.companyLogo.trim()) {
      customCompanyLogo = req.body.companyLogo.trim();
    } else if (resolvedOrganizer) {
      const matchingCompany = await Company.findOne({
        companyName: new RegExp(`^${resolvedOrganizer}$`, "i"),
      }).select("companyLogo").lean();
      if (matchingCompany?.companyLogo) {
        customCompanyLogo = matchingCompany.companyLogo;
      }
    }

    if (customCompanyLogo) {
      internship.companyLogo = customCompanyLogo;
    }
    internship.location = toCleanString(location) || (cleanMode === "Remote" || cleanMode === "Online" ? "Remote" : "");
    internship.mode = cleanMode;
    internship.totalOpenings = Number(totalOpenings) || 0;
    internship.duration = toCleanString(duration);
    internship.externalRegistrationLink = toCleanString(externalRegistrationLink);
    internship.internStartDate = internStartDate || undefined;
    internship.applicationDeadline = applicationDeadline || undefined;

    // Financials: Stipend (monthly amount) vs Paid (fee amount) vs Unpaid
    if (cleanType === "Stipend") {
      internship.salary = Number(salary) || 0;
      internship.paymentAmount = 0;
    } else if (cleanType === "Paid") {
      internship.paymentAmount = Number(paymentAmount) || Number(salary) || 0;
      internship.salary = 0;
    } else {
      // Unpaid
      internship.salary = 0;
      internship.paymentAmount = 0;
    }

    internship.description = toCleanString(description);
    internship.certificateAvailability = toCleanString(certificateAvailability);

    internship.responsibilities = parseArray(responsibilities);
    internship.eligibility = parseArray(eligibility);
    internship.skill_set = parseArray(skill_set)
    internship.benefits = parseArray(benefits)
    internship.learning_outcomes = parseArray(learning_outcomes)
    internship.development_benefits = parseArray(development_benefits)
    internship.development_resources = parseArray(development_resources)
    applyOrderCount(internship, rest.order_count, req.user?.role);

    const savedInternship = await internship.save();
    const internshipObj = savedInternship.toObject();
    delete internshipObj.domain;
    internshipObj.domains = Array.isArray(internshipObj.domains) && internshipObj.domains.length
      ? internshipObj.domains
      : resolvedDomains;

    // Asynchronously notify followers of this company when a new internship is posted
    if (!isUpdate) {
      notifyCompanyFollowers({
        opportunity: internshipObj,
        opportunityType: "Internship",
        senderId: req.user._id,
        organizerName: resolvedOrganizer,
      }).catch((err) => console.error("Error triggering follower internship notification:", err.message));
    }

    res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: `Internship ${isUpdate ? "updated" : "created"} successfully`,
      data: internshipObj,
    });

  } catch (error) {
    next(error);
  }
};

export const getAllInternships = async (req, res, next) => {
  try {
    const user = req.user;
    const { status } = req.query;

    let query;
    if (user?.role === "company") {
      const company = await Company.findOne({ userId: user._id }).select("companyName").lean();
      const escapedName = company?.companyName?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const nameRegex = escapedName ? new RegExp(`^${escapedName}$`, "i") : null;
      query = {
        $or: [
          { c_by: user._id },
          ...(nameRegex ? [{ companyName: nameRegex }, { organizer: nameRegex }] : []),
        ],
      };
    } else {
      query = buildStatusQuery(user, status);
    }

    const internships = await Internship.find(query)
      .sort({ createdAt: -1 })
      .lean();

    // ── Attach appliedCount to each internship ──────────────
    const data = await Promise.all(
      internships.map(async (item) => {
        const appliedCount = await AppliedJob.countDocuments({
          jobId: item._id,
          jobType: "Internship",
        });
        const { domain, ...itemRest } = item;
        const itemDomains = Array.isArray(itemRest.domains) && itemRest.domains.length ? itemRest.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);
        return { ...itemRest, domains: itemDomains, appliedCount };
      })
    );

    sortByOrderCount(data);

    res.status(200).json({
      success: true,
      count: data.length,
      data,
    });
  } catch (error) {
    next(error);
  }
};



export const getInternshipById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const internship = await Internship.findById(id).lean();

    if (!internship) {
      throw Object.assign(new Error("Internship not found"), { status: 404 });
    }

    if (req.user?._id) {
      trackUniqueTarget(req.user._id, "opportunities", internship._id);
    }

    if (
      req.user?.role === "company" &&
      internship.c_by?.toString() !== req.user._id?.toString()
    ) {
      throw Object.assign(new Error("Internship not found"), { status: 404 });
    }

    // ── Get Applied List ────────────────────────────────────
    const applications = await AppliedJob.find({
      jobId: id,
      jobType: "Internship",
    })
      .populate("userId", "email phone name")
      .populate("resumeId", "fileName fileUrl pdfUrl")
      .sort({ createdAt: -1 })
      .lean();

    // ── Enrich with UserDetails ─────────────────────────────
    const appliedList = await Promise.all(
      applications.map(async (app, index) => {
        const userDetails = await UserDetails.findOne({
          userId: app.userId?._id,
        })
          .select(
            "profile_pic gender dob location currentStatus education ugDegree ugFieldOfStudy ugYear pgDegree pgFieldOfStudy pgYear companyName jobTitle yearOfExperience"
          )
          .lean();

        let resumeUrl = app.resumeId?.fileUrl || app.resumeId?.pdfUrl || "";
        let resumeName = app.resumeId?.fileName || "Resume.pdf";
        if (!resumeUrl && app.userId?._id) {
          const userResume = await Resume.findOne({ userId: app.userId._id }).sort({ createdAt: -1 }).lean();
          if (userResume) {
            resumeUrl = userResume.fileUrl || userResume.pdfUrl || "";
            resumeName = userResume.fileName || "Resume.pdf";
          }
        }

        const rawPortfolios = Array.isArray(app.portfolios) && app.portfolios.length > 0
          ? app.portfolios
          : (Array.isArray(app.portfolio) && app.portfolio.length > 0
            ? app.portfolio
            : (typeof app.portfolio === "string" && app.portfolio.trim()
              ? [{ field_name: "Portfolio", portfolio: app.portfolio.trim() }]
              : []));

        return {
          sNo: index + 1,
          applicationId: app._id,
          userId: app.userId?._id,
          name: app.userId?.name,
          mail: app.userId?.email || "",
          contact: app.userId?.phone || "",
          appliedAt: app.createdAt,
          location: app.location,
          status: app.status || "applied",
          portfolios: rawPortfolios,
          portfolio: rawPortfolios.length > 0 ? rawPortfolios : null,
          resumeUrl,
          resumeName,
          // UserDetails
          profile_pic: userDetails?.profile_pic || null,
          gender: userDetails?.gender || "",
          currentStatus: userDetails?.currentStatus || "",
          education: userDetails?.education || "",
          ugFieldOfStudy: userDetails?.ugFieldOfStudy || "",
          year: userDetails?.ugYear || userDetails?.pgYear,
          department: userDetails?.pgDegree || userDetails?.ugDegree,
          pgFieldOfStudy: userDetails?.pgFieldOfStudy || "",
          companyName: userDetails?.companyName || "",
          jobTitle: userDetails?.jobTitle || "",
          yearOfExperience: userDetails?.yearOfExperience || null,
        };
      })
    );

    // Resolve company logo from internship, company profile or admin
    let companyLogo = internship.companyLogo || null;
    if (!companyLogo && internship.c_by) {
      const company = await Company.findOne({
        $or: [{ userId: internship.c_by }, { c_by: internship.c_by }],
      })
        .select("companyLogo")
        .lean();
      if (company?.companyLogo) {
        companyLogo = company.companyLogo;
      }
    }
    if (!companyLogo && internship.companyName) {
      const companyByName = await Company.findOne({
        companyName: new RegExp(`^${internship.companyName.trim()}$`, "i"),
      })
        .select("companyLogo")
        .lean();
      if (companyByName?.companyLogo) {
        companyLogo = companyByName.companyLogo;
      }
    }
    if (!companyLogo && internship.c_by) {
      const creator = await User.findById(internship.c_by).select("role").lean();
      if (creator?.role === "admin") {
        companyLogo = "referral/assets/index_icon.png";
      }
    }

    const { domain, ...internshipRest } = internship;
    const itemDomains = Array.isArray(internshipRest.domains) && internshipRest.domains.length ? internshipRest.domains : (domain ? domain.split(",").map(s => s.trim()).filter(Boolean) : []);
    const enrichedInternship = {
      ...internshipRest,
      domains: itemDomains,
      companyLogo: companyLogo || "",
      companyImage: companyLogo || "",
    };

    return res.status(200).json({
      success: true,
      data: {
        internship: enrichedInternship,
        companyLogo: companyLogo || "",
        companyImage: companyLogo || "",
        applications: {
          count: appliedList.length,
          list: appliedList,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const toggleInternshipStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const internship = await Internship.findById(id);

    if (!internship) {
      throw Object.assign(new Error("Internship not found"), { status: 404 });
    }
    if (req.user?.role === "company" && internship.c_by?.toString() !== req.user._id?.toString()) {
      throw Object.assign(new Error("Not authorized to update this internship"), { status: 403 });
    }

    internship.isActive = !internship.isActive;
    await internship.save();

    const internshipObj = internship.toObject();
    const resolvedDomains = Array.isArray(internshipObj.domains) && internshipObj.domains.length
      ? internshipObj.domains
      : (internshipObj.domain ? internshipObj.domain.split(",").map((s) => s.trim()).filter(Boolean) : []);
    delete internshipObj.domain;
    internshipObj.domains = resolvedDomains;

    res.status(200).json({
      success: true,
      message: `Internship ${internship.isActive ? "activated" : "deactivated"} successfully`,
      data: internshipObj,
    });
  } catch (error) {
    next(error);
  }
};

// ── Update Application Status (Select Candidate) ────────────────
export const updateApplicationStatus = async (req, res, next) => {
  try {
    const { applicationId } = req.params;
    const { status } = req.body;

    if (!["applied", "selected", "rejected"].includes(status)) {
      throw Object.assign(new Error("Invalid status value"), { status: 400 });
    }

    const application = await AppliedJob.findById(applicationId);
    if (!application) {
      throw Object.assign(new Error("Application not found"), { status: 404 });
    }

    application.status = status;
    await application.save();

    res.status(200).json({
      success: true,
      message: `Candidate status updated to ${status}`,
      data: application,
    });
  } catch (error) {
    next(error);
  }
};

// ── Get Selected Candidates for Internship ──────────────────────
export const getSelectedCandidates = async (req, res, next) => {
  try {
    const { jobId } = req.params;

    const applications = await AppliedJob.find({
      jobId,
      status: "selected",
    })
      .populate("userId", "name email phone")
      .populate("resumeId", "fileName fileUrl pdfUrl")
      .sort({ createdAt: -1 })
      .lean();

    const selectedList = await Promise.all(
      applications.map(async (app, index) => {
        const userDetails = await UserDetails.findOne({
          userId: app.userId?._id,
        })
          .select("collegeName ugCollegeName pgCollegeName location city ugDegree ugYear pgDegree pgYear")
          .lean();

        let resumeUrl = app.resumeId?.fileUrl || app.resumeId?.pdfUrl || "";
        let resumeName = app.resumeId?.fileName || "Resume.pdf";
        if (!resumeUrl && app.userId?._id) {
          const userResume = await Resume.findOne({ userId: app.userId._id }).sort({ createdAt: -1 }).lean();
          if (userResume) {
            resumeUrl = userResume.fileUrl || userResume.pdfUrl || "";
            resumeName = userResume.fileName || "Resume.pdf";
          }
        }

        const candidateCity = userDetails?.city || app.location || userDetails?.location || "-";

        return {
          userId: app.userId?._id,
          id: app.userId?._id || app._id,
          applicationId: app._id,
          sNo: String(index + 1).padStart(2, "0"),
          name: app.userId?.name || "Candidate",
          mail: app.userId?.email || "",
          contact: app.userId?.phone || "",
          college: userDetails?.collegeName || userDetails?.ugCollegeName || userDetails?.pgCollegeName || "-",
          location: candidateCity,
          city: candidateCity,
          department: userDetails?.pgDegree || userDetails?.ugDegree || "-",
          year: userDetails?.ugYear || userDetails?.pgYear || "-",
          resumeUrl,
          resumeName,
        };
      })
    );

    res.status(200).json({
      success: true,
      count: selectedList.length,
      data: selectedList,
    });
  } catch (error) {
    next(error);
  }
};

// Helper: Parse date string to UTC Midnight Date to prevent local timezone offsets
const parseToUTCMidnight = (dateStr) => {
  if (!dateStr) return new Date();
  if (dateStr.includes('/')) {
    const [dd, mm, yyyy] = dateStr.split('/');
    return new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 0, 0, 0, 0));
  }
  const cleanDateStr = dateStr.split('T')[0];
  const parts = cleanDateStr.split('-').map(Number);
  if (parts.length === 3) {
    return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0));
  }
  const d = new Date(dateStr);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
};

// ── Save / Update Daily Attendance ─────────────────────────────
export const saveAttendance = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const { date, records } = req.body;

    if (!date || !Array.isArray(records) || records.length === 0) {
      throw Object.assign(new Error("Date and records array are required"), { status: 400 });
    }

    // Ensure all candidates have a designated attendance status before committing records
    const hasUnmarked = records.some(
      (record) => !record.status || (record.status.toLowerCase() !== "present" && record.status.toLowerCase() !== "absent")
    );
    if (hasUnmarked) {
      throw Object.assign(
        new Error("Attendance must be marked (Present or Absent) for all candidates before saving"),
        { status: 400 }
      );
    }

    const attendanceDate = parseToUTCMidnight(date);

    const operations = records.map((record) => {
      const recordStatus = (record.status || "").toLowerCase();
      const validStatus = recordStatus === "absent" ? "absent" : "present";

      return {
        updateOne: {
          filter: { jobId, userId: record.userId, date: attendanceDate },
          update: {
            $set: {
              jobId,
              jobType: "Internship",
              userId: record.userId,
              c_by: req.user._id,
              date: attendanceDate,
              status: validStatus,
            },
          },
          upsert: true,
        },
      };
    });

    if (operations.length > 0) {
      await Attendance.bulkWrite(operations);
    }

    res.status(200).json({
      success: true,
      message: "Attendance saved successfully",
    });
  } catch (error) {
    next(error);
  }
};

// ── Get Attendance History List (Grouped by Date) ─────────────
export const getAttendanceHistory = async (req, res, next) => {
  try {
    const { jobId } = req.params;

    const history = await Attendance.aggregate([
      { $match: { jobId: new mongoose.Types.ObjectId(jobId) } },
      {
        $group: {
          _id: { $dateToString: { format: "%d/%m/%Y", date: "$date", timezone: "UTC" } },
          rawDate: { $first: "$date" },
          presentCount: {
            $sum: { $cond: [{ $eq: ["$status", "present"] }, 1, 0] },
          },
          absentCount: {
            $sum: { $cond: [{ $eq: ["$status", "absent"] }, 1, 0] },
          },
        },
      },
      { $sort: { rawDate: -1 } },
    ]);

    const formattedHistory = history.map((item, index) => ({
      id: item._id,
      sNo: String(index + 1).padStart(2, "0"),
      date: item._id,
      rawDate: item.rawDate,
      presentCount: item.presentCount > 0 ? item.presentCount : null,
      absentCount: item.absentCount > 0 ? item.absentCount : null,
    }));

    res.status(200).json({
      success: true,
      count: formattedHistory.length,
      data: formattedHistory,
    });
  } catch (error) {
    next(error);
  }
};

// ── Get Date Attendance Details ────────────────────────────────
export const getAttendanceDetails = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const { date } = req.query;

    if (!date) {
      throw Object.assign(new Error("Date query parameter is required"), { status: 400 });
    }

    const searchDate = parseToUTCMidnight(date);

    const attendanceRecords = await Attendance.find({
      jobId,
      date: searchDate,
    })
      .populate("userId", "name email phone")
      .lean();

    const candidateDetails = await Promise.all(
      attendanceRecords.map(async (record, index) => {
        const userDetails = await UserDetails.findOne({
          userId: record.userId?._id,
        })
          .select("collegeName")
          .lean();

        return {
          id: record.userId?._id || record._id,
          sNo: String(index + 1).padStart(2, "0"),
          name: record.userId?.name || "Candidate",
          college: userDetails?.collegeName || "-",
          contact: record.userId?.phone || "-",
          mail: record.userId?.email || "-",
          status: record.status === "present" ? "Present" : "Absent",
        };
      })
    );

    res.status(200).json({
      success: true,
      data: candidateDetails,
    });
  } catch (error) {
    next(error);
  }
};

// ── Get Applied Candidate Profile ───────────────────────────────
export const getAppliedCandidateProfile = async (req, res, next) => {
  try {
    const { applicationId } = req.params;

    const application = await AppliedJob.findById(applicationId)
      .populate("userId", "name email phone role")
      .populate("resumeId", "fileName fileUrl pdfUrl fileSize mimeType")
      .lean();

    if (!application) {
      throw Object.assign(new Error("Application not found"), { status: 404 });
    }

    const userDetails = await UserDetails.findOne({
      userId: application.userId?._id,
    }).lean();

    let resumeUrl = application.resumeId?.fileUrl || application.resumeId?.pdfUrl || "";
    let resumeName = application.resumeId?.fileName || "Resume.pdf";
    if (!resumeUrl && application.userId?._id) {
      const userResume = await Resume.findOne({ userId: application.userId._id })
        .sort({ createdAt: -1 })
        .lean();
      if (userResume) {
        resumeUrl = userResume.fileUrl || userResume.pdfUrl || "";
        resumeName = userResume.fileName || "Resume.pdf";
      }
    }

    const rawPortfolios = Array.isArray(application.portfolios) && application.portfolios.length > 0
      ? application.portfolios
      : (Array.isArray(application.portfolio) && application.portfolio.length > 0
        ? application.portfolio
        : (typeof application.portfolio === "string" && application.portfolio.trim()
          ? [{ field_name: "Portfolio", portfolio: application.portfolio.trim() }]
          : []));

    const candidateProfile = {
      userId: application.userId?._id || application.userId,
      applicationId: application._id,
      jobId: application.jobId,
      jobType: application.jobType,
      status: application.status || "applied",
      appliedAt: application.createdAt,
      portfolios: rawPortfolios,
      portfolio: rawPortfolios.length > 0 ? rawPortfolios : null,

      // Personal Info
      name: userDetails?.name || application.userId?.name || "",
      email: application.userId?.email || "",
      mail: application.userId?.email || "",
      contact: application.userId?.phone || "",
      phoneNumber: application.userId?.phone || "",
      profilePic: userDetails?.profile_pic || null,
      profile_pic: userDetails?.profile_pic || null,
      gender: userDetails?.gender || "",
      dob: userDetails?.dob || null,
      address: userDetails?.address || "",
      city: userDetails?.city || "",
      currentStatus: userDetails?.currentStatus || "",
      education: userDetails?.education || "",
      highestQualification: userDetails?.highQualification || userDetails?.education || "",

      // Educational Details
      college: userDetails?.ugCollegeName || userDetails?.pgCollegeName || "",
      collegeName: userDetails?.ugCollegeName || userDetails?.pgCollegeName || "",
      department: userDetails?.ugFieldOfStudy || userDetails?.pgFieldOfStudy || "",
      degree: userDetails?.ugDegree || userDetails?.pgDegree || "",
      ugDegree: userDetails?.ugDegree || "",
      ugFieldOfStudy: userDetails?.ugFieldOfStudy || "",
      ugYear: userDetails?.ugYear || null,
      year: userDetails?.ugYear || userDetails?.pgYear || "",
      ugCollegeName: userDetails?.ugCollegeName || "",
      ugModeOfStudy: userDetails?.ugModeOfstudy || "",
      ugPercentage: userDetails?.ugPercentage || "",
      pgDegree: userDetails?.pgDegree || "",
      pgFieldOfStudy: userDetails?.pgFieldOfStudy || "",
      pgYear: userDetails?.pgYear || null,
      pgCollegeName: userDetails?.pgCollegeName || "",
      pgModeOfStudy: userDetails?.pgModeOfstudy || "",
      pgPercentage: userDetails?.pgPercentage || "",
      academicAchievement: Array.isArray(userDetails?.academicAchievements)
        ? userDetails.academicAchievements.join(", ")
        : userDetails?.academicAchievements || "",

      // Skills
      primarySkills: userDetails?.skills?.primary_skills?.length
        ? userDetails.skills.primary_skills
        : [],
      toolsAndTechnologies: userDetails?.skills?.tools?.length
        ? userDetails.skills.tools
        : [],
      languagesKnown: userDetails?.skills?.languages?.length
        ? userDetails.skills.languages
        : [],

      // Resume
      resumeUrl,
      resumeName,
    };

    res.status(200).json({
      success: true,
      status: true,
      data: candidateProfile,
    });
  } catch (error) {
    next(error);
  }
};

// ── Save or Update Performance Evaluation ──────────────────────
export const savePerformanceEvaluation = async (req, res, next) => {
  try {
    const { applicationId, jobId, ratings, remarks } = req.body;

    if (!applicationId) {
      throw Object.assign(new Error("Application ID is required"), { status: 400 });
    }

    const application = await AppliedJob.findById(applicationId);
    if (!application) {
      throw Object.assign(new Error("Application not found"), { status: 404 });
    }

    const evaluation = await PerformanceEvaluation.findOneAndUpdate(
      { applicationId },
      {
        $set: {
          applicationId,
          jobId: jobId || application.jobId,
          userId: application.userId,
          evaluatorId: req.user?._id,
          ratings: ratings || {},
          remarks: remarks || {},
        },
      },
      { new: true, upsert: true, runValidators: true }
    );

    res.status(200).json({
      success: true,
      message: "Performance evaluation saved successfully",
      data: evaluation,
    });
  } catch (error) {
    next(error);
  }
};

// ── Get Performance Evaluation by Application ID ─────────────
export const getPerformanceEvaluation = async (req, res, next) => {
  try {
    const { applicationId } = req.params;

    const evaluation = await PerformanceEvaluation.findOne({ applicationId });

    res.status(200).json({
      success: true,
      data: evaluation || null,
    });
  } catch (error) {
    next(error);
  }
};

