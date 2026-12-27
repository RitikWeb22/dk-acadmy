import mongoose, { Schema, Document } from 'mongoose';

export interface IBatchAnnouncement extends Document {
  courseId: string; // course _id, slug, free trackId, or 'all'
  courseTitle: string;
  title: string;
  message: string;
  priority: 'normal' | 'important' | 'urgent';
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const batchAnnouncementSchema = new Schema<IBatchAnnouncement>(
  {
    courseId: {
      type: String,
      required: true,
      index: true,
      trim: true
    },
    courseTitle: {
      type: String,
      default: 'All Courses',
      trim: true
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000
    },
    priority: {
      type: String,
      enum: ['normal', 'important', 'urgent'],
      default: 'normal'
    },
    createdBy: {
      type: String,
      default: 'DK Academy Admin',
      trim: true
    }
  },
  {
    timestamps: true
  }
);

batchAnnouncementSchema.index({ courseId: 1, createdAt: -1 });

export const BatchAnnouncement = mongoose.model<IBatchAnnouncement>(
  'BatchAnnouncement',
  batchAnnouncementSchema
);
