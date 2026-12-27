import mongoose, { Schema, Document } from 'mongoose';

export interface ICertificate extends Document {
  certificateId: string;
  userId: mongoose.Types.ObjectId;
  studentName: string;
  courseId: string;
  courseSlug: string;
  courseTitle: string;
  issuerName: string;
  issuerDesignation: string;
  progressPercent: number;
  score: number;
  maxScore: number;
  issuedAt: Date;
  isRevoked: boolean;
  revokedReason?: string;
}

const certificateSchema = new Schema<ICertificate>(
  {
    certificateId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    studentName: {
      type: String,
      required: true,
      trim: true
    },
    courseId: {
      type: String,
      required: true,
      index: true
    },
    courseSlug: {
      type: String,
      required: true,
      trim: true
    },
    courseTitle: {
      type: String,
      required: true,
      trim: true
    },
    issuerName: {
      type: String,
      default: 'Dharmendra Kumar (DK Sir)',
      trim: true
    },
    issuerDesignation: {
      type: String,
      default: 'Founder & Director',
      trim: true
    },
    progressPercent: {
      type: Number,
      default: 100,
      min: 0,
      max: 100
    },
    score: {
      type: Number,
      default: 0
    },
    maxScore: {
      type: Number,
      default: 0
    },
    issuedAt: {
      type: Date,
      default: Date.now
    },
    isRevoked: {
      type: Boolean,
      default: false
    },
    revokedReason: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: true
  }
);

certificateSchema.index({ userId: 1, courseId: 1 }, { unique: true });

export const Certificate = mongoose.model<ICertificate>('Certificate', certificateSchema);
