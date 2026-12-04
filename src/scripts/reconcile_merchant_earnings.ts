import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
        console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY in .env');
        process.exit(1);
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    console.log(dryRun ? '=== DRY RUN: Reconcile Merchant Earnings ===' : '=== RUNNING: Reconcile Merchant Earnings ===');

    const [entriesRes, earningsRes, withdrawalsRes] = await Promise.all([
        supabase.from('merchant_earning_entries').select('id, order_id, merchant_id, amount, stage, created_at'),
        supabase.from('merchant_earnings').select('id, merchant_id, total_earnings, current_balance'),
        supabase.from('merchant_withdrawals').select('id, merchant_id, amount, status'),
    ]);

    if (entriesRes.error) {
        console.error('Failed to read merchant_earning_entries:', entriesRes.error.message);
        process.exit(1);
    }
    if (earningsRes.error) {
        console.error('Failed to read merchant_earnings:', earningsRes.error.message);
        process.exit(1);
    }

    const entries = entriesRes.data || [];
    const existingEarnings = earningsRes.data || [];
    const withdrawals = withdrawalsRes.data || [];

    console.log(`Found ${entries.length} ledger entry(ies), ${existingEarnings.length} merchant_earnings row(s), ${withdrawals.length} withdrawal(s).`);

    const sumByMerchant = new Map<string, number>();
    for (const row of entries) {
        const mid = String(row.merchant_id);
        const amt = Number(row.amount || 0);
        sumByMerchant.set(mid, Number(((sumByMerchant.get(mid) || 0) + amt).toFixed(2)));
    }

    // Subtract non-rejected/non-cancelled withdrawals if any exist
    const withdrawnByMerchant = new Map<string, number>();
    for (const w of withdrawals) {
        const st = String(w.status || '').toLowerCase();
        if (st === 'rejected' || st === 'cancelled' || st === 'failed') continue;
        const mid = String(w.merchant_id);
        const amt = Number(w.amount || 0);
        withdrawnByMerchant.set(mid, Number(((withdrawnByMerchant.get(mid) || 0) + amt).toFixed(2)));
    }

    const earningsByMerchant = new Map<string, any>();
    for (const row of existingEarnings) {
        earningsByMerchant.set(String(row.merchant_id), row);
    }

    let updatedCount = 0;
    for (const [merchantId, ledgerTotal] of sumByMerchant.entries()) {
        const existing = earningsByMerchant.get(merchantId);
        const withdrawn = withdrawnByMerchant.get(merchantId) || 0;
        const expectedBalance = Math.max(0, Number((ledgerTotal - withdrawn).toFixed(2)));

        const currentTotal = Number(existing?.total_earnings || 0);
        const currentBalance = Number(existing?.current_balance || 0);

        if (existing && currentTotal >= ledgerTotal && currentBalance >= 0) {
            console.log(`  [OK] merchant ${merchantId}: total=₦${currentTotal}, balance=₦${currentBalance} (ledger=₦${ledgerTotal})`);
            continue;
        }

        const nextTotal = Math.max(currentTotal, ledgerTotal);
        const nextBalance = existing ? Math.max(currentBalance, expectedBalance) : expectedBalance;

        console.log(
            `  [${dryRun ? 'WOULD SYNC' : 'SYNC'}] merchant ${merchantId}: ` +
            `total ₦${currentTotal} -> ₦${nextTotal}, balance ₦${currentBalance} -> ₦${nextBalance}`,
        );

        if (!dryRun) {
            if (existing) {
                const { error: upErr } = await supabase
                    .from('merchant_earnings')
                    .update({ total_earnings: nextTotal, current_balance: nextBalance })
                    .eq('id', existing.id);
                if (upErr) {
                    console.error(`    ERROR updating ${merchantId}:`, upErr.message);
                    continue;
                }
            } else {
                const { error: insErr } = await supabase
                    .from('merchant_earnings')
                    .insert([{ merchant_id: merchantId, total_earnings: nextTotal, current_balance: nextBalance }]);
                if (insErr) {
                    console.error(`    ERROR inserting ${merchantId}:`, insErr.message);
                    continue;
                }
            }
        }
        updatedCount++;
    }

    console.log(`Done. ${dryRun ? 'Would sync' : 'Synced'} ${updatedCount} merchant(s).`);
}

main().catch((err) => {
    console.error('Unexpected error:', err);
    process.exit(1);
});
