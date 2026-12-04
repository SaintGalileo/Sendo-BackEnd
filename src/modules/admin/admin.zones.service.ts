import { supabase } from '../../config/supabase';
import { zoneKeyFromCityState } from './moduleMerchantTypes';

type Point = { lat: number; lng: number };

function toPoint(raw: unknown): Point | null {
    if (Array.isArray(raw) && raw.length >= 2) {
        const lat = Number(raw[0]);
        const lng = Number(raw[1]);
        return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    }
    if (raw && typeof raw === 'object') {
        const r = raw as Record<string, unknown>;
        const lat = Number(r.lat ?? r.latitude);
        const lng = Number(r.lng ?? r.lon ?? r.longitude);
        return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    }
    return null;
}

/** Ray casting: is the point inside the polygon? Polygons need at least three usable vertices. */
function insidePolygon(point: Point, polygon: Point[]): boolean {
    if (polygon.length < 3) return false;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const a = polygon[i];
        const b = polygon[j];
        const crosses =
            a.lng > point.lng !== b.lng > point.lng &&
            point.lat < ((b.lat - a.lat) * (point.lng - a.lng)) / (b.lng - a.lng) + a.lat;
        if (crosses) inside = !inside;
    }
    return inside;
}

async function loadPoints(table: string, latCol: string, lngCol: string): Promise<Point[]> {
    try {
        const { data, error } = await supabase.from(table).select(`${latCol}, ${lngCol}`).not(latCol, 'is', null).limit(5000);
        if (error || !data) return [];
        return (data as unknown as Record<string, unknown>[])
            .map((row) => toPoint({ lat: row[latCol], lng: row[lngCol] }))
            .filter((p): p is Point => p !== null);
    } catch {
        return [];
    }
}
export class AdminZonesService {
    async listZones(page = 1, limit = 20) {
        try {
            const offset = (page - 1) * limit;

            const { data, error, count } = await supabase
                .from('zones')
                .select('*', { count: 'exact' })
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) return { success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } };

            // The stored vendors / deliverymen columns were never maintained, so count live: merchants and couriers
            // whose last known position falls inside each drawn polygon.
            const [merchantPoints, courierPoints] = await Promise.all([
                loadPoints('merchants', 'latitude', 'longitude'),
                loadPoints('couriers', 'current_lat', 'current_lng'),
            ]);
            const zones = (data || []).map((zone: Record<string, any>) => {
                const polygon = (Array.isArray(zone.coordinates) ? zone.coordinates : [])
                    .map(toPoint)
                    .filter((p: Point | null): p is Point => p !== null);
                return {
                    ...zone,
                    vendors: merchantPoints.filter((pt) => insidePolygon(pt, polygon)).length,
                    deliverymen: courierPoints.filter((pt) => insidePolygon(pt, polygon)).length,
                };
            });

            return {
                success: true,
                data: zones,
                pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
            };
        } catch {
            return { success: true, data: [], pagination: { page, limit, total: 0, totalPages: 0 } };
        }
    }

    /** Distinct merchant city/state pairs for hybrid zone filtering. */
    async listLocationZones() {
        try {
            const { data, error } = await supabase
                .from('merchants')
                .select('city, state')
                .not('city', 'is', null)
                .neq('city', '');

            if (error) {
                return { success: true, data: [{ id: 'all', label: 'All zones', city: null, state: null }] };
            }

            const seen = new Map<string, { id: string; label: string; city: string; state: string | null; merchants: number }>();
            for (const row of data || []) {
                const city = String(row.city || '').trim();
                if (!city) continue;
                const state = String(row.state || '').trim() || null;
                const id = zoneKeyFromCityState(city, state);
                const existing = seen.get(id);
                if (existing) {
                    existing.merchants += 1;
                    continue;
                }
                const label = state ? `${city}, ${state}` : city;
                seen.set(id, { id, label, city, state, merchants: 1 });
            }

            const locations = Array.from(seen.values()).sort((a, b) =>
                a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
            );

            return {
                success: true,
                data: [
                    { id: 'all', label: 'All zones', city: null, state: null },
                    ...locations,
                ],
            };
        } catch {
            return { success: true, data: [{ id: 'all', label: 'All zones', city: null, state: null }] };
        }
    }

    async createZone(zoneData: Record<string, any>) {
        try {
            const { data, error } = await supabase
                .from('zones')
                .insert([zoneData])
                .select()
                .single();

            if (error) return { success: false, message: error.message };
            return { success: true, message: 'Zone created', data };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to create zone' };
        }
    }

    async updateZone(id: string, updates: Record<string, any>) {
        try {
            const { data, error } = await supabase
                .from('zones')
                .update(updates)
                .eq('id', id)
                .select()
                .single();

            if (error) return { success: false, message: error.message };
            return { success: true, message: 'Zone updated', data };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to update zone' };
        }
    }

    async deleteZone(id: string) {
        try {
            const { error } = await supabase
                .from('zones')
                .delete()
                .eq('id', id);

            if (error) return { success: false, message: error.message };
            return { success: true, message: 'Zone deleted' };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to delete zone' };
        }
    }
}
