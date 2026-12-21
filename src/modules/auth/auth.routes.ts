import { Router } from 'express';
import { AuthController } from './auth.controller';
import { authMiddleware } from '../../common/middleware/auth.middleware';

const router = Router();
const authController = new AuthController();

router.post('/send-otp', authController.sendOTP);
router.post('/phone/send-otp', authController.sendOTP); // Alias for Rider app
router.post('/verify-otp', authController.verifyOTP);
router.post('/phone/verify-otp', authController.verifyOTP); // Alias for Rider app
router.post('/email/send-otp', authController.sendEmailOTP);
router.post('/email/verify-otp', authController.verifyEmailAuthOTP);
router.post('/social/google', authController.socialLoginGoogle);
router.post('/social/apple', authController.socialLoginApple);

// Account linking (tie phone or email to an existing authenticated account)
router.post('/link-phone/send-otp', authMiddleware, authController.sendLinkPhoneOTP);
router.post('/link-phone/verify', authMiddleware, authController.verifyLinkPhoneOTP);
router.post('/link-email/send-otp', authMiddleware, authController.sendLinkEmailOTP);
router.post('/link-email/verify', authMiddleware, authController.verifyLinkEmailOTP);

router.post('/register-consumer', authController.registerConsumer);
router.post('/register-courier', authController.registerCourier);
router.post('/register/rider', authController.registerCourier); // Alias for Rider app
router.post('/register-merchant', authController.registerMerchant);
router.post('/refresh-registration-token', authMiddleware, authController.refreshRegistrationToken);
router.post('/guest-token', authController.issueGuestToken);

// Admin login (email + password)
// Note: keep this route path stable because Sendo-v2 proxies it at /api/auth/admin/login.
router.post('/admin/login', authController.adminLogin);
router.post('/admin/verify-device', authController.adminVerifyDevice);
router.post('/admin/logout', authMiddleware, authController.adminLogout);
router.post('/register/admin', authController.registerAdmin);
router.get('/admin/me', authMiddleware, authController.adminMe);
router.put('/admin/me', authMiddleware, authController.updateAdminProfile);
router.put('/admin/password', authMiddleware, authController.changeAdminPassword);
router.post('/admin/forgot-password', authController.requestAdminPasswordReset);
router.post('/admin/reset-password', authController.confirmAdminPasswordReset);

// Email OTP (For SeerBit and other verifications) - Authenticated
router.post('/otp/email/send', authMiddleware, authController.sendEmailOTP);
router.post('/otp/email/verify', authMiddleware, authController.verifyEmailOTP);

export default router;
