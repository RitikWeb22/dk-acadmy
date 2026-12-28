import mongoose, { Schema } from 'mongoose';
const lectureSchema = new Schema({
    id: { type: String, required: true },
    title: { type: String, required: true },
    duration: { type: String },
    videoUrl: { type: String },
    isFreePreview: { type: Boolean, default: false },
    isPreview: { type: Boolean, default: false },
    isFree: { type: Boolean, default: false },
    isLocked: { type: Boolean, default: false },
    price: { type: Number, default: 0 },
    lessonType: {
        type: String,
        enum: ['recorded_video', 'live_class', 'text', 'pdf', 'quiz'],
        default: 'recorded_video'
    },
    isLiveClass: { type: Boolean, default: false },
    liveRoomId: { type: String },
    liveStatus: {
        type: String,
        enum: ['scheduled', 'live', 'ended'],
        default: 'scheduled'
    },
    liveScheduledAt: { type: String },
    liveMode: {
        type: String,
        enum: ['livekit', 'stream_url'],
        default: 'livekit'
    },
    liveStreamUrl: { type: String },
    liveStartedAt: { type: String },
    liveEndedAt: { type: String },
    videoStatus: {
        type: String,
        enum: ['uploading', 'processing', 'ready', 'failed'],
        default: 'ready'
    },
    notesPdfUrl: { type: String },
    dppPdfUrl: { type: String },
    answerKeyPdfUrl: { type: String },
    worksheetPdfUrl: { type: String },
    externalDocLink: { type: String },
    sortOrder: { type: Number, default: 0 },
    points: { type: Number, default: 40 },
    dueDate: { type: String },
    penaltyText: { type: String },
    penaltyPercent: { type: Number, default: 0 },
    difficulty: {
        type: String,
        enum: ['easy', 'medium', 'hard', 'Easy', 'Medium', 'Hard', 'Moderate', 'Challenging'],
        default: 'medium'
    },
    mcqQuestion: { type: String },
    mcqOptions: [
        {
            id: { type: String, default: 'A' },
            text: { type: String, default: '' }
        }
    ],
    mcqCorrectOptionId: { type: String },
    mcqExplanation: { type: String },
    maxAttempts: { type: Number, default: 3 },
    mcqs: [
        {
            id: { type: String, default: () => `mcq-${Date.now()}` },
            title: { type: String, default: 'Concept MCQ' },
            difficulty: {
                type: String,
                enum: ['easy', 'medium', 'hard', 'Easy', 'Medium', 'Hard', 'Moderate', 'Challenging'],
                default: 'medium'
            },
            question: { type: String, default: '' },
            options: [
                {
                    id: { type: String, default: 'A' },
                    text: { type: String, default: '' }
                }
            ],
            correctOptionId: { type: String, default: 'A' },
            explanation: { type: String, default: '' },
            videoSolutionUrl: { type: String, default: '' },
            points: { type: Number, default: 10 },
            maxAttempts: { type: Number, default: 3 }
        }
    ],
    resources: [
        {
            id: { type: String },
            title: { type: String, default: 'Study Resource' },
            url: { type: String, default: '' }
        }
    ]
}, { _id: false });
const sectionSchema = new Schema({
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    isFreePreview: { type: Boolean, default: false },
    isLocked: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    lectures: [lectureSchema]
}, { _id: false });
const facultyInfoSchema = new Schema({
    name: { type: String, required: true },
    designation: { type: String },
    experience: { type: String },
    profileImage: { type: String },
    description: { type: String },
    isVerified: { type: Boolean, default: true }
}, { _id: false });
const courseBenefitSchema = new Schema({
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    icon: { type: String, default: 'CheckCircle2' },
    displayOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true }
}, { _id: false });
const deliveryFormatSchema = new Schema({
    formatType: { type: String, required: true },
    isEnabled: { type: Boolean, default: false },
    settings: {
        liveBatchSchedule: { type: String },
        liveTimings: { type: String },
        startDate: { type: String },
        branchLocation: { type: String },
        classroomTimings: { type: String },
        batchCapacity: { type: Number },
        videoAccessType: { type: String, enum: ['lifetime', 'limited'], default: 'lifetime' },
        totalMockTests: { type: Number },
        testFrequency: { type: String },
        examPattern: { type: String }
    }
}, { _id: false });
const curriculumChapterSchema = new Schema({
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    chapterNumber: { type: Number },
    estimatedDuration: { type: String },
    lectureCount: { type: Number, default: 0 },
    difficultyLevel: { type: String, default: 'Medium' },
    learningObjectives: [{ type: String }],
    displayOrder: { type: Number, default: 0 },
    lectures: [lectureSchema]
}, { _id: false });
const curriculumUnitSchema = new Schema({
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    displayOrder: { type: Number, default: 0 },
    chapters: [curriculumChapterSchema]
}, { _id: false });
const curriculumSubjectSchema = new Schema({
    id: { type: String, required: true },
    name: { type: String, required: true },
    icon: { type: String },
    displayOrder: { type: Number, default: 0 },
    units: [curriculumUnitSchema]
}, { _id: false });
const courseSchema = new Schema({
    title: { type: String, required: true, trim: true },
    subtitle: { type: String, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    shortDescription: { type: String },
    description: { type: String },
    category: { type: String, required: true },
    goal: {
        type: String,
        enum: ['jee', 'classes-8-12', 'neet', 'other', 'JEE', 'Classes 8-12', 'NEET', 'Other'],
        default: 'jee'
    },
    targetClass: { type: String, required: true },
    academicSession: { type: String, default: '2026-27' },
    targetYear: { type: String, required: true },
    targetExam: { type: String, default: 'JEE Main & Advanced' },
    instructor: { type: String, default: 'Prof. R.K. Verma & DK Sir' },
    leadFaculty: facultyInfoSchema,
    additionalFaculty: [facultyInfoSchema],
    targetAudience: { type: String },
    learningOutcomes: [{ type: String }],
    prerequisites: { type: String },
    language: { type: String, default: 'Hinglish' },
    mediumOfInstruction: { type: String, default: 'Hinglish' },
    seoTitle: { type: String },
    seoDescription: { type: String },
    seo: {
        metaTitle: { type: String },
        metaDescription: { type: String },
        ogImage: { type: String },
        canonicalUrl: { type: String },
        noIndex: { type: Boolean, default: false }
    },
    price: { type: Number, required: true, min: 0 },
    originalPrice: { type: Number, min: 0 },
    pricingConfig: {
        originalPrice: { type: Number },
        sellingPrice: { type: Number },
        discountPercentage: { type: Number },
        registrationFee: { type: Number, default: 0 },
        includesGst: { type: Boolean, default: true },
        couponEligible: { type: Boolean, default: true },
        installmentAvailable: { type: Boolean, default: false },
        enrollmentStartDate: { type: String },
        enrollmentEndDate: { type: String },
        batchStartDate: { type: String },
        availableSeats: { type: Number, default: 100 },
        enrollmentStatus: {
            type: String,
            enum: ['open', 'coming_soon', 'closed', 'sold_out'],
            default: 'open'
        }
    },
    level: { type: String },
    tier: { type: String },
    deliveryMode: {
        type: String,
        default: 'Online Live'
    },
    mode: { type: String, default: 'Online Live' },
    isOfflineBatch: { type: Boolean, default: false },
    offlineCenters: [{ type: String, trim: true }],
    courseType: { type: String, default: 'live' },
    deliveryFormats: [deliveryFormatSchema],
    tags: [{ type: String, trim: true }],
    badge: { type: String, trim: true },
    isPopular: { type: Boolean, default: false },
    isBestValue: { type: Boolean, default: false },
    isFeatured: { type: Boolean, default: false },
    order: { type: Number, default: 0, index: true },
    sortOrder: { type: Number, default: 0 },
    startDate: { type: String },
    duration: { type: String },
    coverImage: { type: String },
    bannerImage: { type: String },
    promotionalVideoUrl: { type: String, trim: true, default: '' },
    demoVideoUrl: { type: String, trim: true, default: '' },
    syllabusPdfUrl: { type: String },
    testSchedulePdfUrl: { type: String },
    brochurePdfUrl: { type: String },
    courseBenefits: [courseBenefitSchema],
    curriculumSubjects: [curriculumSubjectSchema],
    syllabus: {
        physics: [{ type: String }],
        chemistry: [{ type: String }],
        mathematics: [{ type: String }]
    },
    mediums: [{ type: String }],
    batchSchedules: [{ type: String }],
    batchStartDate: { type: String },
    lastBatchDate: { type: String },
    feeBreakdownMode: { type: String, enum: ['auto', 'manual'], default: 'auto' },
    feeBreakdown: [
        {
            label: { type: String },
            amount: { type: Number }
        }
    ],
    offlineFeeStructure: {
        heading: { type: String, default: '1st year fee structure' },
        tiers: [
            {
                validityLabel: { type: String },
                payInFullLastDate: { type: String },
                payInFullAmount: { type: Number },
                parts: [
                    {
                        partLabel: { type: String },
                        lastDate: { type: String },
                        amount: { type: Number }
                    }
                ]
            }
        ],
        refundDetails: [
            {
                refundLabel: { type: String },
                lastDateOfRefund: { type: String },
                amountDeductible: { type: Number }
            }
        ]
    },
    courseOfferings: {
        heading: { type: String },
        subheading: { type: String },
        highlightPills: [{ type: String }],
        items: [
            {
                title: { type: String },
                subtitle: { type: String }
            }
        ]
    },
    courseScheduleDetails: {
        scheduleTitle: { type: String },
        timings: [
            {
                label: { type: String },
                timeRange: { type: String }
            }
        ],
        dailyClassesText: { type: String },
        weeklyBreakdown: [
            {
                weekLabel: { type: String },
                items: [{ type: String }]
            }
        ],
        extraHighlights: [{ type: String }]
    },
    weeklyPlan: [
        {
            title: { type: String },
            subtitle: { type: String }
        }
    ],
    highlights: {
        differentiators: {
            heading: { type: String },
            description: { type: String },
            featureCards: [
                {
                    title: { type: String },
                    desc: { type: String },
                    icon: { type: String },
                    image: { type: String }
                }
            ]
        },
        weeklyStudyPlan: [
            {
                dayOrTime: { type: String },
                title: { type: String },
                subtitle: { type: String },
                activityType: { type: String }
            }
        ],
        studentSuccessStories: [
            {
                studentName: { type: String },
                photoUrl: { type: String },
                achievement: { type: String },
                exam: { type: String },
                rankScore: { type: String },
                videoTestimonialUrl: { type: String },
                displayPriority: { type: Number, default: 0 }
            }
        ]
    },
    faqs: [
        {
            q: { type: String },
            a: { type: String },
            displayOrder: { type: Number, default: 0 },
            isActive: { type: Boolean, default: true }
        }
    ],
    advantages: [
        {
            title: { type: String },
            subtitle: { type: String },
            bullets: [{ type: String }]
        }
    ],
    provenStats: [
        {
            value: { type: String },
            label: { type: String }
        }
    ],
    curriculumSections: [sectionSchema],
    features: [{ type: String }],
    isPublished: { type: Boolean, default: true },
    status: {
        type: String,
        enum: ['draft', 'published', 'archived', 'Draft', 'Published', 'Archived'],
        default: 'published'
    },
    enrolmentCount: { type: Number, default: 0, min: 0 },
    certificateConfig: {
        enabled: { type: Boolean, default: true },
        title: { type: String, trim: true, default: 'Certificate of Completion' },
        subtitle: { type: String, trim: true, default: 'This is proudly presented to' },
        bodyText: { type: String, trim: true, default: 'for successfully completing all required modules of' },
        issuerName: { type: String, trim: true, default: 'Dharmendra Kumar (DK Sir)' },
        issuerDesignation: { type: String, trim: true, default: 'Founder & Director' },
        signatureUrl: { type: String, trim: true, default: '' },
        templateImageUrl: { type: String, trim: true, default: '' },
        minProgressPercent: { type: Number, default: 100, min: 1, max: 100 },
        brandTagline: { type: String, trim: true, default: 'DK ACADEMY JEE' },
        accentColor: { type: String, trim: true, default: '#2563eb' },
        textColor: { type: String, trim: true, default: '#0f172a' },
        orientation: { type: String, enum: ['landscape', 'portrait'], default: 'landscape' },
        showLogo: { type: Boolean, default: true },
        showDate: { type: Boolean, default: true },
        showCertificateId: { type: Boolean, default: true },
        studentNameTopPercent: { type: Number, default: 48, min: 10, max: 90 },
        studentNameFontSize: { type: Number, default: 44, min: 18, max: 96 }
    },
    rating: { type: Number, default: 4.8 },
    reviewCount: { type: Number, default: 0 }
}, {
    timestamps: true
});
courseSchema.index({ isPublished: 1, status: 1, category: 1 });
courseSchema.index({ goal: 1, targetClass: 1, academicSession: 1 });
courseSchema.index({ order: 1, sortOrder: 1, createdAt: -1 });
courseSchema.index({ sortOrder: 1, isPopular: -1, createdAt: -1 });
courseSchema.index({ status: 1, createdAt: -1 });
courseSchema.index({ targetClass: 1, targetExam: 1 });
courseSchema.index({ title: 'text', description: 'text' }, { default_language: 'none', language_override: 'none' });
export const Course = mongoose.model('Course', courseSchema);
