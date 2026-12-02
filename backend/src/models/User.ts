import mongoose, { Schema, Document } from 'mongoose';
import bcrypt from 'bcryptjs';

export interface IUser extends Document {
  name: string;
  email?: string;
  password?: string;
  phone?: string;
  studentId?: string;
  teacherId?: string;
  role: 'STUDENT' | 'TEACHER' | 'COUNSELOR' | 'LEAD_MANAGER' | 'CMS_MANAGER' | 'ADMIN' | 'SUPER_ADMIN';
  targetExam?: string;
  targetClass?: string;
  targetYear?: string;
  avatarUrl?: string;
  designation?: string;
  department?: string;
  dob?: string;
  gender?: string;
  preferredLanguage?: string;
  city?: string;
  state?: string;
  address?: {
    houseNo?: string;
    area?: string;
    city?: string;
    state?: string;
    pincode?: string;
  };
  parentRelation?: string;
  parentName?: string;
  parentPhone?: string;
  parentAltPhone?: string;
  parentEmail?: string;
  schoolName?: string;
  board?: string;
  googleId?: string;
  authProvider?: 'local' | 'google';
  enrolledCourses?: any[];
  isSuspended?: boolean;
  failedLoginAttempts?: number;
  lockUntil?: Date;
  tokenVersion?: number;
  passwordChangedAt?: Date;
  resetPasswordOtp?: string;
  resetPasswordExpires?: Date;
  resetPasswordAttempts?: number;
  comparePassword(enteredPassword: string): Promise<boolean>;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    name: {
      type: String,
      required: [true, 'Please provide student/staff name'],
      trim: true
    },
    email: {
      type: String,
      required: false,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true
    },
    password: {
      type: String,
      required: function (this: any) {
        return !this.googleId;
      },
      minlength: 6,
      select: false
    },
    googleId: {
      type: String,
      sparse: true,
      index: true,
      select: false
    },
    authProvider: {
      type: String,
      enum: ['local', 'google'],
      default: 'local'
    },
    phone: {
      type: String,
      trim: true
    },
    studentId: {
      type: String,
      sparse: true,
      index: true
    },
    teacherId: {
      type: String,
      sparse: true,
      index: true
    },
    role: {
      type: String,
      enum: ['STUDENT', 'TEACHER', 'COUNSELOR', 'LEAD_MANAGER', 'CMS_MANAGER', 'ADMIN', 'SUPER_ADMIN'],
      default: 'STUDENT'
    },
    targetExam: {
      type: String,
      default: 'JEE Main & Advanced 2027'
    },
    targetClass: {
      type: String,
      default: 'Class 11th'
    },
    targetYear: {
      type: String,
      default: '2028'
    },
    avatarUrl: {
      type: String
    },
    designation: {
      type: String,
      trim: true
    },
    department: {
      type: String,
      trim: true
    },
    dob: {
      type: String
    },
    preferredLanguage: {
      type: String,
      default: 'Hinglish'
    },
    gender: {
      type: String,
      trim: true
    },
    city: {
      type: String
    },
    state: {
      type: String
    },
    address: {
      houseNo: { type: String, trim: true },
      area: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      pincode: { type: String, trim: true }
    },
    parentRelation: {
      type: String,
      trim: true
    },
    parentName: {
      type: String
    },
    parentPhone: {
      type: String
    },
    parentAltPhone: {
      type: String,
      trim: true
    },
    parentEmail: {
      type: String,
      trim: true,
      lowercase: true
    },
    schoolName: {
      type: String
    },
    board: {
      type: String,
      default: 'CBSE'
    },
    enrolledCourses: [
      {
        type: Schema.Types.Mixed
      }
    ],
    isSuspended: {
      type: Boolean,
      default: false
    },
    failedLoginAttempts: {
      type: Number,
      default: 0,
      select: false
    },
    lockUntil: {
      type: Date,
      select: false
    },
    tokenVersion: {
      type: Number,
      default: 0,
      select: false
    },
    passwordChangedAt: {
      type: Date,
      select: false
    },
    resetPasswordOtp: {
      type: String,
      select: false
    },
    resetPasswordExpires: {
      type: Date,
      select: false
    },
    resetPasswordAttempts: {
      type: Number,
      default: 0,
      select: false
    }
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        delete ret.password;
        delete ret.tokenVersion;
        delete ret.passwordChangedAt;
        delete ret.resetPasswordOtp;
        delete ret.resetPasswordExpires;
        delete ret.resetPasswordAttempts;
        return ret;
      }
    }
  }
);

userSchema.index({ role: 1, createdAt: -1 });
userSchema.index({ phone: 1 }, { sparse: true });
userSchema.index({ enrolledCourses: 1 });
userSchema.index({ targetExam: 1, targetClass: 1 });
userSchema.index({ name: 'text', email: 'text', phone: 'text' });

// Require at least one identity contact method unless registering via Google OAuth
userSchema.pre('validate', function () {
  if (!this.email && !this.phone && !this.googleId) {
    this.invalidate('email', 'Please provide email address');
  }
});

// Hash password before saving (cost factor 12) and revoke prior JWTs on password change
userSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password) {
    return;
  }
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  if (!this.isNew) {
    this.passwordChangedAt = new Date(Date.now() - 1000);
    this.tokenVersion = (this.tokenVersion || 0) + 1;
  }
});

// Compare password method
userSchema.methods.comparePassword = async function (enteredPassword: string): Promise<boolean> {
  return await bcrypt.compare(enteredPassword, this.password || '');
};

export const User = mongoose.model<IUser>('User', userSchema);
