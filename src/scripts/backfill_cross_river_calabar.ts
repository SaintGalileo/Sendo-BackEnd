import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const CROSS_RIVER_RE = /\bcross[\s-]*river\b/i;
const CALABAR_RE = /\bcalabar\b/i;

function isCrossRiverStore(store: any): boolean {
    const state = String(store.state || '').trim();
    const city = String(store.city || '').trim();
    const address = String(store.address || '').trim();

    if (CROSS_RIVER_RE.test(state) || state.toLowerCase() === 'crs') return true;
    if (CALABAR_RE.test(city)) return true;
    if (CROSS_RIVER_RE.test(address) || CALABAR_RE.test(address)) return true;

    const areas = Array.isArray(store.service_areas) ? store.service_areas : [];
    return areas.some((sa: any) => {
        const s = String(sa?.state || '').trim();
        const c = String(sa?.city || '').trim();
        return CROSS_RIVER_RE.test(s) || CALABAR_RE.test(c);
    });
}

function normalizeServiceAreas(existing: any): any[] {
    const areas = Array.isArray(existing) ? existing : [];
    const nonCrossRiver = areas.filter((sa: any) => {
        if (!sa || typeof sa !== 'object') return false;
        const s = String(sa.state || '').trim();
        const c = String(sa.city || '').trim();
        return !CROSS_RIVER_RE.test(s) && !CALABAR_RE.test(c);
    });

    return [
        {
            country: 'Nigeria',
            state: 'Cross River',
            city: 'Calabar',
        },
        ...nonCrossRiver,
    ];
}

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
        console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY in .env');
        process.exit(1);
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    console.log(dryRun ? '=== DRY RUN: Cross River -> Calabar Backfill ===' : '=== RUNNING: Cross River -> Calabar Backfill ===');

    const { data: merchants, error } = await supabase
        .from('merchants')
        .select('id, name, state, city, address, service_areas');

    if (error) {
        console.error('Failed to fetch merchants:', error.message);
        process.exit(1);
    }

    const targets = (merchants || []).filter(isCrossRiverStore);
    console.log(`Scanned ${merchants?.length || 0} stores; found ${targets.length} Cross River store(s).`);

    let updatedCount = 0;
    for (const store of targets) {
        const nextAreas = normalizeServiceAreas(store.service_areas);
        const alreadyClean =
            store.state === 'Cross River' &&
            store.city === 'Calabar' &&
            JSON.stringify(store.service_areas) === JSON.stringify(nextAreas);

        if (alreadyClean) {
            console.log(`  [SKIP] ${store.name} (${store.id}) already Cross River / Calabar`);
            continue;
        }

        console.log(
            `  [${dryRun ? 'WOULD UPDATE' : 'UPDATE'}] ${store.name} (${store.id}): ` +
            `state "${store.state ?? ''}" -> "Cross River", city "${store.city ?? ''}" -> "Calabar"`,
        );

        if (!dryRun) {
            const { error: upErr } = await supabase
                .from('merchants')
                .update({
                    state: 'Cross River',
                    city: 'Calabar',
                    service_areas: nextAreas,
                })
                .eq('id', store.id);

            if (upErr) {
                console.error(`    ERROR updating ${store.id}:`, upErr.message);
            } else {
                updatedCount++;
            }
        } else {
            updatedCount++;
        }
    }

    // Ensure Cross River -> Calabar is seeded in admin_settings fallback (and service_locations if table exists)
    if (!dryRun) {
        const { error: tblErr } = await supabase
            .from('service_locations')
            .upsert(
                { country: 'Nigeria', state: 'Cross River', city: 'Calabar', is_active: true },
                { onConflict: 'country,state,city', ignoreDuplicates: true },
            );

        if (tblErr) {
            // Table may not be migrated yet; seed admin_settings fallback
            const { data: existingSetting } = await supabase
                .from('admin_settings')
                .select('value')
                .eq('key', 'service_locations')
                .maybeSingle();

            const existingList: any[] = Array.isArray((existingSetting?.value as any)?.locations)
                ? (existingSetting?.value as any).locations
                : [];
            const hasCalabar = existingList.some(
                (x) =>
                    String(x?.state || '').trim().toLowerCase() === 'cross river' &&
                    String(x?.city || '').trim().toLowerCase() === 'calabar',
            );
            if (!hasCalabar) {
                const now = new Date().toISOString();
                const nextList = [
                    {
                        id: 'default-cross-river-calabar',
                        country: 'Nigeria',
                        state: 'Cross River',
                        city: 'Calabar',
                        is_active: true,
                        created_at: now,
                        updated_at: now,
                    },
                    ...existingList,
                ];
                await supabase.from('admin_settings').upsert(
                    {
                        key: 'service_locations',
                        value: { locations: nextList },
                        updated_at: now,
                    },
                    { onConflict: 'key' },
                );
            }
        }
    }

    console.log(`Done. ${dryRun ? 'Would update' : 'Updated'} ${updatedCount} store(s).`);
}

main().catch((err) => {
    console.error('Unexpected error:', err);
    process.exit(1);
});
