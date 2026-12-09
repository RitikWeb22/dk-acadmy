import mongoose from 'mongoose';
import { Doubt } from '../models/Doubt.js';
import { Course } from '../models/Course.js';
import { broadcastDoubtAnswered, broadcastNewDoubt } from '../sockets/socket.js';
import { escapeRegex, getPagination } from '../utils/sanitize.js';
/**
 * Get all doubts with search & filters
 */
export const getDoubts = async (req, res) => {
    try {
        const { status, subject, courseId, search, mine, page = 1, limit = 50 } = req.query;
        const filter = {};
        if (typeof status === 'string' && status && status !== 'ALL') {
            filter.status = status.trim();
        }
        if (typeof subject === 'string' && subject && subject !== 'ALL') {
            filter.subject = subject.trim();
        }
        if (typeof courseId === 'string' && courseId && courseId !== 'ALL') {
            filter.courseId = courseId.trim();
        }
        if (search) {
            const q = escapeRegex(String(search).trim());
            filter.$or = [
                { studentName: { $regex: q, $options: 'i' } },
                { question: { $regex: q, $options: 'i' } },
                { chapter: { $regex: q, $options: 'i' } },
                { topic: { $regex: q, $options: 'i' } },
                { courseTitle: { $regex: q, $options: 'i' } }
            ];
        }
        const { page: safePage, limit: safeLimit, skip } = getPagination(page, limit, 50, 100);
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'COUNSELOR', 'CMS_MANAGER', 'LEAD_MANAGER', 'DIRECTOR'].includes(requesterRole);
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required to view doubts.' });
            return;
        }
        if (String(mine || '').toLowerCase() === 'true') {
            filter.studentId = req.user._id;
        }
        else if (!isStaff) {
            const enrolledIds = (req.user.enrolledCourses || []).map((c) => typeof c === 'string' ? c : c?.courseId || c?.id || String(c)).filter(Boolean);
            // Object-level authorization: students can only read their own doubts or doubts in courses they are enrolled in (or free courses)
            const freeCourses = await Course.find({ $or: [{ price: 0 }, { isFree: true }] })
                .select('_id slug')
                .lean()
                .catch(() => []);
            const allowedCourseIds = new Set(enrolledIds);
            for (const fc of freeCourses) {
                if (fc._id)
                    allowedCourseIds.add(String(fc._id));
                if (fc.slug)
                    allowedCourseIds.add(String(fc.slug));
            }
            const ownerClauses = [{ studentId: req.user._id }];
            if (allowedCourseIds.size > 0) {
                ownerClauses.push({ courseId: { $in: Array.from(allowedCourseIds) } });
            }
            filter.$and = filter.$and ? [...filter.$and, { $or: ownerClauses }] : [{ $or: ownerClauses }];
        }
        const query = Doubt.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(safeLimit);
        if (!isStaff) {
            query.select('-studentEmail -studentPhone');
        }
        const doubts = await query.lean();
        const total = await Doubt.countDocuments(filter);
        // Return actual doubts from database
        res.status(200).json({
            success: true,
            data: doubts,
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
 * Student raises a new doubt
 */
export const createDoubt = async (req, res) => {
    try {
        const { courseId, courseTitle, subject, chapter, topic, doubtTitle, lessonId, lessonTitle, lessonType, question, questionImage, studentName, studentEmail, studentPhone, priority } = req.body;
        if (!courseId || !question) {
            res.status(400).json({ success: false, message: 'Course and question are required' });
            return;
        }
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required to submit a doubt' });
            return;
        }
        const requesterRole = String(req.user.role || '').toUpperCase();
        const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'COUNSELOR', 'CMS_MANAGER', 'LEAD_MANAGER', 'DIRECTOR'].includes(requesterRole);
        const resolvedTopic = (doubtTitle || topic || 'Concept Query').trim();
        const doubt = await Doubt.create({
            studentId: req.user._id,
            studentName: isStaff ? (studentName || req.user.name || 'JEE Aspirant') : (req.user.name || studentName || 'JEE Aspirant'),
            studentEmail: isStaff ? (studentEmail || req.user.email || '') : (req.user.email || ''),
            studentPhone: isStaff
                ? ((studentPhone && !studentPhone.includes('8287384970')) ? studentPhone : (req.user.phone && !req.user.phone.includes('8287384970') ? req.user.phone : ''))
                : (req.user.phone && !req.user.phone.includes('8287384970') ? req.user.phone : ''),
            courseId,
            courseTitle: courseTitle || 'JEE Ultimate Pinnacle',
            subject: ['Physics', 'Chemistry', 'Mathematics', 'General'].includes(subject) ? subject : 'Mathematics',
            chapter: chapter || lessonTitle || 'General',
            topic: resolvedTopic,
            doubtTitle: resolvedTopic,
            lessonId: lessonId || '',
            lessonTitle: lessonTitle || chapter || '',
            lessonType: lessonType || 'video',
            question: question.trim(),
            questionImage: questionImage || '',
            priority: ['HIGH', 'MEDIUM', 'LOW'].includes(priority) ? priority : 'MEDIUM',
            status: 'PENDING'
        });
        broadcastNewDoubt(doubt);
        res.status(201).json({ success: true, data: doubt });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Admin answers student doubt and sends instant Socket.IO broadcast to student
 */
export const answerDoubt = async (req, res) => {
    try {
        const { id } = req.params;
        const answerText = (req.body.answerText || req.body.answer || '').trim();
        const adminName = (req.body.adminName || req.body.facultyName || req.user?.name || 'DK Sir (Director)').trim();
        const attachmentUrl = (req.body.attachmentUrl || req.body.answerImage || '').trim();
        if (!answerText) {
            res.status(400).json({ success: false, message: 'Answer text cannot be empty' });
            return;
        }
        const doubt = await Doubt.findById(id);
        if (!doubt) {
            res.status(404).json({ success: false, message: 'Doubt not found' });
            return;
        }
        const adminAnswer = {
            adminId: req.user?._id?.toString() || 'director_admin',
            adminName: adminName || req.user?.name || 'DK Sir (Director)',
            answerText: answerText.trim(),
            attachmentUrl: attachmentUrl || '',
            answeredAt: new Date()
        };
        doubt.status = 'ANSWERED';
        doubt.answer = adminAnswer;
        await doubt.save();
        // Broadcast instant Socket.IO event so student gets real-time message on their UI
        broadcastDoubtAnswered(doubt);
        res.status(200).json({
            success: true,
            message: 'Doubt answered successfully and student notified via Socket.IO',
            data: doubt
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Update doubt status directly
 */
export const updateDoubtStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;
        if (!['PENDING', 'ANSWERED', 'REJECTED'].includes(status)) {
            res.status(400).json({ success: false, message: 'Invalid status' });
            return;
        }
        const doubt = await Doubt.findByIdAndUpdate(id, { status }, { returnDocument: 'after' });
        if (!doubt) {
            res.status(404).json({ success: false, message: 'Doubt not found' });
            return;
        }
        res.status(200).json({ success: true, data: doubt });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Delete doubt
 */
export const deleteDoubt = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id);
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const doubt = await Doubt.findOneAndDelete(isObjectId ? { $or: [{ _id: idStr }, { id: idStr }] } : { id: idStr });
        if (!doubt) {
            res.status(404).json({ success: false, message: 'Doubt not found' });
            return;
        }
        res.status(200).json({ success: true, message: 'Doubt deleted successfully' });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Toggle like on a doubt
 */
export const toggleLikeDoubt = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user?._id?.toString() || req.user?.id;
        if (!userId) {
            res.status(401).json({ success: false, message: 'Authentication required to like a doubt.' });
            return;
        }
        const doubt = await Doubt.findById(id);
        if (!doubt) {
            res.status(404).json({ success: false, message: 'Doubt not found' });
            return;
        }
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'COUNSELOR', 'CMS_MANAGER', 'LEAD_MANAGER', 'DIRECTOR'].includes(requesterRole);
        if (!isStaff && doubt.studentId?.toString() !== userId) {
            const enrolledSet = new Set((req.user?.enrolledCourses || []).map((c) => typeof c === 'string' ? c : c?.courseId || c?.id || String(c)));
            let hasCourseAccess = enrolledSet.has('all-access') || (doubt.courseId ? enrolledSet.has(String(doubt.courseId)) : false);
            if (!hasCourseAccess && doubt.courseId) {
                const courseQuery = mongoose.Types.ObjectId.isValid(String(doubt.courseId))
                    ? { $or: [{ _id: doubt.courseId }, { slug: doubt.courseId }] }
                    : { slug: doubt.courseId };
                const course = await Course.findOne(courseQuery).select('price isFree').lean().catch(() => null);
                if (course && (Number(course.price) === 0 || course.isFree === true)) {
                    hasCourseAccess = true;
                }
            }
            if (!hasCourseAccess) {
                res.status(403).json({ success: false, message: 'Forbidden: Enrollment required to interact with this course doubt.' });
                return;
            }
        }
        if (!doubt.likedBy) {
            doubt.likedBy = [];
        }
        const hasLiked = doubt.likedBy.includes(userId);
        if (hasLiked) {
            doubt.likedBy = doubt.likedBy.filter((u) => u !== userId);
            doubt.likes = Math.max(0, (doubt.likes || 1) - 1);
        }
        else {
            doubt.likedBy.push(userId);
            doubt.likes = (doubt.likes || 0) + 1;
        }
        await doubt.save();
        res.status(200).json({
            success: true,
            likes: doubt.likes,
            isLiked: !hasLiked,
            data: doubt
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
