import { randomUUID } from 'crypto';
import { supabase } from '../../config/supabase';

export interface ServiceLocationRecord {
    id: string;
    country: string;
    state: string;
    city: string;
    is_active: boolean;
    created_at?: string;
    updated_at?: string;
    store_count?: number;
}

export interface GroupedStateLocations {
    state: string;
    cities: { id: string; city: string; country: string }[];
}

const SETTINGS_KEY = 'service_locations';

const DEFAULT_SEED_LOCATION: ServiceLocationRecord = {
    id: 'default-cross-river-calabar',
    country: 'Nigeria',
    state: 'Cross River',
    city: 'Calabar',
    is_active: true,
};

function isMissingTableError(error: any): boolean {
    const msg = String(error?.message || '').toLowerCase();
    const code = String(error?.code || '');
    return code === '42P01' || code === 'PGRST205' || msg.includes('service_locations');
}

function normalizeText(value: unknown): string {
    return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function sortLocations(items: ServiceLocationRecord[]): ServiceLocationRecord[] {
    return [...items].sort((a, b) => {
        const sCmp = a.state.localeCompare(b.state, undefined, { sensitivity: 'base' });
        if (sCmp !== 0) return sCmp;
        return a.city.localeCompare(b.city, undefined, { sensitivity: 'base' });
    });
}

function groupByState(items: ServiceLocationRecord[]): GroupedStateLocations[] {
    const map = new Map<string, { id: string; city: string; country: string }[]>();
    for (const item of sortLocations(items)) {
        const list = map.get(item.state) || [];
        list.push({ id: item.id, city: item.city, country: item.country || 'Nigeria' });
        map.set(item.state, list);
    }
    return Array.from(map.entries()).map(([state, cities]) => ({ state, cities }));
}

export class ServiceLocationsService {
    private async readFromSettings(): Promise<ServiceLocationRecord[]> {
        const { data } = await supabase
            .from('admin_settings')
            .select('value')
            .eq('key', SETTINGS_KEY)
            .maybeSingle();

        const raw = (data?.value as any)?.locations;
        if (Array.isArray(raw) && raw.length > 0) {
            return raw.map((item: any) => ({
                id: String(item.id || randomUUID()),
                country: normalizeText(item.country || 'Nigeria') || 'Nigeria',
                state: normalizeText(item.state),
                city: normalizeText(item.city),
                is_active: item.is_active !== false,
                created_at: item.created_at,
                updated_at: item.updated_at,
            })).filter((x: ServiceLocationRecord) => x.state && x.city);
        }
        return [DEFAULT_SEED_LOCATION];
    }

    private async writeToSettings(locations: ServiceLocationRecord[]): Promise<void> {
        const { error } = await supabase
            .from('admin_settings')
            .upsert(
                {
                    key: SETTINGS_KEY,
                    value: { locations },
                    updated_at: new Date().toISOString(),
                },
                { onConflict: 'key' },
            );
        if (error) throw new Error(error.message);
    }

    private async fetchAllRaw(): Promise<{ useTable: boolean; rows: ServiceLocationRecord[] }> {
        const { data, error } = await supabase
            .from('service_locations')
            .select('id, country, state, city, is_active, created_at, updated_at')
            .order('state', { ascending: true })
            .order('city', { ascending: true });

        if (!error) {
            return {
                useTable: true,
                rows: (data || []) as ServiceLocationRecord[],
            };
        }

        if (isMissingTableError(error)) {
            return {
                useTable: false,
                rows: await this.readFromSettings(),
            };
        }

        throw new Error(error.message);
    }

    async listActiveLocations() {
        const { rows } = await this.fetchAllRaw();
        const active = rows.filter((r) => r.is_active !== false);
        const effective = rows.length === 0 ? [DEFAULT_SEED_LOCATION] : active;
        const sorted = sortLocations(effective);
        return {
            locations: sorted,
            states: groupByState(sorted),
        };
    }

    async listAllLocationsAdmin() {
        const { rows } = await this.fetchAllRaw();
        const sorted = sortLocations(rows);

        // Enrich with active merchant counts per state/city
        const { data: merchants } = await supabase
            .from('merchants')
            .select('state, city, service_areas')
            .not('status', 'in', '("suspended","banned","deleted","rejected")');

        const countMap = new Map<string, number>();
        for (const m of merchants || []) {
            const keys = new Set<string>();
            const areas = Array.isArray((m as any).service_areas) ? (m as any).service_areas : [];
            if (areas.length > 0) {
                for (const sa of areas) {
                    const s = normalizeText(sa?.state).toLowerCase();
                    const c = normalizeText(sa?.city).toLowerCase();
                    if (s && c) keys.add(`${s}::${c}`);
                }
            } else {
                const s = normalizeText((m as any).state).toLowerCase();
                const c = normalizeText((m as any).city).toLowerCase();
                if (s && c) keys.add(`${s}::${c}`);
            }
            for (const k of keys) {
                countMap.set(k, (countMap.get(k) || 0) + 1);
            }
        }

        return sorted.map((loc) => ({
            ...loc,
            store_count: countMap.get(`${loc.state.toLowerCase()}::${loc.city.toLowerCase()}`) || 0,
        }));
    }

    async createLocation(input: {
        country?: string;
        state?: string;
        city?: string;
        is_active?: boolean;
    }): Promise<ServiceLocationRecord> {
        const country = normalizeText(input.country || 'Nigeria') || 'Nigeria';
        const state = normalizeText(input.state);
        const city = normalizeText(input.city);
        const is_active = input.is_active !== false;

        if (!state || !city) {
            throw new Error('State and city are required');
        }

        const { useTable, rows } = await this.fetchAllRaw();
        const duplicate = rows.find(
            (r) =>
                r.country.toLowerCase() === country.toLowerCase() &&
                r.state.toLowerCase() === state.toLowerCase() &&
                r.city.toLowerCase() === city.toLowerCase(),
        );
        if (duplicate) {
            throw new Error(`${city}, ${state} already exists`);
        }

        if (useTable) {
            const { data, error } = await supabase
                .from('service_locations')
                .insert([{ country, state, city, is_active }])
                .select()
                .single();
            if (error) throw new Error(error.message);
            return data as ServiceLocationRecord;
        }

        const now = new Date().toISOString();
        const created: ServiceLocationRecord = {
            id: randomUUID(),
            country,
            state,
            city,
            is_active,
            created_at: now,
            updated_at: now,
        };
        await this.writeToSettings(sortLocations([...rows, created]));
        return created;
    }

    async updateLocation(
        id: string,
        updates: { country?: string; state?: string; city?: string; is_active?: boolean },
    ): Promise<ServiceLocationRecord> {
        const { useTable, rows } = await this.fetchAllRaw();
        const existing = rows.find((r) => r.id === id);
        if (!existing) {
            throw new Error('Service location not found');
        }

        const nextCountry = updates.country !== undefined ? normalizeText(updates.country) || 'Nigeria' : existing.country;
        const nextState = updates.state !== undefined ? normalizeText(updates.state) : existing.state;
        const nextCity = updates.city !== undefined ? normalizeText(updates.city) : existing.city;
        const nextActive = updates.is_active !== undefined ? Boolean(updates.is_active) : existing.is_active;

        if (!nextState || !nextCity) {
            throw new Error('State and city cannot be empty');
        }

        const conflict = rows.find(
            (r) =>
                r.id !== id &&
                r.country.toLowerCase() === nextCountry.toLowerCase() &&
                r.state.toLowerCase() === nextState.toLowerCase() &&
                r.city.toLowerCase() === nextCity.toLowerCase(),
        );
        if (conflict) {
            throw new Error(`${nextCity}, ${nextState} already exists`);
        }

        if (useTable) {
            const { data, error } = await supabase
                .from('service_locations')
                .update({
                    country: nextCountry,
                    state: nextState,
                    city: nextCity,
                    is_active: nextActive,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', id)
                .select()
                .single();
            if (error) throw new Error(error.message);
            return data as ServiceLocationRecord;
        }

        const updated: ServiceLocationRecord = {
            ...existing,
            country: nextCountry,
            state: nextState,
            city: nextCity,
            is_active: nextActive,
            updated_at: new Date().toISOString(),
        };
        await this.writeToSettings(sortLocations(rows.map((r) => (r.id === id ? updated : r))));
        return updated;
    }

    async deleteLocation(id: string): Promise<void> {
        const { useTable, rows } = await this.fetchAllRaw();
        if (useTable) {
            const { error } = await supabase.from('service_locations').delete().eq('id', id);
            if (error) throw new Error(error.message);
            return;
        }

        const filtered = rows.filter((r) => r.id !== id);
        if (filtered.length === rows.length) {
            throw new Error('Service location not found');
        }
        await this.writeToSettings(filtered);
    }
}
