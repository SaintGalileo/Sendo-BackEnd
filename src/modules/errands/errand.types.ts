export type ErrandVehicleType = 'bike' | 'car';

export type ErrandOrderStatus =
    | 'DRAFT'
    | 'FEES_PAID'
    | 'COURIER_ASSIGNED'
    | 'AT_STORE'
    | 'BILL_SUBMITTED'
    | 'BASKET_PAID'
    | 'STORE_PAID'
    | 'IN_TRANSIT'
    | 'DELIVERED'
    | 'SETTLED'
    | 'CANCELLED_BEFORE_SHOP'
    | 'CANCELLED_UNPAID_BILL'
    | 'DISPUTED';

export type ErrandStopStatus =
    | 'PENDING'
    | 'AT_STORE'
    | 'BILL_SUBMITTED'
    | 'BASKET_PAID'
    | 'STORE_PAID'
    | 'RECEIPT_UPLOADED'
    | 'CANCELLED';

export interface ErrandShoppingItem {
    name: string;
    quantity?: string | number;
    notes?: string;
}

export interface CreateErrandStopInput {
    storeId?: string | null;
    storeName: string;
    storeAddress?: string;
    storeLat?: number;
    storeLng?: number;
    shoppingList: ErrandShoppingItem[];
}

export interface CreateErrandInput {
    vehicleType: ErrandVehicleType;
    deliveryAddress: string;
    deliveryLat?: number;
    deliveryLng?: number;
    notes?: string;
    paymentMethod: 'wallet' | 'paystack';
    stops: CreateErrandStopInput[];
}

export const ERRAND_PRICING = {
    BIKE_FEE_PER_STOP: 2000,
    CAR_FEE_PER_STOP: 3000,
    BASE_DELIVERY_FEE_BIKE: 2000,
    BASE_DELIVERY_FEE_CAR: 3000,
    EXTRA_STOP_DELIVERY_FEE: 500,
    SERVICE_FEE_RATE: 0.10,
    SERVICE_FEE_CAP: 5000,
    COURIER_DELIVERY_CUT_RATE: 0.90,
    UNPAID_BILL_REMINDER_MINUTES: 5,
    UNPAID_BILL_CANCEL_MINUTES: 10,
    UNPAID_BILL_COURIER_COMPENSATION_RATE: 1.0, // 100% of errand_fee
    COURIER_SETTLEMENT_HOLD_HOURS: 24,
} as const;

export const isErrandAutoTransferEnabled = (): boolean =>
    process.env.ERRAND_AUTO_TRANSFER_ENABLED === 'true';
