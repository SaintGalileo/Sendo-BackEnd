import { Router } from 'express';
import { ServiceabilityController } from './serviceability.controller';
import { authMiddleware } from '../../common/middleware/auth.middleware';

const router = Router();
const controller = new ServiceabilityController();

router.use(authMiddleware);

router.get('/locations', controller.listLocations.bind(controller));
router.get('/', controller.check.bind(controller));

export default router;
