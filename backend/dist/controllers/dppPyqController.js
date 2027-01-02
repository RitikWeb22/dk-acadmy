import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { DppPyq } from '../models/DppPyq.js';
import { QuestionBank } from '../models/QuestionBank.js';
import { PdfImportHistory } from '../models/PdfImportHistory.js';
import { extractQuestionsFromPdfBuffer, extractQuestionsFromDocxBuffer, parseQuestionsFromText } from '../utils/pdfQuestionExtractor.js';
import { broadcastDppPyqCreated, broadcastDppPyqUpdated, broadcastDppPyqDeleted } from '../sockets/socket.js';
import { escapeRegex, getPagination } from '../utils/sanitize.js';
import { cacheDel, cacheDelPattern, cacheCoalescedFetch } from '../config/redis.js';
import { logger } from '../config/logger.js';
const SEED_QUESTIONS = [];
const SEED_DPP_PYQ_ITEMS = [
    {
        id: 'dpp-pyq-1',
        badgeCode: 'DPP • CHM',
        title: 'DPP-02: Organic Reaction Pathways & Inversion',
        slug: 'dpp-02-organic-reaction-pathways',
        moduleType: 'DPP',
        subject: 'Chemistry',
        categoryLabel: 'Chemistry DPP',
        questionsCount: 4,
        solutionNote: '4 with video solution',
        status: 'Published',
        attemptsCount: 1420,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-2',
        badgeCode: 'DPP • PHY',
        title: 'DPP-01: Rotational Dynamics & Rolling Constraints',
        slug: 'dpp-01-rotational-dynamics',
        moduleType: 'DPP',
        subject: 'Physics',
        categoryLabel: 'Physics DPP',
        questionsCount: 5,
        solutionNote: '5 with step PDF',
        status: 'Published',
        attemptsCount: 1890,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-3',
        badgeCode: 'PYQ • MTH',
        title: 'JEE Main 2018–2025: Definite Integration Archive',
        slug: 'pyq-maths-definite-integration',
        moduleType: 'PYQ',
        subject: 'Mathematics',
        chapter: 'Definite Integration',
        targetClass: 'Class 12th',
        categoryLabel: 'Maths PYQ',
        questionsCount: 25,
        solutionNote: '25 with DK Sir 20s tricks',
        status: 'Published',
        attemptsCount: 2450,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-4',
        badgeCode: 'BITSAT',
        title: 'BITSAT 2026 Speed Drill 03: Calculus & Vectors',
        slug: 'bitsat-2026-speed-drill-03',
        moduleType: 'BITSAT',
        subject: 'Mathematics',
        categoryLabel: 'BITSAT Speed Drill',
        questionsCount: 30,
        solutionNote: 'Strict 45s timer logic',
        status: 'Published',
        attemptsCount: 1640,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-5',
        badgeCode: 'DPP • MTH',
        title: 'DPP-04: Complex Numbers & Geometry of Circles',
        slug: 'dpp-04-complex-numbers',
        moduleType: 'DPP',
        subject: 'Mathematics',
        categoryLabel: 'Maths DPP',
        questionsCount: 6,
        solutionNote: 'Drafting answer keys',
        status: 'Draft',
        attemptsCount: 0,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-6',
        badgeCode: 'BITSAT',
        title: 'BITSAT Full Syllabus Speed Drill 04',
        slug: 'bitsat-speed-drill-04',
        moduleType: 'BITSAT',
        subject: 'Mixed',
        categoryLabel: 'BITSAT Speed Drill',
        questionsCount: 30,
        solutionNote: 'Ready for auto-release',
        status: 'Scheduled',
        scheduledDate: '30 Oct 2026 • 09:00 AM',
        attemptsCount: 0,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-7',
        badgeCode: 'PYQ • PHY',
        title: 'JEE Advanced 10-Year Mechanics Archive',
        slug: 'pyq-physics-jee-advanced-mechanics',
        moduleType: 'PYQ',
        subject: 'Physics',
        chapter: 'Rigid Body Dynamics',
        targetClass: 'Class 11th',
        categoryLabel: 'Physics PYQ',
        questionsCount: 35,
        solutionNote: '35 published',
        status: 'Published',
        attemptsCount: 1540,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-8',
        badgeCode: 'DPP • CHM',
        title: 'DPP-03: Coordination Compounds & Isomerism',
        slug: 'dpp-03-coordination-compounds',
        moduleType: 'DPP',
        subject: 'Chemistry',
        categoryLabel: 'Chemistry DPP',
        questionsCount: 8,
        solutionNote: 'Pending diagrams',
        status: 'Draft',
        attemptsCount: 0,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-9',
        badgeCode: 'PYQ • CHM',
        title: 'JEE Main 2019–2025: Chemical Thermodynamics Archives',
        slug: 'pyq-chem-thermodynamics',
        moduleType: 'PYQ',
        subject: 'Chemistry',
        chapter: 'Chemical Thermodynamics',
        targetClass: 'Class 11th',
        categoryLabel: 'Chemistry PYQ',
        questionsCount: 22,
        solutionNote: '22 with enthalpy shortcuts',
        status: 'Published',
        attemptsCount: 1120,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-13',
        badgeCode: 'PYQ • MTH',
        title: 'JEE Main 2020–2025: Straight Lines & Conic Sections Archive',
        slug: 'pyq-maths-straight-lines-conics',
        moduleType: 'PYQ',
        subject: 'Mathematics',
        chapter: 'Straight Lines',
        targetClass: 'Class 11th',
        categoryLabel: 'Maths PYQ',
        questionsCount: 20,
        solutionNote: '20 with DK Sir inspection tricks',
        status: 'Published',
        attemptsCount: 1850,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-14',
        badgeCode: 'PYQ • PHY',
        title: 'JEE Main 2019–2025: Electrostatics & Current Electricity Archive',
        slug: 'pyq-physics-electrostatics',
        moduleType: 'PYQ',
        subject: 'Physics',
        chapter: 'Electrostatics',
        targetClass: 'Class 12th',
        categoryLabel: 'Physics PYQ',
        questionsCount: 24,
        solutionNote: '24 with full KaTeX step solutions',
        status: 'Published',
        attemptsCount: 2110,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-10',
        badgeCode: 'DPP • PHY',
        title: 'DPP-03: Electrostatics, Gauss Law & Dipole Potentials',
        slug: 'dpp-03-electrostatics',
        moduleType: 'DPP',
        subject: 'Physics',
        categoryLabel: 'Physics DPP',
        questionsCount: 10,
        solutionNote: '10 with detailed video solutions',
        status: 'Published',
        attemptsCount: 1320,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-11',
        badgeCode: 'BITSAT',
        title: 'BITSAT 2026 Physics Rapid Fire: Optics & Modern Physics',
        slug: 'bitsat-rapid-fire-optics',
        moduleType: 'BITSAT',
        subject: 'Physics',
        categoryLabel: 'BITSAT Speed Drill',
        questionsCount: 25,
        solutionNote: 'Speed timing test format',
        status: 'Scheduled',
        scheduledDate: '05 Nov 2026 • 10:00 AM',
        attemptsCount: 0,
        questions: SEED_QUESTIONS
    },
    {
        id: 'dpp-pyq-12',
        badgeCode: 'DPP • MTH',
        title: 'DPP-05: Probability, Bayes Theorem & Binomial Distributions',
        slug: 'dpp-05-probability',
        moduleType: 'DPP',
        subject: 'Mathematics',
        categoryLabel: 'Maths DPP',
        questionsCount: 12,
        solutionNote: 'Under faculty editorial review',
        status: 'Draft',
        attemptsCount: 0,
        questions: SEED_QUESTIONS
    }
];
const DPP_LIST_PUBLIC_CACHE_KEY = 'dpp_pyq:list:public';
const DPP_ITEM_CACHE_PREFIX = 'dpp_pyq:item:';
const DPP_LIST_CACHE_TTL_SECONDS = 60;
const DPP_ITEM_CACHE_TTL_SECONDS = 120;
export const invalidateDppPyqCache = async () => {
    await Promise.all([
        cacheDel(DPP_LIST_PUBLIC_CACHE_KEY),
        cacheDelPattern(`${DPP_ITEM_CACHE_PREFIX}*`)
    ]);
};
const isDppAdmin = (req) => {
    const role = String(req.user?.role || '').toUpperCase();
    return ['ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER', 'AUTHOR', 'FACULTY', 'DIRECTOR'].includes(role);
};
const hasDppAccess = (doc, req) => {
    if (isDppAdmin(req))
        return true;
    const isPaid = doc?.isFree === false || String(doc?.accessMode || '').toLowerCase() === 'paid';
    if (!isPaid)
        return true;
    const user = req.user;
    if (!user)
        return false;
    const uid = user._id?.toString?.() || user.id;
    const enrolled = Array.isArray(user.enrolledCourses) ? user.enrolledCourses : [];
    if (Array.isArray(doc.unlockedStudents) && uid && doc.unlockedStudents.includes(uid))
        return true;
    return enrolled.some((c) => {
        const cId = typeof c === 'string' ? c : c?.courseId || c?.id;
        return cId === doc.id || cId === doc.slug || cId === String(doc._id) || cId === doc.courseId;
    });
};
const sanitizeDppDocForRequester = (raw, req) => {
    const doc = { ...raw };
    const admin = isDppAdmin(req);
    if (!admin) {
        delete doc.unlockedStudents;
        const access = hasDppAccess(doc, req);
        if (!access) {
            doc.isLocked = true;
            // Preserve explicitly free preview questions intact while redacting locked questions completely
            doc.questions = Array.isArray(doc.questions)
                ? doc.questions.map((q, idx) => {
                    if (q && q.isFree === true) {
                        return { ...q, isLocked: false };
                    }
                    return {
                        id: q?.id || `locked-q-${idx + 1}`,
                        qNum: q?.qNum ?? idx + 1,
                        topic: q?.topic || '',
                        difficulty: q?.difficulty || 'Moderate',
                        questionType: q?.questionType || 'SINGLE_CORRECT',
                        isFree: false,
                        isLocked: true,
                        statement: '',
                        options: []
                    };
                })
                : [];
            delete doc.pdfUrl;
            delete doc.solutionPdfUrl;
            delete doc.videoUrl;
        }
    }
    return doc;
};
export const getAllDppPyq = async (req, res) => {
    try {
        const { moduleType, subject, status, search, targetClass, class: classQuery, force, page, limit } = req.query;
        const isForce = force === 'true' || force === '1';
        const admin = isDppAdmin(req);
        const filter = {};
        if (moduleType && moduleType !== 'ALL') {
            filter.moduleType = { $regex: new RegExp(`^${escapeRegex(String(moduleType).trim())}$`, 'i') };
        }
        if (subject && subject !== 'ALL') {
            filter.subject = { $regex: new RegExp(`^${escapeRegex(String(subject).trim())}$`, 'i') };
        }
        if (status && status !== 'ALL') {
            filter.status = String(status);
        }
        // Security (C-06): Non-admins must never see Draft, Scheduled, or Archived DPP/PYQ sets
        if (!admin) {
            filter.status = { $nin: ['Draft', 'Scheduled', 'Archived'] };
        }
        const reqClass = targetClass || classQuery;
        if (reqClass && reqClass !== 'ALL') {
            const classStr = String(reqClass).trim();
            filter.targetClass = { $regex: new RegExp(escapeRegex(classStr), 'i') };
        }
        if (search && typeof search === 'string' && search.trim()) {
            const safeSearch = escapeRegex(search.trim());
            filter.$or = [
                { title: { $regex: safeSearch, $options: 'i' } },
                { slug: { $regex: safeSearch, $options: 'i' } },
                { categoryLabel: { $regex: safeSearch, $options: 'i' } },
                { badgeCode: { $regex: safeSearch, $options: 'i' } },
                { chapter: { $regex: safeSearch, $options: 'i' } }
            ];
        }
        const hasFilters = Boolean((moduleType && moduleType !== 'ALL') ||
            (subject && subject !== 'ALL') ||
            (status && status !== 'ALL') ||
            (reqClass && reqClass !== 'ALL') ||
            (search && typeof search === 'string' && search.trim()));
        const isAnonPublic = !admin && !req.user;
        // Redis-backed cache path with stampede protection (strictly for unauthenticated public listing without query filters)
        if (isAnonPublic && !hasFilters && !page && !limit) {
            if (isForce) {
                await cacheDel(DPP_LIST_PUBLIC_CACHE_KEY);
            }
            const { data: sanitizedItems } = await cacheCoalescedFetch(DPP_LIST_PUBLIC_CACHE_KEY, DPP_LIST_CACHE_TTL_SECONDS, async () => {
                const items = await DppPyq.find(filter).sort({ order: 1, createdAt: -1 }).lean().maxTimeMS(4000);
                const sanitized = items.map((item) => sanitizeDppDocForRequester(item, req));
                sanitized.sort((a, b) => {
                    const ordA = typeof a.order === 'number' && a.order > 0 ? a.order : 999999;
                    const ordB = typeof b.order === 'number' && b.order > 0 ? b.order : 999999;
                    if (ordA !== ordB)
                        return ordA - ordB;
                    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
                    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
                    return timeB - timeA;
                });
                return sanitized;
            }, { bypassRead: isForce });
            res.status(200).json(sanitizedItems);
            return;
        }
        if (page || limit) {
            const pagination = getPagination(page, limit, 20, 100);
            const [items, total] = await Promise.all([
                DppPyq.find(filter)
                    .sort({ order: 1, createdAt: -1 })
                    .skip(pagination.skip)
                    .limit(pagination.limit)
                    .select('-questions') // Exclude heavy questions array in listing for fast throughput
                    .lean()
                    .maxTimeMS(4000),
                DppPyq.countDocuments(filter)
            ]);
            const sanitizedPageItems = items.map((item) => sanitizeDppDocForRequester(item, req));
            const sortedPageItems = sanitizedPageItems.sort((a, b) => {
                const ordA = typeof a.order === 'number' && a.order > 0 ? a.order : 999999;
                const ordB = typeof b.order === 'number' && b.order > 0 ? b.order : 999999;
                if (ordA !== ordB)
                    return ordA - ordB;
                const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
                const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
                return timeB - timeA;
            });
            res.status(200).json({
                success: true,
                count: sortedPageItems.length,
                total,
                page: pagination.page,
                totalPages: Math.ceil(total / pagination.limit),
                hasMore: pagination.page * pagination.limit < total,
                data: sortedPageItems
            });
            return;
        }
        const items = await DppPyq.find(filter).sort({ order: 1, createdAt: -1 }).lean().maxTimeMS(4000);
        const sanitizedItems = items.map((item) => sanitizeDppDocForRequester(item, req));
        sanitizedItems.sort((a, b) => {
            const ordA = typeof a.order === 'number' && a.order > 0 ? a.order : 999999;
            const ordB = typeof b.order === 'number' && b.order > 0 ? b.order : 999999;
            if (ordA !== ordB)
                return ordA - ordB;
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return timeB - timeA;
        });
        res.status(200).json(sanitizedItems);
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error fetching DPP/PYQ items');
        res.status(500).json({ error: 'Failed to fetch DPP/PYQ items', details: error.message });
    }
};
export const getDppPyqByIdOrSlug = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id);
        const isAnonPublic = !isDppAdmin(req) && !req.user;
        const detailCacheKey = `${DPP_ITEM_CACHE_PREFIX}${idStr.replace(/[^a-zA-Z0-9_.-]/g, '_')}:public`;
        if (isAnonPublic) {
            const { data: cachedDoc } = await cacheCoalescedFetch(detailCacheKey, DPP_ITEM_CACHE_TTL_SECONDS, async () => {
                const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
                const filter = isObjectId
                    ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { id: idStr }, { slug: idStr }] }
                    : { $or: [{ id: idStr }, { slug: idStr }] };
                const item = await DppPyq.findOne(filter);
                if (!item)
                    return null;
                const rawDoc = item.toObject ? item.toObject() : item;
                if (rawDoc.status === 'Draft' || rawDoc.status === 'Scheduled' || rawDoc.status === 'Archived')
                    return null;
                return sanitizeDppDocForRequester(rawDoc, req);
            });
            if (!cachedDoc) {
                res.status(404).json({ error: 'DPP/PYQ item not found' });
                return;
            }
            res.status(200).json(cachedDoc);
            return;
        }
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const filter = isObjectId
            ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { id: idStr }, { slug: idStr }] }
            : { $or: [{ id: idStr }, { slug: idStr }] };
        const item = await DppPyq.findOne(filter);
        if (!item) {
            res.status(404).json({ error: 'DPP/PYQ item not found' });
            return;
        }
        const rawDoc = item.toObject ? item.toObject() : item;
        if (!isDppAdmin(req) && (rawDoc.status === 'Draft' || rawDoc.status === 'Scheduled' || rawDoc.status === 'Archived')) {
            res.status(404).json({ error: 'DPP/PYQ item not found' });
            return;
        }
        const doc = sanitizeDppDocForRequester(rawDoc, req);
        res.status(200).json(doc);
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error fetching DPP/PYQ item');
        res.status(500).json({ error: 'Failed to fetch DPP/PYQ item', details: error.message });
    }
};
export const createDppPyq = async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.title || !payload.title.trim()) {
            res.status(400).json({ error: 'Problem set title is required' });
            return;
        }
        const rawType = (payload.moduleType || payload.type || 'DPP').toString().toUpperCase();
        const validModuleType = ['DPP', 'PYQ', 'BITSAT'].includes(rawType) ? rawType : 'DPP';
        let subject = payload.subject || 'Mathematics';
        if (typeof subject === 'string') {
            const lower = subject.toLowerCase();
            if (lower.includes('math'))
                subject = 'Mathematics';
            else if (lower.includes('phys'))
                subject = 'Physics';
            else if (lower.includes('chem'))
                subject = 'Chemistry';
            else if (lower.includes('reason') || lower.includes('logic'))
                subject = 'Logical Reasoning';
            else if (lower.includes('eng'))
                subject = 'English Proficiency';
            else if (lower.includes('mixed') || lower.includes('all'))
                subject = 'Mixed';
            else
                subject = subject.trim() || 'Mathematics';
        }
        else {
            subject = 'Mathematics';
        }
        const baseSlug = payload.slug
            ? payload.slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '')
            : payload.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
        const existingSlug = await DppPyq.findOne({ slug: baseSlug });
        const finalSlug = existingSlug
            ? `${baseSlug}-${Date.now().toString().slice(-4)}`
            : (baseSlug || `drill-${Date.now()}`);
        const isPaperPaid = payload.isFree === false || payload.accessMode === 'paid';
        const firstNonEmpty = (...vals) => {
            for (const v of vals) {
                if (v !== undefined && v !== null && String(v).trim() !== '')
                    return String(v).trim();
            }
            return '';
        };
        const sanitizedQuestions = Array.isArray(payload.questions) && payload.questions.length > 0
            ? payload.questions.map((q, idx) => {
                const hasNumAns = firstNonEmpty(q.numericalAnswer) !== '';
                const isNumerical = q.questionType === 'NUMERICAL' ||
                    q.questionType === 'INTEGER' ||
                    q.type === 'NUMERICAL' ||
                    ((!Array.isArray(q.options) || q.options.length === 0) && hasNumAns);
                const rawCorrect = firstNonEmpty(q.correctKey, q.correctAnswer)
                    .toUpperCase()
                    .replace(/^[(\[]?([A-D])[)\]\.\:]?$/, '$1');
                return {
                    id: q.id || `q-${Date.now()}-${idx + 1}`,
                    qNum: q.qNum || idx + 1,
                    statement: q.statement || `Question ${idx + 1}`,
                    statementBlocks: q.statementBlocks,
                    imageUrl: q.imageUrl,
                    diagramUrl: q.diagramUrl,
                    topic: q.topic || payload.chapter || 'Practice Question',
                    questionType: isNumerical ? 'NUMERICAL' : (q.questionType || 'SINGLE_CORRECT'),
                    options: isNumerical
                        ? []
                        : Array.isArray(q.options) && q.options.length > 0
                            ? q.options.map((opt, optIdx) => ({
                                key: ['A', 'B', 'C', 'D'][optIdx] || opt.key || 'A',
                                text: opt.text || `Option ${optIdx + 1}`,
                                ...(opt.imageUrl ? { imageUrl: opt.imageUrl } : {})
                            }))
                            : [
                                { key: 'A', text: 'Option A' },
                                { key: 'B', text: 'Option B' },
                                { key: 'C', text: 'Option C' },
                                { key: 'D', text: 'Option D' }
                            ],
                    correctKey: ['A', 'B', 'C', 'D'].includes(rawCorrect) ? rawCorrect : 'A',
                    numericalAnswer: isNumerical ? firstNonEmpty(q.numericalAnswer, q.correctAnswer, q.correctKey) : '',
                    dkSirShortcut: q.dkSirShortcut || '',
                    stepSolution: q.stepSolution || '',
                    stepSolutionBlocks: q.stepSolutionBlocks,
                    difficulty: ['Easy', 'Moderate', 'Challenging'].includes(q.difficulty)
                        ? q.difficulty
                        : 'Moderate',
                    examYear: q.examYear || '',
                    ...(q.year !== undefined ? { year: q.year } : {}),
                    // If paper is paid, question is locked (isFree = false) unless explicitly set as free preview
                    isFree: isPaperPaid ? Boolean(q.isFree === true) : (q.isFree !== false),
                    videoUrl: q.videoUrl || '',
                    pdfUrl: q.pdfUrl || '',
                    structuredContent: q.structuredContent,
                    originalSource: q.originalSource,
                    mathValidation: q.mathValidation
                };
            })
            : SEED_QUESTIONS;
        // Determine class-scoped order: sequence starts from 1 per (moduleType, targetClass)
        const resolvedClass = String(payload.targetClass || payload.classLevel || '').trim();
        const classFilter = resolvedClass
            ? {
                targetClass: {
                    $regex: new RegExp(`^${resolvedClass.split(/\s+/).map((part) => escapeRegex(part)).join('\\s*')}`, 'i')
                }
            }
            : {};
        let itemOrder = typeof payload.order === 'number' && payload.order > 0 ? payload.order : null;
        if (!itemOrder) {
            const maxDoc = await DppPyq.findOne({
                moduleType: validModuleType,
                ...classFilter
            })
                .sort({ order: -1 })
                .select('order');
            itemOrder = maxDoc?.order && maxDoc.order > 0 ? maxDoc.order + 1 : 1;
        }
        else {
            // If admin specifies an explicit position (e.g. 1), shift existing items in that class with order >= itemOrder
            await DppPyq.updateMany({
                moduleType: validModuleType,
                ...classFilter,
                order: { $gte: itemOrder }
            }, { $inc: { order: 1 } });
        }
        const newItem = new DppPyq({
            ...payload,
            id: payload.id || `dpp-pyq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            title: payload.title.trim(),
            slug: finalSlug,
            moduleType: validModuleType,
            subject,
            badgeCode: payload.badgeCode ||
                (validModuleType === 'BITSAT'
                    ? 'BITSAT'
                    : `${validModuleType} • ${subject.slice(0, 3).toUpperCase()}`),
            categoryLabel: payload.categoryLabel ||
                (validModuleType === 'BITSAT' ? 'BITSAT Speed Drill' : `${subject} ${validModuleType}`),
            questionsCount: sanitizedQuestions.length,
            solutionNote: (() => {
                if (payload.solutionNote && String(payload.solutionNote).trim() && !/^\d+\s+with\s+step\s+solutions$/i.test(String(payload.solutionNote).trim())) {
                    return String(payload.solutionNote).trim();
                }
                const withSol = sanitizedQuestions.filter((q) => Boolean(q?.stepSolution && String(q.stepSolution).trim())).length;
                const withVid = sanitizedQuestions.filter((q) => Boolean(q?.videoUrl && String(q.videoUrl).trim())).length;
                if (withVid > 0)
                    return `${withVid} with video solutions`;
                if (withSol > 0)
                    return `${withSol} with step solutions`;
                return `${sanitizedQuestions.length} questions`;
            })(),
            attemptsCount: payload.attemptsCount || 0,
            status: payload.status || 'Published',
            order: itemOrder,
            questions: sanitizedQuestions
        });
        const saved = await newItem.save();
        await invalidateDppPyqCache();
        broadcastDppPyqCreated(saved);
        res.status(201).json(saved);
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error creating DPP/PYQ item');
        res.status(500).json({ error: 'Failed to create DPP/PYQ item', details: error.message });
    }
};
export const updateDppPyq = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = { ...req.body };
        // Strip immutable/reserved/display-only properties to prevent MongoServerError
        delete updates._id;
        delete updates.__v;
        delete updates.createdAt;
        delete updates.updatedAt;
        delete updates.indexNo;
        delete updates.createdAtFormatted;
        if (updates.id === undefined || updates.id === null || String(updates.id).trim() === '') {
            delete updates.id;
        }
        if (updates.slug === undefined || updates.slug === null || String(updates.slug).trim() === '') {
            delete updates.slug;
        }
        if (typeof updates.title === 'string') {
            const trimmedTitle = updates.title.trim();
            if (!trimmedTitle) {
                delete updates.title;
            }
            else {
                updates.title = trimmedTitle;
            }
        }
        if (updates.questions && Array.isArray(updates.questions)) {
            const firstNonEmpty = (...vals) => {
                for (const v of vals) {
                    if (v !== undefined && v !== null && String(v).trim() !== '')
                        return String(v).trim();
                }
                return '';
            };
            const isPaperPaid = updates.isFree === false || updates.accessMode === 'paid';
            updates.questions = updates.questions.map((q, idx) => {
                const hasNumAns = firstNonEmpty(q.numericalAnswer) !== '';
                const isNumerical = q.questionType === 'NUMERICAL' ||
                    q.questionType === 'INTEGER' ||
                    q.type === 'NUMERICAL' ||
                    ((!Array.isArray(q.options) || q.options.length === 0) && hasNumAns);
                const rawCorrect = firstNonEmpty(q.correctKey, q.correctAnswer)
                    .toUpperCase()
                    .replace(/^[(\[]?([A-D])[)\]\.\:]?$/, '$1');
                return {
                    ...q,
                    id: q.id || `q-${Date.now()}-${idx + 1}`,
                    qNum: q.qNum || idx + 1,
                    questionType: isNumerical ? 'NUMERICAL' : (q.questionType || 'SINGLE_CORRECT'),
                    options: isNumerical
                        ? []
                        : Array.isArray(q.options)
                            ? q.options.map((opt, optIdx) => ({
                                key: ['A', 'B', 'C', 'D'][optIdx] || opt.key || 'A',
                                text: opt.text ?? '',
                                ...(opt.imageUrl ? { imageUrl: opt.imageUrl } : {})
                            }))
                            : [],
                    correctKey: ['A', 'B', 'C', 'D'].includes(rawCorrect) ? rawCorrect : 'A',
                    numericalAnswer: isNumerical ? firstNonEmpty(q.numericalAnswer, q.correctAnswer, q.correctKey) : '',
                    isFree: isPaperPaid ? Boolean(q.isFree === true) : (q.isFree !== false)
                };
            });
            updates.questionsCount = updates.questions.length;
            if (!updates.solutionNote || /^\d+\s+with\s+step\s+solutions$/i.test(String(updates.solutionNote).trim())) {
                const withSol = updates.questions.filter((q) => Boolean(q?.stepSolution && String(q.stepSolution).trim())).length;
                const withVid = updates.questions.filter((q) => Boolean(q?.videoUrl && String(q.videoUrl).trim())).length;
                if (withVid > 0)
                    updates.solutionNote = `${withVid} with video solutions`;
                else if (withSol > 0)
                    updates.solutionNote = `${withSol} with step solutions`;
                else
                    updates.solutionNote = `${updates.questions.length} questions`;
            }
        }
        const idStr = String(id);
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const filter = isObjectId
            ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { id: idStr }, { slug: idStr }] }
            : { $or: [{ id: idStr }, { slug: idStr }] };
        const updated = await DppPyq.findOneAndUpdate(filter, { $set: updates }, { new: true, runValidators: false });
        if (!updated) {
            res.status(404).json({ error: 'DPP/PYQ item not found' });
            return;
        }
        await invalidateDppPyqCache();
        broadcastDppPyqUpdated(updated);
        res.status(200).json(updated);
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error updating DPP/PYQ item');
        res.status(500).json({ error: 'Failed to update DPP/PYQ item', details: error.message });
    }
};
export const reorderDppPyq = async (req, res) => {
    try {
        const { items } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            res.status(400).json({ error: 'items array is required with { id, order }' });
            return;
        }
        const bulkOps = items.map((item, idx) => {
            const idStr = String(item.id);
            const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
            const filter = isObjectId
                ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { id: idStr }] }
                : { id: idStr };
            const orderVal = typeof item.order === 'number' && item.order > 0 ? item.order : (idx + 1);
            return {
                updateOne: {
                    filter,
                    update: { $set: { order: orderVal } }
                }
            };
        });
        await DppPyq.bulkWrite(bulkOps);
        await invalidateDppPyqCache();
        broadcastDppPyqUpdated({ reordered: true, count: items.length });
        res.status(200).json({ success: true, message: `Successfully reordered ${items.length} items` });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error reordering DPP/PYQ items');
        res.status(500).json({ error: 'Failed to reorder items', details: error.message });
    }
};
/**
 * Normalizes sequence orders cleanly starting from 1 for each class and module.
 * Eliminates random numbering and gaps so Class 12, Class 11, etc. each start at 1, 2, 3...
 */
export const normalizeOrdersPerClass = async (_req, res) => {
    try {
        const allItems = await DppPyq.find({}).sort({ order: 1, createdAt: 1 }).lean();
        // Group items by moduleType + normalized targetClass
        const groups = {};
        for (const it of allItems) {
            const mod = it.moduleType || 'DPP';
            let cls = String(it.targetClass || '').trim();
            if (!cls || cls.toLowerCase() === 'undefined' || cls.toLowerCase() === 'both') {
                const text = `${it.title || ''} ${it.chapter || ''}`.toLowerCase();
                if (text.includes('11') ||
                    text.includes('straight line') ||
                    text.includes('conic') ||
                    text.includes('circle') ||
                    text.includes('parabola') ||
                    text.includes('ellipse') ||
                    text.includes('hyperbola') ||
                    text.includes('trigonometr') ||
                    text.includes('sequence') ||
                    text.includes('complex') ||
                    text.includes('quadratic') ||
                    text.includes('binomial') ||
                    text.includes('permutation') ||
                    text.includes('statistics') ||
                    text.includes('sets') ||
                    text.includes('induction') ||
                    text.includes('reasoning') ||
                    text.includes('properties of triangle') ||
                    text.includes('height and distance')) {
                    cls = 'Class 11th';
                }
                else if (text.includes('10'))
                    cls = 'Class 10';
                else if (text.includes('9'))
                    cls = 'Class 9';
                else if (text.includes('8'))
                    cls = 'Class 8';
                else
                    cls = 'Class 12th';
            }
            const groupKey = `${mod}__${cls}`;
            if (!groups[groupKey])
                groups[groupKey] = [];
            groups[groupKey].push({ ...it, resolvedClass: cls });
        }
        const bulkOps = [];
        for (const groupKey of Object.keys(groups)) {
            const items = groups[groupKey];
            // Sort: preserve existing relative order if > 0, else by createdAt
            items.sort((a, b) => {
                const ordA = typeof a.order === 'number' && a.order > 0 ? a.order : 999999;
                const ordB = typeof b.order === 'number' && b.order > 0 ? b.order : 999999;
                if (ordA !== ordB)
                    return ordA - ordB;
                return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
            });
            items.forEach((item, idx) => {
                const newOrder = idx + 1; // 1, 2, 3, 4... consecutively
                bulkOps.push({
                    updateOne: {
                        filter: { _id: item._id },
                        update: { $set: { order: newOrder, targetClass: item.resolvedClass } }
                    }
                });
            });
        }
        if (bulkOps.length > 0) {
            await DppPyq.bulkWrite(bulkOps);
        }
        await invalidateDppPyqCache();
        broadcastDppPyqUpdated({ reordered: true, count: bulkOps.length });
        res.status(200).json({
            success: true,
            message: `Normalized sequence orders cleanly from 1 for ${bulkOps.length} items across all classes`,
            count: bulkOps.length
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error normalizing DPP/PYQ orders');
        res.status(500).json({ error: 'Failed to normalize sequence orders', details: error.message });
    }
};
export const deleteDppPyq = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id);
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const filter = isObjectId
            ? { $or: [{ _id: new mongoose.Types.ObjectId(idStr) }, { id: idStr }, { slug: idStr }] }
            : { $or: [{ id: idStr }, { slug: idStr }] };
        const deleted = await DppPyq.findOneAndDelete(filter);
        if (!deleted) {
            res.status(404).json({ error: 'DPP/PYQ item not found' });
            return;
        }
        await invalidateDppPyqCache();
        broadcastDppPyqDeleted(deleted.id || String(id));
        res.status(200).json({ success: true, message: 'DPP/PYQ set deleted successfully' });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, 'Error deleting DPP/PYQ item');
        res.status(500).json({ error: 'Failed to delete DPP/PYQ item', details: error.message });
    }
};
/* =========================================================================
   PYQ STUDIO: PDF IMPORT WORKFLOW & STAGING REVIEW
   ========================================================================= */
export const importPdfQuestions = async (req, res) => {
    try {
        const file = req.file;
        const { subject = 'Mathematics', exam = 'JEE Main', year = 2026, paperTitle = '' } = req.body;
        if (!file) {
            res.status(400).json({ error: 'No document file (PDF or Word) was uploaded' });
            return;
        }
        let summary;
        const originalName = (file.originalname || '').toLowerCase();
        if (originalName.endsWith('.docx') || originalName.endsWith('.doc')) {
            summary = await extractQuestionsFromDocxBuffer(file.buffer, String(subject), String(exam));
        }
        else {
            summary = await extractQuestionsFromPdfBuffer(file.buffer, String(subject), String(exam));
        }
        const importId = `pdf-imp-${Date.now()}-${uuidv4().slice(0, 6)}`;
        const status = summary.needsReviewCount > 0 ? 'REVIEW_REQUIRED' : 'COMPLETED';
        let savedHistory = null;
        try {
            const historyRecord = new PdfImportHistory({
                id: importId,
                fileName: file.originalname || 'uploaded-paper.pdf',
                fileSize: file.size || 0,
                status,
                totalDetected: summary.totalDetected,
                successfulCount: summary.successfulCount,
                needsReviewCount: summary.needsReviewCount,
                errorCount: summary.errorCount,
                targetExam: exam,
                subject,
                year,
                paperId: paperTitle ? `pending-${importId}` : '',
                extractedQuestions: summary.questions,
                errorLog: summary.errorLog
            });
            savedHistory = await historyRecord.save();
        }
        catch (saveErr) {
            logger.warn({ err: saveErr?.message }, 'Notice: Could not persist PdfImportHistory record');
        }
        res.status(200).json({
            success: true,
            importId,
            summary,
            record: savedHistory
        });
    }
    catch (err) {
        logger.error({ err: err?.message || err }, 'Error importing PDF questions');
        res.status(500).json({ error: 'Failed to process PDF', details: err.message });
    }
};
/**
 * Bulk Upload Orchestrator for Multi-Document Ingestion (Phase 5 & Phase 7)
 * Accepts multiple files (DOCX, PDF, TXT, JSON), classifies each file,
 * dispatches to independent pipelines, preserves partial progress, and deduplicates.
 */
export const bulkUploadDppPyqDocuments = async (req, res) => {
    try {
        const rawFiles = req.files;
        const singleFile = req.file;
        const files = [];
        if (rawFiles && Array.isArray(rawFiles) && rawFiles.length > 0) {
            files.push(...rawFiles);
        }
        else if (singleFile) {
            files.push(singleFile);
        }
        if (files.length === 0) {
            res.status(400).json({ error: 'No documents uploaded. Please attach at least one DOCX, PDF, or TXT file.' });
            return;
        }
        const { subject = 'Mathematics', exam = 'JEE Main', year = 2026, moduleType = 'PYQ', chapter = '', topic = '' } = req.body;
        const fileSummaries = [];
        const allQuestions = [];
        const seenHashes = new Set();
        let totalPages = 0;
        let successfulCount = 0;
        let needsReviewCount = 0;
        const failedFiles = [];
        for (const file of files) {
            const originalName = (file.originalname || '').toLowerCase();
            let fileType = 'UNKNOWN';
            try {
                let summary;
                if (originalName.endsWith('.docx') || originalName.endsWith('.doc')) {
                    fileType = 'DOCX';
                    summary = await extractQuestionsFromDocxBuffer(file.buffer, String(subject), String(exam));
                }
                else if (originalName.endsWith('.pdf')) {
                    fileType = 'PDF';
                    summary = await extractQuestionsFromPdfBuffer(file.buffer, String(subject), String(exam));
                }
                else if (originalName.endsWith('.txt')) {
                    fileType = 'TXT';
                    const text = file.buffer.toString('utf-8');
                    summary = parseQuestionsFromText(text, String(subject), String(exam));
                }
                else if (originalName.endsWith('.json')) {
                    fileType = 'JSON';
                    const text = file.buffer.toString('utf-8');
                    const parsed = JSON.parse(text);
                    const qList = Array.isArray(parsed) ? parsed : parsed.questions || [];
                    summary = {
                        totalDetected: qList.length,
                        successfulCount: qList.length,
                        needsReviewCount: 0,
                        errorCount: 0,
                        questions: qList,
                        totalPages: 1,
                        errorLog: []
                    };
                }
                else {
                    // Attempt generic buffer inspection
                    fileType = 'GENERIC';
                    summary = await extractQuestionsFromPdfBuffer(file.buffer, String(subject), String(exam));
                }
                totalPages += summary.totalPages || 1;
                // Deduplicate and collect questions
                let fileExtracted = 0;
                let fileReviewNeeded = 0;
                for (const q of summary.questions || []) {
                    // Normalize text fingerprint for deduplication
                    const normKey = (q.statement || '')
                        .toLowerCase()
                        .replace(/[^a-z0-9]/g, '')
                        .slice(0, 100);
                    if (normKey && seenHashes.has(normKey)) {
                        continue; // Skip duplicate question
                    }
                    if (normKey)
                        seenHashes.add(normKey);
                    const isReview = q.status === 'NEEDS_REVIEW';
                    if (isReview) {
                        needsReviewCount++;
                        fileReviewNeeded++;
                    }
                    else {
                        successfulCount++;
                    }
                    allQuestions.push({
                        ...q,
                        subject: String(subject),
                        chapter: chapter || q.chapter || '',
                        topic: topic || q.topic || `${subject} Drill`,
                        examYear: String(year),
                        year,
                        sourceDocument: file.originalname
                    });
                    fileExtracted++;
                }
                fileSummaries.push({
                    fileName: file.originalname,
                    fileType,
                    status: fileReviewNeeded > 0 ? 'PARTIAL' : 'SUCCESS',
                    detectedCount: fileExtracted,
                    needsReviewCount: fileReviewNeeded
                });
            }
            catch (fileErr) {
                logger.error({ fileName: file.originalname, err: fileErr?.message || fileErr }, '[Bulk Upload Error]');
                failedFiles.push({ fileName: file.originalname, error: fileErr.message || 'Extraction failed' });
                fileSummaries.push({
                    fileName: file.originalname,
                    fileType,
                    status: 'FAILED',
                    detectedCount: 0,
                    needsReviewCount: 0,
                    error: fileErr.message
                });
            }
        }
        // Renumber sequential question numbering
        allQuestions.forEach((q, idx) => {
            q.qNum = idx + 1;
        });
        res.status(200).json({
            success: allQuestions.length > 0 || failedFiles.length === 0,
            totalFiles: files.length,
            processedFiles: files.length - failedFiles.length,
            failedFiles,
            totalPages,
            totalQuestions: allQuestions.length,
            successfulCount,
            needsReviewCount,
            fileSummaries,
            questions: allQuestions
        });
    }
    catch (err) {
        logger.error({ err: err?.message || err }, 'Fatal error in bulkUploadDppPyqDocuments');
        res.status(500).json({ error: 'Failed to process bulk documents', details: err.message });
    }
};
export const getPdfImportHistory = async (_req, res) => {
    try {
        const history = await PdfImportHistory.find().sort({ createdAt: -1 }).limit(50);
        res.status(200).json(history);
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to fetch PDF history', details: err.message });
    }
};
export const getPdfImportById = async (req, res) => {
    try {
        const { id } = req.params;
        const record = await PdfImportHistory.findOne({ id });
        if (!record) {
            res.status(404).json({ error: 'PDF import record not found' });
            return;
        }
        res.status(200).json(record);
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to fetch import record', details: err.message });
    }
};
export const updateExtractedQuestionInStaging = async (req, res) => {
    try {
        const { importId, tempId } = req.params;
        const updates = req.body;
        const record = await PdfImportHistory.findOne({ id: importId });
        if (!record) {
            res.status(404).json({ error: 'PDF import record not found' });
            return;
        }
        const qIndex = record.extractedQuestions.findIndex((q) => q.tempId === tempId);
        if (qIndex === -1) {
            res.status(404).json({ error: 'Question not found in staging' });
            return;
        }
        Object.assign(record.extractedQuestions[qIndex], updates);
        record.needsReviewCount = record.extractedQuestions.filter((q) => q.status === 'NEEDS_REVIEW').length;
        record.successfulCount = record.extractedQuestions.filter((q) => q.status === 'EXTRACTED' || q.status === 'VERIFIED').length;
        record.status = record.needsReviewCount > 0 ? 'REVIEW_REQUIRED' : 'COMPLETED';
        await record.save();
        res.status(200).json({ success: true, updatedQuestion: record.extractedQuestions[qIndex] });
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to update staged question', details: err.message });
    }
};
/* =========================================================================
   PYQ STUDIO: CENTRALIZED QUESTION BANK
   ========================================================================= */
export const getQuestionBank = async (req, res) => {
    try {
        const { search, subject, exam, year, chapter, difficulty, questionType, page = 1, limit = 50 } = req.query;
        const filter = {};
        if (search) {
            const safeSearch = escapeRegex(String(search).trim());
            filter.$or = [
                { statement: { $regex: safeSearch, $options: 'i' } },
                { chapter: { $regex: safeSearch, $options: 'i' } },
                { topic: { $regex: safeSearch, $options: 'i' } }
            ];
        }
        if (subject && subject !== 'All')
            filter.subject = subject;
        if (exam && exam !== 'All')
            filter.exam = exam;
        if (year && year !== 'All')
            filter.year = isNaN(Number(year)) ? year : Number(year);
        if (chapter && chapter !== 'All')
            filter.chapter = chapter;
        if (difficulty && difficulty !== 'All')
            filter.difficulty = difficulty;
        if (questionType && questionType !== 'All')
            filter.questionType = questionType;
        const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
        const limitNum = Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50));
        const skip = (pageNum - 1) * limitNum;
        const [items, total] = await Promise.all([
            QuestionBank.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
            QuestionBank.countDocuments(filter)
        ]);
        res.status(200).json({
            items,
            total,
            page: pageNum,
            totalPages: Math.ceil(total / limitNum)
        });
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to fetch question bank', details: err.message });
    }
};
export const createOrUpdateQuestionBankItem = async (req, res) => {
    try {
        const data = req.body;
        const id = data.id || `qb-${Date.now()}-${uuidv4().slice(0, 6)}`;
        const saved = await QuestionBank.findOneAndUpdate({ id }, { $set: { ...data, id } }, { upsert: true, new: true, setDefaultsOnInsert: true });
        res.status(200).json(saved);
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to save question bank item', details: err.message });
    }
};
export const batchAddToQuestionBank = async (req, res) => {
    try {
        const { questions } = req.body;
        if (!Array.isArray(questions) || questions.length === 0) {
            res.status(400).json({ error: 'Array of questions required' });
            return;
        }
        const operations = questions.map((q) => {
            const id = q.id || `qb-${Date.now()}-${uuidv4().slice(0, 6)}`;
            return {
                updateOne: {
                    filter: { id },
                    update: { $set: { ...q, id } },
                    upsert: true
                }
            };
        });
        const result = await QuestionBank.bulkWrite(operations);
        res.status(200).json({ success: true, count: result.upsertedCount + result.modifiedCount });
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to batch add questions', details: err.message });
    }
};
export const deleteQuestionBankItem = async (req, res) => {
    try {
        const { id } = req.params;
        await QuestionBank.findOneAndDelete({ id });
        res.status(200).json({ success: true, message: 'Question removed from question bank' });
    }
    catch (err) {
        res.status(500).json({ error: 'Failed to delete question', details: err.message });
    }
};
