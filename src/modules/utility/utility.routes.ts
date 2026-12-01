import { Router } from 'express';
import { UtilityController } from './utility.controller';
import { authMiddleware } from '../../common/middleware/auth.middleware';

const router = Router();
const ctrl = new UtilityController();

router.use(authMiddleware);

router.get('/contacts', (req, res) => ctrl.getContacts(req, res));
router.get('/surge-percentage', (req, res) => ctrl.getProductSurgePercentage(req, res));

export default router;
