import test from 'node:test';
import assert from 'node:assert/strict';
import env from '../src/config/env.js';
import getImageKit from '../src/config/imagekit.js';
import getCloudinary, {
  decodeCloudinaryFileId,
  encodeCloudinaryFileId,
  getCloudinaryCredentials,
  isCloudinaryFileId,
  parseCloudinaryUrl,
} from '../src/config/cloudinary.js';
import uploadsService from '../src/modules/uploads/uploads.service.js';
import ConsiderationRequest from '../src/models/ConsiderationRequest.js';
import LeaveApplication from '../src/models/LeaveApplication.js';

const withEnv = async (overrides, fn) => {
  const previous = {};
  for (const [key, val] of Object.entries(overrides)) {
    previous[key] = env[key];
    env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of Object.entries(previous)) {
      env[key] = val;
    }
  }
};

test('parseCloudinaryUrl and fileId encoding/decoding roundtrip cleanly without slashes', () => {
  const parsed = parseCloudinaryUrl('cloudinary://123456:mySecret@demo-cloud');
  assert.deepEqual(parsed, {
    cloudName: 'demo-cloud',
    apiKey: '123456',
    apiSecret: 'mySecret',
  });
  assert.equal(parseCloudinaryUrl('cloudinary://<key>:<secret>@<cloud>'), null);

  const rawId = encodeCloudinaryFileId('raw', 'campusflow-erp/uploads/user1/doc.pdf');
  assert.equal(isCloudinaryFileId(rawId), true);
  assert.equal(rawId.includes('/'), false);
  assert.deepEqual(decodeCloudinaryFileId(rawId), {
    resourceType: 'raw',
    publicId: 'campusflow-erp/uploads/user1/doc.pdf',
  });

  const imgId = encodeCloudinaryFileId('image', 'campusflow-erp/uploads/user1/photo');
  assert.deepEqual(decodeCloudinaryFileId(imgId), {
    resourceType: 'image',
    publicId: 'campusflow-erp/uploads/user1/photo',
  });
});

test('getCloudinary supports both separate keys and CLOUDINARY_URL while ignoring placeholders', async () => {
  await withEnv(
    {
      CLOUDINARY_CLOUD_NAME: '',
      CLOUDINARY_API_KEY: '',
      CLOUDINARY_API_SECRET: '',
      CLOUDINARY_URL: '',
    },
    async () => {
      assert.equal(getCloudinaryCredentials(), null);
      assert.equal(getCloudinary(), null);
    }
  );

  await withEnv(
    {
      CLOUDINARY_CLOUD_NAME: '',
      CLOUDINARY_API_KEY: '',
      CLOUDINARY_API_SECRET: '',
      CLOUDINARY_URL: 'cloudinary://key1:sec1@cloud1',
    },
    async () => {
      assert.deepEqual(getCloudinaryCredentials(), {
        cloudName: 'cloud1',
        apiKey: 'key1',
        apiSecret: 'sec1',
      });
      assert.ok(getCloudinary());
    }
  );
});

test('uploadDirect mirrors to Cloudinary when ImageKit succeeds and fails over to Cloudinary when ImageKit fails', async () => {
  await withEnv(
    {
      IMAGEKIT_PUBLIC_KEY: env.IMAGEKIT_PUBLIC_KEY || 'public_test',
      IMAGEKIT_PRIVATE_KEY: env.IMAGEKIT_PRIVATE_KEY || 'private_test',
      IMAGEKIT_URL_ENDPOINT: env.IMAGEKIT_URL_ENDPOINT || 'https://ik.imagekit.io/test/',
      CLOUDINARY_CLOUD_NAME: 'backup-cloud',
      CLOUDINARY_API_KEY: '999888',
      CLOUDINARY_API_SECRET: 'secret-val',
      STORAGE_PRIMARY_PROVIDER: 'imagekit',
      STORAGE_MIRROR_BACKUP: true,
    },
    async () => {
      const ik = getImageKit();
      const cld = getCloudinary();
      assert.ok(ik && cld);

      const origIkUpload = ik.upload.bind(ik);
      const origCldUploadStream = cld.uploader.upload_stream;

      const samplePdf = {
        originalname: 'hackathon proof.pdf',
        mimetype: 'application/pdf',
        size: 2048,
        buffer: Buffer.from('%PDF-1.4 test'),
      };

      try {
        // Case 1: Failover-only mode (STORAGE_MIRROR_BACKUP=false): uses ImageKit only when healthy
        env.STORAGE_MIRROR_BACKUP = false;
        let cldCalled = false;
        ik.upload = async () => ({
          fileId: 'ik-file-only-1',
          filePath: '/campusflow-erp/uploads/u1/proof.pdf',
        });
        cld.uploader.upload_stream = (opts, cb) => {
          cldCalled = true;
          return {
            end: () =>
              cb(null, {
                resource_type: opts.resource_type,
                public_id: `${opts.folder}/${opts.public_id}`,
              }),
          };
        };

        const primaryOnly = await uploadsService.uploadDirect(samplePdf, 'u1');
        assert.equal(primaryOnly.fileId, 'ik-file-only-1');
        assert.equal(primaryOnly.storageProvider, 'imagekit');
        assert.equal(primaryOnly.backupFileId, undefined);
        assert.equal(cldCalled, false);

        // Case 2: ImageKit succeeds + mirrors to Cloudinary backup when STORAGE_MIRROR_BACKUP=true
        env.STORAGE_MIRROR_BACKUP = true;
        const mirrored = await uploadsService.uploadDirect(samplePdf, 'u1');
        assert.equal(mirrored.fileId, 'ik-file-only-1');
        assert.equal(mirrored.storageProvider, 'imagekit');
        assert.equal(mirrored.backupProvider, 'cloudinary');
        assert.equal(isCloudinaryFileId(mirrored.backupFileId), true);
        assert.equal(decodeCloudinaryFileId(mirrored.backupFileId).resourceType, 'raw');

        // Case 3: ImageKit throws (down / quota full) -> seamless automatic shift to Cloudinary
        env.STORAGE_MIRROR_BACKUP = false;
        ik.upload = async () => {
          throw new Error('ImageKit quota exceeded');
        };

        const failedOver = await uploadsService.uploadDirect(samplePdf, 'u1');
        assert.equal(failedOver.storageProvider, 'cloudinary');
        assert.equal(isCloudinaryFileId(failedOver.fileId), true);
      } finally {
        ik.upload = origIkUpload;
        cld.uploader.upload_stream = origCldUploadStream;
      }
    }
  );
});

test('generateSignedUrl falls back to Cloudinary backup when ImageKit lookup fails', async () => {
  await withEnv(
    {
      IMAGEKIT_PUBLIC_KEY: env.IMAGEKIT_PUBLIC_KEY || 'public_test',
      IMAGEKIT_PRIVATE_KEY: env.IMAGEKIT_PRIVATE_KEY || 'private_test',
      IMAGEKIT_URL_ENDPOINT: env.IMAGEKIT_URL_ENDPOINT || 'https://ik.imagekit.io/test/',
      CLOUDINARY_CLOUD_NAME: 'backup-cloud',
      CLOUDINARY_API_KEY: '999888',
      CLOUDINARY_API_SECRET: 'secret-val',
    },
    async () => {
      const ik = getImageKit();
      const cld = getCloudinary();
      const cldBackupId = encodeCloudinaryFileId('raw', 'campusflow-erp/uploads/u1/proof.pdf');

      const origConsFindOne = ConsiderationRequest.findOne;
      const origLeaveFindOne = LeaveApplication.findOne;
      const origGetDetails = ik.getFileDetails.bind(ik);
      const origCldResource = cld.api.resource;
      const origCldUrl = cld.url;

      ConsiderationRequest.findOne = async () => ({
        student: { toString: () => 'stu-1' },
        attachments: [
          {
            fileId: 'ik-missing-999',
            filePath: '',
            backupProvider: 'cloudinary',
            backupFileId: cldBackupId,
          },
        ],
      });
      LeaveApplication.findOne = async () => null;
      ik.getFileDetails = async () => {
        throw new Error('ImageKit unavailable');
      };
      cld.api.resource = async () => ({
        resource_type: 'raw',
        type: 'upload',
        version: 1700000000,
        secure_url: 'https://res.cloudinary.com/backup-cloud/raw/upload/v1700000000/proof.pdf',
      });
      cld.url = () => 'https://res.cloudinary.com/backup-cloud/raw/upload/s--sig--/v1700000000/proof.pdf';

      try {
        const res = await uploadsService.generateSignedUrl('ik-missing-999', {
          id: 'u1',
          studentId: 'stu-1',
          role: 'STUDENT',
        });
        assert.equal(res.provider, 'cloudinary');
        assert.match(res.url, /^https:\/\/res\.cloudinary\.com\/backup-cloud\//);
      } finally {
        ConsiderationRequest.findOne = origConsFindOne;
        LeaveApplication.findOne = origLeaveFindOne;
        ik.getFileDetails = origGetDetails;
        cld.api.resource = origCldResource;
        cld.url = origCldUrl;
      }
    }
  );
});
