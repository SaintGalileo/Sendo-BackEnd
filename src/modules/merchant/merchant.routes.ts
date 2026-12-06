import { Router } from 'express';
import { MerchantController } from './merchant.controller';
import { authMiddleware } from '../../common/middleware/auth.middleware';
import { roleMiddleware } from '../../common/middleware/role.middleware';
import { OrderStatus } from '../../common/constants/orderStatus';

const router = Router();
const merchantController = new MerchantController();

// Public / Onboarding
router.post('/register', merchantController.registerStore);

router.use(authMiddleware);
router.use(roleMiddleware(['merchant']));

// Store
router.get('/stores', merchantController.listStores);
router.get('/store', merchantController.getStore);
router.put('/store', merchantController.updateStore);
router.put('/store/status', merchantController.updateStatus);

// Categories
router.get('/categories', merchantController.getCategories);
router.post('/categories', merchantController.createCategory);
router.delete('/categories/:id', merchantController.deleteCategory);
router.put('/categories/:id', merchantController.updateCategory);

// Catalog / Menu view
router.get('/catalog', merchantController.getCatalog);

// Products
router.post('/products', merchantController.createProduct);
router.patch('/products/:id', merchantController.updateProduct);
router.put('/products/:id', merchantController.updateProduct);
router.delete('/products/:id', merchantController.deleteProduct);
router.put('/products/:id/availability', merchantController.updateProductAvailability);

// Product Extras
router.post('/products/:productId/extra-groups', merchantController.createExtraGroup);
router.delete('/extra-groups/:id', merchantController.deleteExtraGroup);
router.post('/extra-groups/:groupId/options', merchantController.addExtraOption);
router.delete('/extra-options/:id', merchantController.deleteExtraOption);

// Orders
router.get('/orders/incoming', merchantController.getIncomingOrders);
router.get('/orders/ongoing', merchantController.getOngoingOrders);
router.get('/orders/completed', merchantController.getCompletedOrders);
router.get('/orders/cancelled', merchantController.getCancelledOrders);
router.get('/orders', merchantController.getOrders);
router.get('/orders/:id', merchantController.getOrderById);
router.get('/orders/:id/evidence', merchantController.getOrderEvidence);
router.post('/orders/:id/accept', merchantController.acceptOrder);
router.post('/orders/:id/decline', merchantController.declineOrder);
router.post('/orders/:id/prepare', merchantController.prepareOrder);
router.post('/orders/:id/ready', merchantController.readyForPickupOrder);
router.post('/orders/:id/pickup', merchantController.pickUpOrder);
router.post('/orders/:id/verify-rider', merchantController.pickUpOrder);
router.post('/orders/:id/on-the-way', merchantController.onTheWayOrder);
router.post('/orders/:id/deliver', merchantController.deliverOrder);
router.put('/orders/:id/status', merchantController.updateOrderStatus);
router.post('/upload-evidence', merchantController.uploadEvidence);
router.post('/orders/:id/evidence/upload', merchantController.uploadEvidence);

// Earnings & Reviews
router.get('/earnings', merchantController.getEarnings);
router.get('/reviews', merchantController.getReviews);

// Payout Account (SeerBit)
router.get('/banks', merchantController.getBanks);
router.post('/payout-account/resolve', merchantController.resolvePayoutAccount);
router.post('/payout-account', merchantController.savePayoutAccount);

// Verification (KYC)
router.post('/verification', merchantController.submitVerification);
router.get('/verification', merchantController.getVerificationStatus);

// Withdrawals
router.post('/withdraw/initiate', merchantController.initiateWithdrawal);
router.post('/withdraw/confirm', merchantController.confirmWithdrawal);
router.get('/withdrawals', merchantController.getWithdrawals);

// Push ID registration
router.post('/push-id', merchantController.updatePushId);
router.put('/push-id', merchantController.updatePushId);

export default router;


