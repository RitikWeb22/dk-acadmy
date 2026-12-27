import mongoose, { Schema } from 'mongoose';
const certificateSchema = new Schema({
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
}, {
    timestamps: true
});
certificateSchema.index({ userId: 1, courseId: 1 }, { unique: true });
export const Certificate = mongoose.model('Certificate', certificateSchema);
