import mongoose, { Schema, Document } from 'mongoose';

export interface ILiveSession extends Document {
  roomId: string;
  title: string;
  subject: string;
  topic: string;
  batchId: string;
  batchName: string;
  teacherId: string;
  teacherName: string;
  courseId?: string;
  courseSlug?: string;
  lectureId?: string;
  liveMode?: 'livekit' | 'stream_url';
  streamUrl?: string;
  allowChat?: boolean;
  allowDoubts?: boolean;
  chatDelaySeconds?: number;
  bannedChatUserIds?: string[];
  status: 'SCHEDULED' | 'LIVE' | 'ENDED';
  startedAt?: Date;
  endedAt?: Date;
  scheduledAt?: Date;
  participantCount: number;
  description?: string;
  createdAt: Date;
  updatedAt: Date;
}

const liveSessionSchema = new Schema<ILiveSession>(
  {
    roomId: {
      type: String,
      required: [true, 'Please provide unique roomId'],
      unique: true,
      trim: true,
      index: true
    },
    title: {
      type: String,
      required: [true, 'Please provide lecture title'],
      trim: true
    },
    subject: {
      type: String,
      required: [true, 'Please provide subject name'],
      default: 'Mathematics',
      trim: true
    },
    topic: {
      type: String,
      required: [true, 'Please provide topic name'],
      trim: true
    },
    batchId: {
      type: String,
      default: 'all',
      trim: true,
      index: true
    },
    batchName: {
      type: String,
      default: 'JEE Advanced Rankers Batch 2026-2027',
      trim: true
    },
    teacherId: {
      type: String,
      required: [true, 'Please provide teacher ID'],
      trim: true
    },
    teacherName: {
      type: String,
      required: [true, 'Please provide teacher name'],
      default: 'Dharmendra Kumar (DK Sir)',
      trim: true
    },
    courseId: {
      type: String,
      trim: true,
      index: true
    },
    courseSlug: {
      type: String,
      trim: true,
      index: true
    },
    lectureId: {
      type: String,
      trim: true,
      index: true
    },
    liveMode: {
      type: String,
      enum: ['livekit', 'stream_url'],
      default: 'livekit'
    },
    streamUrl: {
      type: String,
      default: ''
    },
    allowChat: {
      type: Boolean,
      default: true
    },
    allowDoubts: {
      type: Boolean,
      default: true
    },
    chatDelaySeconds: {
      type: Number,
      default: 0,
      min: 0,
      max: 300
    },
    bannedChatUserIds: {
      type: [String],
      default: []
    },
    status: {
      type: String,
      enum: ['SCHEDULED', 'LIVE', 'ENDED'],
      default: 'LIVE',
      index: true
    },
    startedAt: {
      type: Date,
      default: Date.now
    },
    endedAt: {
      type: Date
    },
    scheduledAt: {
      type: Date
    },
    participantCount: {
      type: Number,
      default: 0
    },
    description: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: true
  }
);

liveSessionSchema.index({ status: 1, startedAt: -1 });
liveSessionSchema.index({ batchId: 1, status: 1 });

export const LiveSession = mongoose.model<ILiveSession>('LiveSession', liveSessionSchema);

