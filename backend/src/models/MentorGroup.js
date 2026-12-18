import mongoose from 'mongoose';

const mentorGroupSchema = new mongoose.Schema(
  {
    department: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      required: true,
      index: true,
    },
    tg: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Teacher',
      required: true,
      index: true,
    },
    academicYear: {
      type: String,
      required: true,
      trim: true,
    },
    semester: {
      type: Number,
      min: 1,
      max: 8,
      default: null,
    },
    section: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Section',
      default: null,
    },
    students: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Student',
      },
    ],
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    isHistorical: {
      type: Boolean,
      default: false,
      index: true,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

mentorGroupSchema.index({ tg: 1, isActive: 1 });
mentorGroupSchema.index({ section: 1, academicYear: 1, isActive: 1 });

const MentorGroup = mongoose.model('MentorGroup', mentorGroupSchema);
export default MentorGroup;
