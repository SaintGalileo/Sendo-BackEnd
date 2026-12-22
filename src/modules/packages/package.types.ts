export type PackageDirection = 'send' | 'pickup_and_bring';
export type PackageVehicleType = 'bike' | 'bicycle' | 'car';
export type PackageSize = 'small' | 'medium' | 'large';

export type PackageOrderStatus =
    | 'DRAFT'
    | 'PAID'
    | 'COURIER_ASSIGNED'
    | 'AT_PICKUP'
    | 'PICKED_UP'
    | 'IN_TRANSIT'
    | 'DELIVERED'
    | 'SETTLED'
    | 'CANCELLED';

export interface CreatePackageInput {
    direction: PackageDirection;
    vehicleType?: PackageVehicleType;
    pickupAddress: string;
    pickupLat: number;
    pickupLng: number;
    pickupContactName: string;
    pickupContactPhone: string;
    dropoffAddress: string;
    dropoffLat: number;
    dropoffLng: number;
    dropoffContactName: string;
    dropoffContactPhone: string;
    packageDescription: string;
    packageSize?: PackageSize;
    isFragile?: boolean;
}

export const PACKAGE_PRICING = {
    FLAT_BASE_FEE: 1800,
    PER_KM_RATE: 100,
    PLATFORM_FEE_RATE: 0.10, // 10% platform fee, 90% to courier
} as const;
