import { Router } from 'express';
import { authMiddleware } from '../../common/middleware/auth.middleware';
import { roleMiddleware } from '../../common/middleware/role.middleware';
import { PackageController } from './package.controller';

const router = Router();
const controller = new PackageController();

// Customer endpoints
router.post('/quote', authMiddleware, (req, res) => controller.getQuote(req, res));
router.post('/', authMiddleware, (req, res) => controller.createPackage(req, res));
router.get('/my-packages', authMiddleware, (req, res) => controller.getMyPackages(req, res));
router.post('/:id/cancel', authMiddleware, (req, res) => controller.cancelPackage(req, res));

// Courier endpoints
router.get('/courier/available', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.getAvailablePackages(req, res),
);
router.get('/courier/active', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.getCourierActivePackages(req, res),
);
router.post('/:id/accept', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.acceptPackage(req, res),
);
router.post('/:id/arrive-pickup', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.arriveAtPickup(req, res),
);
router.post('/:id/confirm-pickup', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.confirmPickup(req, res),
);
router.post('/:id/confirm-delivery', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.confirmDelivery(req, res),
);

// Order details
router.get('/:id', authMiddleware, (req, res) => controller.getPackageDetails(req, res));

export default router;
