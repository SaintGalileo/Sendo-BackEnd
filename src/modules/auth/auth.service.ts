import { createHash, createPublicKey, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { supabase } from '../../config/supabase';
import { normalizePreparationTime } from '../../common/utils/prepTime.util';
import { EmailService } from '../notifications/email.service';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import dotenv from 'dotenv';
import { COMMERCIAL_MERCHANT_TYPES, type MerchantType } from '../admin/moduleMerchantTypes';
import { writeAuditLog } from '../admin/admin.audit';
import type { ClientRequestMeta } from '../../common/utils/requestMeta';
import {
    createAdminSession,
    getAdminAccess,
    revokeAdminSession,
    revokeAdminSessions,
} from '../../common/security/adminAccess';

dotenv.config();

const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // matches the token's 7 day expiry

const TERMII_API_KEY = process.env.TERMII_API_KEY || '';
const TERMII_URL = 'https://api.ng.termii.com/api/sms/send';
const TERMII_SENDER_ID = process.env.TERMII_SENDER_ID || 'Sendo';
import { JWT_SECRET } from '../../config/jwt';

const emailService = new EmailService();

// Admin new-device verification. Codes and trusted-device tokens are stored hashed only.
const ADMIN_CODE_TTL_MS = 10 * 60 * 1000;
const ADMIN_CODE_MAX_ATTEMPTS = 5;
const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const hashSecret = (value: string): string => createHash('sha256').update(value).digest('hex');
// Salted with the challenge id so a leaked table doesn't reveal a usable 6-digit code.
const hashAdminCode = (challengeId: string, code: string): string => hashSecret(`${challengeId}:${code}`);
const safeHexEqual = (a: string, b: string): boolean =>
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function getPhoneVariants(rawPhone: string): string[] {
    const raw = String(rawPhone || '').trim();
    const digits = raw.replace(/\D/g, '');
    const variants = new Set<string>();
    if (raw) variants.add(raw);
    if (digits) variants.add(digits);

    let core = digits;
    if (core.startsWith('234')) {
        core = core.slice(3);
    }
    core = core.replace(/^0+/, '');

    if (core.length >= 7) {
        variants.add(core);
        variants.add(`0${core}`);
        variants.add(`234${core}`);
        variants.add(`+234${core}`);
        variants.add(`+2340${core}`);
    }
    return Array.from(variants);
}

/**
 * Normalize any user-entered phone number into:
 * - termii: digits-only international format required by Termii (e.g. "2348101234567")
 * - e164: canonical E.164 format for storage/matching (e.g. "+2348101234567")
 */
function normalizePhoneForTermii(rawPhone: string): { e164: string; termii: string } {
    let digits = String(rawPhone || '').replace(/\D/g, '');

    // Handle accidental double country code e.g. +234234810...
    while (digits.startsWith('234234') && digits.length > 13) {
        digits = digits.slice(3);
    }

    // Handle +2340810... -> 234810...
    if (digits.startsWith('2340') && digits.length >= 14) {
        digits = `234${digits.slice(4)}`;
    } else if (digits.startsWith('0') && digits.length >= 10) {
        // Local Nigerian format: 08101234567 -> 2348101234567
        digits = `234${digits.replace(/^0+/, '')}`;
    } else if (digits.length === 10 && /^[789]/.test(digits)) {
        // 10-digit Nigerian number without leading 0: 8101234567 -> 2348101234567
        digits = `234${digits}`;
    }

    return {
        termii: digits,
        e164: digits ? `+${digits}` : String(rawPhone || '').trim(),
    };
}

const OTP_RATE_LIMIT_MAX = 5;
const OTP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const otpRequestLog = new Map<string, number[]>();

function getCanonicalPhoneKey(phone: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
}

export class AuthService {
    private readonly allowedMerchantTypes = COMMERCIAL_MERCHANT_TYPES;

    private async checkAndRecordOtpRateLimit(phone: string): Promise<{ allowed: boolean; message?: string }> {
        const now = Date.now();
        const windowStart = now - OTP_RATE_LIMIT_WINDOW_MS;
        const windowStartIso = new Date(windowStart).toISOString();
        const canonicalKey = getCanonicalPhoneKey(phone);
        const variants = getPhoneVariants(phone);

        // 1. In-memory sliding window check
        const recentLocal = (otpRequestLog.get(canonicalKey) || []).filter((ts) => ts >= windowStart);
        otpRequestLog.set(canonicalKey, recentLocal);

        // 2. Persistent DB check across restarts / all apps
        let dbCount = 0;
        try {
            const { count, error } = await supabase
                .from('otps')
                .select('id', { count: 'exact', head: true })
                .in('phone', variants.length > 0 ? variants : [phone])
                .gte('created_at', windowStartIso);
            if (!error && typeof count === 'number') {
                dbCount = count;
            }
        } catch {
            // Fall back to in-memory count if created_at column is unavailable
        }

        const effectiveCount = Math.max(dbCount, recentLocal.length);
        if (effectiveCount >= OTP_RATE_LIMIT_MAX) {
            return {
                allowed: false,
                message: 'Too many OTP requests for this number. You can request up to 5 codes per hour. Please try again later.',
            };
        }

        recentLocal.push(now);
        otpRequestLog.set(canonicalKey, recentLocal);
        return { allowed: true };
    }

    async sendOTP(phone: string): Promise<{ success: boolean; statusCode?: number; message: string }> {
        const { e164, termii } = normalizePhoneForTermii(phone);
        if (!termii || termii.length < 10) {
            return {
                success: false,
                statusCode: 400,
                message: 'Please enter a valid phone number.',
            };
        }

        const rateCheck = await this.checkAndRecordOtpRateLimit(e164);
        if (!rateCheck.allowed) {
            return {
                success: false,
                statusCode: 429,
                message: rateCheck.message || 'Too many OTP requests. Please try again later.',
            };
        }
        // Generate a 6-digit random OTP
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        const { error } = await supabase.from('otps').insert([
            {
                phone: e164,
                otp_code: otpCode,
                expires_at: expiresAt.toISOString(),
            },
        ]);

        if (error) {
            console.error('[AUTH] Error storing OTP:', error);
            return { success: false, message: 'We could not send a verification code right now. Please try again.' };
        }

        // Termii Integration
        try {
            if (TERMII_API_KEY) {
                const response = await axios.post(TERMII_URL, {
                    to: termii,
                    from: TERMII_SENDER_ID,
                    sms: `Your Sendo verification code is ${otpCode}. Valid for 10 minutes.`,
                    type: 'plain',
                    channel: 'dnd',
                    api_key: TERMII_API_KEY,
                });
                console.log(`[AUTH] OTP sent via Termii to ${termii}:`, response.data);
                return { success: true, message: 'OTP sent successfully via SMS' };
            } else {
                if (process.env.NODE_ENV === 'production') {
                    console.error('[AUTH] TERMII_API_KEY is missing in production. OTP was not sent.');
                    return { success: false, message: 'SMS provider is not configured' };
                }
                // Local development only: the code is written to the server log, never to the API response.
                console.warn('[AUTH] Missing TERMII_API_KEY (dev). OTP not sent.');
                console.log(`[AUTH] DEV OTP for ${e164}: ${otpCode}`);
                return { success: true, message: 'OTP generated (development mode, see server log)' };
            }
        } catch (err: any) {
            console.error('[AUTH] Termii API Error:', err.response?.data || err.message);
            return { success: false, message: 'We could not send the verification SMS right now. Please try again.' };
        }
    }

    async verifyOTP(phone: string, otpCode: string, role?: string, addStore?: boolean): Promise<{ success: boolean; message: string; data?: any; token?: string; isNewUser?: boolean; registrationToken?: string }> {
        const { e164 } = normalizePhoneForTermii(phone);
        const phoneVariants = getPhoneVariants(e164);

        // Only a real, unexpired OTP from the otps table is accepted.
        const { data: otpRow, error: otpError } = await supabase
            .from('otps')
            .select('*')
            .in('phone', phoneVariants.length > 0 ? phoneVariants : [e164])
            .eq('otp_code', otpCode)
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (otpError || !otpRow) {
            return { success: false, message: 'Invalid or expired OTP' };
        }
        const otpData: any = otpRow;

        // Check if user exists across phone format variants (+234..., 0..., 234..., +2340...)
        const { data: matchedUsers, error: userError } = await supabase
            .from('users')
            .select('*')
            .in('phone', phoneVariants);

        // Mark OTP as used so it cannot be replayed
        await supabase.from('otps').update({ is_verified: true }).eq('id', otpData.id);

        const registrationToken = jwt.sign(
            { phone, isRegistration: true },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        if (userError) {
            console.error('Error fetching user:', userError);
            return { success: false, message: 'Authentication error' };
        }

        const usersList = matchedUsers || [];
        const userIds = usersList.map((u: any) => u.id).filter(Boolean);

        // Fetch merchant sub-profiles by user_id AND by phone variants so existing stores
        // are always found even if phone formatting differed or user_id was linked to another row.
        const merchantMap = new Map<string, any>();
        if (userIds.length > 0) {
            const { data: byUser } = await supabase
                .from('merchants')
                .select('*')
                .in('user_id', userIds);
            for (const m of byUser || []) {
                if (m?.id) merchantMap.set(m.id, m);
            }
        }
        const { data: byPhone } = await supabase
            .from('merchants')
            .select('*')
            .in('phone', phoneVariants);
        for (const m of byPhone || []) {
            if (m?.id && !merchantMap.has(m.id)) {
                merchantMap.set(m.id, m);
            }
        }
        const merchants = Array.from(merchantMap.values());

        let userData: any = null;
        if (merchants.length > 0) {
            const linkedUserId = merchants[0].user_id;
            userData = usersList.find((u: any) => u.id === linkedUserId) || usersList[0] || null;
            if (!userData && linkedUserId) {
                const { data: linkedUser } = await supabase
                    .from('users')
                    .select('*')
                    .eq('id', linkedUserId)
                    .maybeSingle();
                userData = linkedUser || null;
            }
        } else {
            userData = usersList[0] || null;
        }

        if (!userData) {
            // User doesn't exist, requires registration
            return { success: true, message: 'OTP correct. New user registration required.', isNewUser: true, registrationToken };
        }

        const { data: courierData } = await supabase
            .from('couriers')
            .select('*')
            .eq('user_id', userData.id)
            .maybeSingle();

        // If a specific role is requested and the user doesn't have that profile yet,
        // treat them as a new user for that role so they can complete registration.
        // We also return the existing user data to allow the frontend to pre-fill the form.
        if ((role === 'courier' || role === 'rider') && !courierData) {
            return { 
                success: true, 
                message: 'OTP correct. Courier registration required.', 
                isNewUser: true, 
                registrationToken,
                data: userData 
            };
        }

        if (role === 'merchant' && (merchants.length === 0 || addStore)) {
            return { 
                success: true, 
                message: 'OTP correct. Merchant registration required.', 
                isNewUser: true, 
                registrationToken,
                data: userData
            };
        }

        if (userData.is_suspended) {
            return { success: false, message: 'This account has been suspended. Contact support for help.' };
        }

        // Calculate all active roles
        const roles = ['consumer']; 
        if (merchants.length > 0) roles.push('merchant');
        if (courierData) roles.push('courier');

        // Select primary role for legacy compatibility (prioritizing professional roles for app validation)
        let primaryRole = userData.role;
        if (roles.includes('courier')) primaryRole = 'courier';
        else if (roles.includes('merchant')) primaryRole = 'merchant';

        // Update user object with the calculated primary role and full roles array
        const userToReturn = {
            ...userData,
            role: primaryRole,
            roles: roles
        };

        // Generate JWT Token with all roles
        const token = jwt.sign(
            {
                id: userData.id,
                phone: userData.phone,
                role: primaryRole,
                roles: roles
            },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        return {
            success: true,
            message: 'Authentication successful',
            data: {
                ...userToReturn, // Flat structure for apps like Driver App (VerifyOtpScreen line 87)
                user: userToReturn, // Wrapped structure for other apps
                merchants,
                // Legacy compatibility: still return the first merchant under `merchant`.
                merchant: merchants[0] || undefined,
                courier: courierData || undefined,
            },
            token,
            registrationToken,
            isNewUser: false
        };
    }

    // --- NEW REGISTRATION METHODS ---

    private verifyRegistrationToken(registrationToken: string): { phone?: string; email?: string; userId?: string } | null {
        try {
            // ignoreExpiration: registration tokens only prove phone/email/social ownership — no security
            // benefit to enforcing expiry, it just causes user-facing failures mid-form.
            const decoded = jwt.verify(registrationToken, JWT_SECRET, { ignoreExpiration: true }) as any;
            if (!decoded.isRegistration || (!decoded.phone && !decoded.email && !decoded.userId)) return null;
            return {
                ...(decoded.phone ? { phone: decoded.phone } : {}),
                ...(decoded.email ? { email: String(decoded.email).trim().toLowerCase() } : {}),
                ...(decoded.userId ? { userId: String(decoded.userId) } : {}),
            };
        } catch (error: any) {
            return null;
        }
    }

    private generateAuthToken(userData: any, merchants: any[] = [], isCourier = false) {
        const roles = ['consumer'];
        if (merchants.length > 0) roles.push('merchant');
        if (isCourier || userData?.role === 'courier') roles.push('courier');
        if (userData?.role && !roles.includes(userData.role)) roles.push(userData.role);
        const primaryRole =
            isCourier || userData?.role === 'courier'
                ? 'courier'
                : roles.includes('merchant')
                  ? 'merchant'
                  : userData.role || 'consumer';
        return jwt.sign(
            {
                id: userData.id,
                ...(userData.phone ? { phone: userData.phone } : {}),
                ...(userData.email ? { email: userData.email } : {}),
                role: primaryRole,
                roles: roles
            },
            JWT_SECRET,
            { expiresIn: '30d' }
        );
    }

    async refreshRegistrationToken(userId: string): Promise<{ success: boolean; message: string; registrationToken?: string }> {
        const { data: userData, error } = await supabase
            .from('users')
            .select('*')
            .eq('id', userId)
            .single();

        if (error || !userData) {
            return { success: false, message: 'User not found' };
        }

        const registrationToken = jwt.sign(
            {
                ...(userData.phone ? { phone: userData.phone } : {}),
                ...(userData.email ? { email: userData.email } : {}),
                isRegistration: true,
            },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        return {
            success: true,
            message: 'Registration token refreshed',
            registrationToken
        };
    }

    async registerConsumer(registrationToken: string, firstName: string, lastName: string, email?: string, dateOfBirth?: string): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const decoded = this.verifyRegistrationToken(registrationToken);
        if (!decoded || (!decoded.phone && !decoded.email && !decoded.userId)) {
            return { success: false, message: 'Invalid registration token. Please verify your phone number or email again.' };
        }

        const normalizedDecodedEmail = decoded.email ? decoded.email.trim().toLowerCase() : undefined;
        const resolvedEmail = (email && email.trim().toLowerCase()) || normalizedDecodedEmail || undefined;
        const phoneVariants = decoded.phone ? getPhoneVariants(decoded.phone) : [];

        let existingUser: any = null;
        if (decoded.userId) {
            const { data } = await supabase
                .from('users')
                .select('*')
                .eq('id', decoded.userId)
                .maybeSingle();
            existingUser = data || null;
        }
        if (!existingUser && phoneVariants.length > 0) {
            const { data } = await supabase
                .from('users')
                .select('*')
                .in('phone', phoneVariants)
                .limit(1)
                .maybeSingle();
            existingUser = data || null;
        }
        if (!existingUser && normalizedDecodedEmail) {
            const { data } = await supabase
                .from('users')
                .select('*')
                .ilike('email', normalizedDecodedEmail)
                .limit(1)
                .maybeSingle();
            existingUser = data || null;
        }

        let userData;
        if (existingUser) {
            const updates: Record<string, any> = {
                first_name: firstName,
                last_name: lastName,
            };
            if (resolvedEmail) updates.email = resolvedEmail;
            if (normalizedDecodedEmail) updates.email_verified = true;
            if (dateOfBirth) updates.date_of_birth = dateOfBirth;

            const { data, error } = await supabase
                .from('users')
                .update(updates)
                .eq('id', existingUser.id)
                .select()
                .single();
            
            if (error) {
                console.error('Error updating consumer profile:', error);
                return { success: false, message: 'We could not update your account details. Please try again.' };
            }
            userData = data;
        } else {
            const insertPayload: Record<string, any> = {
                first_name: firstName,
                last_name: lastName,
                role: 'consumer',
                ...(decoded.phone ? { phone: decoded.phone } : {}),
                ...(resolvedEmail ? { email: resolvedEmail } : {}),
                ...(normalizedDecodedEmail ? { email_verified: true } : {}),
                ...(dateOfBirth ? { date_of_birth: dateOfBirth } : {}),
            };
            const { data, error } = await supabase
                .from('users')
                .insert([insertPayload])
                .select()
                .single();
            
            if (error) {
                console.error('Error creating consumer profile:', error);
                return { success: false, message: 'We could not create your account right now. Please try again.' };
            }
            userData = data;
        }

        return { success: true, message: 'Registration successful', data: userData, token: this.generateAuthToken(userData) };
    }

    async registerCourier(
        registrationToken: string, 
        firstName: string, 
        lastName: string, 
        vehicleType: string, 
        plateNumber: string,
        dob: string,
        courierName?: string,
        email?: string
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const decoded = this.verifyRegistrationToken(registrationToken);
        if (!decoded || (!decoded.phone && !decoded.email && !decoded.userId)) {
            return { success: false, message: 'Invalid registration token. Please verify your phone number or email again.' };
        }

        const normalizedDecodedEmail = decoded.email ? decoded.email.trim().toLowerCase() : null;
        const cleanEmail =
            (typeof email === 'string' && email.trim().length > 0 ? email.trim().toLowerCase() : null) ||
            normalizedDecodedEmail;
        const normalizedVehicle =
            String(vehicleType || '').trim().toLowerCase() === 'bicycle' ? 'bicycle' : 'bike';

        // 1. Get or Create User (check userId, phone variants, then verified email)
        let existingUser: any = null;
        if (decoded.userId) {
            const { data } = await supabase
                .from('users')
                .select('*')
                .eq('id', decoded.userId)
                .maybeSingle();
            existingUser = data || null;
        }
        if (!existingUser && decoded.phone) {
            const phoneVariants = getPhoneVariants(decoded.phone);
            const { data: existingByPhone } = await supabase
                .from('users')
                .select('*')
                .in('phone', phoneVariants.length > 0 ? phoneVariants : [decoded.phone])
                .limit(1)
                .maybeSingle();
            existingUser = existingByPhone || null;
        }

        if (!existingUser && normalizedDecodedEmail) {
            const { data: existingByVerifiedEmail } = await supabase
                .from('users')
                .select('*')
                .ilike('email', normalizedDecodedEmail)
                .limit(1)
                .maybeSingle();
            existingUser = existingByVerifiedEmail || null;
        }

        if (!existingUser && cleanEmail && !normalizedDecodedEmail) {
            const { data: existingByEmail } = await supabase
                .from('users')
                .select('*')
                .eq('email', cleanEmail)
                .limit(1)
                .maybeSingle();

            if (existingByEmail) {
                return {
                    success: false,
                    message:
                        'This email is already linked to another Sendo account. Please use a different email or leave it blank.',
                };
            }
        }

        let userData;
        if (existingUser) {
            let emailToSave: string | null | undefined = undefined;
            if (cleanEmail && cleanEmail !== existingUser.email) {
                const { data: emailOwner } = await supabase
                    .from('users')
                    .select('id')
                    .eq('email', cleanEmail)
                    .neq('id', existingUser.id)
                    .limit(1)
                    .maybeSingle();

                if (emailOwner) {
                    return {
                        success: false,
                        message:
                            'This email is already linked to another Sendo account. Please use a different email.',
                    };
                }
                emailToSave = cleanEmail;
            }

            const updateUserPayload: Record<string, any> = {
                first_name: firstName,
                last_name: lastName,
                role: existingUser.role === 'consumer' ? 'courier' : existingUser.role,
            };
            if (emailToSave !== undefined) {
                updateUserPayload.email = emailToSave;
            }
            if (normalizedDecodedEmail) {
                updateUserPayload.email_verified = true;
            }

            const { data, error } = await supabase
                .from('users')
                .update(updateUserPayload)
                .eq('id', existingUser.id)
                .select()
                .single();
            if (error) {
                console.error('[AUTH] Failed to update user profile:', error);
                return { success: false, message: 'We could not update your profile right now. Please try again.' };
            }
            userData = data;
        } else {
            const insertPayload: Record<string, any> = {
                first_name: firstName,
                last_name: lastName,
                role: 'courier',
                ...(decoded.phone ? { phone: decoded.phone } : {}),
                ...(cleanEmail ? { email: cleanEmail } : {}),
                ...(normalizedDecodedEmail ? { email_verified: true } : {}),
            };

            const { data, error } = await supabase
                .from('users')
                .insert([insertPayload])
                .select()
                .single();
            if (error) {
                console.error('[AUTH] Failed to create user profile:', error);
                return { success: false, message: 'We could not create your account right now. Please try again.' };
            }
            userData = data;
        }

        // 2. Upsert Courier sub-profile
        const { error: courierError } = await supabase
            .from('couriers')
            .upsert({ 
                user_id: userData.id, 
                vehicle_type: normalizedVehicle,
                plate_number: plateNumber || 'N/A',
                date_of_birth: dob,
                name: courierName || `${firstName} ${lastName}`
            }, { onConflict: 'user_id' });

        if (courierError) {
            console.error('Error creating/updating courier sub-profile:', courierError);
            return { success: false, message: 'We could not complete your courier registration. Please try again.' };
        }

        return { success: true, message: 'Courier registration successful', data: userData, token: this.generateAuthToken(userData, [], true) };
    }

    async registerMerchant(
        registrationToken: string,
        firstName: string,
        lastName: string,
        storeName: string,
        merchantType: string,
        description?: string,
        address?: string,
        city?: string,
        state?: string,
        postalCode?: string,
        country?: string,
        latitude?: number,
        longitude?: number,
        contactPhone?: string,
        contactEmail?: string,
        logoUri: string | undefined = undefined,
        bannerUri: string | undefined = undefined,
        openingTime: string = '',
        closingTime: string = '',
        activeDays: string[] = [],
        offDays: string[] | undefined = undefined,
        isPickupOnly: boolean = false,
        deliveryRadius: number = 0,
        preparationTime: string = '45-60',
        deliveryFee: number = 0,
        email?: string,
        categories?: string[],
        area?: string,
        serviceAreas?: Array<{ country?: string; state: string; city: string; area?: string }>,
        allowAdditionalStore = false,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const decoded = this.verifyRegistrationToken(registrationToken);
        if (!decoded || (!decoded.phone && !decoded.email && !decoded.userId)) {
            return { success: false, message: 'Invalid registration token. Please verify your phone number or email again.' };
        }

        // Build the resolved categories array from either the new `categories` field or the legacy `merchantType`.
        let resolvedCategories: string[] = [];
        if (categories && Array.isArray(categories) && categories.length > 0) {
            resolvedCategories = [...new Set(categories.map(c => String(c).trim().toLowerCase()))];
        } else if (merchantType) {
            resolvedCategories = [String(merchantType).trim().toLowerCase()];
        }

        if (resolvedCategories.length === 0) {
            return { success: false, message: 'At least one category (merchantType or categories) is required.' };
        }
        if (resolvedCategories.length > 10) {
            return { success: false, message: 'A store can have at most 10 categories.' };
        }

        const invalid = resolvedCategories.filter(c => !this.allowedMerchantTypes.includes(c as MerchantType));
        if (invalid.length > 0) {
            return {
                success: false,
                message: `Invalid categories: ${invalid.join(', ')}. Must be one of: ${COMMERCIAL_MERCHANT_TYPES.join(', ')}`,
            };
        }

        // Use the first category as the legacy `type` column value.
        const primaryType = resolvedCategories[0] as MerchantType;

        // 1. Get or Create User (matching across phone format variants or verified email)
        const phoneVariants = decoded.phone ? getPhoneVariants(decoded.phone) : [];
        const normalizedDecodedEmail = decoded.email ? decoded.email.trim().toLowerCase() : undefined;
        let existingUser: any = null;
        if (decoded.userId) {
            const { data } = await supabase
                .from('users')
                .select('*')
                .eq('id', decoded.userId)
                .maybeSingle();
            existingUser = data || null;
        }
        if (!existingUser && phoneVariants.length > 0) {
            const { data: matchedUsers } = await supabase
                .from('users')
                .select('*')
                .in('phone', phoneVariants);
            existingUser = (matchedUsers && matchedUsers[0]) || null;
        }
        if (!existingUser && normalizedDecodedEmail) {
            const { data: matchedByEmail } = await supabase
                .from('users')
                .select('*')
                .ilike('email', normalizedDecodedEmail);
            existingUser = (matchedByEmail && matchedByEmail[0]) || null;
        }

        let userData;
        let resolvedFirstName = (firstName && firstName.trim()) || '';
        let resolvedLastName = (lastName && lastName.trim()) || '';
        const resolvedEmail = (email && email.trim().toLowerCase()) || normalizedDecodedEmail || existingUser?.email || undefined;
        const resolvedPhone = decoded.phone || existingUser?.phone || (contactPhone && contactPhone.trim()) || null;

        if (existingUser) {
            const merchantQueries: Promise<any>[] = [
                Promise.resolve(supabase.from('merchants').select('id, name').eq('user_id', existingUser.id)),
            ];
            if (phoneVariants.length > 0) {
                merchantQueries.push(
                    Promise.resolve(supabase.from('merchants').select('id, name').in('phone', phoneVariants)),
                );
            }
            const merchantResults = await Promise.all(merchantQueries);
            const existingMerchants = merchantResults.flatMap((r: any) => r?.data || []);

            if (existingMerchants.length > 0) {
                if (!allowAdditionalStore) {
                    return {
                        success: false,
                        message: 'A store is already tied to your account. Please sign in to continue with your store.',
                    };
                }
                const duplicateName = existingMerchants.some(
                    (m: any) => String(m?.name || '').trim().toLowerCase() === storeName.trim().toLowerCase(),
                );
                if (duplicateName) {
                    return {
                        success: false,
                        message: 'You already have a store registered with this name.',
                    };
                }
            }

            resolvedFirstName = resolvedFirstName || existingUser.first_name || '';
            resolvedLastName = resolvedLastName || existingUser.last_name || '';

            const userUpdates: Record<string, any> = {
                role: existingUser.role === 'consumer' ? 'merchant' : existingUser.role,
            };
            if (resolvedFirstName && (!allowAdditionalStore || !existingUser.first_name)) {
                userUpdates.first_name = resolvedFirstName;
            }
            if (resolvedLastName && (!allowAdditionalStore || !existingUser.last_name)) {
                userUpdates.last_name = resolvedLastName;
            }
            if (resolvedEmail && (!allowAdditionalStore || !existingUser.email)) {
                userUpdates.email = resolvedEmail;
            }
            if (normalizedDecodedEmail) {
                userUpdates.email_verified = true;
            }

            const { data, error } = await supabase
                .from('users')
                .update(userUpdates)
                .eq('id', existingUser.id)
                .select()
                .single();
            if (error) {
                console.error('[AUTH] Failed to update user profile:', error);
                return { success: false, message: 'We could not update your profile right now. Please try again.' };
            }
            userData = data;
        } else {
            if (!resolvedFirstName || !resolvedLastName) {
                return { success: false, message: 'First name and last name are required to create your account.' };
            }
            const userInsert: Record<string, any> = {
                first_name: resolvedFirstName,
                last_name: resolvedLastName,
                role: 'merchant',
                ...(resolvedPhone ? { phone: resolvedPhone } : {}),
                ...(resolvedEmail ? { email: resolvedEmail } : {}),
                ...(normalizedDecodedEmail ? { email_verified: true } : {}),
            };
            const { data, error } = await supabase
                .from('users')
                .insert([userInsert])
                .select()
                .single();
            if (error) {
                console.error('[AUTH] Failed to create user profile:', error);
                return { success: false, message: 'We could not create your account right now. Please try again.' };
            }
            userData = data;
        }

        const normalizedCountry = (country && country.trim()) || 'Nigeria';
        const normalizedServiceAreas =
            Array.isArray(serviceAreas) && serviceAreas.length > 0
                ? serviceAreas
                      .filter((sa) => sa && sa.state && sa.city)
                      .map((sa) => ({
                          country: (sa.country && sa.country.trim()) || normalizedCountry,
                          state: sa.state.trim(),
                          city: sa.city.trim(),
                          ...(sa.area && sa.area.trim() ? { area: sa.area.trim() } : {}),
                      }))
                : state && city
                ? [
                      {
                          country: normalizedCountry,
                          state: state.trim(),
                          city: city.trim(),
                          ...(area && area.trim() ? { area: area.trim() } : {}),
                      },
                  ]
                : [];

        // 2. Insert Merchant sub-profile (multi-merchant: no upsert by user_id)
        const { data: merchantData, error: merchantError } = await supabase
            .from('merchants')
            .insert([
                {
                    user_id: userData.id,
                    first_name: resolvedFirstName,
                    last_name: resolvedLastName,
                    name: storeName,
                    type: primaryType,
                    categories: resolvedCategories,
                    status: 'unverified',
                    description,
                    phone: (contactPhone && contactPhone.trim()) || resolvedPhone || null,
                    contact_email: (contactEmail && contactEmail.trim()) || resolvedEmail || null,
                    address,
                    city,
                    state,
                    area: area ? area.trim() : null,
                    postal_code: postalCode,
                    country: normalizedCountry,
                    service_areas: normalizedServiceAreas,
                    latitude: latitude ?? 0,
                    longitude: longitude ?? 0,
                    logo_url: logoUri,
                    banner_url: bannerUri,
                    opening_time: openingTime,
                    closing_time: closingTime,
                    active_days: activeDays,
                    off_days: offDays,
                    is_pickup_only: isPickupOnly,
                    fulfillment_modes: isPickupOnly ? 'pickup' : 'both',
                    delivery_radius: deliveryRadius,
                    preparation_time: normalizePreparationTime(preparationTime),
                    delivery_fee: deliveryFee,
                },
            ])
            .select()
            .single();

        if (merchantError) {
            console.error('Error creating/updating merchant sub-profile:', merchantError);
            return { success: false, message: 'We could not complete your store registration. Please try again.' };
        }

        // Fetch ALL merchants for user_id to ensure complete list returned & roles populated correctly
        const { data: allMerchants } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userData.id);

        const merchantsList = allMerchants || [merchantData];

        const userToReturn = {
            ...userData,
            role: 'merchant',
            roles: ['consumer', 'merchant']
        };

        return {
            success: true,
            message: 'Merchant registration successful',
            data: {
                user: userToReturn,
                merchant: merchantData,
                merchants: merchantsList
            },
            token: this.generateAuthToken(userToReturn, merchantsList)
        };
    }

    private async checkAndRecordEmailOtpRateLimit(email: string): Promise<{ allowed: boolean; message?: string }> {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const now = Date.now();
        const windowStart = now - OTP_RATE_LIMIT_WINDOW_MS;
        const windowStartIso = new Date(windowStart).toISOString();
        const cacheKey = `email:${normalizedEmail}`;

        const recentLocal = (otpRequestLog.get(cacheKey) || []).filter((ts) => ts >= windowStart);
        otpRequestLog.set(cacheKey, recentLocal);

        let dbCount = 0;
        try {
            const { count, error } = await supabase
                .from('otps')
                .select('id', { count: 'exact', head: true })
                .ilike('email', normalizedEmail)
                .gte('created_at', windowStartIso);
            if (!error && typeof count === 'number') {
                dbCount = count;
            }
        } catch {
            // Fall back to in-memory count
        }

        const effectiveCount = Math.max(dbCount, recentLocal.length);
        if (effectiveCount >= OTP_RATE_LIMIT_MAX) {
            return {
                allowed: false,
                message: 'Too many OTP requests for this email. You can request up to 5 codes per hour. Please try again later.',
            };
        }

        recentLocal.push(now);
        otpRequestLog.set(cacheKey, recentLocal);
        return { allowed: true };
    }

    async sendEmailOTP(email: string): Promise<{ success: boolean; statusCode?: number; message: string }> {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const rateCheck = await this.checkAndRecordEmailOtpRateLimit(normalizedEmail);
        if (!rateCheck.allowed) {
            return {
                success: false,
                statusCode: 429,
                message: rateCheck.message || 'Too many OTP requests. Please try again later.',
            };
        }

        // Generate 6-digit OTP
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        const { error } = await supabase.from('otps').insert([
            {
                email: normalizedEmail,
                otp_code: otpCode,
                expires_at: expiresAt.toISOString(),
            },
        ]);

        if (error) {
            console.error('Error storing Email OTP:', error);
            return { success: false, message: 'Failed to generate OTP' };
        }

        return await emailService.sendEmailViaResend(
            normalizedEmail,
            'Your Sendo Verification Code',
            `
            <p>Your Sendo verification code is:</p>
            <h1 style="color: #fb272c; font-size: 32px; letter-spacing: 6px; margin: 20px 0;">${otpCode}</h1>
            <p>This code is valid for 10 minutes. If you did not request this code, please ignore this email.</p>
            `,
        );
    }

    async verifyEmailAuthOTP(
        email: string,
        otpCode: string,
        role?: string,
        addStore?: boolean,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string; isNewUser?: boolean; registrationToken?: string }> {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const { data: otpData, error: otpError } = await supabase
            .from('otps')
            .select('*')
            .ilike('email', normalizedEmail)
            .eq('otp_code', otpCode)
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (otpError || !otpData) {
            return { success: false, message: 'Invalid or expired OTP' };
        }

        const { data: matchedUsers, error: userError } = await supabase
            .from('users')
            .select('*')
            .ilike('email', normalizedEmail);

        await supabase.from('otps').update({ is_verified: true }).eq('id', otpData.id);

        if (userError) {
            console.error('Error fetching user by email:', userError);
            return { success: false, message: 'Authentication error' };
        }

        const usersList = matchedUsers || [];
        const userIds = usersList.map((u: any) => u.id).filter(Boolean);

        const merchantMap = new Map<string, any>();
        if (userIds.length > 0) {
            const { data: byUser } = await supabase
                .from('merchants')
                .select('*')
                .in('user_id', userIds);
            for (const m of byUser || []) {
                if (m?.id) merchantMap.set(m.id, m);
            }
        }
        const merchants = Array.from(merchantMap.values());

        let userData: any = null;
        if (merchants.length > 0) {
            const linkedUserId = merchants[0].user_id;
            userData = usersList.find((u: any) => u.id === linkedUserId) || usersList[0] || null;
        } else {
            userData = usersList[0] || null;
        }

        const registrationToken = jwt.sign(
            {
                email: normalizedEmail,
                ...(userData?.phone ? { phone: userData.phone } : {}),
                isRegistration: true,
            },
            JWT_SECRET,
            { expiresIn: '24h' },
        );

        if (!userData) {
            return {
                success: true,
                message: 'OTP correct. New user registration required.',
                isNewUser: true,
                registrationToken,
            };
        }

        if (!userData.email_verified) {
            await supabase.from('users').update({ email_verified: true }).eq('id', userData.id);
            userData = { ...userData, email_verified: true };
        }

        const { data: courierData } = await supabase
            .from('couriers')
            .select('*')
            .eq('user_id', userData.id)
            .maybeSingle();

        if (role === 'merchant' && (merchants.length === 0 || addStore)) {
            return {
                success: true,
                message: 'OTP correct. Merchant registration required.',
                isNewUser: true,
                registrationToken,
                data: userData,
            };
        }

        const roles = ['consumer'];
        if (merchants.length > 0) roles.push('merchant');
        if (courierData) roles.push('courier');

        let primaryRole = userData.role;
        if (roles.includes('courier')) primaryRole = 'courier';
        else if (roles.includes('merchant')) primaryRole = 'merchant';

        const userToReturn = {
            ...userData,
            role: primaryRole,
            roles,
        };

        const token = this.generateAuthToken(userToReturn, merchants);

        return {
            success: true,
            message: 'Authentication successful',
            data: {
                ...userToReturn,
                user: userToReturn,
                merchants,
                merchant: merchants[0] || undefined,
                courier: courierData || undefined,
            },
            token,
            registrationToken,
        };
    }

    async sendLinkPhoneOTP(userId: string, phone: string): Promise<{ success: boolean; statusCode?: number; message: string }> {
        const phoneVariants = getPhoneVariants(phone);
        const { data: existingOwners } = await supabase
            .from('users')
            .select('id')
            .in('phone', phoneVariants.length > 0 ? phoneVariants : [phone]);

        const conflict = (existingOwners || []).find((u: any) => u.id !== userId);
        if (conflict) {
            return {
                success: false,
                statusCode: 400,
                message: 'This phone number is already linked to another Sendo account.',
            };
        }

        return await this.sendOTP(phone);
    }

    async verifyLinkPhoneOTP(
        userId: string,
        phone: string,
        otpCode: string,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const { e164 } = normalizePhoneForTermii(phone);
        const phoneVariants = getPhoneVariants(e164);
        const { data: otpData, error: otpError } = await supabase
            .from('otps')
            .select('*')
            .in('phone', phoneVariants.length > 0 ? phoneVariants : [e164])
            .eq('otp_code', otpCode)
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (otpError || !otpData) {
            return { success: false, message: 'Invalid or expired OTP' };
        }

        const { data: existingOwners } = await supabase
            .from('users')
            .select('id')
            .in('phone', phoneVariants.length > 0 ? phoneVariants : [e164]);

        const conflict = (existingOwners || []).find((u: any) => u.id !== userId);
        if (conflict) {
            return { success: false, message: 'This phone number is already linked to another Sendo account.' };
        }

        await supabase.from('otps').update({ is_verified: true }).eq('id', otpData.id);

        const { data: updatedUser, error: updateError } = await supabase
            .from('users')
            .update({ phone: e164 })
            .eq('id', userId)
            .select()
            .single();

        if (updateError || !updatedUser) {
            return { success: false, message: updateError?.message || 'Failed to link phone number' };
        }

        const { data: merchants } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userId);

        const token = this.generateAuthToken(updatedUser, merchants || []);
        return {
            success: true,
            message: 'Phone number linked successfully',
            data: { user: updatedUser, merchants: merchants || [] },
            token,
        };
    }

    async sendLinkEmailOTP(userId: string, email: string): Promise<{ success: boolean; statusCode?: number; message: string }> {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const { data: existingOwners } = await supabase
            .from('users')
            .select('id')
            .ilike('email', normalizedEmail);

        const conflict = (existingOwners || []).find((u: any) => u.id !== userId);
        if (conflict) {
            return {
                success: false,
                statusCode: 400,
                message: 'This email is already linked to another Sendo account.',
            };
        }

        return await this.sendEmailOTP(normalizedEmail);
    }

    async verifyLinkEmailOTP(
        userId: string,
        email: string,
        otpCode: string,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        const { data: existingOwners } = await supabase
            .from('users')
            .select('id')
            .ilike('email', normalizedEmail);

        const conflict = (existingOwners || []).find((u: any) => u.id !== userId);
        if (conflict) {
            return { success: false, message: 'This email is already linked to another Sendo account.' };
        }

        const verifyRes = await this.verifyEmailOTP(normalizedEmail, otpCode, userId);
        if (!verifyRes.success) {
            return verifyRes;
        }

        const { data: updatedUser, error: fetchErr } = await supabase
            .from('users')
            .select('*')
            .eq('id', userId)
            .single();

        if (fetchErr || !updatedUser) {
            return { success: false, message: 'Email verified, but failed to load updated profile' };
        }

        const { data: merchants } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userId);

        const token = this.generateAuthToken(updatedUser, merchants || []);
        return {
            success: true,
            message: 'Email linked successfully',
            data: { user: updatedUser, merchants: merchants || [] },
            token,
        };
    }

    async verifyEmailOTP(email: string, otpCode: string, userId?: string): Promise<{ success: boolean; message: string }> {
        // Only a real, unexpired OTP from the otps table is accepted.
        const { data: otpRow, error: otpError } = await supabase
            .from('otps')
            .select('*')
            .eq('email', email)
            .eq('otp_code', otpCode)
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (otpError || !otpRow) {
            return { success: false, message: 'Invalid or expired OTP' };
        }
        const otpData: any = otpRow;

        // Mark OTP as verified
        if (otpData.id !== 'default') {
            const { error: updateError } = await supabase
                .from('otps')
                .update({ is_verified: true })
                .eq('id', otpData.id);

            if (updateError) {
                return { success: false, message: 'Failed to verify OTP' };
            }
        }

        // If userId is provided, update user table with email and set email_verified = true
        if (userId) {
            const { error: userUpdateError } = await supabase
                .from('users')
                .update({ 
                    email: email,
                    email_verified: true 
                })
                .eq('id', userId);

            if (userUpdateError) {
                console.error('Failed to update user email status:', userUpdateError);
                // We still returned success for OTP verification, but logged the error
            }
        }

        return { success: true, message: 'Email verified successfully' };
    }

    async adminLogin(
        email: string,
        password: string,
        meta?: ClientRequestMeta,
        deviceToken?: string,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string; mfaRequired?: boolean; challengeId?: string }> {
        const { data: user, error } = await supabase
            .from('users')
            .select('*')
            .eq('email', email)
            .eq('is_admin', true)
            .single();

        if (error || !user) {
            return { success: false, message: 'Invalid email or password' };
        }

        if (!user.password_hash) {
            return { success: false, message: 'Account not configured for password login' };
        }

        const passwordMatch = await bcrypt.compare(password, user.password_hash);
        if (!passwordMatch) {
            return { success: false, message: 'Invalid email or password' };
        }

        // New device: prove email ownership before issuing a session. Trusted devices skip this step.
        if (!(await this.isTrustedAdminDevice(user.id, deviceToken))) {
            return this.startAdminDeviceChallenge(user, meta);
        }

        return this.issueAdminSession(user, meta);
    }

    private async issueAdminSession(
        user: any,
        meta?: ClientRequestMeta,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const isSuperAdmin = Boolean(user.is_super_admin);
        const roles = ['admin'];
        if (isSuperAdmin) roles.push('super_admin');

        const { data: merchantRows } = await supabase
            .from('merchants')
            .select('id')
            .eq('user_id', user.id)
            .limit(1);
        if (merchantRows && merchantRows.length > 0) roles.push('merchant');

        const { data: courierData } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', user.id)
            .maybeSingle();
        if (courierData) roles.push('courier');

        const primaryRole = isSuperAdmin ? 'super_admin' : 'admin';
        const sessionId = randomUUID();
        const loginAt = new Date().toISOString();

        // The session must exist on the server before a token is handed out; the token is useless without it.
        const created = await createAdminSession({
            id: sessionId,
            userId: user.id,
            expiresAt: new Date(Date.now() + ADMIN_SESSION_TTL_MS),
            device: meta?.device ?? null,
            userAgent: meta?.userAgent ?? null,
            ip: meta?.ip ?? null,
        });
        if (!created.ok) {
            console.error('[ADMIN SESSION] Could not record session:', created.message);
            return { success: false, message: 'Could not start your session. Please try again.' };
        }

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                role: primaryRole,
                roles,
                sessionId,
                loginAt,
            },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        await writeAuditLog({
            action: 'login',
            entityType: 'session',
            entityId: sessionId,
            entityLabel: user.email,
            reason: 'Admin signed in',
            after: {
                session_id: sessionId,
                device: meta?.device || 'Unknown device',
                user_agent: meta?.userAgent || null,
                ip: meta?.ip || null,
                logged_in_at: loginAt,
            },
            actor: { id: user.id, email: user.email },
        });

        return {
            success: true,
            message: 'Admin login successful',
            data: {
                id: user.id,
                email: user.email,
                first_name: user.first_name,
                last_name: user.last_name,
                phone: user.phone || null,
                role: primaryRole,
                roles,
                is_super_admin: isSuperAdmin,
                session_id: sessionId,
            },
            token,
        };
    }

    /** Emails a one-time code for a sign-in from a device that is not trusted yet. No session is issued here. */
    private async startAdminDeviceChallenge(
        user: any,
        meta?: ClientRequestMeta,
    ): Promise<{ success: boolean; message: string; mfaRequired?: boolean; challengeId?: string }> {
        const challengeId = randomUUID();
        const code = randomInt(100000, 1000000).toString();

        const { error } = await supabase.from('admin_login_challenges').insert([
            {
                id: challengeId,
                user_id: user.id,
                code_hash: hashAdminCode(challengeId, code),
                expires_at: new Date(Date.now() + ADMIN_CODE_TTL_MS).toISOString(),
                ip: meta?.ip || null,
                user_agent: meta?.userAgent || null,
            },
        ]);
        if (error) {
            console.error('[ADMIN MFA] Could not create sign-in challenge:', error.message);
            return { success: false, message: 'Could not start sign-in verification. Please try again.' };
        }

        const sent = await emailService.sendEmail(
            user.email,
            'Sendo Admin Sign-in Code',
            `
            <p>Your Sendo admin sign-in code is:</p>
            <h1 style="color: #D32F2F; font-size: 32px; letter-spacing: 5px; margin: 20px 0;">${code}</h1>
            <p>This code expires in 10 minutes. If you did not try to sign in, change your password and ignore this email.</p>
        `,
            { via: 'resend' },
        );
        if (!sent?.success) {
            // Log the provider's reason so it can be found in Render logs; keep the reply generic.
            console.error('[ADMIN MFA] Sign-in code email failed:', sent?.message);
            return {
                success: false,
                message: 'Could not send the sign-in code. Check the admin email settings, then try again.',
            };
        }

        return {
            success: true,
            message: 'Enter the 6-digit code we emailed you.',
            mfaRequired: true,
            challengeId,
        };
    }

    /** Checks the emailed code. On success issues the session and, if asked, a 30-day trusted-device token. */
    async verifyAdminDevice(
        challengeId: string,
        code: string,
        trustDevice: boolean,
        meta?: ClientRequestMeta,
    ): Promise<{ success: boolean; message: string; data?: any; token?: string; deviceToken?: string }> {
        const invalid = { success: false, message: 'Invalid or expired code. Sign in again.' };
        if (!challengeId || !code) {
            return { success: false, message: 'Challenge and code are required' };
        }

        const { data: challenge } = await supabase
            .from('admin_login_challenges')
            .select('*')
            .eq('id', challengeId)
            .maybeSingle();
        if (
            !challenge ||
            challenge.consumed_at ||
            new Date(challenge.expires_at).getTime() < Date.now() ||
            challenge.attempts >= ADMIN_CODE_MAX_ATTEMPTS
        ) {
            return invalid;
        }

        // Count the attempt before checking the code, so guessing is capped per challenge.
        await supabase
            .from('admin_login_challenges')
            .update({ attempts: challenge.attempts + 1 })
            .eq('id', challenge.id);

        if (!safeHexEqual(hashAdminCode(challenge.id, String(code).trim()), challenge.code_hash)) {
            return invalid;
        }

        await supabase
            .from('admin_login_challenges')
            .update({ consumed_at: new Date().toISOString() })
            .eq('id', challenge.id);

        const { data: user } = await supabase
            .from('users')
            .select('*')
            .eq('id', challenge.user_id)
            .eq('is_admin', true)
            .maybeSingle();
        if (!user) return invalid;

        let deviceToken: string | undefined;
        if (trustDevice) {
            const candidate = randomBytes(32).toString('hex');
            const { error: trustErr } = await supabase.from('admin_trusted_devices').insert([
                {
                    user_id: user.id,
                    token_hash: hashSecret(candidate),
                    label: meta?.device || null,
                    ip: meta?.ip || null,
                    user_agent: meta?.userAgent || null,
                    last_used_at: new Date().toISOString(),
                    expires_at: new Date(Date.now() + TRUSTED_DEVICE_TTL_MS).toISOString(),
                },
            ]);
            if (trustErr) {
                // The sign-in still succeeds; the device just isn't remembered.
                console.error('[ADMIN MFA] Could not store trusted device:', trustErr.message);
            } else {
                deviceToken = candidate;
            }
        }

        const session = await this.issueAdminSession(user, meta);
        return { ...session, deviceToken };
    }

    private async isTrustedAdminDevice(userId: string, token?: string): Promise<boolean> {
        if (!token || typeof token !== 'string' || token.length < 32) return false;

        const { data } = await supabase
            .from('admin_trusted_devices')
            .select('id')
            .eq('user_id', userId)
            .eq('token_hash', hashSecret(token))
            .is('revoked_at', null)
            .gt('expires_at', new Date().toISOString())
            .maybeSingle();
        if (!data) return false;

        await supabase
            .from('admin_trusted_devices')
            .update({ last_used_at: new Date().toISOString() })
            .eq('id', data.id);
        return true;
    }

    async adminLogout(
        user: { id?: string; email?: string | null; sessionId?: string; loginAt?: string; iat?: number },
        meta?: ClientRequestMeta,
    ): Promise<{ success: boolean; message: string }> {
        if (!user?.id) {
            return { success: false, message: 'Unauthorized' };
        }

        if (user.sessionId) {
            await revokeAdminSession(String(user.sessionId), { reason: 'Signed out', revokedBy: user.id });
        }

        const logoutAt = new Date();
        const loginAt =
            user.loginAt ||
            (typeof user.iat === 'number' ? new Date(user.iat * 1000).toISOString() : null);
        const sessionId = user.sessionId || randomUUID();
        const durationSeconds =
            loginAt != null
                ? Math.max(0, Math.round((logoutAt.getTime() - new Date(loginAt).getTime()) / 1000))
                : null;

        await writeAuditLog({
            action: 'logout',
            entityType: 'session',
            entityId: sessionId,
            entityLabel: user.email || null,
            reason: 'Admin signed out',
            after: {
                session_id: sessionId,
                device: meta?.device || 'Unknown device',
                user_agent: meta?.userAgent || null,
                ip: meta?.ip || null,
                logged_in_at: loginAt,
                logged_out_at: logoutAt.toISOString(),
                session_duration_seconds: durationSeconds,
            },
            actor: { id: user.id, email: user.email ?? null },
        });

        return { success: true, message: 'Admin logout logged' };
    }

    async adminMe(userId: string): Promise<{ success: boolean; message: string; data?: any }> {
        const { data: user, error } = await supabase
            .from('users')
            .select('id, email, first_name, last_name, phone, is_admin, is_super_admin, created_at')
            .eq('id', userId)
            .eq('is_admin', true)
            .single();

        if (error || !user) {
            return { success: false, message: 'Admin profile not found' };
        }

        const isSuperAdmin = Boolean(user.is_super_admin);
        const roles = ['admin'];
        if (isSuperAdmin) roles.push('super_admin');
        const primaryRole = isSuperAdmin ? 'super_admin' : 'admin';
        const access = await getAdminAccess(userId).catch(() => null);

        return {
            success: true,
            message: 'Admin profile fetched',
            data: {
                id: user.id,
                email: user.email,
                first_name: user.first_name,
                last_name: user.last_name,
                phone: user.phone || null,
                role: primaryRole,
                roles,
                is_super_admin: isSuperAdmin,
                admin_role: access?.role ?? null,
                permissions: access ? Array.from(access.permissions) : [],
                created_at: user.created_at,
            },
        };
    }

    async updateAdminProfile(
        userId: string,
        input: { first_name?: string; last_name?: string; phone?: string | null }
    ): Promise<{ success: boolean; message: string; data?: any }> {
        const { data: existing, error: findError } = await supabase
            .from('users')
            .select('id')
            .eq('id', userId)
            .eq('is_admin', true)
            .single();

        if (findError || !existing) {
            return { success: false, message: 'Admin profile not found' };
        }

        const patch: Record<string, unknown> = {};
        if (typeof input.first_name === 'string') patch.first_name = input.first_name.trim();
        if (typeof input.last_name === 'string') patch.last_name = input.last_name.trim();
        if (input.phone !== undefined) {
            const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
            patch.phone = phone || null;
        }

        if (Object.keys(patch).length === 0) {
            return { success: false, message: 'No profile fields to update' };
        }

        const { error: updateError } = await supabase.from('users').update(patch).eq('id', userId);
        if (updateError) {
            return { success: false, message: updateError.message || 'Failed to update profile' };
        }

        return this.adminMe(userId);
    }

    async changeAdminPassword(
        userId: string,
        currentPassword: string,
        newPassword: string,
        currentSessionId?: string,
    ): Promise<{ success: boolean; message: string }> {
        if (!currentPassword || !newPassword) {
            return { success: false, message: 'Current and new password are required' };
        }
        if (newPassword.length < 8) {
            return { success: false, message: 'New password must be at least 8 characters' };
        }

        const { data: user, error } = await supabase
            .from('users')
            .select('id, password_hash')
            .eq('id', userId)
            .eq('is_admin', true)
            .single();

        if (error || !user) {
            return { success: false, message: 'Admin profile not found' };
        }
        if (!user.password_hash) {
            return { success: false, message: 'Account not configured for password login' };
        }

        const match = await bcrypt.compare(currentPassword, user.password_hash);
        if (!match) {
            return { success: false, message: 'Current password is incorrect' };
        }

        const password_hash = await AuthService.hashPassword(newPassword);
        const { error: updateError } = await supabase
            .from('users')
            .update({ password_hash })
            .eq('id', userId);

        if (updateError) {
            return { success: false, message: updateError.message || 'Failed to update password' };
        }

        // Every other signed-in browser must sign in again with the new password. This one stays signed in.
        await revokeAdminSessions(userId, {
            exceptSessionId: currentSessionId,
            reason: 'Password changed',
            revokedBy: userId,
        });

        return { success: true, message: 'Password updated' };
    }

    /**
     * Emails an admin a password reset link. The public forgot-password route keeps the reply generic so it
     * cannot be used to find out which emails exist. A signed-in super admin triggering a reset for an employee
     * passes `reportDelivery` so a failed send is shown instead of silently ignored.
     */
    async requestAdminPasswordReset(
        email: string,
        options?: { reportDelivery?: boolean },
    ): Promise<{ success: boolean; message: string }> {
        const normalized = (email || '').trim().toLowerCase();
        if (!normalized) return { success: false, message: 'Email is required' };

        const { data: user } = await supabase
            .from('users')
            .select('id, email, first_name, last_name, is_admin')
            .eq('email', normalized)
            .eq('is_admin', true)
            .maybeSingle();

        // Always return success to avoid email enumeration
        if (!user) {
            return { success: true, message: 'If that email exists, reset instructions were sent' };
        }

        // Unpredictable token. Only its hash is stored, so a database read cannot be used to reset a password.
        const token = randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

        // Retire any reset links that were issued earlier and never used.
        await supabase.from('otps').update({ is_verified: true }).eq('email', normalized).eq('is_verified', false);

        const { error: tokenError } = await supabase.from('otps').insert([
            {
                email: normalized,
                otp_code: hashSecret(token),
                expires_at: expiresAt.toISOString(),
                is_verified: false,
            },
        ]);
        if (tokenError) {
            console.error('[ADMIN RESET] Could not store reset token:', tokenError.message);
            return options?.reportDelivery
                ? { success: false, message: 'Could not start the password reset. Please try again.' }
                : { success: true, message: 'If that email exists, reset instructions were sent' };
        }

        const adminAppUrl = process.env.ADMIN_APP_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
        const link = `${adminAppUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}&email=${encodeURIComponent(normalized)}`;

        // Prefer saved template from admin_settings
        let subject = 'Reset your admin password';
        let body = `Hi {{name}},\n\nUse this link to reset your password: {{link}}\n\nOr use this token: {{token}}\n\nThis expires in {{expiry_minutes}} minutes.`;
        try {
            const { data: tpl } = await supabase
                .from('admin_settings')
                .select('value')
                .eq('key', 'email_template.admin-forgot-password')
                .maybeSingle();
            if (tpl?.value?.subject) subject = String(tpl.value.subject);
            if (tpl?.value?.body) body = String(tpl.value.body);
        } catch {
            /* use defaults */
        }

        const name = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Admin';
        const html = body
            .replace(/\{\{name\}\}/g, name)
            .replace(/\{\{link\}\}/g, link)
            .replace(/\{\{token\}\}/g, token)
            .replace(/\{\{expiry_minutes\}\}/g, '30')
            .replace(/\n/g, '<br/>');

        // via: 'resend' keeps the link out of Termii, which would send its own code instead of this link.
        const sent = await emailService.sendEmail(normalized, subject, html, { via: 'resend' });
        if (!sent?.success) {
            console.error('[ADMIN RESET] Reset email failed:', sent?.message);
            if (options?.reportDelivery) {
                return {
                    success: false,
                    message: 'Could not send the reset email. Check the admin email settings, then try again.',
                };
            }
        }
        return { success: true, message: 'If that email exists, reset instructions were sent' };
    }

    async confirmAdminPasswordReset(
        email: string,
        token: string,
        newPassword: string,
    ): Promise<{ success: boolean; message: string }> {
        const normalized = (email || '').trim().toLowerCase();
        if (!normalized || !token) return { success: false, message: 'Email and token are required' };
        if (!newPassword || newPassword.length < 8) {
            return { success: false, message: 'Password must be at least 8 characters' };
        }

        const { data: otp, error } = await supabase
            .from('otps')
            .select('*')
            .eq('email', normalized)
            .eq('otp_code', hashSecret(String(token)))
            .eq('is_verified', false)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (error || !otp) return { success: false, message: 'Invalid or expired reset token' };
        if (new Date(otp.expires_at).getTime() < Date.now()) {
            return { success: false, message: 'Reset token has expired' };
        }

        const { data: user } = await supabase
            .from('users')
            .select('id, is_admin')
            .eq('email', normalized)
            .eq('is_admin', true)
            .maybeSingle();
        if (!user) return { success: false, message: 'Admin account not found' };

        const password_hash = await AuthService.hashPassword(newPassword);
        const { error: updateError } = await supabase
            .from('users')
            .update({ password_hash })
            .eq('id', user.id);
        if (updateError) return { success: false, message: updateError.message };

        await supabase.from('otps').update({ is_verified: true }).eq('id', otp.id);

        // A reset means the old password may have been compromised, so trusted devices must prove themselves again.
        const { error: revokeError } = await supabase
            .from('admin_trusted_devices')
            .update({ revoked_at: new Date().toISOString() })
            .eq('user_id', user.id)
            .is('revoked_at', null);
        if (revokeError) {
            console.error('[ADMIN RESET] Could not revoke trusted devices:', revokeError.message);
        }
        await revokeAdminSessions(user.id, { reason: 'Password reset' });

        return { success: true, message: 'Password has been reset. You can sign in now.' };
    }

    async registerAdmin(
        firstName: string,
        lastName: string,
        email: string,
        password: string,
    ): Promise<{ success: boolean; message: string; data?: unknown }> {
        const normalizedEmail = (email || '').trim().toLowerCase();
        if (!normalizedEmail) return { success: false, message: 'Email is required' };
        if (!firstName?.trim() || !lastName?.trim()) {
            return { success: false, message: 'First name and last name are required' };
        }
        if (!password || password.length < 8) {
            return { success: false, message: 'Password must be at least 8 characters' };
        }

        const { count: adminCount, error: countError } = await supabase
            .from('users')
            .select('id', { count: 'exact', head: true })
            .eq('is_admin', true);

        if (countError) return { success: false, message: countError.message };

        const isBootstrap = (adminCount || 0) === 0;
        const allowOpenRegistration = process.env.ALLOW_ADMIN_REGISTRATION === 'true';
        if (!isBootstrap && !allowOpenRegistration) {
            return {
                success: false,
                message: 'Admin registration is disabled. Contact a super-admin to create your account.',
            };
        }

        const { data: existing } = await supabase
            .from('users')
            .select('id, is_admin, email')
            .eq('email', normalizedEmail)
            .maybeSingle();

        if (existing?.is_admin) {
            return { success: false, message: 'An admin with this email already exists' };
        }

        const password_hash = await AuthService.hashPassword(password);
        const first_name = firstName.trim();
        const last_name = lastName.trim();

        if (existing) {
            const { data, error } = await supabase
                .from('users')
                .update({
                    is_admin: true,
                    is_super_admin: isBootstrap,
                    role: 'admin',
                    password_hash,
                    first_name,
                    last_name,
                })
                .eq('id', existing.id)
                .select('id, email, first_name, last_name, is_admin, is_super_admin, created_at')
                .single();
            if (error) return { success: false, message: error.message };
            return {
                success: true,
                message: isBootstrap ? 'Super-admin account created' : 'Admin account created',
                data,
            };
        }

        const { data, error } = await supabase
            .from('users')
            .insert({
                email: normalizedEmail,
                first_name,
                last_name,
                role: 'admin',
                is_admin: true,
                is_super_admin: isBootstrap,
                password_hash,
            })
            .select('id, email, first_name, last_name, is_admin, is_super_admin, created_at')
            .single();

        if (error) return { success: false, message: error.message };
        return {
            success: true,
            message: isBootstrap ? 'Super-admin account created' : 'Admin account created',
            data,
        };
    }

    static async hashPassword(password: string): Promise<string> {
        return bcrypt.hash(password, 12);
    }

    // --- Social Auth (Google & Apple) ---
    private static appleJwksCache: { keys: any[]; fetchedAt: number } | null = null;

    private async getAppleSigningKeys(): Promise<any[]> {
        const now = Date.now();
        if (AuthService.appleJwksCache && now - AuthService.appleJwksCache.fetchedAt < 60 * 60 * 1000) {
            return AuthService.appleJwksCache.keys;
        }
        const res = await axios.get('https://appleid.apple.com/auth/keys', { timeout: 10000 });
        const keys = Array.isArray(res.data?.keys) ? res.data.keys : [];
        AuthService.appleJwksCache = { keys, fetchedAt: now };
        return keys;
    }

    private async verifyAppleIdentityToken(identityToken: string): Promise<{ sub: string; email?: string; emailVerified?: boolean }> {
        const decodedHeader = jwt.decode(identityToken, { complete: true }) as any;
        const kid = decodedHeader?.header?.kid;
        if (!kid) {
            throw new Error('Invalid Apple identity token header');
        }
        const keys = await this.getAppleSigningKeys();
        let jwk = keys.find((k: any) => k.kid === kid);
        if (!jwk) {
            AuthService.appleJwksCache = null;
            const freshKeys = await this.getAppleSigningKeys();
            jwk = freshKeys.find((k: any) => k.kid === kid);
        }
        if (!jwk) {
            throw new Error('Unable to find matching Apple signing key');
        }
        const publicKeyPem = createPublicKey({ key: jwk, format: 'jwk' }).export({
            type: 'spki',
            format: 'pem',
        });
        const verified = jwt.verify(identityToken, publicKeyPem, {
            algorithms: ['RS256'],
            issuer: 'https://appleid.apple.com',
        }) as any;

        if (!verified?.sub) {
            throw new Error('Invalid Apple token payload');
        }
        return {
            sub: String(verified.sub),
            email: verified.email ? String(verified.email).trim().toLowerCase() : undefined,
            emailVerified: verified.email_verified === true || verified.email_verified === 'true',
        };
    }

    private async verifyGoogleIdToken(idToken: string): Promise<{
        sub: string;
        email: string;
        emailVerified: boolean;
        firstName: string;
        lastName: string;
        avatarUrl?: string;
    }> {
        const res = await axios.get(
            `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
            { timeout: 10000 },
        );
        const info = res.data;
        if (!info?.sub || !info?.email) {
            throw new Error('Invalid Google ID token');
        }
        const validIssuers = new Set(['accounts.google.com', 'https://accounts.google.com']);
        if (info.iss && !validIssuers.has(String(info.iss))) {
            throw new Error('Invalid Google token issuer');
        }
        const fullName = String(info.name || '').trim();
        const nameParts = fullName ? fullName.split(/\s+/) : [];
        return {
            sub: String(info.sub),
            email: String(info.email).trim().toLowerCase(),
            emailVerified: info.email_verified === true || info.email_verified === 'true',
            firstName: String(info.given_name || nameParts[0] || '').trim(),
            lastName: String(info.family_name || nameParts.slice(1).join(' ') || '').trim(),
            avatarUrl: info.picture ? String(info.picture) : undefined,
        };
    }

    private async completeSocialSignIn(params: {
        provider: 'apple' | 'google';
        providerUserId: string;
        email?: string;
        firstName?: string;
        lastName?: string;
        avatarUrl?: string;
        role?: string;
        addStore?: boolean;
    }): Promise<{ success: boolean; message: string; data?: any; token?: string; isNewUser?: boolean; registrationToken?: string }> {
        const providerColumn = params.provider === 'apple' ? 'apple_user_id' : 'google_user_id';
        const normalizedEmail = params.email ? params.email.trim().toLowerCase() : undefined;
        const cleanFirst = (params.firstName || '').trim();
        const cleanLast = (params.lastName || '').trim();

        // 1. Find existing user by provider ID first (crucial for subsequent Apple logins)
        let userData: any = null;
        try {
            const { data, error } = await supabase
                .from('users')
                .select('*')
                .eq(providerColumn, params.providerUserId)
                .maybeSingle();
            if (!error && data) {
                userData = data;
            }
        } catch {
            // Column may not be migrated yet; fall back to email lookup
        }

        // 2. Fall back to email lookup (prefer row matching requested role if multiple exist)
        if (!userData && normalizedEmail) {
            const { data: emailMatches } = await supabase
                .from('users')
                .select('*')
                .ilike('email', normalizedEmail);
            if (Array.isArray(emailMatches) && emailMatches.length > 0) {
                const targetRole =
                    params.role === 'merchant'
                        ? 'merchant'
                        : params.role === 'courier' || params.role === 'rider'
                          ? 'courier'
                          : 'consumer';
                userData =
                    emailMatches.find((u: any) => u.role === targetRole) ||
                    emailMatches[0];
            }
        }
        console.log(
            `[SOCIAL_AUTH] provider=${params.provider} email=${normalizedEmail || 'none'} matchedUser=${userData?.id || 'new'}`,
        );

        // 3. Immediately persist first-login user data (especially Apple email & fullName)
        if (!userData) {
            const initialRole =
                params.role === 'merchant'
                    ? 'merchant'
                    : params.role === 'courier' || params.role === 'rider'
                      ? 'courier'
                      : 'consumer';
            const insertPayload: Record<string, any> = {
                first_name: cleanFirst,
                last_name: cleanLast,
                role: initialRole,
                email_verified: true,
                ...(normalizedEmail ? { email: normalizedEmail } : {}),
                ...(params.avatarUrl ? { avatar_url: params.avatarUrl } : {}),
                [providerColumn]: params.providerUserId,
                auth_provider: params.provider,
            };

            let { data: inserted, error: insertErr } = await supabase
                .from('users')
                .insert([insertPayload])
                .select()
                .single();

            // Retry without social columns if SQL migration hasn't been applied yet
            if (insertErr && /column .* does not exist/i.test(insertErr.message || '')) {
                delete insertPayload[providerColumn];
                delete insertPayload.auth_provider;
                const retry = await supabase.from('users').insert([insertPayload]).select().single();
                inserted = retry.data;
                insertErr = retry.error;
            }

            if (insertErr || !inserted) {
                console.error('[AUTH] Failed to save social user profile:', insertErr);
                return { success: false, message: 'We could not complete your sign-in right now. Please try again.' };
            }
            userData = inserted;
        } else {
            // Backfill any missing fields if provider supplied them
            const updates: Record<string, any> = {};
            if (!userData[providerColumn]) updates[providerColumn] = params.providerUserId;
            if (!userData.auth_provider) updates.auth_provider = params.provider;
            if (!userData.email && normalizedEmail) updates.email = normalizedEmail;
            if (!userData.email_verified && (normalizedEmail || userData.email)) updates.email_verified = true;
            if (!userData.first_name && cleanFirst) updates.first_name = cleanFirst;
            if (!userData.last_name && cleanLast) updates.last_name = cleanLast;
            if (!userData.avatar_url && params.avatarUrl) updates.avatar_url = params.avatarUrl;

            if (Object.keys(updates).length > 0) {
                let { data: updated, error: updateErr } = await supabase
                    .from('users')
                    .update(updates)
                    .eq('id', userData.id)
                    .select()
                    .single();
                if (updateErr && /column .* does not exist/i.test(updateErr.message || '')) {
                    delete updates[providerColumn];
                    delete updates.auth_provider;
                    if (Object.keys(updates).length > 0) {
                        const retry = await supabase.from('users').update(updates).eq('id', userData.id).select().single();
                        updated = retry.data;
                    }
                }
                if (updated) userData = updated;
            }
        }

        const registrationToken = jwt.sign(
            {
                userId: userData.id,
                ...(userData.phone ? { phone: userData.phone } : {}),
                ...(userData.email ? { email: userData.email } : {}),
                isRegistration: true,
            },
            JWT_SECRET,
            { expiresIn: '24h' },
        );

        const [{ data: merchantsData }, { data: courierData }] = await Promise.all([
            supabase.from('merchants').select('*').eq('user_id', userData.id),
            supabase.from('couriers').select('*').eq('user_id', userData.id).maybeSingle(),
        ]);
        const merchants = merchantsData || [];

        const requestedRole = params.role;
        if ((requestedRole === 'courier' || requestedRole === 'rider') && !courierData) {
            return {
                success: true,
                message: 'Social login verified. Complete courier registration.',
                isNewUser: true,
                registrationToken,
                data: userData,
            };
        }

        if (requestedRole === 'merchant' && (merchants.length === 0 || params.addStore)) {
            return {
                success: true,
                message: 'Social login verified. Complete store registration.',
                isNewUser: true,
                registrationToken,
                data: userData,
            };
        }

        if ((!requestedRole || requestedRole === 'consumer') && (!userData.first_name || !userData.last_name)) {
            return {
                success: true,
                message: 'Social login verified. Complete profile registration.',
                isNewUser: true,
                registrationToken,
                data: userData,
            };
        }

        const roles = ['consumer'];
        if (merchants.length > 0) roles.push('merchant');
        if (courierData) roles.push('courier');

        let primaryRole = userData.role || 'consumer';
        if (roles.includes('courier')) primaryRole = 'courier';
        else if (roles.includes('merchant')) primaryRole = 'merchant';

        const userToReturn = {
            ...userData,
            role: primaryRole,
            roles,
        };

        const token = this.generateAuthToken(userToReturn, merchants, Boolean(courierData));
        return {
            success: true,
            message: 'Authentication successful',
            isNewUser: false,
            token,
            registrationToken,
            data: {
                ...userToReturn,
                user: userToReturn,
                merchants,
                merchant: merchants[0] || undefined,
                courier: courierData || undefined,
            },
        };
    }

    async socialLoginWithApple(input: {
        identityToken: string;
        appleUserId?: string;
        email?: string;
        firstName?: string;
        lastName?: string;
        role?: string;
        addStore?: boolean;
    }) {
        try {
            const verified = await this.verifyAppleIdentityToken(input.identityToken);
            return await this.completeSocialSignIn({
                provider: 'apple',
                providerUserId: verified.sub || input.appleUserId || '',
                email: verified.email || input.email,
                firstName: input.firstName,
                lastName: input.lastName,
                role: input.role,
                addStore: input.addStore,
            });
        } catch (err: any) {
            return { success: false, message: err?.message || 'Apple sign-in verification failed' };
        }
    }

    async socialLoginWithGoogle(input: {
        idToken: string;
        role?: string;
        addStore?: boolean;
    }) {
        try {
            const verified = await this.verifyGoogleIdToken(input.idToken);
            return await this.completeSocialSignIn({
                provider: 'google',
                providerUserId: verified.sub,
                email: verified.email,
                firstName: verified.firstName,
                lastName: verified.lastName,
                avatarUrl: verified.avatarUrl,
                role: input.role,
                addStore: input.addStore,
            });
        } catch (err: any) {
            return { success: false, message: err?.message || 'Google sign-in verification failed' };
        }
    }
}
