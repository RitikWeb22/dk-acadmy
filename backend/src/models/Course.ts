import mongoose, { Schema, Document } from 'mongoose';

export interface ILectureResource {
  id?: string;
  title: string;
  url: string;
}

export interface ILectureMcqOption {
  id: string;
  text: string;
}

export interface ILectureMcq {
  id: string;
  title: string;
  difficulty?: 'easy' | 'medium' | 'hard';
  question: string;
  options: ILectureMcqOption[];
  correctOptionId: string;
  explanation?: string;
  points?: number;
  maxAttempts?: number;
  videoSolutionUrl?: string;
}

export interface ILecture {
  id: string;
  title: string;
  duration?: string;
  videoUrl?: string;
  isFreePreview?: boolean;
  isPreview?: boolean;
  isFree?: boolean;
  isLocked?: boolean;
  price?: number;
  lessonType?: 'recorded_video' | 'live_class' | 'text' | 'pdf' | 'quiz';
  isLiveClass?: boolean;
  liveRoomId?: string;
  liveStatus?: 'scheduled' | 'live' | 'ended';
  liveScheduledAt?: string;
  liveMode?: 'livekit' | 'stream_url';
  liveStreamUrl?: string;
  liveStartedAt?: string;
  liveEndedAt?: string;
  videoStatus?: 'uploading' | 'processing' | 'ready' | 'failed';
  notesPdfUrl?: string;
  dppPdfUrl?: string;
  answerKeyPdfUrl?: string;
  worksheetPdfUrl?: string;
  externalDocLink?: string;
  sortOrder?: number;
  points?: number;
  dueDate?: string;
  penaltyText?: string;
  penaltyPercent?: number;
  difficulty?: 'easy' | 'medium' | 'hard';
  mcqQuestion?: string;
  mcqOptions?: ILectureMcqOption[];
  mcqCorrectOptionId?: string;
  mcqExplanation?: string;
  maxAttempts?: number;
  mcqs?: ILectureMcq[];
  resources?: ILectureResource[];
}

export interface ISection {
  id: string;
  title: string;
  description?: string;
  isFreePreview?: boolean;
  isLocked?: boolean;
  sortOrder?: number;
  lectures: ILecture[];
}

export interface IFacultyInfo {
  name: string;
  designation?: string;
  experience?: string;
  profileImage?: string;
  description?: string;
  isVerified?: boolean;
}

export interface ICourseBenefit {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  displayOrder?: number;
  isActive?: boolean;
}

export interface IDeliveryFormat {
  formatType: 'live' | 'recorded' | 'offline' | 'test-series' | 'dlp' | string;
  isEnabled: boolean;
  settings?: {
    liveBatchSchedule?: string;
    liveTimings?: string;
    startDate?: string;
    branchLocation?: string;
    classroomTimings?: string;
    batchCapacity?: number;
    videoAccessType?: 'lifetime' | 'limited';
    totalMockTests?: number;
    testFrequency?: string;
    examPattern?: string;
  };
}

export interface IPricingConfig {
  originalPrice: number;
  sellingPrice: number;
  discountPercentage?: number;
  registrationFee?: number;
  includesGst?: boolean;
  couponEligible?: boolean;
  installmentAvailable?: boolean;
  enrollmentStartDate?: string;
  enrollmentEndDate?: string;
  batchStartDate?: string;
  availableSeats?: number;
  enrollmentStatus?: 'open' | 'coming_soon' | 'closed' | 'sold_out';
}

export interface ICurriculumChapter {
  id: string;
  title: string;
  description?: string;
  chapterNumber?: number;
  estimatedDuration?: string;
  lectureCount?: number;
  difficultyLevel?: 'Easy' | 'Medium' | 'Hard' | 'Advanced' | string;
  learningObjectives?: string[];
  displayOrder?: number;
  lectures: ILecture[];
}

export interface ICurriculumUnit {
  id: string;
  title: string;
  description?: string;
  displayOrder?: number;
  chapters: ICurriculumChapter[];
}

export interface ICurriculumSubject {
  id: string;
  name: string;
  icon?: string;
  displayOrder?: number;
  units: ICurriculumUnit[];
}

export interface ICourseHighlights {
  differentiators?: {
    heading?: string;
    description?: string;
    featureCards?: { title: string; desc: string; icon?: string; image?: string }[];
  };
  weeklyStudyPlan?: {
    dayOrTime: string;
    title: string;
    subtitle?: string;
    activityType?: string;
  }[];
  studentSuccessStories?: {
    studentName: string;
    photoUrl?: string;
    achievement: string;
    exam: string;
    rankScore?: string;
    videoTestimonialUrl?: string;
    displayPriority?: number;
  }[];
}

export interface ICertificateConfig {
  enabled: boolean;
  title?: string;
  subtitle?: string;
  bodyText?: string;
  issuerName?: string;
  issuerDesignation?: string;
  signatureUrl?: string;
  templateImageUrl?: string;
  minProgressPercent?: number;
  brandTagline?: string;
  accentColor?: string;
  textColor?: string;
  orientation?: 'landscape' | 'portrait';
  showLogo?: boolean;
  showDate?: boolean;
  showCertificateId?: boolean;
  studentNameTopPercent?: number;
  studentNameFontSize?: number;
}

export interface ICourse extends Document {
  title: string;
  subtitle?: string;
  slug: string;
  shortDescription?: string;
  description?: string;
  category: string;
  goal?: 'jee' | 'classes-8-12' | 'neet' | 'other' | string;
  targetClass: string;
  academicSession?: string;
  targetYear: string;
  targetExam?: string;
  instructor?: string;
  targetAudience?: string;
  learningOutcomes?: string[];
  prerequisites?: string;
  language?: string;
  mediumOfInstruction?: 'Hinglish' | 'English' | 'Hindi' | string;
  seoTitle?: string;
  seoDescription?: string;
  seo?: {
    metaTitle?: string;
    metaDescription?: string;
    ogImage?: string;
    canonicalUrl?: string;
    noIndex?: boolean;
  };
  price: number;
  originalPrice?: number;
  pricingConfig?: IPricingConfig;
  level?: string;
  tier?: string;
  deliveryMode?: string;
  mode?: string;
  isOfflineBatch?: boolean;
  offlineCenters?: string[];
  courseType?: string;
  deliveryFormats?: IDeliveryFormat[];
  leadFaculty?: IFacultyInfo;
  additionalFaculty?: IFacultyInfo[];
  tags?: string[];
  badge?: string;
  isPopular?: boolean;
  isBestValue?: boolean;
  isFeatured?: boolean;
  order?: number;
  sortOrder?: number;
  startDate?: string;
  duration?: string;
  coverImage?: string;
  bannerImage?: string;
  promotionalVideoUrl?: string;
  demoVideoUrl?: string;
  syllabusPdfUrl?: string;
  testSchedulePdfUrl?: string;
  brochurePdfUrl?: string;
  courseBenefits?: ICourseBenefit[];
  curriculumSubjects?: ICurriculumSubject[];
  syllabus?: {
    physics?: string[];
    chemistry?: string[];
    mathematics?: string[];
  };
  mediums?: string[];
  batchSchedules?: string[];
  batchStartDate?: string;
  lastBatchDate?: string;
  feeBreakdownMode?: 'auto' | 'manual';
  feeBreakdown?: { label: string; amount: number }[];
  offlineFeeStructure?: {
    heading?: string;
    tiers: {
      validityLabel: string;
      payInFullLastDate: string;
      payInFullAmount: number;
      parts: { partLabel: string; lastDate: string; amount: number }[];
    }[];
    refundDetails: {
      refundLabel: string;
      lastDateOfRefund: string;
      amountDeductible: number;
    }[];
  };
  courseOfferings?: {
    heading?: string;
    subheading?: string;
    highlightPills?: string[];
    items?: { title: string; subtitle?: string }[];
  };
  courseScheduleDetails?: {
    scheduleTitle?: string;
    timings?: { label: string; timeRange: string }[];
    dailyClassesText?: string;
    weeklyBreakdown?: { weekLabel: string; items: string[] }[];
    extraHighlights?: string[];
  };
  weeklyPlan?: { title: string; subtitle: string }[];
  highlights?: ICourseHighlights;
  faqs?: { q: string; a: string; displayOrder?: number; isActive?: boolean }[];
  advantages?: { title: string; subtitle: string; bullets: string[] }[];
  provenStats?: { value: string; label: string }[];
  curriculumSections: ISection[];
  features?: string[];
  isPublished: boolean;
  status: 'draft' | 'published' | 'archived' | 'Draft' | 'Published' | 'Archived';
  enrolmentCount: number;
  certificateConfig?: ICertificateConfig;
  rating: number;
  reviewCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const lectureSchema = new Schema<ILecture>(
  {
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
  },
  { _id: false }
);

const sectionSchema = new Schema<ISection>(
  {
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    isFreePreview: { type: Boolean, default: false },
    isLocked: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    lectures: [lectureSchema]
  },
  { _id: false }
);

const facultyInfoSchema = new Schema<IFacultyInfo>(
  {
    name: { type: String, required: true },
    designation: { type: String },
    experience: { type: String },
    profileImage: { type: String },
    description: { type: String },
    isVerified: { type: Boolean, default: true }
  },
  { _id: false }
);

const courseBenefitSchema = new Schema<ICourseBenefit>(
  {
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    icon: { type: String, default: 'CheckCircle2' },
    displayOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true }
  },
  { _id: false }
);

const deliveryFormatSchema = new Schema<IDeliveryFormat>(
  {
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
  },
  { _id: false }
);

const curriculumChapterSchema = new Schema<ICurriculumChapter>(
  {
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
  },
  { _id: false }
);

const curriculumUnitSchema = new Schema<ICurriculumUnit>(
  {
    id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    displayOrder: { type: Number, default: 0 },
    chapters: [curriculumChapterSchema]
  },
  { _id: false }
);

const curriculumSubjectSchema = new Schema<ICurriculumSubject>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    icon: { type: String },
    displayOrder: { type: Number, default: 0 },
    units: [curriculumUnitSchema]
  },
  { _id: false }
);

const courseSchema = new Schema<ICourse>(
  {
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
  },
  {
    timestamps: true
  }
);

courseSchema.index({ isPublished: 1, status: 1, category: 1 });
courseSchema.index({ goal: 1, targetClass: 1, academicSession: 1 });
courseSchema.index({ order: 1, sortOrder: 1, createdAt: -1 });
courseSchema.index({ sortOrder: 1, isPopular: -1, createdAt: -1 });
courseSchema.index({ status: 1, createdAt: -1 });
courseSchema.index({ targetClass: 1, targetExam: 1 });
courseSchema.index(
  { title: 'text', description: 'text' },
  { default_language: 'none', language_override: 'none' }
);

export const Course = mongoose.model<ICourse>('Course', courseSchema);
