import { Router } from 'express';
import { ServiceabilityController } from './serviceability.controller';

// Public by design: the consumer, merchant, and courier apps check coverage before sign-in.
const router = Router();
const controller = new ServiceabilityController();

router.get('/', controller.check.bind(controller));
router.get('/locations', controller.listLocations.bind(controller));

export default router;
