import mongoose, { Schema } from 'mongoose';
const batchAnnouncementSchema = new Schema({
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
}, {
    timestamps: true
});
batchAnnouncementSchema.index({ courseId: 1, createdAt: -1 });
export const BatchAnnouncement = mongoose.model('BatchAnnouncement', batchAnnouncementSchema);
