import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { normalizePreparationTime } from '../common/utils/prepTime.util';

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

    console.log(dryRun ? '=== DRY RUN: Normalize Merchant Preparation Time ===' : '=== RUNNING: Normalize Merchant Preparation Time ===');

    const { data: merchants, error } = await supabase
        .from('merchants')
        .select('id, name, preparation_time');

    if (error) {
        console.error('Failed to fetch merchants:', error.message);
        process.exit(1);
    }

    let updatedCount = 0;
    for (const m of merchants || []) {
        const current = m.preparation_time;
        const normalized = normalizePreparationTime(current);
        if (current === normalized) {
            console.log(`  [OK] ${m.name}: "${current}"`);
            continue;
        }

        console.log(`  [${dryRun ? 'WOULD UPDATE' : 'UPDATE'}] ${m.name} (${m.id}): "${current ?? ''}" -> "${normalized}"`);
        if (!dryRun) {
            const { error: upErr } = await supabase
                .from('merchants')
                .update({ preparation_time: normalized })
                .eq('id', m.id);
            if (upErr) {
                console.error(`    ERROR updating ${m.id}:`, upErr.message);
                continue;
            }
        }
        updatedCount++;
    }

    console.log(`Done. ${dryRun ? 'Would update' : 'Updated'} ${updatedCount} store(s) out of ${merchants?.length || 0}.`);
}

main().catch((err) => {
    console.error('Unexpected error:', err);
    process.exit(1);
});
