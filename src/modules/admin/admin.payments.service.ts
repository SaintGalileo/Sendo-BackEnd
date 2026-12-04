import { supabase } from '../../config/supabase';
import { payoutsEnabled } from '../../common/utils/payout';

type PayoutTally = {
    total: number;
    paid: number;
    in_flight: number;
    failed: number;
    waiting_for_payout: number;
};

const EMPTY_TALLY: PayoutTally = { total: 0, paid: 0, in_flight: 0, failed: 0, waiting_for_payout: 0 };

function paystackMode(secret: string): 'live' | 'test' | null {
    if (secret.startsWith('sk_live_')) return 'live';
    if (secret.startsWith('sk_test_')) return 'test';
    return null;
}

async function tallyPayouts(table: 'withdrawal_requests' | 'courier_withdrawal_requests'): Promise<PayoutTally> {
    const tally = { ...EMPTY_TALLY };
    try {
        const { data, error } = await supabase.from(table).select('status, payout_status').limit(5000);
        if (error || !data) return tally;
        for (const row of data as { status: string | null; payout_status: string | null }[]) {
            const status = String(row.status || '').toLowerCase();
            const payout = String(row.payout_status || '').toLowerCase();
            tally.total += 1;
            if (status === 'paid' || payout === 'success') tally.paid += 1;
            else if (payout === 'processing' || payout === 'needs_otp') tally.in_flight += 1;
            else if (payout === 'failed' || payout === 'reversed' || payout === 'unknown') tally.failed += 1;
            else if (status === 'approved') tally.waiting_for_payout += 1;
        }
    } catch {
        // A missing table or column simply leaves the tally at zero; the page still renders.
    }
    return tally;
}

/**
 * Read-only view of how money moves through Paystack. Credentials never leave the server: this only reports whether
 * they are present and which mode they are in, so the admin can see what still needs setting up.
 */
export class AdminPaymentsService {
    async getOverview(origin: string) {
        const secret = String(process.env.PAYSTACK_SECRET_KEY || '').trim();
        const configured = secret.length > 0;
        const payouts = payoutsEnabled();

        const [merchants, couriers] = await Promise.all([
            tallyPayouts('withdrawal_requests'),
            tallyPayouts('courier_withdrawal_requests'),
        ]);

        return {
            success: true,
            data: {
                paystack: {
                    configured,
                    mode: configured ? paystackMode(secret) : null,
                    payouts_enabled: payouts,
                    webhook_url: `${origin}/payments/webhook/paystack`,
                    webhook_events: ['charge.success', 'transfer.success', 'transfer.failed', 'transfer.reversed'],
                    callback_url: process.env.PAYSTACK_CALLBACK_URL || null,
                },
                methods: [
                    {
                        id: 'paystack_checkout',
                        name: 'Paystack checkout',
                        direction: 'collect',
                        description: 'Customers pay by card, bank transfer or USSD. Orders are confirmed by a signed webhook.',
                        currency: 'NGN',
                        status: configured ? 'active' : 'not_configured',
                    },
                    {
                        id: 'paystack_wallet_account',
                        name: 'Paystack dedicated account',
                        direction: 'collect',
                        description: 'Each wallet gets a dedicated bank account. Transfers into it credit the wallet automatically.',
                        currency: 'NGN',
                        status: configured ? 'active' : 'not_configured',
                    },
                    {
                        id: 'paystack_transfer',
                        name: 'Paystack bank transfer payout',
                        direction: 'payout',
                        description:
                            'Approved merchant and courier withdrawals are sent to their verified bank account. Needs a funded Paystack balance and Transfers enabled on the Paystack account.',
                        currency: 'NGN',
                        status: !configured ? 'not_configured' : payouts ? 'active' : 'off',
                    },
                    {
                        id: 'manual',
                        name: 'Manual payout',
                        direction: 'payout',
                        description: 'Finance pays outside Sendo, then marks the withdrawal as paid. Always available.',
                        currency: 'NGN',
                        status: 'active',
                    },
                ],
                payouts: { merchants, couriers },
            },
        };
    }
}
