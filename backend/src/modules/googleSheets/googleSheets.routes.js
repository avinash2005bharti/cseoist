import { Router } from 'express';
import auth from '../../middleware/auth.js';
import { sendSuccess } from '../../utils/response.js';
import {
  considerationsSpreadsheetId,
  leavesSpreadsheetId,
  getSpreadsheetUrl,
} from '../../config/googleSheets.js';

const router = Router();

router.use(auth);

router.get('/links', (req, res) => sendSuccess(res, {
  considerations: getSpreadsheetUrl(considerationsSpreadsheetId),
  leaves: getSpreadsheetUrl(leavesSpreadsheetId),
}));

export default router;
