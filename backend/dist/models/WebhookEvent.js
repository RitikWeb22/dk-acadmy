import mongoose, { Schema } from 'mongoose';
const webhookEventSchema = new Schema({
    eventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, index: true },
    payload: { type: Schema.Types.Mixed, select: false }
}, {
    timestamps: true
});
// Automatically prune webhook idempotency records after 90 days
webhookEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
export const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);
