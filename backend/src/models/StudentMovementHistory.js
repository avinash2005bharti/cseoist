import mongoose from 'mongoose';

const studentMovementHistorySchema = new mongoose.Schema(
  {
    movementBatchId: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      default: null,
      index: true,
    },
    department: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      required: true,
      index: true,
    },
    batchKey: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    sourceSection: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Section',
      required: true,
      index: true,
    },
    destinationSection: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Section',
      required: true,
      index: true,
    },
    previousSemester: {
      type: Number,
      required: true,
      min: 1,
      max: 8,
    },
    newSemester: {
      type: Number,
      required: true,
      min: 1,
      max: 8,
    },
    previousYear: {
      type: Number,
      required: true,
      min: 1,
      max: 4,
    },
    newYear: {
      type: Number,
      required: true,
      min: 1,
      max: 4,
    },
    previousAcademicYear: {
      type: String,
      trim: true,
      default: '',
    },
    newAcademicYear: {
      type: String,
      trim: true,
      default: '',
    },
    previousMentorGroup: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MentorGroup',
      default: null,
    },
    newMentorGroup: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MentorGroup',
      default: null,
    },
    operationType: {
      type: String,
      enum: ['PROMOTE', 'DEMOTE'],
      required: true,
    },
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    revertedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

studentMovementHistorySchema.index({ destinationSection: 1, newSemester: 1, revertedAt: 1, createdAt: -1 });

const StudentMovementHistory = mongoose.model('StudentMovementHistory', studentMovementHistorySchema);
export default StudentMovementHistory;
