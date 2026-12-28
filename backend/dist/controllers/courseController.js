import mongoose from 'mongoose';
import { Course } from '../models/Course.js';
import { FreeLecture } from '../models/FreeLecture.js';
import { CMSConfig } from '../models/CMS.js';
import { escapeRegex, getPagination } from '../utils/sanitize.js';
import { broadcastCMSUpdated, broadcastCourseCreated, broadcastCourseUpdated, broadcastCourseDeleted } from '../sockets/socket.js';
import { cacheGet, cacheSet, cacheDel } from '../config/redis.js';
import { invalidateSeoMetaCache } from '../utils/seoRenderer.js';
import { invalidateAnalyticsCache } from './analyticsController.js';
import { logger } from '../config/logger.js';
function normalizeCoursePayload(data) {
    const normalized = { ...data };
    // Normalize pricing
    if (typeof normalized.price === 'string') {
        const parsed = parseInt(normalized.price.replace(/\D/g, ''), 10);
        normalized.price = isNaN(parsed) ? 0 : Math.max(0, parsed);
    }
    else if (normalized.numericPrice !== undefined) {
        const parsed = Number(normalized.numericPrice);
        normalized.price = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    }
    else if (normalized.price !== undefined) {
        const parsed = Number(normalized.price);
        normalized.price = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    }
    if (typeof normalized.originalPrice === 'string') {
        const parsed = parseInt(normalized.originalPrice.replace(/\D/g, ''), 10);
        normalized.originalPrice = isNaN(parsed) ? undefined : parsed;
    }
    // Auto calculate discount percentage
    if (normalized.originalPrice && normalized.originalPrice > normalized.price && normalized.price >= 0) {
        const calcDiscount = Math.round(((normalized.originalPrice - normalized.price) / normalized.originalPrice) * 100);
        normalized.discountPercentage = calcDiscount;
        if (normalized.pricingConfig) {
            normalized.pricingConfig.discountPercentage = calcDiscount;
        }
    }
    // Synchronize pricingConfig if passed separately or vice versa
    if (normalized.pricingConfig) {
        if (!normalized.pricingConfig.originalPrice && normalized.originalPrice) {
            normalized.pricingConfig.originalPrice = normalized.originalPrice;
        }
        if (!normalized.pricingConfig.sellingPrice && normalized.price !== undefined) {
            normalized.pricingConfig.sellingPrice = normalized.price;
        }
    }
    else if (normalized.price !== undefined) {
        normalized.pricingConfig = {
            originalPrice: normalized.originalPrice || normalized.price,
            sellingPrice: normalized.price,
            discountPercentage: normalized.discountPercentage || 0,
            registrationFee: 0,
            includesGst: true,
            couponEligible: true,
            installmentAvailable: false,
            enrollmentStatus: 'open'
        };
    }
    // Derive goal from category or targetClass if not explicitly set
    if (!normalized.goal) {
        const str = `${normalized.category || ''} ${normalized.targetClass || ''} ${normalized.title || ''}`.toLowerCase();
        if (str.includes('neet'))
            normalized.goal = 'neet';
        else if (str.includes('foundation') || str.includes('class 8') || str.includes('class 9') || str.includes('class 10'))
            normalized.goal = 'classes-8-12';
        else
            normalized.goal = 'jee';
    }
    else {
        normalized.goal = normalized.goal.toLowerCase();
    }
    // Synchronize curriculumSubjects and curriculumSections
    if (Array.isArray(normalized.curriculumSubjects) && normalized.curriculumSubjects.length > 0) {
        const sections = [];
        const syllabusObj = {
            physics: [],
            chemistry: [],
            mathematics: []
        };
        normalized.curriculumSubjects.forEach((subj) => {
            const sName = (subj.name || '').toLowerCase();
            const targetSyllabus = sName.includes('phys') ? syllabusObj.physics
                : sName.includes('chem') ? syllabusObj.chemistry
                    : sName.includes('math') ? syllabusObj.mathematics
                        : null;
            (subj.units || []).forEach((unit, uIdx) => {
                (unit.chapters || []).forEach((chap, cIdx) => {
                    if (targetSyllabus && chap.title && !targetSyllabus.includes(chap.title)) {
                        targetSyllabus.push(chap.title);
                    }
                    sections.push({
                        id: chap.id || `sec-${uIdx}-${cIdx}`,
                        title: `${subj.name ? `${subj.name} - ` : ''}${unit.title ? `${unit.title}: ` : ''}${chap.title || `Chapter ${cIdx + 1}`}`,
                        description: chap.description || unit.description || '',
                        lectures: Array.isArray(chap.lectures) ? chap.lectures : []
                    });
                });
            });
        });
        if (sections.length > 0) {
            normalized.curriculumSections = sections;
        }
        if (!normalized.syllabus || (normalized.syllabus.physics?.length === 0 && normalized.syllabus.chemistry?.length === 0 && normalized.syllabus.mathematics?.length === 0)) {
            normalized.syllabus = syllabusObj;
        }
    }
    // Synchronize order & sortOrder for DPP/PYQ-compatible positioning
    if (normalized.order !== undefined || normalized.sortOrder !== undefined) {
        const rawOrder = normalized.order !== undefined ? normalized.order : normalized.sortOrder;
        const parsedOrder = Number(rawOrder);
        if (Number.isFinite(parsedOrder) && parsedOrder >= 0) {
            const cleanOrder = Math.floor(parsedOrder);
            normalized.order = cleanOrder;
            normalized.sortOrder = cleanOrder;
        }
    }
    // Synchronize leadFaculty and instructor
    if (normalized.leadFaculty?.name && !normalized.instructor) {
        normalized.instructor = normalized.leadFaculty.name;
    }
    else if (normalized.instructor && (!normalized.leadFaculty || !normalized.leadFaculty.name)) {
        normalized.leadFaculty = {
            name: normalized.instructor,
            designation: 'Senior Faculty',
            experience: '15+ Years',
            profileImage: '/img/dk-sir-real.jpg',
            description: 'Expert faculty member dedicated to IIT-JEE and Foundation excellence.',
            isVerified: true
        };
    }
    return normalized;
}
const isCourseAdmin = (req) => {
    const role = String(req.user?.role || '').toUpperCase();
    return ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY', 'DIRECTOR'].includes(role);
};
const isUserEnrolledInCourse = (course, req) => {
    if (isCourseAdmin(req))
        return true;
    if (Number(course?.price) === 0 || course?.isFree === true)
        return true;
    const user = req.user;
    if (!user)
        return false;
    const enrolled = Array.isArray(user.enrolledCourses) ? user.enrolledCourses : [];
    return enrolled.some((c) => {
        const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
        return cId === course.id || cId === course.slug || cId === String(course._id) || cId === 'all-access';
    });
};
const getEffectiveCourseOrder = (c) => {
    if (typeof c?.order === 'number' && c.order > 0)
        return c.order;
    if (typeof c?.sortOrder === 'number' && c.sortOrder > 0)
        return c.sortOrder;
    return 999999;
};
const sortCoursesByOrder = (list) => [...list].sort((a, b) => {
    const ordA = getEffectiveCourseOrder(a);
    const ordB = getEffectiveCourseOrder(b);
    if (ordA !== ordB)
        return ordA - ordB;
    const timeA = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
});
const attachCourseOrderField = (c) => {
    if (!c || typeof c !== 'object')
        return c;
    const eff = typeof c.order === 'number' && c.order > 0
        ? c.order
        : typeof c.sortOrder === 'number' && c.sortOrder > 0
            ? c.sortOrder
            : 0;
    return { ...c, order: eff, sortOrder: eff };
};
const sanitizeCourseForRequester = (course, req) => {
    if (!course)
        return course;
    const withOrder = attachCourseOrderField(course);
    if (isUserEnrolledInCourse(withOrder, req))
        return withOrder;
    const clone = { ...withOrder };
    if (Array.isArray(clone.curriculumSections)) {
        clone.curriculumSections = clone.curriculumSections.map((sec) => ({
            ...sec,
            lectures: Array.isArray(sec.lectures)
                ? sec.lectures.map((lec) => {
                    const isFreeLec = Boolean(lec?.isFreePreview || lec?.isFree || lec?.isPreview);
                    if (isFreeLec && lec?.isLocked !== true)
                        return lec;
                    const lockedLec = { ...lec, isLocked: true };
                    delete lockedLec.videoUrl;
                    delete lockedLec.notesPdfUrl;
                    delete lockedLec.dppPdfUrl;
                    delete lockedLec.dppUrl;
                    delete lockedLec.mcqs;
                    return lockedLec;
                })
                : []
        }));
    }
    return clone;
};
export const getAllCourses = async (req, res) => {
    try {
        // Responses vary by auth/enrollment state; disable browser/proxy caching & ETag 304 races
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        const { category, targetClass, mode, goal, academicSession, status, includeDrafts, search, page, limit } = req.query;
        const filter = {};
        const requesterIsAdmin = isCourseAdmin(req);
        // Exclude permanently deleted courses
        let deletedIdsFailed = false;
        const deletedConfig = await CMSConfig.findOne({ key: 'deleted_course_ids' })
            .lean()
            .catch(() => {
            deletedIdsFailed = true;
            return null;
        });
        const deletedIds = Array.isArray(deletedConfig?.data)
            ? deletedConfig.data.map((id) => String(id || '').trim()).filter(Boolean)
            : [];
        const isDefaultQuery = !category && !targetClass && !mode && !goal && !academicSession && !status && !includeDrafts && !search && !page && !limit;
        if (isDefaultQuery && !requesterIsAdmin) {
            const cachedCourses = await cacheGet('courses:all');
            // Never serve a poisoned empty array from Redis cache
            if (Array.isArray(cachedCourses) && cachedCourses.length > 0) {
                const filteredCached = deletedIds.length > 0
                    ? cachedCourses.filter((c) => !deletedIds.includes(String(c._id)) &&
                        !deletedIds.includes(c.slug) &&
                        !deletedIds.includes(c.id) &&
                        !deletedIds.includes(c.title))
                    : cachedCourses;
                if (filteredCached.length > 0) {
                    const safeCached = sortCoursesByOrder(filteredCached).map((c) => sanitizeCourseForRequester(c, req));
                    res.status(200).json({ success: true, count: safeCached.length, deletedIds, data: safeCached });
                    return;
                }
            }
        }
        if (deletedIds.length > 0 && !requesterIsAdmin) {
            const objectIds = deletedIds.filter(id => /^[0-9a-fA-F]{24}$/.test(id));
            filter._id = { $nin: objectIds };
            filter.slug = { $nin: deletedIds };
            filter.title = { $nin: deletedIds };
        }
        if (category && category !== 'All')
            filter.category = String(category);
        if (targetClass && targetClass !== 'All')
            filter.targetClass = String(targetClass);
        if (mode && mode !== 'All')
            filter.deliveryMode = String(mode);
        if (goal && goal !== 'All' && goal !== 'all') {
            filter.$or = [
                { goal: String(goal).toLowerCase() },
                { goal: String(goal) }
            ];
        }
        if (academicSession && academicSession !== 'All') {
            filter.academicSession = String(academicSession);
        }
        // Security (C-09): Only admins may view draft/archived courses
        if (requesterIsAdmin) {
            if (status && status !== 'All') {
                filter.status = String(status).toLowerCase();
            }
            else if (includeDrafts !== 'true') {
                filter.status = { $nin: ['draft', 'archived'] };
            }
        }
        else {
            filter.status = { $nin: ['draft', 'archived'] };
            filter.isPublished = { $ne: false };
        }
        if (search && typeof search === 'string' && search.trim()) {
            const q = escapeRegex(search.trim());
            const searchConditions = [
                { title: { $regex: q, $options: 'i' } },
                { subtitle: { $regex: q, $options: 'i' } },
                { slug: { $regex: q, $options: 'i' } }
            ];
            if (filter.$or) {
                filter.$and = [{ $or: filter.$or }, { $or: searchConditions }];
                delete filter.$or;
            }
            else {
                filter.$or = searchConditions;
            }
        }
        if (limit) {
            const pagination = getPagination(page, limit, 20, 100);
            const [courses, total] = await Promise.all([
                Course.find(filter)
                    .sort({ order: 1, sortOrder: 1, createdAt: -1 })
                    .skip(pagination.skip)
                    .limit(pagination.limit)
                    .lean(),
                Course.countDocuments(filter)
            ]);
            const sortedPage = sortCoursesByOrder(courses);
            res.status(200).json({
                success: true,
                count: sortedPage.length,
                total,
                page: pagination.page,
                totalPages: Math.ceil(total / pagination.limit),
                hasMore: pagination.page * pagination.limit < total,
                data: sortedPage.map((c) => sanitizeCourseForRequester(c, req))
            });
            return;
        }
        const rawCourses = await Course.find(filter).sort({ order: 1, sortOrder: 1, createdAt: -1 }).lean();
        // Also synthesize course tracks from FreeLecture collection that are not already in Course collection
        const existingSlugs = new Set(rawCourses.map((c) => String(c.slug || '').toLowerCase()));
        let freeLecturesFailed = false;
        const freeLectures = await FreeLecture.find(deletedIds.length > 0 ? { trackId: { $nin: deletedIds }, title: { $nin: deletedIds } } : {})
            .sort({ trackId: 1, order: 1 })
            .lean()
            .catch((err) => {
            freeLecturesFailed = true;
            logger.warn({ err: err?.message || err }, '[getAllCourses] FreeLecture query failed; skipping cache write');
            return [];
        });
        const trackMap = new Map();
        for (const lec of freeLectures) {
            const tid = String(lec.trackId || '').trim().toLowerCase();
            if (!tid || existingSlugs.has(tid) || deletedIds.includes(tid))
                continue;
            if (!trackMap.has(tid))
                trackMap.set(tid, []);
            trackMap.get(tid).push(lec);
        }
        const synthesizedTrackCourses = [];
        trackMap.forEach((trackLecs, tid) => {
            if (trackLecs.length === 0)
                return;
            const first = trackLecs[0];
            const freeCount = trackLecs.filter((l) => l.isFree).length;
            const paidPrice = trackLecs.find((l) => !l.isFree && l.price > 0)?.price || 0;
            const effTrackOrder = typeof first.trackOrder === 'number' && first.trackOrder > 0
                ? first.trackOrder
                : 0;
            synthesizedTrackCourses.push({
                _id: first._id,
                id: tid,
                slug: tid,
                order: effTrackOrder,
                sortOrder: effTrackOrder,
                title: first.trackTitle || first.title,
                description: first.description ||
                    'Masterclass lecture series featuring structured video lessons, notes, and JEE Main/Advanced practice.',
                category: first.subject || 'Mathematics',
                targetClass: first.targetClass || 'Class 11 & 12',
                targetYear: 'Target JEE 2026/27',
                targetExam: first.targetExam || 'JEE Main & Advanced',
                instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                price: freeCount === trackLecs.length ? 0 : paidPrice,
                originalPrice: freeCount === trackLecs.length ? 999 : paidPrice + 500,
                tier: freeCount === trackLecs.length ? 'Free' : 'Paid',
                deliveryMode: 'Structured Recorded',
                mode: 'Structured Recorded',
                courseType: 'recorded',
                duration: `${trackLecs.length} Lectures`,
                coverImage: first.thumbnailUrl || '/img/dk-sir.jpg',
                demoVideoUrl: first.videoUrl || '',
                tags: Array.isArray(first.tags) ? first.tags : [],
                badge: first.badge ||
                    (freeCount === trackLecs.length ? '100% Free Demo' : `${freeCount} Free Lectures`),
                features: [
                    `${trackLecs.length} Structured Video Lectures`,
                    'Interactive Lesson MCQs & Instant Score Tracking',
                    'Downloadable Practice DPPs & Notes PDF'
                ],
                curriculumSections: [
                    {
                        id: `sec-${tid}`,
                        title: first.trackTitle || first.title,
                        description: first.description || '',
                        lectures: trackLecs.map((l, idx) => ({
                            id: l.id || String(l._id) || `lec-${idx + 1}`,
                            title: l.title,
                            duration: l.duration || '45 min',
                            videoUrl: l.videoUrl,
                            isFree: Boolean(l.isFree),
                            isFreePreview: Boolean(l.isFree),
                            isPreview: Boolean(l.isFree),
                            isLocked: !l.isFree,
                            price: l.isFree ? 0 : (l.price || 499),
                            notesPdfUrl: l.notesPdfUrl,
                            dppPdfUrl: l.dppUrl,
                            points: Number(l.points) || 40,
                            mcqs: Array.isArray(l.mcqs) ? l.mcqs : []
                        }))
                    }
                ],
                isPublished: true,
                status: 'published',
                enrolmentCount: 120,
                rating: 4.9
            });
        });
        const courses = sortCoursesByOrder([...rawCourses, ...synthesizedTrackCourses]).map(attachCourseOrderField);
        // Never poison Redis with empty or partially degraded results
        if (isDefaultQuery && !requesterIsAdmin && !freeLecturesFailed && !deletedIdsFailed && courses.length > 0) {
            await cacheSet('courses:all', courses, 60);
        }
        const safeCourses = courses.map((c) => sanitizeCourseForRequester(c, req));
        res.status(200).json({ success: true, count: safeCourses.length, deletedIds, data: safeCourses });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const getCourseBySlug = async (req, res) => {
    try {
        // Responses vary by auth/enrollment state; disable browser/proxy caching & ETag 304 races
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        const slug = String(req.params.slug);
        const cacheKey = `course:${slug}`;
        const requesterIsAdmin = isCourseAdmin(req);
        const cachedCourse = await cacheGet(cacheKey);
        if (cachedCourse && typeof cachedCourse === 'object' && (cachedCourse._id || cachedCourse.id || cachedCourse.slug)) {
            if (!requesterIsAdmin &&
                (String(cachedCourse.status || '').toLowerCase() === 'draft' ||
                    String(cachedCourse.status || '').toLowerCase() === 'archived' ||
                    cachedCourse.isPublished === false)) {
                res.status(404).json({ success: false, message: 'Course not found' });
                return;
            }
            res.status(200).json({ success: true, data: sanitizeCourseForRequester(cachedCourse, req) });
            return;
        }
        const courseLookupOr = [{ slug }];
        if (/^[0-9a-fA-F]{24}$/.test(slug)) {
            courseLookupOr.push({ _id: slug });
        }
        let course = await Course.findOne({ $or: courseLookupOr }).lean();
        // Query matching FreeLecture records for this course/track (never pass undefined trackTitle)
        const freeLecOr = [{ trackId: slug }];
        if (course?.title && typeof course.title === 'string' && course.title.trim()) {
            freeLecOr.push({ trackTitle: course.title });
        }
        let freeLecturesFailed = false;
        const freeLectures = await FreeLecture.find({ $or: freeLecOr })
            .sort({ order: 1 })
            .lean()
            .catch((err) => {
            freeLecturesFailed = true;
            logger.warn({ err: err?.message || err, slug }, '[getCourseBySlug] FreeLecture query failed; skipping cache write');
            return [];
        });
        // If not found in Course collection, try synthesizing from FreeLecture
        if (!course) {
            if (freeLectures && freeLectures.length > 0) {
                const first = freeLectures[0];
                const freeCount = freeLectures.filter((l) => l.isFree).length;
                const paidPrice = freeLectures.find((l) => !l.isFree && l.price > 0)?.price || 0;
                course = {
                    _id: first._id,
                    id: slug,
                    slug,
                    title: first.trackTitle || first.title,
                    description: first.description ||
                        'Masterclass lecture series featuring structured video lessons, notes, and JEE Main/Advanced practice.',
                    category: first.subject || 'Mathematics',
                    targetClass: first.targetClass || 'Class 11 & 12',
                    targetYear: 'Target JEE 2026/27',
                    targetExam: first.targetExam || 'JEE Main & Advanced',
                    instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                    price: freeCount === freeLectures.length ? 0 : paidPrice,
                    originalPrice: freeCount === freeLectures.length ? 999 : paidPrice + 500,
                    tier: freeCount === freeLectures.length ? 'Free' : 'Paid',
                    deliveryMode: 'Structured Recorded',
                    mode: 'Structured Recorded',
                    courseType: 'recorded',
                    duration: `${freeLectures.length} Lectures`,
                    coverImage: first.thumbnailUrl || '/img/dk-sir.jpg',
                    demoVideoUrl: first.videoUrl || '',
                    tags: Array.isArray(first.tags) ? first.tags : [],
                    badge: first.badge ||
                        (freeCount === freeLectures.length ? '100% Free Demo' : `${freeCount} Free Lectures`),
                    features: [
                        `${freeLectures.length} Structured Video Lectures`,
                        'Interactive Lesson MCQs & Instant Score Tracking',
                        'Downloadable Practice DPPs & Notes PDF'
                    ],
                    curriculumSections: [
                        {
                            id: `sec-${slug}`,
                            title: first.trackTitle || first.title,
                            description: first.description || '',
                            lectures: freeLectures.map((l, idx) => ({
                                id: l.id || String(l._id) || `lec-${idx + 1}`,
                                title: l.title,
                                duration: l.duration || '45 min',
                                videoUrl: l.videoUrl,
                                isFree: Boolean(l.isFree),
                                isFreePreview: Boolean(l.isFree),
                                isPreview: Boolean(l.isFree),
                                isLocked: !l.isFree,
                                price: l.isFree ? 0 : (l.price || 499),
                                notesPdfUrl: l.notesPdfUrl,
                                dppPdfUrl: l.dppUrl,
                                points: Number(l.points) || 40,
                                mcqs: Array.isArray(l.mcqs) ? l.mcqs : []
                            }))
                        }
                    ],
                    isPublished: true,
                    status: 'published',
                    enrolmentCount: 120,
                    rating: 4.9
                };
            }
            else {
                res.status(404).json({ success: false, message: 'Course not found' });
                return;
            }
        }
        else if (Array.isArray(course.curriculumSections) && freeLectures && freeLectures.length > 0) {
            // Synchronize curriculumSections with FreeLecture collection so free/paid accurately reflects admin state
            course.curriculumSections = course.curriculumSections.map((sec) => ({
                ...sec,
                lectures: (sec.lectures || []).map((lec, idx) => {
                    const fl = freeLectures.find((item) => item.id === lec.id ||
                        String(item._id) === String(lec._id) ||
                        (item.title && lec.title && item.title.trim().toLowerCase() === lec.title.trim().toLowerCase())) || freeLectures[idx];
                    if (fl) {
                        return {
                            ...lec,
                            isFree: Boolean(fl.isFree),
                            isFreePreview: Boolean(fl.isFree),
                            isPreview: Boolean(fl.isFree),
                            isLocked: !fl.isFree,
                            price: fl.isFree ? 0 : (fl.price || 499)
                        };
                    }
                    return lec;
                })
            }));
        }
        if (!requesterIsAdmin &&
            (String(course.status || '').toLowerCase() === 'draft' ||
                String(course.status || '').toLowerCase() === 'archived' ||
                course.isPublished === false)) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        if (!freeLecturesFailed && course) {
            await cacheSet(cacheKey, course, 60);
        }
        res.status(200).json({ success: true, data: sanitizeCourseForRequester(course, req) });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const createCourse = async (req, res) => {
    try {
        let courseData = normalizeCoursePayload({ ...req.body });
        if (!courseData.title) {
            res.status(400).json({ success: false, message: 'Course title is required' });
            return;
        }
        // Auto-generate slug if not provided
        if (!courseData.slug) {
            courseData.slug = courseData.title
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/(^-|-$)+/g, '');
        }
        // Normalize price to number
        if (typeof courseData.price === 'string') {
            const parsed = parseInt(courseData.price.replace(/\D/g, ''), 10);
            courseData.price = isNaN(parsed) ? 0 : parsed;
        }
        else if (courseData.numericPrice !== undefined) {
            courseData.price = Number(courseData.numericPrice);
        }
        // Normalize originalPrice to number
        if (typeof courseData.originalPrice === 'string') {
            const parsed = parseInt(courseData.originalPrice.replace(/\D/g, ''), 10);
            courseData.originalPrice = isNaN(parsed) ? undefined : parsed;
        }
        // Provide sensible defaults for required schema fields
        if (!courseData.category) {
            courseData.category = 'JEE Main & Advanced';
        }
        if (!courseData.targetClass) {
            courseData.targetClass = 'Class 11th';
        }
        if (!courseData.targetYear) {
            courseData.targetYear = 'Target JEE 2028';
        }
        if (!courseData.deliveryMode) {
            courseData.deliveryMode = courseData.mode || 'Online Live';
        }
        if (!courseData.mode) {
            courseData.mode = courseData.deliveryMode;
        }
        // Normalize tags
        if (courseData.tags) {
            if (!Array.isArray(courseData.tags)) {
                courseData.tags = typeof courseData.tags === 'string'
                    ? courseData.tags.split(',').map((t) => t.trim()).filter(Boolean)
                    : [];
            }
        }
        else {
            courseData.tags = [];
        }
        if (courseData.status && typeof courseData.status === 'string') {
            courseData.status = courseData.status.toLowerCase();
        }
        // Check if course with this slug exists
        const existing = await Course.findOne({ slug: courseData.slug });
        if (existing) {
            // Update existing course instead of hard erroring
            const updated = await Course.findByIdAndUpdate(existing._id, courseData, {
                new: true,
                runValidators: true
            });
            if (updated) {
                try {
                    const toRestore = new Set([courseData.slug, courseData.title, String(updated._id)].filter(Boolean).map(String));
                    const existingDeleted = await CMSConfig.findOne({ key: 'deleted_course_ids' });
                    if (existingDeleted && Array.isArray(existingDeleted.data)) {
                        const cleaned = existingDeleted.data.filter((item) => !toRestore.has(String(item)));
                        if (cleaned.length !== existingDeleted.data.length) {
                            existingDeleted.data = cleaned;
                            await existingDeleted.save();
                        }
                    }
                }
                catch { }
                await cacheDel('courses:all', `course:${existing.slug}`, `course:${existing._id}`);
                await Promise.all([
                    invalidateSeoMetaCache([`/courses/${existing.slug}`, `/courses/${existing._id}`]),
                    invalidateAnalyticsCache()
                ]);
                broadcastCourseUpdated(updated);
                res.status(200).json({
                    success: true,
                    message: 'Existing course updated successfully',
                    data: updated
                });
                return;
            }
        }
        const newCourse = await Course.create(courseData);
        // Ensure newly created course's slug/title are removed from deleted_course_ids blacklist
        try {
            const toRestore = new Set([courseData.slug, courseData.title, String(newCourse._id)].filter(Boolean).map(String));
            const existingDeleted = await CMSConfig.findOne({ key: 'deleted_course_ids' });
            if (existingDeleted && Array.isArray(existingDeleted.data)) {
                const cleaned = existingDeleted.data.filter((item) => !toRestore.has(String(item)));
                if (cleaned.length !== existingDeleted.data.length) {
                    existingDeleted.data = cleaned;
                    await existingDeleted.save();
                }
            }
        }
        catch {
            // non-blocking
        }
        await cacheDel('courses:all');
        await Promise.all([
            invalidateSeoMetaCache([`/courses/${newCourse.slug}`, `/courses/${newCourse._id}`]),
            invalidateAnalyticsCache()
        ]);
        broadcastCourseCreated(newCourse);
        res.status(201).json({
            success: true,
            message: 'Course created and persisted to MongoDB successfully',
            data: newCourse
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[CreateCourse Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateCourse = async (req, res) => {
    try {
        const id = String(req.params.id);
        const updates = normalizeCoursePayload({ ...req.body });
        // 1. Normalize price if passed as string or numeric
        if (typeof updates.price === 'string') {
            const parsed = parseInt(updates.price.replace(/\D/g, ''), 10);
            updates.price = isNaN(parsed) ? 0 : parsed;
        }
        else if (updates.numericPrice !== undefined) {
            updates.price = Number(updates.numericPrice);
        }
        // 2. Normalize originalPrice if passed as string (e.g. "₹45,000" -> 45000)
        if (typeof updates.originalPrice === 'string') {
            const parsed = parseInt(updates.originalPrice.replace(/\D/g, ''), 10);
            updates.originalPrice = isNaN(parsed) ? undefined : parsed;
        }
        // 3. Normalize tags
        if (updates.tags) {
            if (!Array.isArray(updates.tags)) {
                updates.tags = typeof updates.tags === 'string'
                    ? updates.tags.split(',').map((t) => t.trim()).filter(Boolean)
                    : [];
            }
        }
        // 4. Normalize features
        if (updates.features && typeof updates.features === 'string') {
            updates.features = [updates.features];
        }
        // Try finding by _id, slug, or title across all provided identifiers
        const cleanId = id.trim().replace(/^["']|["']$/g, '');
        const orClauses = [];
        // 1. Check ID as 24-hex ObjectId
        if (/^[0-9a-fA-F]{24}$/.test(cleanId)) {
            orClauses.push({ _id: cleanId });
        }
        // 2. Check cleanId as slug
        if (cleanId) {
            orClauses.push({ slug: cleanId });
        }
        // 3. Check updates._id or updates.id
        const payloadId = updates._id || updates.id;
        if (payloadId && /^[0-9a-fA-F]{24}$/.test(String(payloadId).trim())) {
            orClauses.push({ _id: String(payloadId).trim() });
        }
        // 4. Check updates.slug
        if (updates.slug && updates.slug !== cleanId) {
            orClauses.push({ slug: updates.slug });
        }
        // 5. Check original title if provided
        if (updates.originalTitle && typeof updates.originalTitle === 'string' && updates.originalTitle.trim()) {
            const origEscaped = updates.originalTitle.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            orClauses.push({ title: updates.originalTitle.trim() });
            orClauses.push({ title: { $regex: new RegExp(`^${origEscaped}$`, 'i') } });
        }
        // 6. Check title
        if (updates.title && typeof updates.title === 'string' && updates.title.trim()) {
            const titleEscaped = updates.title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            orClauses.push({ title: updates.title.trim() });
            orClauses.push({ title: { $regex: new RegExp(`^${titleEscaped}$`, 'i') } });
        }
        // Never modify immutable _id field in MongoDB document updates
        delete updates._id;
        // Normalize status & ensure published courses remain published
        if (updates.status && typeof updates.status === 'string') {
            updates.status = updates.status.toLowerCase();
            if (updates.status === 'published' && updates.isPublished === undefined) {
                updates.isPublished = true;
            }
            else if ((updates.status === 'draft' || updates.status === 'archived') && updates.isPublished === undefined) {
                updates.isPublished = false;
            }
        }
        let updated = null;
        if (orClauses.length > 0) {
            updated = await Course.findOneAndUpdate({ $or: orClauses }, updates, { new: true, runValidators: false });
        }
        // Fuzzy title match fallback
        if (!updated && updates.title && typeof updates.title === 'string' && updates.title.trim()) {
            const escaped = updates.title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            updated = await Course.findOneAndUpdate({ title: { $regex: new RegExp(escaped, 'i') } }, updates, { new: true, runValidators: false });
        }
        // If not found in MongoDB (e.g. was a catalog course not yet saved to DB), UPSERT it!
        if (!updated) {
            const courseSlug = updates.slug || (updates.title ? updates.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') : `course-${Date.now()}`);
            // Safety check: ensure slug doesn't already exist to prevent duplicate creation
            const existingBySlug = await Course.findOne({ slug: courseSlug });
            if (existingBySlug) {
                updated = await Course.findByIdAndUpdate(existingBySlug._id, updates, { new: true, runValidators: false });
            }
            else {
                const newCourseDoc = {
                    ...updates,
                    title: updates.title || 'Untitled Course',
                    slug: courseSlug,
                    category: updates.category || 'JEE Main & Advanced',
                    targetClass: updates.targetClass || 'Class 11th',
                    targetYear: updates.targetYear || 'Target JEE 2028',
                    price: typeof updates.price === 'number' ? updates.price : 0,
                    originalPrice: typeof updates.originalPrice === 'number' ? updates.originalPrice : undefined,
                    deliveryMode: updates.deliveryMode || updates.mode || 'Online Live',
                    mode: updates.mode || updates.deliveryMode || 'Online Live',
                    isPublished: updates.isPublished !== false,
                    status: (typeof updates.status === 'string' ? updates.status.toLowerCase() : 'published')
                };
                updated = await Course.create(newCourseDoc);
                await cacheDel('courses:all', `course:${courseSlug}`, `course:${updated._id}`);
                await Promise.all([
                    invalidateSeoMetaCache([`/courses/${courseSlug}`, `/courses/${updated._id}`]),
                    invalidateAnalyticsCache()
                ]);
                broadcastCourseCreated(updated);
                res.status(200).json({
                    success: true,
                    message: 'Course created and persisted to MongoDB successfully',
                    data: updated
                });
                return;
            }
        }
        if (!updated) {
            res.status(404).json({ success: false, message: 'Course not found to update' });
            return;
        }
        await cacheDel('courses:all', `course:${id}`, `course:${updated.slug}`, `course:${updated._id}`);
        await Promise.all([
            invalidateSeoMetaCache([`/courses/${id}`, `/courses/${updated.slug}`, `/courses/${updated._id}`]),
            invalidateAnalyticsCache()
        ]);
        broadcastCourseUpdated(updated);
        res.status(200).json({
            success: true,
            message: 'Course updated successfully in MongoDB',
            data: updated
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[UpdateCourse Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const deleteCourse = async (req, res) => {
    try {
        const id = String(req.params.id);
        const cleanId = id.replace(/^\//, '');
        const queryConditions = [
            { slug: id },
            { slug: cleanId },
            { slug: `/${cleanId}` },
            { title: id },
            { title: cleanId }
        ];
        if (/^[0-9a-fA-F]{24}$/.test(cleanId)) {
            queryConditions.push({ _id: cleanId });
        }
        const slugified = cleanId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        if (slugified) {
            queryConditions.push({ slug: slugified });
            queryConditions.push({ slug: `/${slugified}` });
        }
        const deleted = await Course.findOneAndDelete({ $or: queryConditions });
        // Store in CMSConfig blacklist so it is never re-seeded or returned
        const toBlacklist = [id, cleanId];
        if (deleted?._id)
            toBlacklist.push(String(deleted._id));
        if (deleted?.slug) {
            toBlacklist.push(deleted.slug);
            toBlacklist.push(deleted.slug.replace(/^\//, ''));
        }
        if (deleted?.title)
            toBlacklist.push(deleted.title);
        if (slugified)
            toBlacklist.push(slugified);
        try {
            const existingDeleted = await CMSConfig.findOne({ key: 'deleted_course_ids' });
            if (!existingDeleted) {
                await CMSConfig.create({
                    key: 'deleted_course_ids',
                    data: toBlacklist,
                    updatedBy: req.user?.email || 'Admin'
                });
            }
            else {
                const merged = Array.from(new Set([...(existingDeleted.data || []), ...toBlacklist]));
                existingDeleted.data = merged;
                await existingDeleted.save();
            }
        }
        catch (cmsErr) {
            logger.warn({ err: cmsErr?.message || cmsErr }, '[deleteCourse] CMSConfig blacklist warning');
        }
        await cacheDel('courses:all', `course:${id}`, `course:${deleted?._id}`, `course:${deleted?.slug}`);
        await Promise.all([
            invalidateSeoMetaCache([
                `/courses/${id}`,
                ...(deleted?._id ? [`/courses/${deleted._id}`] : []),
                ...(deleted?.slug ? [`/courses/${deleted.slug}`] : [])
            ]),
            invalidateAnalyticsCache()
        ]);
        broadcastCourseDeleted(id);
        if (deleted?._id && String(deleted._id) !== id)
            broadcastCourseDeleted(String(deleted._id));
        if (deleted?.slug && deleted.slug !== id)
            broadcastCourseDeleted(deleted.slug);
        res.status(200).json({
            success: true,
            message: 'Course deleted successfully from MongoDB',
            deletedId: deleted?._id || id
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[DeleteCourse Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const duplicateCourse = async (req, res) => {
    try {
        const { id } = req.params;
        const cleanId = String(id).trim();
        const source = await Course.findOne({
            $or: [
                { _id: cleanId.match(/^[0-9a-fA-F]{24}$/) ? cleanId : null },
                { slug: cleanId },
                { id: cleanId }
            ]
        }).lean();
        if (!source) {
            res.status(404).json({ success: false, message: 'Course not found to duplicate' });
            return;
        }
        const { _id, createdAt, updatedAt, __v, ...dataToClone } = source;
        const baseSlug = `${source.slug || 'course'}-copy`;
        let uniqueSlug = baseSlug;
        let counter = 1;
        while (await Course.findOne({ slug: uniqueSlug })) {
            uniqueSlug = `${baseSlug}-${counter++}`;
        }
        const clonedCourse = await Course.create({
            ...dataToClone,
            title: `${source.title} (Copy)`,
            slug: uniqueSlug,
            status: 'draft',
            isPublished: false,
            enrolmentCount: 0
        });
        await cacheDel('courses:all');
        await Promise.all([
            invalidateSeoMetaCache([`/courses/${clonedCourse.slug}`, `/courses/${clonedCourse._id}`]),
            invalidateAnalyticsCache()
        ]);
        broadcastCourseCreated(clonedCourse);
        res.status(201).json({
            success: true,
            message: 'Course duplicated successfully as draft',
            data: clonedCourse
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[DuplicateCourse Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateCourseStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;
        if (!status || !['draft', 'published', 'archived', 'Draft', 'Published', 'Archived'].includes(status)) {
            res.status(400).json({ success: false, message: 'Invalid course status provided' });
            return;
        }
        const normStatus = String(status).toLowerCase();
        const isPublished = normStatus === 'published';
        const cleanId = String(id).trim();
        const updated = await Course.findOneAndUpdate({
            $or: [
                { _id: cleanId.match(/^[0-9a-fA-F]{24}$/) ? cleanId : null },
                { slug: cleanId }
            ]
        }, { status: normStatus, isPublished }, { new: true });
        if (!updated) {
            res.status(404).json({ success: false, message: 'Course not found to update status' });
            return;
        }
        await cacheDel('courses:all', `course:${updated.slug}`, `course:${updated._id}`);
        await Promise.all([
            invalidateSeoMetaCache([`/courses/${updated.slug}`, `/courses/${updated._id}`]),
            invalidateAnalyticsCache()
        ]);
        broadcastCourseUpdated(updated);
        res.status(200).json({
            success: true,
            message: `Course status changed to ${normStatus}`,
            data: updated
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[UpdateCourseStatus Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const reorderCourses = async (req, res) => {
    try {
        const { items } = req.body || {};
        if (!Array.isArray(items) || items.length === 0) {
            res.status(400).json({ success: false, message: 'items array is required with { id, order }' });
            return;
        }
        const keysToInvalidate = new Set(['courses:all']);
        const bulkOps = items.map((item, idx) => {
            const idStr = String(item.id || '').trim();
            const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
            const filter = isObjectId
                ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { slug: idStr }] }
                : { slug: idStr };
            const orderVal = typeof item.order === 'number' && Number.isFinite(item.order) && item.order > 0
                ? Math.floor(item.order)
                : idx + 1;
            keysToInvalidate.add(`course:${idStr}`);
            return {
                updateOne: {
                    filter,
                    update: { $set: { order: orderVal, sortOrder: orderVal } }
                }
            };
        });
        await Course.bulkWrite(bulkOps, { ordered: false });
        await cacheDel(...Array.from(keysToInvalidate));
        await Promise.all([
            invalidateSeoMetaCache(),
            invalidateAnalyticsCache()
        ]).catch(() => { });
        broadcastCMSUpdated('courses', undefined, { reordered: true, count: items.length });
        res.status(200).json({
            success: true,
            message: `Successfully reordered ${items.length} courses`
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[ReorderCourses Error]');
        res.status(500).json({ success: false, message: 'Failed to reorder courses', details: error.message });
    }
};
