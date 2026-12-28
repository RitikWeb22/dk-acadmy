import mongoose, { Schema, Document } from 'mongoose';

export interface IFreeLectureMcqOption {
  id: string;
  text: string;
}

export interface IFreeLectureMcq {
  id: string;
  title: string;
  difficulty?: 'easy' | 'medium' | 'hard';
  question: string;
  options: IFreeLectureMcqOption[];
  correctOptionId: string;
  explanation?: string;
  points?: number;
  maxAttempts?: number;
  videoSolutionUrl?: string;
}

export interface IFreeLecture extends Document {
  id: string;
  title: string;
  subject: 'Mathematics' | 'Physics' | 'Chemistry' | 'Mixed';
  trackId: string;
  trackTitle: string;
  trackOrder?: number;
  order: number;
  duration: string;
  isFree: boolean;
  price: number;
  discountPrice?: number;
  videoUrl: string;
  thumbnailUrl?: string;
  dppName?: string;
  dppUrl?: string;
  notesPdfUrl?: string;
  facultyName: string;
  targetExam: string;
  targetClass: string;
  description?: string;
  tags?: string[];
  badge?: string;
  points?: number;
  dueDate?: string;
  penaltyText?: string;
  mcqs?: IFreeLectureMcq[];
  status: 'Published' | 'Draft';
  viewsCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const freeLectureSchema = new Schema<IFreeLecture>(
  {
    id: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true, trim: true },
    subject: {
      type: String,
      enum: ['Mathematics', 'Physics', 'Chemistry', 'Mixed'],
      required: true,
      default: 'Mathematics'
    },
    trackId: { type: String, required: true, default: 'free-math-calculus-shortcuts', index: true },
    trackTitle: { type: String, required: true, default: 'Differential Calculus Shortcuts' },
    trackOrder: { type: Number, default: 0, index: true },
    order: { type: Number, required: true, default: 1 },
    duration: { type: String, required: true, default: '45 min' },
    isFree: { type: Boolean, required: true, default: true },
    price: { type: Number, required: true, default: 0 },
    discountPrice: { type: Number, default: 0 },
    videoUrl: { type: String, required: true, trim: true },
    thumbnailUrl: { type: String, default: '/img/founder.jpeg' },
    dppName: { type: String, default: 'DPP-01: Standard Practice Sheet' },
    dppUrl: { type: String, default: '/sample-dpp.pdf' },
    notesPdfUrl: { type: String, default: '/sample-notes.pdf' },
    facultyName: { type: String, default: 'Dharmendra Kumar (DK Sir)' },
    targetExam: { type: String, default: 'JEE Main & Advanced 2026/27' },
    targetClass: { type: String, default: 'Class 11 & 12' },
    description: { type: String, default: '' },
    tags: [{ type: String, trim: true }],
    badge: { type: String, trim: true },
    points: { type: Number, default: 40 },
    dueDate: { type: String, default: '' },
    penaltyText: { type: String, default: '' },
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
    status: {
      type: String,
      enum: ['Published', 'Draft'],
      default: 'Published'
    },
    viewsCount: { type: Number, default: 0 }
  },
  {
    timestamps: true
  }
);

freeLectureSchema.index({ status: 1, subject: 1 });
freeLectureSchema.index({ trackOrder: 1, trackId: 1, order: 1 });
freeLectureSchema.index({ trackId: 1, order: 1 });
freeLectureSchema.index({ isFree: 1, status: 1, subject: 1, trackId: 1 });
freeLectureSchema.index({ title: 'text', description: 'text', dppName: 'text' });

export const FreeLecture = mongoose.model<IFreeLecture>('FreeLecture', freeLectureSchema);
