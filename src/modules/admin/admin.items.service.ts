import { supabase } from '../../config/supabase';
import { merchantIdsForScope } from './admin.scope';
import {
    type AuditActor,
    requireAuditReason,
    sanitizeForAudit,
    writeAuditLog,
} from './admin.audit';

const MAX_BULK_IMPORT_ROWS = 500;

/** Accepts an array, or a "url1|url2" / "url1, url2" string from a CSV cell. */
function normalizeImageList(value: unknown): string[] {
    const list = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(/[|,\n]/)
            : [];
    return list.map((v) => String(v).trim()).filter(Boolean).slice(0, 8);
}

/** Accepts an array, or a "S|M|L" / "S, M, L" string from a CSV/form cell. */
function normalizeStringList(value: unknown, max = 50): string[] {
    const list = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(/[|,\n]/)
            : [];
    return list.map((v) => String(v).trim()).filter(Boolean).slice(0, max);
}

function uncategorizedCategoryId(merchantId: string) {
    return `uncategorized:${merchantId}`;
}

export interface ItemFilters {
    search?: string;
    store_id?: string;
    merchant_id?: string;
    module?: string;
    city?: string;
    state?: string;
    zone?: string;
    page?: number;
    limit?: number;
}

export class AdminItemsService {
    async listItems(filters: ItemFilters) {
        const page = filters.page || 1;
        const limit = filters.limit || 20;
        const offset = (page - 1) * limit;

        const merchantIds = await merchantIdsForScope({
            module: filters.module,
            city: filters.city,
            state: filters.state,
            zone: filters.zone,
        });

        if (merchantIds && merchantIds.length === 0) {
            return {
                success: true,
                data: [],
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        let query = supabase
            .from('products')
            .select(`
                id, merchant_id, category_id, name, description, price,
                image_url, images, is_available, stock_quantity, track_stock,
                sizes, colors,
                created_at, updated_at,
                merchant:merchants!products_merchant_id_fkey(id, name, type, logo_url, city, state),
                category:categories!products_category_id_fkey(id, name)
            `, { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        const storeId = String(filters.store_id || filters.merchant_id || '').trim();
        if (storeId) {
            // Explicit store wins; still require it to sit inside the active scope when scoped.
            if (merchantIds && !merchantIds.includes(storeId)) {
                return {
                    success: true,
                    data: [],
                    pagination: { page, limit, total: 0, totalPages: 0 },
                };
            }
            query = query.eq('merchant_id', storeId);
        } else if (merchantIds) {
            query = query.in('merchant_id', merchantIds);
        }
        if (filters.search) {
            query = query.or(`name.ilike.%${filters.search}%`);
        }

        const { data, error, count } = await query;

        if (error) {
            console.error('Error fetching admin items:', error);
            return { success: false, message: error.message, data: null };
        }

        return {
            success: true,
            data,
            pagination: {
                page,
                limit,
                total: count || 0,
                totalPages: Math.ceil((count || 0) / limit),
            },
        };
    }

    async getItem(id: string) {
        const { data, error } = await supabase
            .from('products')
            .select(`
                id, merchant_id, category_id, name, description, price,
                image_url, images, is_available, stock_quantity, track_stock,
                sizes, colors, created_at, updated_at,
                merchant:merchants!products_merchant_id_fkey(id, name, type, logo_url, city, state),
                category:categories!products_category_id_fkey(id, name),
                extra_groups:product_extra_groups(*, options:product_extra_options(*))
            `)
            .eq('id', id)
            .single();

        if (error) {
            console.error('Error fetching item:', error);
            return { success: false, message: error.message, data: null };
        }

        return { success: true, data };
    }

    /** Nested catalog for a store (same shape as merchant getCatalog). */
    async getStoreCatalog(merchantId: string) {
        const [{ data: categories, error: catErr }, { data: allProducts, error: prodErr }] =
            await Promise.all([
                supabase
                    .from('categories')
                    .select(
                        '*, products(*, extra_groups:product_extra_groups(*, options:product_extra_options(*)))',
                    )
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: true }),
                supabase
                    .from('products')
                    .select(
                        '*, extra_groups:product_extra_groups(*, options:product_extra_options(*))',
                    )
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: false }),
            ]);

        if (catErr) return { success: false, message: catErr.message, data: null };
        if (prodErr) return { success: false, message: prodErr.message, data: null };

        const catalog = [...(categories || [])];
        const nestedIds = new Set<string>();
        for (const cat of catalog) {
            for (const p of (cat as { products?: { id?: string }[] }).products || []) {
                if (p?.id) nestedIds.add(String(p.id));
            }
        }

        const orphans = (allProducts || []).filter((p: { id?: string }) => !nestedIds.has(String(p.id)));
        if (orphans.length > 0) {
            catalog.push({
                id: uncategorizedCategoryId(merchantId),
                merchant_id: merchantId,
                name: 'Uncategorized',
                description: 'Assign these products to a category for the store menu',
                products: orphans,
            } as any);
        }

        return { success: true, data: catalog };
    }

    async createExtraGroup(
        productId: string,
        groupData: { title: string; is_required?: boolean; selection_type?: string },
        audit?: { actor: AuditActor; reason: string },
    ) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Extra group created via admin';
        if (audit && !reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: product } = await supabase.from('products').select('id, name').eq('id', productId).maybeSingle();
        if (!product) return { success: false, message: 'Product not found' };

        const { data, error } = await supabase
            .from('product_extra_groups')
            .insert([{
                product_id: productId,
                title: String(groupData.title || '').trim(),
                is_required: groupData.is_required === true,
                selection_type: groupData.selection_type === 'multiple' ? 'multiple' : 'single',
            }])
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'create',
                entityType: 'product_extra_group',
                entityId: data.id,
                entityLabel: data.title,
                reason,
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Extra group created', data };
    }

    async deleteExtraGroup(groupId: string, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Extra group deleted via admin';
        if (audit && !reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase
            .from('product_extra_groups')
            .select('*')
            .eq('id', groupId)
            .maybeSingle();
        if (!existing) return { success: false, message: 'Extra group not found' };

        const { error } = await supabase.from('product_extra_groups').delete().eq('id', groupId);
        if (error) return { success: false, message: error.message };
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'delete',
                entityType: 'product_extra_group',
                entityId: groupId,
                entityLabel: existing.title,
                reason,
                before: sanitizeForAudit(existing),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Extra group deleted' };
    }

    async addExtraOption(
        groupId: string,
        optionData: { name: string; price?: number },
        audit?: { actor: AuditActor; reason: string },
    ) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Extra option added via admin';
        if (audit && !reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: group } = await supabase
            .from('product_extra_groups')
            .select('id, title')
            .eq('id', groupId)
            .maybeSingle();
        if (!group) return { success: false, message: 'Extra group not found' };

        const { data, error } = await supabase
            .from('product_extra_options')
            .insert([{
                extra_group_id: groupId,
                name: String(optionData.name || '').trim(),
                price: Number(optionData.price) || 0,
            }])
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'create',
                entityType: 'product_extra_option',
                entityId: data.id,
                entityLabel: data.name,
                reason,
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Extra option added', data };
    }

    async deleteExtraOption(optionId: string, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Extra option deleted via admin';
        if (audit && !reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase
            .from('product_extra_options')
            .select('*')
            .eq('id', optionId)
            .maybeSingle();
        if (!existing) return { success: false, message: 'Extra option not found' };

        const { error } = await supabase.from('product_extra_options').delete().eq('id', optionId);
        if (error) return { success: false, message: error.message };
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'delete',
                entityType: 'product_extra_option',
                entityId: optionId,
                entityLabel: existing.name,
                reason,
                before: sanitizeForAudit(existing),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Extra option deleted' };
    }

    private async assertCategoryBelongsToMerchant(categoryId: string, merchantId: string) {
        const { data, error } = await supabase
            .from('categories')
            .select('id, merchant_id, name')
            .eq('id', categoryId)
            .maybeSingle();
        if (error) return { ok: false as const, message: error.message };
        if (!data) return { ok: false as const, message: 'Category not found' };
        if (String(data.merchant_id) !== String(merchantId)) {
            return {
                ok: false as const,
                message: 'Category must belong to the selected store — merchant apps only show products under that store\'s categories',
            };
        }
        return { ok: true as const, category: data };
    }

    async createItem(itemData: Record<string, any>, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Product created via admin';
        if (audit && !requireAuditReason(audit.reason)) {
            return { success: false, message: 'A note is required (min 3 characters)' };
        }
        const name = String(itemData?.name || '').trim();
        if (!name) return { success: false, message: 'Name is required' };

        const merchantId = itemData.merchant_id || itemData.store_id;
        if (!merchantId) return { success: false, message: 'Store is required' };

        const categoryId = itemData.category_id ? String(itemData.category_id).trim() : '';
        if (!categoryId) {
            return {
                success: false,
                message: 'Category is required — without it the product will not appear in the merchant app catalog',
            };
        }
        const catCheck = await this.assertCategoryBelongsToMerchant(categoryId, merchantId);
        if (!catCheck.ok) return { success: false, message: catCheck.message };

        const images = normalizeImageList(itemData.images);
        const imageUrl =
            itemData.image_url || (images.length > 0 ? images[0] : null);

        const basePrice = Number(itemData.price) || 0;

        const payload: Record<string, unknown> = {
            name,
            merchant_id: merchantId,
            category_id: categoryId,
            price: basePrice,
            description: itemData.description ? String(itemData.description).trim() : null,
            is_available: itemData.is_available !== false,
            stock_quantity: Number(itemData.stock_quantity ?? 0) || 0,
            track_stock: itemData.track_stock !== false,
            images,
            image_url: imageUrl,
            sizes: normalizeStringList(itemData.sizes),
            colors: normalizeStringList(itemData.colors),
        };

        const { data, error } = await supabase
            .from('products')
            .insert([payload])
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        if (audit?.actor) {
            await writeAuditLog({
                action: 'create',
                entityType: 'product',
                entityId: data.id,
                entityLabel: data.name,
                reason: reason!,
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Item created', data };
    }

    async updateItem(id: string, updates: Record<string, any>, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Product updated via admin';
        if (audit && !requireAuditReason(audit.reason)) {
            return { success: false, message: 'A note is required (min 3 characters)' };
        }

        const { data: existing } = await supabase.from('products').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Item not found' };

        const patch: Record<string, unknown> = {};
        if (updates.name !== undefined) {
            const name = String(updates.name || '').trim();
            if (!name) return { success: false, message: 'Name is required' };
            patch.name = name;
        }
        if (updates.merchant_id !== undefined || updates.store_id !== undefined) {
            patch.merchant_id = updates.merchant_id || updates.store_id;
        }
        if (updates.category_id !== undefined) {
            const categoryId = updates.category_id ? String(updates.category_id).trim() : '';
            if (!categoryId) {
                return {
                    success: false,
                    message: 'Category is required — without it the product will not appear in the merchant app catalog',
                };
            }
            patch.category_id = categoryId;
        }
        if (updates.price !== undefined) {
            patch.price = Number(updates.price) || 0;
        }
        if (updates.description !== undefined) {
            patch.description = updates.description ? String(updates.description).trim() : null;
        }
        if (updates.is_available !== undefined) patch.is_available = Boolean(updates.is_available);
        if (updates.stock_quantity !== undefined) {
            patch.stock_quantity = Number(updates.stock_quantity) || 0;
        }
        if (updates.track_stock !== undefined) patch.track_stock = Boolean(updates.track_stock);
        if (updates.images !== undefined) {
            const images = normalizeImageList(updates.images);
            patch.images = images;
            if (updates.image_url === undefined) {
                patch.image_url = images[0] || null;
            }
        }
        if (updates.image_url !== undefined) patch.image_url = updates.image_url || null;
        if (updates.sizes !== undefined) patch.sizes = normalizeStringList(updates.sizes);
        if (updates.colors !== undefined) patch.colors = normalizeStringList(updates.colors);

        if (Object.keys(patch).length === 0) {
            return { success: false, message: 'No fields to update' };
        }

        const nextMerchantId = String(patch.merchant_id || existing.merchant_id);
        const nextCategoryId = String(
            patch.category_id !== undefined ? patch.category_id : existing.category_id || '',
        );
        if (!nextCategoryId) {
            return {
                success: false,
                message: 'Category is required — assign a category owned by this store before saving',
            };
        }
        const catCheck = await this.assertCategoryBelongsToMerchant(nextCategoryId, nextMerchantId);
        if (!catCheck.ok) return { success: false, message: catCheck.message };

        const { data, error } = await supabase
            .from('products')
            .update(patch)
            .eq('id', id)
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        if (audit?.actor) {
            await writeAuditLog({
                action: 'update',
                entityType: 'product',
                entityId: id,
                entityLabel: data.name,
                reason: reason!,
                before: sanitizeForAudit(existing),
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Item updated', data };
    }

    async deleteItem(id: string, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : null;
        if (audit && !reason) {
            return { success: false, message: 'A note is required (min 3 characters)' };
        }

        const { data: existing } = await supabase.from('products').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Item not found' };

        const { error } = await supabase
            .from('products')
            .delete()
            .eq('id', id);

        if (error) return { success: false, message: error.message };
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'delete',
                entityType: 'product',
                entityId: id,
                entityLabel: existing.name,
                reason,
                before: sanitizeForAudit(existing),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Item deleted' };
    }

    async bulkCreateItems(rows: Record<string, unknown>[], audit?: { actor: AuditActor; reason: string }) {
        if (!Array.isArray(rows) || rows.length === 0) {
            return { success: false, message: 'rows array is required', data: null };
        }
        if (rows.length > MAX_BULK_IMPORT_ROWS) {
            return {
                success: false,
                message: `Import at most ${MAX_BULK_IMPORT_ROWS} items at a time (this file has ${rows.length})`,
                data: null,
            };
        }
        const reason = audit ? requireAuditReason(audit.reason) : null;
        if (audit && !reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }
        const errors: Array<{ row: number; message: string }> = [];
        const createdIds: string[] = [];
        let succeeded = 0;
        for (let i = 0; i < rows.length; i++) {
            const result = await this.createItem(rows[i]);
            if (result.success) {
                succeeded += 1;
                if (result.data?.id) createdIds.push(String(result.data.id));
            } else errors.push({ row: i + 1, message: result.message || 'Failed to create item' });
        }
        if (audit?.actor && reason) {
            await writeAuditLog({
                action: 'create',
                entityType: 'product_import',
                entityId: `import-${Date.now()}`,
                entityLabel: `Bulk import: ${succeeded} of ${rows.length} items`,
                reason,
                after: { total: rows.length, succeeded, failed: rows.length - succeeded, product_ids: createdIds },
                actor: audit.actor,
            });
        }
        return {
            success: true,
            message: `Imported ${succeeded} of ${rows.length} items`,
            data: { total: rows.length, succeeded, failed: rows.length - succeeded, errors },
        };
    }
}
