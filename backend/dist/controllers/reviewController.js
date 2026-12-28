import mongoose from 'mongoose';
import { Review } from '../models/Review.js';
import { broadcastReviewCreated, broadcastReviewUpdated, broadcastReviewDeleted } from '../sockets/socket.js';
import { escapeRegex, getPagination } from '../utils/sanitize.js';
import { invalidateAnalyticsCache } from './analyticsController.js';
/**
 * Get all reviews with filters for course, rating, status, reply status, and text search
 */
export const getAllReviews = async (req, res) => {
    try {
        const { courseId, rating, status, hasReply, search, page = 1, limit = 50 } = req.query;
        const roleUpper = String(req.user?.role || '').toUpperCase();
        const isAdmin = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'DIRECTOR'].includes(roleUpper);
        const filter = {};
        if (courseId && courseId !== 'ALL') {
            filter.courseId = String(courseId);
        }
        if (rating && rating !== 'ALL') {
            filter.rating = Number(rating);
        }
        // Security (H-13): Public visitors only see APPROVED reviews; admins can filter any status
        if (isAdmin) {
            if (status && status !== 'ALL') {
                filter.status = String(status);
            }
        }
        else {
            filter.status = 'APPROVED';
        }
        if (hasReply === 'true') {
            filter['adminReply.content'] = { $exists: true, $ne: '' };
        }
        else if (hasReply === 'false') {
            filter['adminReply.content'] = { $exists: false };
        }
        if (search) {
            const q = escapeRegex(String(search).trim());
            filter.$or = [
                { studentName: { $regex: q, $options: 'i' } },
                { title: { $regex: q, $options: 'i' } },
                { content: { $regex: q, $options: 'i' } },
                { courseTitle: { $regex: q, $options: 'i' } }
            ];
        }
        const { page: safePage, limit: safeLimit, skip } = getPagination(page, limit, 50, 100);
        // Security (H-13): Strip studentEmail PII from public review responses
        const query = Review.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(safeLimit);
        if (!isAdmin) {
            query.select('-studentEmail');
        }
        const reviews = await query.lean();
        const total = await Review.countDocuments(filter);
        res.status(200).json({
            success: true,
            data: reviews,
            pagination: {
                total,
                page: safePage,
                pages: Math.ceil(total / safeLimit)
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Submit student review (authenticated, enrollment-verified)
 */
export const createReview = async (req, res) => {
    try {
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required to submit a review.' });
            return;
        }
        const { courseId, courseTitle, lectureId, lectureTitle, rating, confidenceLevel, satisfiedWithDepth, title, content } = req.body;
        if (!courseId || rating === undefined || rating === null) {
            res.status(400).json({ success: false, message: 'Course ID and rating are required' });
            return;
        }
        const numericRating = Number(rating);
        if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
            res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
            return;
        }
        const safeContent = (content && String(content).trim())
            ? String(content).trim()
            : `Confidence: ${confidenceLevel || 'Quite confident'} | Satisfied with depth: ${satisfiedWithDepth || 'Yes'}`;
        const safeTitle = (title && String(title).trim())
            ? String(title).trim()
            : (lectureTitle ? `Feedback on ${lectureTitle}` : safeContent.slice(0, 60));
        // Security (H-13): Verify enrollment server-side rather than hardcoding isVerifiedPurchase: true
        const enrolled = Array.isArray(req.user.enrolledCourses) ? req.user.enrolledCourses : [];
        const isVerifiedPurchase = enrolled.some((c) => {
            const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
            return cId === String(courseId) || cId === 'all-access';
        });
        const review = await Review.create({
            studentId: req.user._id,
            studentName: req.user.name || 'Aspirant',
            studentEmail: req.user.email || '',
            courseId: String(courseId),
            courseTitle: courseTitle ? String(courseTitle).trim() : 'JEE Course',
            lectureId: lectureId ? String(lectureId).trim() : '',
            lectureTitle: lectureTitle ? String(lectureTitle).trim() : '',
            rating: Number(rating),
            confidenceLevel: confidenceLevel ? String(confidenceLevel).trim() : '',
            satisfiedWithDepth: satisfiedWithDepth ? String(satisfiedWithDepth).trim() : '',
            title: safeTitle,
            content: safeContent,
            status: isVerifiedPurchase ? 'APPROVED' : 'PENDING',
            isVerifiedPurchase
        });
        broadcastReviewCreated(review);
        await invalidateAnalyticsCache();
        const safeReview = review.toObject();
        delete safeReview.studentEmail;
        res.status(201).json({ success: true, data: safeReview });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Update review moderation status: APPROVED | HIDDEN | FLAGGED
 */
export const updateReviewStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;
        if (!['APPROVED', 'PENDING', 'REJECTED', 'HIDDEN', 'FLAGGED'].includes(status)) {
            res.status(400).json({ success: false, message: 'Invalid status' });
            return;
        }
        const review = await Review.findByIdAndUpdate(id, { status }, { new: true });
        if (!review) {
            res.status(404).json({ success: false, message: 'Review not found' });
            return;
        }
        broadcastReviewUpdated(review);
        await invalidateAnalyticsCache();
        res.status(200).json({ success: true, data: review });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Reply or edit existing reply to student review
 */
export const replyToReview = async (req, res) => {
    try {
        const { id } = req.params;
        const rawReply = typeof req.body.content === 'string' && req.body.content.trim()
            ? req.body.content
            : req.body.replyContent;
        if (!rawReply || typeof rawReply !== 'string' || !rawReply.trim()) {
            res.status(400).json({ success: false, message: 'Reply content cannot be empty' });
            return;
        }
        const review = await Review.findById(id);
        if (!review) {
            res.status(404).json({ success: false, message: 'Review not found' });
            return;
        }
        const adminReply = {
            adminId: req.user?._id?.toString() || 'director_admin',
            adminName: req.user?.name || 'DK Sir (Director)',
            content: rawReply.trim(),
            createdAt: review.adminReply?.createdAt || new Date(),
            updatedAt: new Date()
        };
        review.adminReply = adminReply;
        await review.save();
        broadcastReviewUpdated(review);
        await invalidateAnalyticsCache();
        res.status(200).json({ success: true, data: review });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Delete review
 */
export const deleteReview = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id);
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const review = await Review.findOneAndDelete(isObjectId ? { $or: [{ _id: idStr }, { id: idStr }] } : { id: idStr });
        if (!review) {
            res.status(404).json({ success: false, message: 'Review not found' });
            return;
        }
        broadcastReviewDeleted(String(id));
        await invalidateAnalyticsCache();
        res.status(200).json({ success: true, message: 'Review deleted successfully' });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
