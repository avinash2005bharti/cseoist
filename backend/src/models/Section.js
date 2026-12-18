import mongoose from 'mongoose';

const sectionSchema = new mongoose.Schema(
  {
    department: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      required: true,
      index: true,
    },
    year: {
      type: Number,
      required: true,
      min: 1,
      max: 4,
    },
    semester: {
      type: Number,
      required: true,
      min: 1,
      max: 8,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    capacity: {
      type: Number,
      default: 90,
      min: 1,
      max: 500,
    },
    academicYear: {
      type: String,
      trim: true,
      default: '',
    },
    batchKey: {
      type: String,
      trim: true,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

sectionSchema.index({ department: 1, semester: 1, code: 1 }, { unique: true });
sectionSchema.index(
  { department: 1, batchKey: 1, academicYear: 1, semester: 1, name: 1 },
  {
    unique: true,
    partialFilterExpression: {
      batchKey: { $type: 'string', $gt: '' },
      academicYear: { $type: 'string', $gt: '' },
    },
  }
);

const Section = mongoose.model('Section', sectionSchema);
export default Section;
