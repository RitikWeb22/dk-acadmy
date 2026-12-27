import mongoose, { Schema } from 'mongoose';
const SecurityRuleSchema = new Schema({
    ip: { type: String, required: true, unique: true, trim: true, index: true },
    status: { type: String, enum: ['blocked', 'whitelisted'], required: true, index: true },
    reason: { type: String, default: '', trim: true },
    expiresAt: { type: Date, default: null, index: true },
    hitCount: { type: Number, default: 0 },
    lastPath: { type: String, default: '' },
    lastSeenAt: { type: Date, default: () => new Date() },
    createdBy: { type: String, default: 'Admin' }
}, { timestamps: true });
export const SecurityRule = mongoose.models.SecurityRule ||
    mongoose.model('SecurityRule', SecurityRuleSchema);
