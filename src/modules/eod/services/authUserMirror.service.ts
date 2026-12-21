/**
 * Admin sessions use public.users ids. Some EOD tables (notably eod_report_edit_events)
 * historically FKed to auth.users. Ensure those ids exist in auth.users before audit inserts,
 * so MD edits never fail with a misleading "no admin account" foreign-key error.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let adminClient: SupabaseClient | null = null;

function getAdminClient(): SupabaseClient | null {
  if (adminClient) return adminClient;
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !key) return null;
  adminClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return adminClient;
}

function mirrorEmail(userId: string, preferredEmail: string | null | undefined): string {
  const email = (preferredEmail || '').trim().toLowerCase();
  if (email && email.includes('@')) return email;
  return `eod-mirror-${userId.replace(/-/g, '').slice(0, 16)}@sendo.invalid`;
}

/** Creates an auth.users row with the given id when missing. Safe to call repeatedly. */
export async function ensureAuthUserId(userId: string): Promise<void> {
  const admin = getAdminClient();
  if (!admin) {
    console.warn('[eod] SUPABASE_SECRET_KEY missing; cannot mirror auth.users for', userId);
    return;
  }

  const existing = await admin.auth.admin.getUserById(userId);
  if (existing.data?.user) return;

  const { data: profile } = await admin
    .from('users')
    .select('email, first_name, last_name')
    .eq('id', userId)
    .maybeSingle();

  let email = mirrorEmail(userId, profile?.email);
  const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const clash = (listed.data?.users || []).find(
    (u) => (u.email || '').toLowerCase() === email.toLowerCase() && u.id !== userId,
  );
  if (clash) {
    email = `eod-mirror-${userId.replace(/-/g, '').slice(0, 16)}@sendo.invalid`;
  }

  const display =
    `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || email;
  const { error } = await admin.auth.admin.createUser({
    id: userId,
    email,
    email_confirm: true,
    user_metadata: { display_name: display, mirrored_from: 'public.users' },
    app_metadata: { eod_fk_mirror: true },
  });
  if (error && !/already|exists/i.test(error.message)) {
    console.error('[eod] auth mirror failed', { userId, message: error.message });
  }
}

/** Ensure every id that will appear on an edit-audit row exists in auth.users. */
export async function ensureAuthUsersForEditAudit(userIds: string[]): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean))];
  await Promise.all(unique.map((id) => ensureAuthUserId(id)));
}
