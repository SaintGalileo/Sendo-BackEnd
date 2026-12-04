import { randomUUID } from 'crypto';
import { supabase } from '../../config/supabase';
import {
    DEFAULT_STATE_KEY,
    KYC_MAX_FILE_BYTES,
    KycDocumentKind,
    detectKycFileType,
    isKycDocumentKind,
    normalizeState,
    pickOfficer,
    validateInspection,
} from '../../common/utils/kyc';
import { AuditActor, requireAuditReason, writeAuditLog } from './admin.audit';

const BUCKET = 'kyc-documents';
const SIGNED_URL_SECONDS = 60 * 60;

type Result<T = unknown> = { success: boolean; message?: string; data?: T | null; statusCode?: number };

const fullName = (u?: { first_name?: string | null; last_name?: string | null; email?: string | null } | null) =>
    `${u?.first_name || ''} ${u?.last_name || ''}`.trim() || u?.email || null;

type StoredDocument = {
    id: string;
    path: string;
    name: string;
    kind: KycDocumentKind;
    mime: string;
    size: number;
    uploaded_by: string;
    uploaded_at: string;
};

export class KycService {
    private async isSuperAdmin(userId: string): Promise<boolean> {
        const { data } = await supabase.from('users').select('is_super_admin').eq('id', userId).maybeSingle();
        return Boolean(data?.is_super_admin);
    }

    /** The assigned officer, or a super admin, may record evidence for a case. */
    private async canWorkCase(verification: { assigned_officer_id?: string | null }, actorId: string): Promise<boolean> {
        if (!verification.assigned_officer_id || verification.assigned_officer_id === actorId) return true;
        return this.isSuperAdmin(actorId);
    }

    private async latestVerification(merchantId: string) {
        const { data } = await supabase
            .from('merchant_verifications')
            .select('*')
            .eq('merchant_id', merchantId)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        return data as Record<string, any> | null;
    }

    private async userNames(ids: string[]): Promise<Map<string, string>> {
        const unique = [...new Set(ids.filter(Boolean))];
        if (!unique.length) return new Map();
        const { data } = await supabase.from('users').select('id, first_name, last_name, email').in('id', unique);
        return new Map((data || []).map((u: any) => [u.id, fullName(u) || 'Unknown']));
    }

    // ── Routing ────────────────────────────────────────────────────────────────────────────────────

    async listOfficerCandidates(): Promise<Result> {
        const { data, error } = await supabase
            .from('users')
            .select('id, first_name, last_name, email, admin_role, is_super_admin')
            .or('admin_role.eq.verification_officer,is_super_admin.eq.true');
        if (error) return { success: false, message: error.message, data: null };
        return {
            success: true,
            data: (data || []).map((u: any) => ({
                id: u.id,
                name: fullName(u),
                email: u.email,
                role: u.is_super_admin ? 'Super Admin' : 'Verification Officer',
            })),
        };
    }

    async listRegionOfficers(): Promise<Result> {
        const { data, error } = await supabase.from('kyc_region_officers').select('state, officer_user_id').order('state');
        if (error) return { success: false, message: error.message, data: null };
        const names = await this.userNames((data || []).map((r: any) => r.officer_user_id));
        const byState = new Map<string, { state: string; officers: { id: string; name: string }[] }>();
        for (const r of (data || []) as any[]) {
            const key = normalizeState(r.state) || r.state;
            const entry = byState.get(key) || { state: r.state, officers: [] as { id: string; name: string }[] };
            entry.officers.push({ id: r.officer_user_id, name: names.get(r.officer_user_id) || 'Unknown' });
            byState.set(key, entry);
        }
        return { success: true, data: [...byState.values()] };
    }

    /** Replace the officers covering one state. An empty list clears the state. */
    async setRegionOfficers(state: string, officerIds: string[], audit: { actor: AuditActor; reason: string }): Promise<Result> {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', statusCode: 400 };
        const cleanState = state.trim() === DEFAULT_STATE_KEY ? DEFAULT_STATE_KEY : state.trim().replace(/\s+state$/i, '').replace(/[%_]/g, '');
        if (!cleanState) return { success: false, message: 'State is required', statusCode: 400 };

        const ids = [...new Set(officerIds.map(String).filter(Boolean))];
        if (ids.length) {
            const { data: found } = await supabase.from('users').select('id').in('id', ids).or('admin_role.eq.verification_officer,is_super_admin.eq.true');
            if ((found || []).length !== ids.length) {
                return { success: false, message: 'Every officer must be a verification officer or super admin', statusCode: 400 };
            }
        }

        const { data: before } = await supabase.from('kyc_region_officers').select('officer_user_id, state');
        const beforeIds = (before || []).filter((r: any) => normalizeState(r.state) === normalizeState(cleanState) || r.state === cleanState).map((r: any) => r.officer_user_id);

        const { error: delErr } = await supabase.from('kyc_region_officers').delete().ilike('state', cleanState);
        if (delErr) return { success: false, message: delErr.message, statusCode: 500 };
        if (ids.length) {
            const { error } = await supabase
                .from('kyc_region_officers')
                .insert(ids.map((id) => ({ state: cleanState, officer_user_id: id, created_by: audit.actor.id })));
            if (error) return { success: false, message: error.message, statusCode: 500 };
        }

        await writeAuditLog({
            action: 'update',
            entityType: 'kyc_region_officers',
            entityId: cleanState,
            entityLabel: `KYC officers for ${cleanState === DEFAULT_STATE_KEY ? 'all other states' : cleanState}`,
            reason,
            before: { officers: beforeIds },
            after: { officers: ids },
            actor: audit.actor,
        }).catch(() => undefined);
        return { success: true, message: 'Region officers updated' };
    }

    private async openCaseCounts(): Promise<Record<string, number>> {
        const { data } = await supabase
            .from('merchant_verifications')
            .select('assigned_officer_id')
            .eq('status', 'pending')
            .not('assigned_officer_id', 'is', null);
        const counts: Record<string, number> = {};
        for (const r of (data || []) as any[]) counts[r.assigned_officer_id] = (counts[r.assigned_officer_id] || 0) + 1;
        return counts;
    }

    /** Pick an officer for the merchant's state. Returns the officer id, or null when nobody covers it. */
    private async chooseOfficer(merchantState: string | null): Promise<string | null> {
        const { data: mapping } = await supabase.from('kyc_region_officers').select('state, officer_user_id');
        return pickOfficer(merchantState, (mapping || []) as any[], await this.openCaseCounts());
    }

    /** Route a fresh submission to a regional officer. Best effort: never blocks the merchant's submission. */
    async autoAssign(merchantId: string): Promise<string | null> {
        try {
            const verification = await this.latestVerification(merchantId);
            if (!verification || verification.assigned_officer_id) return verification?.assigned_officer_id ?? null;
            const { data: merchant } = await supabase.from('merchants').select('state').eq('id', merchantId).maybeSingle();
            const officer = await this.chooseOfficer(verification.store_state || merchant?.state || null);
            if (!officer) return null;
            await supabase
                .from('merchant_verifications')
                .update({ assigned_officer_id: officer, assigned_at: new Date().toISOString() })
                .eq('id', verification.id)
                .is('assigned_officer_id', null);
            return officer;
        } catch (e) {
            console.warn('[kyc] auto-assign failed:', (e as Error).message);
            return null;
        }
    }

    async assign(
        merchantId: string,
        input: { officerId?: string | null; auto?: boolean },
        audit: { actor: AuditActor; reason: string },
    ): Promise<Result> {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', statusCode: 400 };
        const verification = await this.latestVerification(merchantId);
        if (!verification) return { success: false, message: 'This merchant has no KYC submission', statusCode: 404 };

        let officerId = input.officerId || null;
        if (input.auto) {
            const { data: merchant } = await supabase.from('merchants').select('state').eq('id', merchantId).maybeSingle();
            officerId = await this.chooseOfficer(verification.store_state || merchant?.state || null);
            if (!officerId) return { success: false, message: 'No officer covers this state. Set one under Region officers.', statusCode: 400 };
        }
        if (!officerId) return { success: false, message: 'Choose an officer', statusCode: 400 };

        const { data: officer } = await supabase
            .from('users')
            .select('id, first_name, last_name, email')
            .eq('id', officerId)
            .or('admin_role.eq.verification_officer,is_super_admin.eq.true')
            .maybeSingle();
        if (!officer) return { success: false, message: 'That user cannot be assigned KYC cases', statusCode: 400 };

        const { error } = await supabase
            .from('merchant_verifications')
            .update({ assigned_officer_id: officerId, assigned_at: new Date().toISOString() })
            .eq('id', verification.id);
        if (error) return { success: false, message: error.message, statusCode: 500 };

        await writeAuditLog({
            action: 'update',
            entityType: 'merchant_verification',
            entityId: merchantId,
            entityLabel: `KYC case assigned to ${fullName(officer)}`,
            reason,
            before: { assigned_officer_id: verification.assigned_officer_id ?? null },
            after: { assigned_officer_id: officerId },
            actor: audit.actor,
        }).catch(() => undefined);
        return { success: true, message: `Assigned to ${fullName(officer)}` };
    }

    // ── Case view ──────────────────────────────────────────────────────────────────────────────────

    async getCase(merchantId: string): Promise<Result> {
        const { data: merchant, error } = await supabase
            .from('merchants')
            .select('id, name, state, city, address, verification_status, verification_rejection_reason, verification_requested_at')
            .eq('id', merchantId)
            .maybeSingle();
        if (error || !merchant) return { success: false, message: error?.message || 'Merchant not found', data: null, statusCode: 404 };

        const v = await this.latestVerification(merchantId);
        if (!v) return { success: true, data: { merchant, verification: null } };

        const docs: StoredDocument[] = Array.isArray(v.kyc_documents) ? v.kyc_documents : [];
        const documents = await Promise.all(
            docs.map(async (d) => {
                const { data } = await supabase.storage.from(BUCKET).createSignedUrl(d.path, SIGNED_URL_SECONDS);
                return { id: d.id, name: d.name, kind: d.kind, mime: d.mime, size: d.size, uploaded_at: d.uploaded_at, url: data?.signedUrl || null };
            }),
        );
        const names = await this.userNames([v.assigned_officer_id, v.inspected_by].filter(Boolean));

        return {
            success: true,
            data: {
                merchant,
                verification: {
                    id: v.id,
                    status: v.status,
                    rejection_reason: v.rejection_reason,
                    submitted_at: v.created_at,
                    id_type: v.id_type,
                    id_number: v.id_number,
                    is_cac_registered: v.is_cac_registered,
                    cac_rc_number: v.cac_rc_number,
                    business_legal_name: v.business_legal_name,
                    has_physical_store: v.has_physical_store,
                    store_address: v.store_address,
                    store_city: v.store_city,
                    store_state: v.store_state,
                    landmark: v.landmark,
                    applicant_photos: Array.isArray(v.storefront_photos) && v.storefront_photos.length ? v.storefront_photos : v.storefront_photo_url ? [v.storefront_photo_url] : [],
                    utility_bill_url: v.utility_bill_url,
                    assigned_officer_id: v.assigned_officer_id,
                    assigned_officer_name: v.assigned_officer_id ? names.get(v.assigned_officer_id) || null : null,
                    assigned_at: v.assigned_at,
                    documents,
                    inspection: {
                        status: v.inspection_status,
                        date: v.inspection_date,
                        address_confirmed: v.inspection_address_confirmed,
                        storefront_matches: v.inspection_storefront_matches,
                        latitude: v.inspection_latitude,
                        longitude: v.inspection_longitude,
                        notes: v.inspection_notes,
                        inspected_by: v.inspected_by ? names.get(v.inspected_by) || null : null,
                        completed_at: v.inspection_completed_at,
                    },
                },
            },
        };
    }

    async queue(opts: { status?: string; officerId?: string; unassigned?: boolean; page?: number; limit?: number }): Promise<Result & { pagination?: unknown }> {
        const page = Math.max(opts.page || 1, 1);
        const limit = Math.min(Math.max(opts.limit || 20, 1), 100);
        let query = supabase
            .from('merchant_verifications')
            .select('id, merchant_id, status, created_at, store_state, assigned_officer_id, inspection_status, has_physical_store, merchants(name, state)', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range((page - 1) * limit, page * limit - 1);
        if (opts.status && opts.status !== 'all') query = query.eq('status', opts.status);
        if (opts.officerId) query = query.eq('assigned_officer_id', opts.officerId);
        if (opts.unassigned) query = query.is('assigned_officer_id', null);
        const { data, count, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const names = await this.userNames((data || []).map((r: any) => r.assigned_officer_id));
        return {
            success: true,
            data: (data || []).map((r: any) => ({
                id: r.id,
                merchant_id: r.merchant_id,
                merchant_name: r.merchants?.name ?? null,
                state: r.store_state || r.merchants?.state || null,
                status: r.status,
                submitted_at: r.created_at,
                assigned_officer_id: r.assigned_officer_id,
                assigned_officer_name: r.assigned_officer_id ? names.get(r.assigned_officer_id) || null : null,
                inspection_status: r.inspection_status,
                has_physical_store: r.has_physical_store,
            })),
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    // ── Evidence ───────────────────────────────────────────────────────────────────────────────────

    async addDocument(
        merchantId: string,
        input: { dataUrl: string; kind: string; name?: string },
        audit: { actor: AuditActor; reason: string },
    ): Promise<Result> {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', statusCode: 400 };
        if (!isKycDocumentKind(input.kind)) return { success: false, message: 'Unknown document type', statusCode: 400 };

        const match = /^data:([^;]+);base64,(.+)$/s.exec(input.dataUrl || '');
        if (!match) return { success: false, message: 'Provide the file as a base64 data URL', statusCode: 400 };
        const buffer = Buffer.from(match[2], 'base64');
        if (buffer.length === 0 || buffer.length > KYC_MAX_FILE_BYTES) {
            return { success: false, message: 'File must be between 1 byte and 8 MB', statusCode: 400 };
        }
        const type = detectKycFileType(buffer);
        if (!type) return { success: false, message: 'Only PDF, JPEG, PNG or WebP files are accepted', statusCode: 400 };

        const verification = await this.latestVerification(merchantId);
        if (!verification) return { success: false, message: 'This merchant has no KYC submission', statusCode: 404 };
        if (!(await this.canWorkCase(verification, audit.actor.id))) {
            return { success: false, message: 'This case is assigned to another officer', statusCode: 403 };
        }

        const path = `${merchantId}/${randomUUID()}.${type.ext}`;
        const { error: upErr } = await supabase.storage.from(BUCKET).upload(path, buffer, { contentType: type.mime, upsert: false });
        if (upErr) return { success: false, message: upErr.message, statusCode: 400 };

        const cleanName = String(input.name || `${input.kind}.${type.ext}`).replace(/[^\w.\- ]+/g, '').slice(0, 120) || `document.${type.ext}`;
        const doc: StoredDocument = {
            id: randomUUID(),
            path,
            name: cleanName,
            kind: input.kind,
            mime: type.mime,
            size: buffer.length,
            uploaded_by: audit.actor.id,
            uploaded_at: new Date().toISOString(),
        };
        const existing: StoredDocument[] = Array.isArray(verification.kyc_documents) ? verification.kyc_documents : [];
        const { error } = await supabase
            .from('merchant_verifications')
            .update({ kyc_documents: [...existing, doc] })
            .eq('id', verification.id);
        if (error) {
            await supabase.storage.from(BUCKET).remove([path]);
            return { success: false, message: error.message, statusCode: 500 };
        }

        await writeAuditLog({
            action: 'create',
            entityType: 'kyc_document',
            entityId: merchantId,
            entityLabel: `KYC document added (${input.kind}): ${cleanName}`,
            reason,
            after: { id: doc.id, kind: doc.kind, name: doc.name, mime: doc.mime, size: doc.size },
            actor: audit.actor,
        }).catch(() => undefined);
        return { success: true, message: 'Document added', data: { id: doc.id } };
    }

    async saveInspection(merchantId: string, raw: Record<string, unknown>, audit: { actor: AuditActor; reason: string }): Promise<Result> {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', statusCode: 400 };
        const parsed = validateInspection(raw);
        if (!parsed.ok) return { success: false, message: parsed.message, statusCode: 400 };
        const v = parsed.value;

        const verification = await this.latestVerification(merchantId);
        if (!verification) return { success: false, message: 'This merchant has no KYC submission', statusCode: 404 };
        if (!(await this.canWorkCase(verification, audit.actor.id))) {
            return { success: false, message: 'This case is assigned to another officer', statusCode: 403 };
        }
        if (verification.inspection_status === 'completed' && !(await this.isSuperAdmin(audit.actor.id))) {
            return { success: false, message: 'A completed inspection can only be changed by a super admin', statusCode: 403 };
        }

        const finished = v.status !== 'scheduled';
        const patch = {
            inspection_status: v.status,
            inspection_date: v.date,
            inspection_address_confirmed: v.address_confirmed,
            inspection_storefront_matches: v.storefront_matches,
            inspection_latitude: v.latitude,
            inspection_longitude: v.longitude,
            inspection_notes: v.notes,
            inspected_by: finished ? audit.actor.id : verification.inspected_by ?? null,
            inspection_completed_at: finished ? new Date().toISOString() : null,
        };
        const { error } = await supabase.from('merchant_verifications').update(patch).eq('id', verification.id);
        if (error) return { success: false, message: error.message, statusCode: 500 };

        await writeAuditLog({
            action: 'update',
            entityType: 'merchant_verification',
            entityId: merchantId,
            entityLabel: `KYC inspection ${v.status}`,
            reason,
            before: {
                inspection_status: verification.inspection_status,
                inspection_date: verification.inspection_date,
                inspection_address_confirmed: verification.inspection_address_confirmed,
                inspection_storefront_matches: verification.inspection_storefront_matches,
            },
            after: {
                inspection_status: patch.inspection_status,
                inspection_date: patch.inspection_date,
                inspection_address_confirmed: patch.inspection_address_confirmed,
                inspection_storefront_matches: patch.inspection_storefront_matches,
            },
            actor: audit.actor,
        }).catch(() => undefined);
        return { success: true, message: 'Inspection saved' };
    }
}

export const kycService = new KycService();
