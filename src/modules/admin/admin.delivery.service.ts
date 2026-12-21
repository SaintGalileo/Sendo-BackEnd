import { supabase } from '../../config/supabase';
import { locationService } from '../orders/location.service';
import { validateDeliveryConfigUpdate } from '../../common/utils/deliveryPricing';
import { type AuditActor, requireAuditReason, sanitizeForAudit, writeAuditLog } from './admin.audit';

const DEFAULT_DELIVERY_CONFIG = {
    base_fee: 0,
    per_km_charge: 0,
    free_delivery_threshold: 0,
    max_delivery_radius_km: 50,
    auto_assign_courier: false,
};

/** `vehicle_categories.base_fee` holds the vehicle's POS pickup fee. */
const VEHICLE_FEE_LABELS = { base_fee: 'POS pickup fee', per_km_charge: 'Per-km charge' } as const;

export class AdminDeliveryService {
    async getDeliveryConfig() {
        try {
            const { data, error } = await supabase
                .from('delivery_config')
                .select('*')
                .limit(1)
                .single();

            if (error) return { success: true, data: DEFAULT_DELIVERY_CONFIG };
            return { success: true, data };
        } catch {
            return { success: true, data: DEFAULT_DELIVERY_CONFIG };
        }
    }

    /** Live pricing the platform is charging with right now, after safety fallbacks. */
    async getEffectivePricing() {
        await locationService.refreshPricing(true);
        return { success: true, data: locationService.getPricing() };
    }

    async updateDeliveryConfig(updates: Record<string, any>, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const checked = validateDeliveryConfigUpdate(updates || {});
        if (!checked.ok) return { success: false, message: checked.message };
        if (Object.keys(checked.values).length === 0) return { success: false, message: 'No fields to update' };

        try {
            const { data: before } = await supabase.from('delivery_config').select('*').eq('id', 'default').maybeSingle();

            const { data, error } = await supabase
                .from('delivery_config')
                .upsert([{ id: 'default', ...checked.values, updated_at: new Date().toISOString() }])
                .select()
                .single();

            if (error) return { success: false, message: error.message };

            await locationService.refreshPricing(true);
            await writeAuditLog({
                action: 'update',
                entityType: 'delivery_config',
                entityId: 'default',
                entityLabel: 'Delivery fees and commission',
                reason,
                before: sanitizeForAudit(before),
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
            return { success: true, message: 'Delivery config updated', data };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to update delivery config' };
        }
    }

    async getVehicleCategories() {
        try {
            const { data, error } = await supabase
                .from('vehicle_categories')
                .select('*')
                .order('created_at', { ascending: false });

            if (error) return { success: true, data: [] };
            return { success: true, data: data || [] };
        } catch {
            return { success: true, data: [] };
        }
    }

    async createVehicleCategory(input: Record<string, any>, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const name = String(input.name ?? '').trim();
        if (!name) return { success: false, message: 'Name is required' };

        const row: Record<string, unknown> = {
            name,
            description: input.description !== undefined ? String(input.description ?? '').trim() || null : null,
            status: input.status !== undefined ? Boolean(input.status) : true,
            base_fee: 0,
            per_km_charge: 0,
        };
        for (const key of ['base_fee', 'per_km_charge'] as const) {
            if (input[key] === undefined || input[key] === '') continue;
            const n = Number(input[key]);
            if (!Number.isFinite(n) || n < 0) return { success: false, message: `${VEHICLE_FEE_LABELS[key]} must be 0 or more` };
            row[key] = n;
        }

        try {
            const { data: existing } = await supabase
                .from('vehicle_categories')
                .select('id')
                .ilike('name', name)
                .maybeSingle();
            if (existing) return { success: false, message: `Vehicle category "${name}" already exists` };

            const { data, error } = await supabase
                .from('vehicle_categories')
                .insert([row])
                .select()
                .single();

            if (error) return { success: false, message: error.message };

            await locationService.refreshPricing(true);
            await writeAuditLog({
                action: 'create',
                entityType: 'vehicle_category',
                entityId: data?.id ?? null,
                entityLabel: data?.name ?? name,
                reason,
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
            return { success: true, message: 'Vehicle category created', data };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to create vehicle category' };
        }
    }

    async updateVehicleCategory(id: string, updates: Record<string, any>, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const patch: Record<string, unknown> = {};
        if (updates.name !== undefined) {
            const name = String(updates.name ?? '').trim();
            if (!name) return { success: false, message: 'Name cannot be empty' };
            patch.name = name;
        }
        if (updates.description !== undefined) patch.description = String(updates.description ?? '').trim() || null;
        if (updates.status !== undefined) patch.status = Boolean(updates.status);
        for (const key of ['base_fee', 'per_km_charge'] as const) {
            if (updates[key] === undefined) continue;
            const n = Number(updates[key]);
            if (!Number.isFinite(n) || n < 0) return { success: false, message: `${VEHICLE_FEE_LABELS[key]} must be 0 or more` };
            patch[key] = n;
        }
        if (Object.keys(patch).length === 0) return { success: false, message: 'No fields to update' };

        try {
            const { data: before } = await supabase.from('vehicle_categories').select('*').eq('id', id).maybeSingle();
            const { data, error } = await supabase
                .from('vehicle_categories')
                .update({ ...patch, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select()
                .single();

            if (error) return { success: false, message: error.message };

            await locationService.refreshPricing(true);
            await writeAuditLog({
                action: 'update',
                entityType: 'vehicle_category',
                entityId: id,
                entityLabel: data?.name ?? null,
                reason,
                before: sanitizeForAudit(before),
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
            return { success: true, message: 'Vehicle category updated', data };
        } catch (e: any) {
            return { success: false, message: e.message || 'Failed to update vehicle category' };
        }
    }
}
