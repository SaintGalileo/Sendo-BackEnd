import { Router } from 'express';
import authRoutes from '../modules/auth/auth.routes';
import { PaymentsController } from '../modules/payments/payments.controller';

// New unified routes
import consumerRoutes from '../modules/consumer/consumer.routes';
import storesRoutes from '../modules/stores/stores.routes';
import productsRoutes from '../modules/products/products.routes';
import cartRoutes from '../modules/cart/cart.routes';
import ordersRoutes from '../modules/orders/orders.routes';
import paymentsRoutes from '../modules/payments/payments.routes';
import merchantRoutes from '../modules/merchant/merchant.routes';
import courierRoutes from '../modules/courier/courier.routes';
import trackingRoutes from '../modules/tracking/tracking.routes';
import notificationsRoutes from '../modules/notifications/notifications.routes';
import couponsRoutes from '../modules/coupons/coupons.routes';
import searchRoutes from '../modules/search/search.routes';
import { reviewRoutes, storeReviewRoutes, courierReviewRoutes } from '../modules/reviews/reviews.routes';
import adminRoutes from '../modules/admin/admin.routes';
import utilityRoutes from '../modules/utility/utility.routes';
import publicRoutes from '../modules/utility/public.routes';
import serviceabilityRoutes from '../modules/serviceability/serviceability.routes';
import bannersRoutes from '../modules/banners/banners.routes';
import errandRoutes from '../modules/errands/errand.routes';
import { eodRouter } from '../modules/eod/eod.routes';
import { authMiddleware } from '../common/middleware/auth.middleware';
import { roleMiddleware } from '../common/middleware/role.middleware';

const router = Router();
const paymentsController = new PaymentsController();

// Public Webhooks (MUST be before any auth middleware)
router.post('/payments/webhook/paystack', (req, res) => paymentsController.handlePaystackWebhook(req, res));
router.post('/webhook/paystack', (req, res) => paymentsController.handlePaystackWebhook(req, res));
router.post('/payments/webhook/seerbit', paymentsController.handleSeerBitWebhook);

// Existing Auth
router.use('/auth', authRoutes);

// Shared / Discovery (Consumer view)
router.use('/users', consumerRoutes); // profile, addresses, favorites
router.use('/stores', storesRoutes);
router.use('/serviceability', serviceabilityRoutes);
router.use('/banners', bannersRoutes); // public promotional banner feed
router.use('/products', productsRoutes);
router.use('/cart', cartRoutes);
router.use('/orders', ordersRoutes);
router.use('/errands', errandRoutes);
router.use('/payments', paymentsRoutes);
router.use('/coupons', couponsRoutes);

// Mount nested review gets under stores and couriers mappings
router.use('/stores/:storeId/reviews', storeReviewRoutes);
router.use('/couriers/:courierId/reviews', courierReviewRoutes);
// Root reviews for POST
router.use('/reviews', reviewRoutes);

// unified Merchant
router.use('/merchant', merchantRoutes);

// unified Courier
router.use('/courier', courierRoutes);
// Since Tracking requires POST /courier/location, mounting trackingRoutes under /courier makes sense based on prompt
router.use('/courier', trackingRoutes);

// Notifications
router.use('/notifications', notificationsRoutes);

// Unified Search
router.use('/search', searchRoutes);

// Public utility (contact numbers)
router.use('/utility', utilityRoutes);

// Unauthenticated, whitelisted content the apps need before sign-in (legal pages, public business details)
router.use('/public', publicRoutes);

// Admin Dashboard
router.use('/admin', adminRoutes);

// EOD Pulse and MD reporting. Admin session required; MD and team gates live in eod.routes.ts.
router.use('/eod', authMiddleware, roleMiddleware(['admin', 'super_admin']), eodRouter);

router.get('/', (req, res) => {
  res.json({ message: 'API root' });
});

export default router;
