import { supabase } from '../../config/supabase';
import { messaging } from '../../config/firebase';

// 
export class NotificationsService {
    async getNotifications(userId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('notifications')
            .select('*', { count: 'exact' })
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async markAsRead(userId: string, notificationIds: string[]) {
        if (!notificationIds || notificationIds.length === 0) return true;

        const { error } = await supabase
            .from('notifications')
            .update({ is_read: true })
            .in('id', notificationIds)
            .eq('user_id', userId);

        if (error) throw new Error(error.message);
        return true;
    }

    async registerDeviceToken(userId: string, token: string, deviceType: string = 'unknown') {
        const { data, error } = await supabase
            .from('users')
            .update({
                fcm_token: token,
            })
            .eq('id', userId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async updateUserFcmToken(userId: string, token: string) {
        const { data, error } = await supabase
            .from('users')
            .update({ fcm_token: token })
            .eq('id', userId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    /**
     * Records one push attempt against an order so admins can see who was told what.
     * Only runs when the payload carries an orderId, and never throws.
     */
    private async logOrderPush(
        recipientType: 'user' | 'courier' | 'merchant',
        recipientId: string,
        title: string,
        body: string,
        data: any,
        delivered: boolean,
    ) {
        const orderId = data?.orderId ?? data?.order_id;
        if (!orderId) return;
        try {
            await supabase.from('order_notification_logs').insert([
                {
                    order_id: String(orderId),
                    recipient_type: recipientType,
                    recipient_id: String(recipientId),
                    title,
                    body,
                    status: delivered ? 'sent' : 'failed',
                },
            ]);
        } catch (err: any) {
            console.warn('[Push] Could not write the order notification log:', err?.message || err);
        }
    }

    async sendPushNotification(userId: string, title: string, body: string, data?: any) {
        const response = await this.deliverPushToUser(userId, title, body, data);
        await this.logOrderPush('user', userId, title, body, data, response !== null);
        return response;
    }

    async sendPushNotificationToCourier(courierId: string, title: string, body: string, data?: any) {
        const response = await this.deliverPushToCourier(courierId, title, body, data);
        await this.logOrderPush('courier', courierId, title, body, data, response !== null);
        return response;
    }

    async sendPushNotificationToMerchant(merchantId: string, title: string, body: string, data?: any) {
        const response = await this.deliverPushToMerchant(merchantId, title, body, data);
        await this.logOrderPush('merchant', merchantId, title, body, data, response !== null);
        return response;
    }

    private async deliverPushToUser(userId: string, title: string, body: string, data?: any) {
        try {
            // 1. Get user's FCM token
            const { data: user, error } = await supabase
                .from('users')
                .select('fcm_token')
                .eq('id', userId)
                .single();

            if (error || !user?.fcm_token) {
                console.warn(`[Push] No FCM token found for user ${userId}`);
                return null;
            }

            // 2. Prepare message (FCM requires all data values to be strings)
            const stringifiedData: Record<string, string> = {};
            if (data && typeof data === 'object') {
                for (const [k, v] of Object.entries(data)) {
                    if (v !== undefined && v !== null) {
                        stringifiedData[k] = typeof v === 'string' ? v : JSON.stringify(v);
                    }
                }
            }

            const message = {
                notification: {
                    title,
                    body,
                },
                data: stringifiedData,
                apns: {
                    headers: {
                        'apns-push-type': 'alert',
                        'apns-priority': '10',
                    },
                    payload: {
                        aps: {
                            sound: 'default',
                            badge: 1,
                            contentAvailable: true,
                        },
                    },
                },
                token: user.fcm_token,
            };

            // 3. Send via Firebase
            const response = await messaging.send(message);
            console.log(`[Push] Successfully sent message to user ${userId}:`, response);

            // 4. Optionally log to notifications table (internal history)
            await supabase.from('notifications').insert([{
                user_id: userId,
                title,
                message: body,
                type: 'push',
                is_read: false
            }]);

            return response;
        } catch (error: any) {
            console.error(`[Push] Error sending push notification to user ${userId}:`, error.message);
            return null;
        }
    }

    async registerMerchantPushId(merchantId: string, pushId: string) {
        const { data, error } = await supabase
            .from('merchants')
            .update({ push_id: pushId })
            .eq('id', merchantId)
            .select()
            .single();

        if (error) {
            console.warn('[registerMerchantPushId] Update error:', error.message);
            throw new Error(error.message);
        }
        return data;
    }

    async registerCourierPushId(courierId: string, pushId: string) {
        const { data, error } = await supabase
            .from('couriers')
            .update({ push_id: pushId })
            .eq('id', courierId)
            .select()
            .single();

        if (error) {
            console.warn('[registerCourierPushId] Update error:', error.message);
            throw new Error(error.message);
        }
        return data;
    }

    private async deliverPushToCourier(courierId: string, title: string, body: string, data?: any) {
        try {
            // 1. Fetch push_id and user_id from couriers table
            const { data: courier, error: cErr } = await supabase
                .from('couriers')
                .select('push_id, user_id')
                .eq('id', courierId)
                .single();

            if (cErr || !courier) {
                console.warn(`[Push to Courier] Courier ${courierId} not found:`, cErr?.message);
                return null;
            }

            let pushToken = courier.push_id;

            // Fallback to courier user's fcm_token if courier.push_id is not set
            if (!pushToken && courier.user_id) {
                const { data: user } = await supabase
                    .from('users')
                    .select('fcm_token')
                    .eq('id', courier.user_id)
                    .single();
                pushToken = user?.fcm_token;
            }

            if (!pushToken) {
                console.warn(`[Push to Courier] No push_id or FCM token found for courier ${courierId}`);
                return null;
            }

            // 2. Prepare stringified data for FCM
            const fcmData: Record<string, string> = {
                courierId: String(courierId),
            };
            if (data && typeof data === 'object') {
                Object.keys(data).forEach(k => {
                    if (data[k] !== undefined && data[k] !== null) {
                        fcmData[k] = String(data[k]);
                    }
                });
            }

            // 3. Send message via Firebase
            const message = {
                notification: {
                    title,
                    body,
                },
                data: fcmData,
                apns: {
                    headers: {
                        'apns-push-type': 'alert',
                        'apns-priority': '10',
                    },
                    payload: {
                        aps: {
                            sound: 'default',
                            badge: 1,
                            contentAvailable: true,
                        },
                    },
                },
                token: pushToken,
            };

            const response = await messaging.send(message);
            console.log(`[Push to Courier] Successfully sent message to courier ${courierId}:`, response);
            return response;
        } catch (error: any) {
            console.error(`[Push to Courier] Error sending push notification to courier ${courierId}:`, error.message);
            return null;
        }
    }

    private async deliverPushToMerchant(merchantId: string, title: string, body: string, data?: any) {
        try {
            // 1. Fetch push_id and user_id from merchants table
            const { data: store, error: sErr } = await supabase
                .from('merchants')
                .select('push_id, user_id, name')
                .eq('id', merchantId)
                .single();

            if (sErr || !store) {
                console.warn(`[Push to Merchant] Store ${merchantId} not found:`, sErr?.message);
                return null;
            }

            let pushToken = store.push_id;

            // Fallback to merchant owner's user fcm_token if merchant.push_id is not set
            if (!pushToken && store.user_id) {
                const { data: user } = await supabase
                    .from('users')
                    .select('fcm_token')
                    .eq('id', store.user_id)
                    .single();
                pushToken = user?.fcm_token;
            }

            if (!pushToken) {
                console.warn(`[Push to Merchant] No push_id or FCM token found for store ${merchantId} (${store.name})`);
                return null;
            }

            // 2. Prepare stringified data for FCM
            const fcmData: Record<string, string> = {
                merchantId: String(merchantId),
            };
            if (data && typeof data === 'object') {
                Object.keys(data).forEach(k => {
                    if (data[k] !== undefined && data[k] !== null) {
                        fcmData[k] = String(data[k]);
                    }
                });
            }

            // 3. Prepare high-priority message for Android (channel order-alerts) & iOS
            const buildMessage = (targetToken: string) => ({
                notification: {
                    title,
                    body,
                },
                data: fcmData,
                android: {
                    priority: 'high' as const,
                    notification: {
                        channelId: 'order-alerts',
                        sound: 'order',
                        defaultSound: false,
                        priority: 'max' as const,
                        visibility: 'public' as const,
                    },
                },
                apns: {
                    headers: {
                        'apns-priority': '10',
                    },
                    payload: {
                        aps: {
                            sound: 'order.wav',
                            badge: 1,
                            contentAvailable: true,
                        },
                    },
                },
                token: targetToken,
            });

            // 4. Send via Firebase
            let response = null;
            try {
                response = await messaging.send(buildMessage(pushToken));
                console.log(`[Push to Merchant] Successfully sent push notification to store ${store.name} (${merchantId}):`, response);
            } catch (primaryErr: any) {
                console.warn(`[Push to Merchant] Primary token failed: ${primaryErr.message}`);
                // Try fallback to user's fcm_token if different
                if (store.user_id) {
                    const { data: user } = await supabase
                        .from('users')
                        .select('fcm_token')
                        .eq('id', store.user_id)
                        .single();
                    if (user?.fcm_token && user.fcm_token !== pushToken) {
                        try {
                            response = await messaging.send(buildMessage(user.fcm_token));
                            console.log(`[Push to Merchant] Fallback token succeeded:`, response);
                        } catch (fallbackErr: any) {
                            console.error(`[Push to Merchant] Fallback token failed: ${fallbackErr.message}`);
                        }
                    }
                }
            }

            // 5. Optionally log to notifications table
            if (store.user_id) {
                await supabase.from('notifications').insert([{
                    user_id: store.user_id,
                    title,
                    message: body,
                    type: 'merchant_push',
                    is_read: false
                }]);
            }

            return response;
        } catch (error: any) {
            console.error(`[Push to Merchant] Error sending notification to merchant ${merchantId}:`, error.message);
            return null;
        }
    }
}

