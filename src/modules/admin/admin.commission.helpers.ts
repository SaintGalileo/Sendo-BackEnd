export interface OrderCommissionInput {
    id?: string;
    order_number?: string | null;
    status?: string | null;
    order_status?: string | null;
    payment_status?: string | null;
    payment_method?: string | null;
    total_price?: number | string | null;
    total_amount?: number | string | null;
    subtotal?: number | string | null;
    merchant_subtotal?: number | string | null;
    delivery_fee?: number | string | null;
    courier_earning?: number | string | null;
    platform_commission?: number | string | null;
    courier_id?: string | null;
    merchant_id?: string | null;
    created_at?: string | null;
}

export interface OrderCommissionBreakdown {
    subtotal: number;
    merchantSubtotal: number;
    deliveryFee: number;
    totalAmount: number;
    vendorPayout: number;
    courierPayout: number;
    vendorCommission: number;
    courierCommission: number;
    totalCommission: number;
}

export interface CommissionSummary {
    ordersCount: number;
    vendorCommission: number;
    courierCommission: number;
    totalCommission: number;
    avgCommissionPerOrder: number;
    grossSales: number;
    totalDeliveryFees: number;
    totalVendorPayouts: number;
    totalCourierPayouts: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number => {
    const parsed = Number(v ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Computes Sendo's per-order take (customer-paid; not a fee charged to vendors or couriers).
 *
 * - Item markup (`vendorCommission`): customer items `subtotal` minus `merchant_subtotal`
 *   (only when `merchant_subtotal > 0`). Vendors are paid `merchant_subtotal` in full.
 * - Delivery margin (`courierCommission`): `platform_commission` when stamped at settlement,
 *   otherwise `delivery_fee - courier_payout` when a courier/payout is attached.
 *   Couriers are paid their share of the delivery fee; this is Sendo's remainder.
 */
export function computeOrderCommission(
    order: OrderCommissionInput,
    fallbackCourierEarningFn?: (deliveryFee: number) => number,
): OrderCommissionBreakdown {
    const totalAmount = round2(Math.max(0, num(order.total_amount ?? order.total_price)));
    const deliveryFee = round2(Math.max(0, num(order.delivery_fee)));
    const rawSubtotal = num(order.subtotal);
    const subtotal = round2(
        rawSubtotal > 0 ? rawSubtotal : Math.max(0, totalAmount - deliveryFee),
    );

    const rawMerchantSubtotal = num(order.merchant_subtotal);
    const hasMerchantSubtotal =
        order.merchant_subtotal !== null &&
        order.merchant_subtotal !== undefined &&
        rawMerchantSubtotal > 0;

    const vendorCommission =
        hasMerchantSubtotal && subtotal > rawMerchantSubtotal
            ? round2(subtotal - rawMerchantSubtotal)
            : 0;
    const vendorPayout = round2(hasMerchantSubtotal ? rawMerchantSubtotal : subtotal);

    const storedCourierEarning = num(order.courier_earning);
    const hasCourier = Boolean(order.courier_id) || storedCourierEarning > 0;

    let courierPayout = 0;
    let courierCommission = 0;

    if (order.platform_commission !== null && order.platform_commission !== undefined) {
        courierCommission = round2(Math.max(0, num(order.platform_commission)));
        courierPayout =
            storedCourierEarning > 0
                ? round2(storedCourierEarning)
                : round2(Math.max(0, deliveryFee - courierCommission));
    } else if (hasCourier && deliveryFee > 0) {
        courierPayout =
            storedCourierEarning > 0
                ? round2(storedCourierEarning)
                : round2(
                      Math.max(
                          0,
                          fallbackCourierEarningFn
                              ? fallbackCourierEarningFn(deliveryFee)
                              : deliveryFee * 0.8,
                      ),
                  );
        courierCommission = round2(Math.max(0, deliveryFee - courierPayout));
    } else if (storedCourierEarning > 0) {
        courierPayout = round2(storedCourierEarning);
        courierCommission = 0;
    }

    const totalCommission = round2(vendorCommission + courierCommission);

    return {
        subtotal,
        merchantSubtotal: round2(rawMerchantSubtotal),
        deliveryFee,
        totalAmount,
        vendorPayout,
        courierPayout,
        vendorCommission,
        courierCommission,
        totalCommission,
    };
}

export function summarizeOrderCommissions(
    orders: OrderCommissionInput[],
    fallbackCourierEarningFn?: (deliveryFee: number) => number,
): CommissionSummary {
    let vendorCommission = 0;
    let courierCommission = 0;
    let grossSales = 0;
    let totalDeliveryFees = 0;
    let totalVendorPayouts = 0;
    let totalCourierPayouts = 0;

    for (const order of orders) {
        const b = computeOrderCommission(order, fallbackCourierEarningFn);
        vendorCommission += b.vendorCommission;
        courierCommission += b.courierCommission;
        grossSales += b.totalAmount;
        totalDeliveryFees += b.deliveryFee;
        totalVendorPayouts += b.vendorPayout;
        totalCourierPayouts += b.courierPayout;
    }

    const ordersCount = orders.length;
    const totalCommission = round2(vendorCommission + courierCommission);
    return {
        ordersCount,
        vendorCommission: round2(vendorCommission),
        courierCommission: round2(courierCommission),
        totalCommission,
        avgCommissionPerOrder: ordersCount > 0 ? round2(totalCommission / ordersCount) : 0,
        grossSales: round2(grossSales),
        totalDeliveryFees: round2(totalDeliveryFees),
        totalVendorPayouts: round2(totalVendorPayouts),
        totalCourierPayouts: round2(totalCourierPayouts),
    };
}
