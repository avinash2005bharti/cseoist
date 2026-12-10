import mongoose from 'mongoose';

const googleSheetsSyncJobSchema = new mongoose.Schema(
  {
    jobKey: { type: String, required: true, unique: true },
    operation: {
      type: String,
      enum: ['CONSIDERATION', 'LEAVE', 'RECONCILE_CONSIDERATIONS', 'RECONCILE_LEAVES', 'ENSURE_CLASS_TABS'],
      required: true,
    },
    recordId: { type: String, default: '' },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['PENDING', 'PROCESSING', 'RETRY', 'COMPLETED', 'DEAD'],
      default: 'PENDING',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    lockedUntil: { type: Date, default: null, index: true },
    lockToken: { type: String, default: '' },
    sourceUpdatedAt: { type: Date, default: null },
    rerunRequested: { type: Boolean, default: false },
    lastError: { type: String, default: '' },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

googleSheetsSyncJobSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
googleSheetsSyncJobSchema.index({ status: 1, lockedUntil: 1 });

const GoogleSheetsSyncJob = mongoose.model('GoogleSheetsSyncJob', googleSheetsSyncJobSchema);
export default GoogleSheetsSyncJob;
