import { supabase } from '../../config/supabase';
import { SocketService } from '../notifications/socket.service';

// Real-time tracking integrates heavily with WebSockets/Socket.io usually,
// For REST we just update a location table which can be polled.
export class TrackingService {
    private isCourierLocationsTableMissing(error: any): boolean {
        if (!error) return false;
        const message = `${error.message || ''}`.toLowerCase();
        return error.code === '42P01' || error.code === 'PGRST205' || message.includes('courier_locations');
    }

    async updateCourierLocation(userId: string, lat: number, lng: number) {
        // Fetch courier profile id
        const { data: profile, error: pError } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', userId)
            .single();

        if (pError || !profile) throw new Error('Courier profile not found');

        const updatedAt = new Date().toISOString();

        const { data, error } = await supabase
            .from('courier_locations')
            .upsert({
                courier_id: profile.id,
                lat,
                lng,
                updated_at: updatedAt
            }, { onConflict: 'courier_id' })
            .select()
            .single();

        let resultPayload: any = data;

        if (error) {
            if (this.isCourierLocationsTableMissing(error)) {
                console.warn('[TrackingService] courier_locations table missing; returning synthetic location response.');
                resultPayload = {
                    courier_id: profile.id,
                    lat,
                    lng,
                    updated_at: updatedAt,
                    fallback: true
                };
            } else {
                throw new Error(error.message);
            }
        }

        // Broadcast real-time courier coordinates to any consumer with an active order
        try {
            const { data: activeOrders } = await supabase
                .from('orders')
                .select('id, consumer_id')
                .eq('courier_id', profile.id)
                .in('status', ['accepted', 'preparing', 'ready_for_pickup', 'picked_up', 'on_the_way', 'on-the-way']);

            if (Array.isArray(activeOrders) && activeOrders.length > 0) {
                const socketService = SocketService.getInstance();
                for (const ord of activeOrders) {
                    if (ord?.consumer_id) {
                        socketService.emitToUser(ord.consumer_id, 'courier_location_updated', {
                            orderId: ord.id,
                            courierId: profile.id,
                            lat,
                            lng,
                            updated_at: updatedAt,
                        });
                    }
                }
            }
        } catch (socketErr: any) {
            console.warn('[TrackingService] Failed to emit realtime courier location:', socketErr?.message);
        }

        return resultPayload;
    }
}
