import { Router } from 'express';
import { authMiddleware } from '../../common/middleware/auth.middleware';
import { roleMiddleware } from '../../common/middleware/role.middleware';
import { ErrandController } from './errand.controller';

const router = Router();
const controller = new ErrandController();

// Public / shared discovery
router.get('/verified-stores', authMiddleware, (req, res) => controller.getVerifiedStores(req, res));
router.get('/banks', authMiddleware, (req, res) => controller.getBanks(req, res));
router.post('/quote', authMiddleware, (req, res) => controller.getQuote(req, res));

// Customer endpoints
router.post('/', authMiddleware, (req, res) => controller.createErrand(req, res));
router.post('/verify-fees-payment', authMiddleware, (req, res) => controller.verifyFeesPayment(req, res));
router.post('/verify-basket-payment', authMiddleware, (req, res) => controller.verifyBasketPayment(req, res));
router.get('/my-errands', authMiddleware, (req, res) => controller.getCustomerErrands(req, res));

// Courier endpoints
router.get('/courier/available', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.getAvailableErrands(req, res),
);
router.get('/courier/active', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.getCourierActiveErrands(req, res),
);
router.post('/:id/accept', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.acceptErrand(req, res),
);
router.post('/:id/stops/:stopId/arrive', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.markAtStop(req, res),
);
router.post('/:id/stops/:stopId/submit-bill', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.submitStopBill(req, res),
);
router.post('/:id/stops/:stopId/final-receipt', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.uploadFinalReceipt(req, res),
);
router.post('/:id/start-delivery', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.startDelivery(req, res),
);
router.post('/:id/confirm-pin', authMiddleware, roleMiddleware(['courier']), (req, res) =>
    controller.confirmDeliveryPin(req, res),
);

// Ops / Admin endpoints (Phase 1 manual store payout & unlisted account approval)
router.get('/ops/queue', authMiddleware, roleMiddleware(['admin', 'super_admin']), (req, res) =>
    controller.getOpsQueue(req, res),
);
router.post('/ops/stops/:stopId/approve-account', authMiddleware, roleMiddleware(['admin', 'super_admin']), (req, res) =>
    controller.approveUnlistedStopAccount(req, res),
);
router.post('/ops/stops/:stopId/mark-store-paid', authMiddleware, roleMiddleware(['admin', 'super_admin']), (req, res) =>
    controller.markStorePaidManual(req, res),
);

// Order details (customer, courier, admin)
router.get('/:id', authMiddleware, (req, res) => controller.getErrandDetails(req, res));
router.post('/:id/stops/:stopId/pay-basket', authMiddleware, (req, res) =>
    controller.payStopBasket(req, res),
);

export default router;
