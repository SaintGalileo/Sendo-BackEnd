import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { supabase } from '../../config/supabase';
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

export class AuthService {
    private readonly allowedMerchantTypes = COMMERCIAL_MERCHANT_TYPES;
    async sendOTP(phone: string): Promise<{ success: boolean; message: string }> {
        // Generate a 6-digit random OTP
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        const { error } = await supabase.from('otps').insert([
            {
                phone,
                otp_code: otpCode,
                expires_at: expiresAt.toISOString(),
            },
        ]);

        if (error) {
            console.error('Error storing OTP:', error);
            return { success: false, message: 'Failed to generate OTP' };
        }

        // Termii Integration
        try {
            if (TERMII_API_KEY) {
                const cleanPhone = phone.startsWith('+') ? phone.substring(1) : phone;
                const response = await axios.post(TERMII_URL, {
                    to: cleanPhone,
                    from: TERMII_SENDER_ID,
                    sms: `Your Sendo verification code is ${otpCode}. Valid for 10 minutes.`,
                    type: 'plain',
                    channel: 'dnd',
                    api_key: TERMII_API_KEY,
                });
                console.log(`[AUTH] OTP sent via Termii to ${phone}:`, response.data);
                return { success: true, message: 'OTP sent successfully via SMS' };
            } else {
                if (process.env.NODE_ENV === 'production') {
                    console.error('[AUTH] TERMII_API_KEY is missing in production. OTP was not sent.');
                    return { success: false, message: 'SMS provider is not configured' };
                }
                // Local development only: the code is written to the server log, never to the API response.
                console.warn('[AUTH] Missing TERMII_API_KEY (dev). OTP not sent.');
                console.log(`[AUTH] DEV OTP for ${phone}: ${otpCode}`);
                return { success: true, message: 'OTP generated (development mode, see server log)' };
            }
        } catch (err: any) {
            console.error('Termii API Error:', err.response?.data || err.message);
            return { success: false, message: 'Failed to send SMS via Termii' };
        }
    }

    async verifyOTP(phone: string, otpCode: string, role?: string, addStore?: boolean): Promise<{ success: boolean; message: string; data?: any; token?: string; isNewUser?: boolean; registrationToken?: string }> {
        // Only a real, unexpired OTP from the otps table is accepted.
        const { data: otpRow, error: otpError } = await supabase
            .from('otps')
            .select('*')
            .eq('phone', phone)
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

        // Check if user exists
        let { data: userData, error: userError } = await supabase
            .from('users')
            .select('*')
            .eq('phone', phone)
            .single();

        // Mark OTP as used so it cannot be replayed
        await supabase.from('otps').update({ is_verified: true }).eq('id', otpData.id);

        const registrationToken = jwt.sign(
            { phone, isRegistration: true },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        if (userError && userError.code === 'PGRST116') {
            // User doesn't exist, requires registration
            return { success: true, message: 'OTP correct. New user registration required.', isNewUser: true, registrationToken };
        } else if (userError) {
            console.error('Error fetching user:', userError);
            return { success: false, message: 'Authentication error' };
        }

        // Fetch merchant sub-profiles (multi-merchant support).
        const { data: merchantRows } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userData.id);
        const merchants = merchantRows || [];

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

    private verifyRegistrationToken(registrationToken: string): { phone: string } | null {
        try {
            // ignoreExpiration: registration tokens only prove phone ownership — no security
            // benefit to enforcing expiry, it just causes user-facing failures mid-form.
            const decoded = jwt.verify(registrationToken, JWT_SECRET, { ignoreExpiration: true }) as any;
            if (!decoded.isRegistration || !decoded.phone) return null;
            return { phone: decoded.phone };
        } catch (error: any) {
            return null;
        }
    }

    private generateAuthToken(userData: any, merchants: any[] = []) {
        const roles = ['consumer'];
        if (merchants.length > 0) roles.push('merchant');
        const primaryRole = roles.includes('merchant') ? 'merchant' : (userData.role || 'consumer');
        return jwt.sign(
            {
                id: userData.id,
                phone: userData.phone,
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
            { phone: userData.phone, isRegistration: true },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        return {
            success: true,
            message: 'Registration token refreshed',
            registrationToken
        };
    }

    async registerConsumer(registrationToken: string, firstName: string, lastName: string, email?: string): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const decoded = this.verifyRegistrationToken(registrationToken);
        if (!decoded) return { success: false, message: 'Invalid registration token. Please verify your phone number again.' };

        // Check if user already exists
        const { data: existingUser } = await supabase
            .from('users')
            .select('*')
            .eq('phone', decoded.phone)
            .maybeSingle();

        let userData;
        if (existingUser) {
            const { data, error } = await supabase
                .from('users')
                .update({ first_name: firstName, last_name: lastName, email })
                .eq('id', existingUser.id)
                .select()
                .single();
            
            if (error) {
                console.error('Error updating consumer profile:', error);
                return { success: false, message: `Failed to update consumer: ${error.message}` };
            }
            userData = data;
        } else {
            const { data, error } = await supabase
                .from('users')
                .insert([{ phone: decoded.phone, first_name: firstName, last_name: lastName, email, role: 'consumer' }])
                .select()
                .single();
            
            if (error) {
                console.error('Error creating consumer profile:', error);
                return { success: false, message: `Failed to create consumer: ${error.message}` };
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
        if (!decoded) return { success: false, message: 'Invalid registration token. Please verify your phone number again.' };

        // 1. Get or Create User
        const { data: existingUser } = await supabase
            .from('users')
            .select('*')
            .eq('phone', decoded.phone)
            .maybeSingle();

        let userData;
        if (existingUser) {
            const { data, error } = await supabase
                .from('users')
                .update({ 
                    first_name: firstName, 
                    last_name: lastName, 
                    email,
                    role: existingUser.role === 'consumer' ? 'courier' : existingUser.role 
                })
                .eq('id', existingUser.id)
                .select()
                .single();
            if (error) return { success: false, message: `Failed to update user profile: ${error.message}` };
            userData = data;
        } else {
            const { data, error } = await supabase
                .from('users')
                .insert([{ phone: decoded.phone, first_name: firstName, last_name: lastName, email, role: 'courier' }])
                .select()
                .single();
            if (error) return { success: false, message: `Failed to create user profile: ${error.message}` };
            userData = data;
        }

        // 2. Upsert Courier sub-profile
        const { error: courierError } = await supabase
            .from('couriers')
            .upsert({ 
                user_id: userData.id, 
                vehicle_type: vehicleType,
                plate_number: plateNumber,
                date_of_birth: dob,
                name: courierName || `${firstName} ${lastName}`
            }, { onConflict: 'user_id' });

        if (courierError) {
            console.error('Error creating/updating courier sub-profile:', courierError);
            return { success: false, message: `Failed to save courier profile: ${courierError.message}` };
        }

        return { success: true, message: 'Courier registration successful', data: userData, token: this.generateAuthToken(userData) };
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
        preparationTime: string = '15-25',
        deliveryFee: number = 0,
        email?: string,
        categories?: string[],
        area?: string,
        serviceAreas?: Array<{ country?: string; state: string; city: string; area?: string }>
    ): Promise<{ success: boolean; message: string; data?: any; token?: string }> {
        const decoded = this.verifyRegistrationToken(registrationToken);
        if (!decoded) return { success: false, message: 'Invalid registration token. Please verify your phone number again.' };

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

        // 1. Get or Create User
        const { data: existingUser } = await supabase
            .from('users')
            .select('*')
            .eq('phone', decoded.phone)
            .maybeSingle();

        let userData;
        if (existingUser) {
            const { data, error } = await supabase
                .from('users')
                .update({ 
                    first_name: firstName, 
                    last_name: lastName, 
                    email,
                    role: existingUser.role === 'consumer' ? 'merchant' : existingUser.role
                })
                .eq('id', existingUser.id)
                .select()
                .single();
            if (error) return { success: false, message: `Failed to update user profile: ${error.message}` };
            userData = data;
        } else {
            const { data, error } = await supabase
                .from('users')
                .insert([{ phone: decoded.phone, first_name: firstName, last_name: lastName, email, role: 'merchant' }])
                .select()
                .single();
            if (error) return { success: false, message: `Failed to create user profile: ${error.message}` };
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
                    first_name: firstName,
                    last_name: lastName,
                    name: storeName,
                    type: primaryType,
                    categories: resolvedCategories,
                    status: 'unverified',
                    description,
                    phone: contactPhone || decoded.phone,
                    contact_email: contactEmail || email,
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
                    fulfillment_modes: isPickupOnly ? 'pickup' : 'delivery',
                    delivery_radius: deliveryRadius,
                    preparation_time: preparationTime,
                    delivery_fee: deliveryFee,
                },
            ])
            .select()
            .single();

        if (merchantError) {
            console.error('Error creating/updating merchant sub-profile:', merchantError);
            return { success: false, message: `Failed to save merchant profile: ${merchantError.message}` };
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

    async sendEmailOTP(email: string): Promise<{ success: boolean; message: string }> {
        // Generate 6-digit OTP
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        const { error } = await supabase.from('otps').insert([
            {
                email,
                otp_code: otpCode,
                expires_at: expiresAt.toISOString(),
            },
        ]);

        if (error) {
            console.error('Error storing Email OTP:', error);
            return { success: false, message: 'Failed to generate OTP' };
        }

        return await emailService.sendEmail(email, 'Sendo Verification Code', `
            <p>Your verification code is:</p>
            <h1 style="color: #4CAF50; font-size: 32px; letter-spacing: 5px; margin: 20px 0;">${otpCode}</h1>
            <p>This code is valid for 10 minutes. If you did not request this code, please ignore this email.</p>
        `);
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
}
