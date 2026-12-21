import { Request, Response } from 'express';
import { supabase } from '../../config/supabase';
import { PaymentsService } from './payments.service';
import { WalletService } from './wallet.service';
import { EmailService } from '../notifications/email.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { sendResponse } from '../../common/utils/response';
import { getPaginationOptions, formatPaginatedResponse } from '../../common/utils/pagination';
import { PaystackService, PAYSTACK_CALLBACK_URL } from './paystack.service';
import { ErrandService } from '../errands/errand.service';

const paymentsService = new PaymentsService();
const walletService = new WalletService();
const emailService = new EmailService();
const paystackService = new PaystackService();

export class PaymentsController {
    async createIntent(req: AuthRequest, res: Response) {
        try {
            const { orderId, amount } = req.body;
            if (!orderId || !amount) return sendResponse(res, 400, false, 'Order ID and amount are required');

            const intent = await paymentsService.createIntent(req.user.id, orderId, amount);
            return sendResponse(res, 201, true, 'Payment intent created', intent);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    /** Initialize Paystack checkout (no order created yet). Same response shape as before. */
    async createCheckoutLink(req: AuthRequest, res: Response) {
        try {
            const { amount, purpose } = req.body;
            const parsedAmount = Number(amount);
            if (!parsedAmount || parsedAmount <= 0) {
                return sendResponse(res, 400, false, 'A valid amount is required');
            }

            const isFunding = purpose === 'wallet_funding';
            const prefix = isFunding ? 'WALLET' : 'SENDO';
            const sessionRef = `${prefix}_${req.user.id.slice(0, 8)}_${Date.now()}`;

            const { data: user } = await supabase
                .from('users')
                .select('first_name, last_name, email')
                .eq('id', req.user.id)
                .single();

            const fullName = user ? `${user.first_name || ''} ${user.last_name || ''}`.trim() : 'Sendo User';
            const email = user?.email || `${req.user.id}@sendo.customer`;

            const init = await paystackService.initializeTransaction({
                email,
                amountNaira: parsedAmount,
                reference: sessionRef,
                callbackUrl: PAYSTACK_CALLBACK_URL,
                fullName,
                metadata: {
                    user_id: req.user.id,
                    purpose: isFunding ? 'wallet_funding' : 'order_checkout',
                },
            });

            return sendResponse(res, 201, true, 'Checkout link created', {
                paymentLink: init.authorization_url,
                reference: init.reference,
                accessCode: init.access_code,
            });
        } catch (error: any) {
            console.error('[PAYSTACK] checkout-link error:', error.response?.data || error.message);
            return sendResponse(
                res,
                500,
                false,
                error.response?.data?.message || error.message || 'Failed to generate payment link',
            );
        }
    }

    /** Verify Paystack payment after WebView callback. */
    async verifyPaystackPayment(req: AuthRequest, res: Response) {
        try {
            const { reference, amount, isWalletFunding } = req.body || {};
            if (!reference) {
                return sendResponse(res, 400, false, 'Payment reference is required');
            }

            const verified = await paystackService.verifyTransaction(String(reference));

            if (!verified.paid) {
                return sendResponse(res, 402, false, `Payment not successful (status: ${verified.status})`, {
                    paid: false,
                    reference: verified.reference,
                    status: verified.status,
                });
            }

            if (amount != null && !isNaN(Number(amount))) {
                const expected = Number(amount);
                // Allow 1 Naira tolerance for rounding
                if (verified.amountNaira + 1 < expected) {
                    return sendResponse(res, 402, false, 'Paid amount is less than expected', {
                        paid: false,
                        reference: verified.reference,
                        amountPaid: verified.amountNaira,
                        amountExpected: expected,
                    });
                }
            }

            // Check if this payment is for wallet funding
            const isFunding = Boolean(
                isWalletFunding ||
                String(reference).startsWith('WALLET_') ||
                verified.raw?.metadata?.purpose === 'wallet_funding'
            );

            if (isFunding) {
                const { data: wallet } = await supabase
                    .from('wallets')
                    .select('id, user_id, balance')
                    .eq('user_id', req.user.id)
                    .maybeSingle();

                if (wallet) {
                    // Check idempotency: avoid double-crediting if webhook already handled it
                    const { data: existingTxn } = await supabase
                        .from('wallet_transactions')
                        .select('id')
                        .eq('wallet_id', wallet.id)
                        .ilike('description', `%${verified.reference}%`)
                        .maybeSingle();

                    if (!existingTxn) {
                        const creditDesc = `Paystack Online Funding (Ref: ${verified.reference})`;
                        const creditResult = await walletService.credit(wallet.user_id, verified.amountNaira, creditDesc);
                        const updatedBalance = Number(creditResult.newBalance);

                        // Real-time WebSocket update to mobile client
                        try {
                            const { SocketService } = require('../notifications/socket.service');
                            SocketService.getInstance().emitToUser(wallet.user_id, 'wallet_credited', {
                                amount: verified.amountNaira,
                                newBalance: updatedBalance,
                                description: creditDesc,
                                reference: verified.reference,
                            });
                        } catch (socketErr: any) {
                            console.error('[PAYSTACK_VERIFY] Failed to emit socket event:', socketErr.message);
                        }

                        // Notification push
                        try {
                            const notificationsService = new (require('../notifications/notifications.service').NotificationsService)();
                            await notificationsService.sendPushNotification(
                                wallet.user_id,
                                'Wallet Funded!',
                                `Your wallet has been credited with ₦${verified.amountNaira.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. New balance: ₦${updatedBalance.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                            );
                        } catch (pushErr: any) {
                            console.error('[PAYSTACK_VERIFY] Push notification error:', pushErr.message);
                        }
                    }
                }
            }

            return sendResponse(res, 200, true, 'Payment verified', {
                paid: true,
                reference: verified.reference,
                amount: verified.amountNaira,
                status: verified.status,
                walletCredited: isFunding,
            });
        } catch (error: any) {
            console.error('[PAYSTACK] verify error:', error.response?.data || error.message);
            return sendResponse(
                res,
                500,
                false,
                error.response?.data?.message || error.message || 'Payment verification failed',
            );
        }
    }

    async confirmPayment(req: AuthRequest, res: Response) {
        try {
            const { transactionId } = req.body;
            if (!transactionId) return sendResponse(res, 400, false, 'Transaction ID is required');

            const payment = await paymentsService.confirmPayment(req.user.id, transactionId);
            return sendResponse(res, 200, true, 'Payment confirmed', payment);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getHistory(req: AuthRequest, res: Response) {
        try {
            const pagination = getPaginationOptions(req.query);
            const history = await paymentsService.getHistory(req.user.id, pagination);
            return sendResponse(res, 200, true, 'Payment history fetched', formatPaginatedResponse(history.data, history.totalCount, pagination.page, pagination.limit));
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async addTip(req: AuthRequest, res: Response) {
        try {
            const { orderId, amount } = req.body;
            if (!orderId || !amount) return sendResponse(res, 400, false, 'Order ID and tip amount are required');

            const tip = await paymentsService.addTip(req.user.id, orderId, amount);
            return sendResponse(res, 201, true, 'Tip added successfully', tip);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async refundPayment(req: AuthRequest, res: Response) {
        try {
            const { orderId } = req.body;
            if (!orderId) return sendResponse(res, 400, false, 'Order ID is required');

            const refund = await paymentsService.refundPayment(req.user.id, orderId);
            return sendResponse(res, 200, true, 'Payment refunded', refund);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getWalletBalance(req: AuthRequest, res: Response) {
        try {
            const wallet = await walletService.getOrCreateWallet(req.user.id);
            return sendResponse(res, 200, true, 'Wallet balance fetched', { balance: wallet.balance });
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getWalletTransactions(req: AuthRequest, res: Response) {
        try {
            const pagination = getPaginationOptions(req.query);
            const txns = await walletService.getTransactions(req.user.id, pagination);
            return sendResponse(res, 200, true, 'Wallet transactions fetched', formatPaginatedResponse(txns.data, txns.totalCount, pagination.page, pagination.limit));
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getWallet(req: AuthRequest, res: Response) {
        try {
            const forceRefresh = req.query.refresh === 'true';
            const wallet = await walletService.getOrCreateWallet(req.user.id, forceRefresh);
            return sendResponse(res, 200, true, 'Wallet fetched successfully', wallet);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async refreshWalletAccount(req: AuthRequest, res: Response) {
        try {
            const wallet = await walletService.refreshVirtualAccount(req.user.id);
            return sendResponse(res, 200, true, 'Wallet virtual account refreshed successfully', wallet);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async handlePaystackWebhook(req: Request, res: Response) {
        try {
            // Only Paystack may call this. The signature covers the exact bytes it sent; unsigned or wrongly
            // signed requests are refused so nobody can fake a payment or a payout result.
            const signature = req.headers['x-paystack-signature'];
            const rawBody = (req as any).rawBody as Buffer | undefined;
            if (!paystackService.verifyRawSignature(rawBody, Array.isArray(signature) ? signature[0] : signature)) {
                console.warn('[PAYSTACK_WEBHOOK] Rejected: missing or invalid signature.');
                return res.status(401).json({ message: 'Invalid signature' });
            }

            const event = req.body?.event;
            const data = req.body?.data;

            console.log(`[PAYSTACK_WEBHOOK] Received event: ${event}`);

            if (event === 'transfer.success' || event === 'transfer.failed' || event === 'transfer.reversed') {
                const { payoutService } = await import('../admin/payout.service');
                await payoutService.handleWebhook(event, data);
                return res.status(200).json({ status: 'SUCCESS' });
            }

            if (event === 'charge.success' && data && data.status === 'success') {
                const amountKobo = Number(data.amount) || 0;
                const parsedAmount = amountKobo / 100;
                const reference = String(data.reference || '');
                const customerEmail = data.customer?.email?.toLowerCase();
                const customerCode = data.customer?.customer_code;
                const channel = data.channel;

                console.log(`[PAYSTACK_WEBHOOK] Processing charge.success: Ref=${reference}, Amount=₦${parsedAmount}, Channel=${channel}, Email=${customerEmail}`);

                // 0. SENDO Errand Payments (Upfront Fees & Stop Basket)
                if (reference.startsWith('ERRAND_FEES_')) {
                    const errandOrderId = reference.replace('ERRAND_FEES_', '');
                    await new ErrandService().markFeesPaid(errandOrderId, reference);
                    return res.status(200).json({ status: 'SUCCESS' });
                }
                if (reference.startsWith('ERRAND_BASKET_')) {
                    const stopId = reference.replace('ERRAND_BASKET_', '');
                    await new ErrandService().markStopBasketPaid(stopId, reference);
                    return res.status(200).json({ status: 'SUCCESS' });
                }

                // 1. Order Checkout Payment
                const orderId = (data.metadata?.order_id || data.metadata?.orderId) ||
                    (reference.startsWith('ORDER_') ? reference.split('ORDER_')[1] : null);

                if (orderId) {
                    console.log(`[PAYSTACK_WEBHOOK] Processing payment for Order ID: ${orderId}`);
                    const { data: order, error: orderError } = await supabase
                        .from('orders')
                        .update({ payment_status: 'paid' })
                        .eq('id', orderId)
                        .select('id, consumer_id')
                        .single();

                    if (!orderError && order) {
                        const notificationsService = new (require('../notifications/notifications.service').NotificationsService)();
                        await notificationsService.sendPushNotification(
                            order.consumer_id,
                            'Payment Successful!',
                            `Your payment for order #${orderId.slice(0, 8)} was successful.`
                        ).catch((err: any) => console.error('[PAYSTACK_WEBHOOK] Push notification error:', err));
                    }
                    return res.status(200).json({ status: 'SUCCESS' });
                }

                // 2. Dedicated Virtual Account Wallet Funding
                const dvaAccountNumber =
                    data.dedicated_account?.account_number ||
                    data.authorization?.receiver_bank_account_number ||
                    data.metadata?.receiver_account_number ||
                    data.authorization?.account_number;

                let wallet: any = null;

                if (dvaAccountNumber) {
                    const { data: w } = await supabase
                        .from('wallets')
                        .select('id, user_id, balance')
                        .eq('account_number', String(dvaAccountNumber))
                        .maybeSingle();
                    wallet = w;
                }

                if (!wallet && customerCode) {
                    const { data: w } = await supabase
                        .from('wallets')
                        .select('id, user_id, balance')
                        .eq('reference', customerCode)
                        .maybeSingle();
                    wallet = w;
                }

                if (!wallet && customerEmail) {
                    const { data: user } = await supabase
                        .from('users')
                        .select('id')
                        .eq('email', customerEmail)
                        .maybeSingle();

                    if (user?.id) {
                        const { data: w } = await supabase
                            .from('wallets')
                            .select('id, user_id, balance')
                            .eq('user_id', user.id)
                            .maybeSingle();
                        wallet = w;
                    }
                }

                if (!wallet && data.metadata?.user_id) {
                    const { data: w } = await supabase
                        .from('wallets')
                        .select('id, user_id, balance')
                        .eq('user_id', data.metadata.user_id)
                        .maybeSingle();
                    wallet = w;
                }

                if (!wallet) {
                    console.error(`[PAYSTACK_WEBHOOK] Wallet NOT FOUND for DVA ${dvaAccountNumber}, ref ${reference}, or email ${customerEmail}`);
                    return res.status(200).json({ status: 'ACK_WALLET_NOT_FOUND' });
                }

                // Check idempotency: avoid double-crediting if webhook is retried
                if (reference) {
                    const { data: existingTxn } = await supabase
                        .from('wallet_transactions')
                        .select('id')
                        .eq('wallet_id', wallet.id)
                        .ilike('description', `%${reference}%`)
                        .maybeSingle();

                    if (existingTxn) {
                        console.log(`[PAYSTACK_WEBHOOK] Transaction with reference ${reference} already processed.`);
                        return res.status(200).json({ status: 'ALREADY_PROCESSED' });
                    }
                }

                // Credit the wallet
                const senderBank = data.authorization?.sender_bank || '';
                const senderName = data.authorization?.sender_name || '';
                const creditDesc = senderBank
                    ? `Transfer from ${senderBank}${senderName ? ' - ' + senderName : ''} (Ref: ${reference})`
                    : `Paystack Funding: ${dvaAccountNumber || reference}`;

                const creditResult = await walletService.credit(wallet.user_id, parsedAmount, creditDesc);
                const updatedBalance = Number(creditResult.newBalance);

                console.log(`[PAYSTACK_WEBHOOK] Wallet ${wallet.id} credited successfully: +₦${parsedAmount}. New Balance: ₦${updatedBalance}`);

                // Real-time WebSocket update to mobile client
                try {
                    const { SocketService } = require('../notifications/socket.service');
                    SocketService.getInstance().emitToUser(wallet.user_id, 'wallet_credited', {
                        amount: parsedAmount,
                        newBalance: updatedBalance,
                        description: creditDesc,
                        reference,
                    });
                } catch (socketErr: any) {
                    console.error('[PAYSTACK_WEBHOOK] Failed to emit socket event:', socketErr.message);
                }

                // Notification email
                if (customerEmail) {
                    await emailService.sendEmail(customerEmail, 'Wallet Funded!', `
                        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; color: #111;">
                            <h2 style="font-size: 20px; font-weight: 700; margin-bottom: 16px; color: #111;">Wallet Credited Successfully</h2>
                            <p style="font-size: 15px; margin: 0 0 12px 0;">Your Sendo wallet has been credited with <strong style="color: #059669;">₦${parsedAmount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>.</p>
                            <p style="font-size: 15px; margin: 0 0 12px 0;">Current Available Balance: <strong>₦${updatedBalance.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></p>
                            <p style="font-size: 13px; color: #6b7280; margin-top: 24px; border-top: 1px solid #e5e7eb; padding-top: 12px;">Reference: ${reference}</p>
                        </div>
                    `).catch((err: any) => console.error('[PAYSTACK_WEBHOOK] Failed to send email:', err));
                }

                // Notification push
                try {
                    const notificationsService = new (require('../notifications/notifications.service').NotificationsService)();
                    await notificationsService.sendPushNotification(
                        wallet.user_id,
                        'Wallet Funded!',
                        `Your wallet has been credited with ₦${parsedAmount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. New balance: ₦${updatedBalance.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    );
                } catch (pushErr: any) {
                    console.error('[PAYSTACK_WEBHOOK] Push notification error:', pushErr.message);
                }
            } else if (
                event === 'transfer.success' ||
                event === 'transfer.failed' ||
                event === 'transfer.reversed'
            ) {
                await new ErrandService().handleTransferWebhook(event, data);
                return res.status(200).json({ status: 'SUCCESS' });
            }

            return res.status(200).json({ status: 'SUCCESS' });
        } catch (error: any) {
            console.error('[PAYSTACK_WEBHOOK] Error processing webhook:', error);
            return res.status(200).json({ status: 'ERROR_PROCESSED', message: error.message });
        }
    }

    async handleSeerBitWebhook(req: Request, res: Response) {
        const payload = req.body;
        try {
            // normalize payload
            let items: any[] = [];
            if (payload.notificationItems && Array.isArray(payload.notificationItems)) {
                items = payload.notificationItems.map((item: any) => item.notificationRequestItem).filter((i: any) => i && i.data);
            } else if (payload.eventType && payload.data) {
                items = [payload];
            } else if (payload.data && (payload.data.reference || payload.data.creditAccountNumber)) {
                items = [{ eventType: payload.resourceType || 'transaction', data: payload.data }];
            }

            if (items.length === 0) {
                console.warn('[WEBHOOK] No valid notification items found in payload');
                return res.status(200).json({ status: 'ACK' });
            }

            for (const item of items) {
                const { data } = item;

                const isSuccessful = (
                    data.gatewayMessage?.toLowerCase() === 'successful' ||
                    data.gatewayMessage?.toLowerCase() === 'approved' ||
                    data.status?.toLowerCase() === 'success' ||
                    data.status?.toLowerCase() === 'completed' ||
                    data.mStatus?.toLowerCase() === 'success' ||
                    data.reason?.toLowerCase() === 'successful'
                );

                if (!isSuccessful) {
                    console.warn(`[WEBHOOK] Skipping non-successful transaction: ${data.gatewayMessage || data.reason}`);
                    continue;
                }

                const { amount, email, reference, creditAccountNumber, paymentReference } = data;
                const finalRef = reference || paymentReference;
                const parsedAmount = typeof amount === 'number' ? amount : parseFloat(String(amount).replace(/,/g, ''));

                if (isNaN(parsedAmount) || parsedAmount <= 0) {
                    console.error('[WEBHOOK] Invalid amount skipped:', amount);
                    continue;
                }

                console.log(`[WEBHOOK] Processing successful transaction: ${finalRef}, Amount: ${parsedAmount}, Account: ${creditAccountNumber}, Email: ${email}`);

                // Handle Order Payments
                if (finalRef && finalRef.startsWith('ORDER_')) {
                    const orderId = finalRef.split('ORDER_')[1];
                    console.log(`[WEBHOOK] Processing payment for Order ID: ${orderId}`);
                    const { data: order, error: orderError } = await supabase
                        .from('orders')
                        .update({ payment_status: 'paid' })
                        .eq('id', orderId)
                        .select('id, consumer_id')
                        .single();

                    if (!orderError && order) {
                         const notificationsService = new (require('../notifications/notifications.service').NotificationsService)();
                         await notificationsService.sendPushNotification(
                             order.consumer_id,
                             'Payment Successful!',
                             `Your payment for order #${orderId.slice(0, 8)} was successful.`
                         ).catch((err: any) => console.error('[WEBHOOK] Push notification error:', err));
                    } else {
                        console.error('[WEBHOOK] Failed to update order:', orderError);
                    }
                    continue;
                }

                // step1: Find wallet by account number or reference
                let { data: wallet, error: walletError } = await supabase
                    .from('wallets')
                    .select('id, user_id, balance')
                    .or(`account_number.eq.${creditAccountNumber},reference.eq.${finalRef}`)
                    .maybeSingle();

                // step2: If fail, find wallet by user email (back)
                if (!wallet && email) {
                    console.log(`[WEBHOOK] Wallet not found by account/ref, trying email: ${email}`);
                    const { data: user, error: userError } = await supabase
                        .from('users')
                        .select('id')
                        .eq('email', email)
                        .maybeSingle();

                    if (user && user.id) {
                        const { data: emailWallet, error: ewError } = await supabase
                            .from('wallets')
                            .select('id, user_id, balance')
                            .eq('user_id', user.id)
                            .maybeSingle();
                        wallet = emailWallet;
                    }
                }

                if (!wallet) {
                    console.error(`[WEBHOOK] Wallet NOT FOUND for account ${creditAccountNumber}, ref ${finalRef}, or email ${email}.`);
                    continue;
                }



                // Credit the wallet (this also writes to wallet_transactions)
                await walletService.credit(wallet.user_id, parsedAmount, `SeerBit Funding: ${creditAccountNumber || finalRef}`);


                // Send notification email (as requested by user)
                const targetEmail = email || data.customer?.email;
                if (targetEmail) {
                    await emailService.sendEmail(targetEmail, 'Wallet Funded!', `
                        <p>Your account has been credited with <b>NGN ${parsedAmount}</b>.</p>
                        <p>New balance: <b>NGN ${Number(wallet.balance) + parsedAmount}</b></p>
                    `).catch(err => console.error('[WEBHOOK] Failed to send email:', err));
                }

                const notificationsService = new (require('../notifications/notifications.service').NotificationsService)();
                await notificationsService.sendPushNotification(
                    wallet.user_id,
                    'Wallet Funded!',
                    `Your account has been credited with NGN ${parsedAmount}. New balance: NGN ${Number(wallet.balance) + parsedAmount}`
                ).catch((err: any) => console.error('[WEBHOOK] Failed to send push notification:', err));
            }

            return res.status(200).json({ status: 'SUCCESS' });
        } catch (error: any) {
            console.error('[WEBHOOK] Error processing webhook:', error);
            return res.status(200).json({ status: 'ERROR_PROCESSED', message: error.message });
        }
    }
}
