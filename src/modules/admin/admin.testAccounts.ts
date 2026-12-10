/**
 * Known sandbox / QA accounts that must never inflate live finance totals.
 * Keep IDs authoritative; name matchers are a safety net for renamed rows.
 */

export const TEST_MERCHANT_IDS = new Set<string>([
  // Cluckin Bell (and Marian variant)
  '40aa698e-9baa-4f9f-81c0-5cd07e1fcbc1',
  '8fe4fbfe-10cc-49c4-a3b4-7b2fb2f066c5',
]);

export const TEST_COURIER_IDS = new Set<string>([
  // Daniel Ogarekpe
  '6d03ac99-70cf-4f65-8e37-9bdcafabf8c6',
]);

const TEST_MERCHANT_NAME = /cluckin\s*bell/i;
const TEST_COURIER_NAME = /daniel\s*ogarekpe/i;

export function isTestMerchant(id?: string | null, name?: string | null): boolean {
  if (id && TEST_MERCHANT_IDS.has(id)) return true;
  if (name && TEST_MERCHANT_NAME.test(String(name))) return true;
  return false;
}

export function isTestCourier(id?: string | null, name?: string | null): boolean {
  if (id && TEST_COURIER_IDS.has(id)) return true;
  if (name && TEST_COURIER_NAME.test(String(name))) return true;
  return false;
}

/** True when an order should be excluded from live commission / wallet aggregates. */
export function isTestFinanceOrder(args: {
  merchantId?: string | null;
  merchantName?: string | null;
  courierId?: string | null;
  courierName?: string | null;
}): boolean {
  return (
    isTestMerchant(args.merchantId, args.merchantName) ||
    isTestCourier(args.courierId, args.courierName)
  );
}
