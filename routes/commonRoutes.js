import express from "express";
import { isAuthenticated, authorizeRoles } from "../middleware/authMiddleware.js";
import { deleteModuleItem, deleteModulePost } from "../controller/commonController.js";
import { submitAppWaitlist, getAppWaitlistLeads } from "../controller/appWaitlistController.js";

const router = express.Router();

/**
 * Public lead-capture endpoint for upcoming app waitlist (e.g., iOS App Store).
 * Admin GET endpoint lists captured leads for conversion follow-up.
 */
router.post("/app-waitlist", submitAppWaitlist);
router.get("/app-waitlist", isAuthenticated, authorizeRoles("admin"), getAppWaitlistLeads);

/**
 * Universal deletion route serving all client modules (Events, Competitions,
 * Seminars, Conferences, Jobs, Internships, Freelance).
 * Enforces JWT authentication, role/ownership verification, cascade cleanup,
 * and media unlinking uniformly across all platform roles (Admin, College, Company).
 */
router.delete("/module/:moduleType/:id", isAuthenticated, deleteModuleItem);

/**
 * Universal module post image deletion route serving Events, Competitions,
 * Conferences, Seminars, and Companies without duplicating endpoints.
 */
router.delete("/module/:moduleType/:id/post", isAuthenticated, deleteModulePost);

export default router;

