import mongoose, { Schema, type Document } from 'mongoose';

export type SecurityRuleStatus = 'blocked' | 'whitelisted';

export interface ISecurityRule extends Document {
  ip: string;
  status: SecurityRuleStatus;
  reason: string;
  expiresAt: Date | null;
  hitCount: number;
  lastPath: string;
  lastSeenAt: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const SecurityRuleSchema = new Schema<ISecurityRule>(
  {
    ip: { type: String, required: true, unique: true, trim: true, index: true },
    status: { type: String, enum: ['blocked', 'whitelisted'], required: true, index: true },
    reason: { type: String, default: '', trim: true },
    expiresAt: { type: Date, default: null, index: true },
    hitCount: { type: Number, default: 0 },
    lastPath: { type: String, default: '' },
    lastSeenAt: { type: Date, default: () => new Date() },
    createdBy: { type: String, default: 'Admin' }
  },
  { timestamps: true }
);

export const SecurityRule =
  mongoose.models.SecurityRule ||
  mongoose.model<ISecurityRule>('SecurityRule', SecurityRuleSchema);
