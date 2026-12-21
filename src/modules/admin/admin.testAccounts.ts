/**
 * Known sandbox / QA accounts that must never inflate live finance or dashboard metrics.
 * Keep IDs authoritative; name matchers and DB `is_test` are safety nets.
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

export const TEST_MERCHANT_ID_LIST = [...TEST_MERCHANT_IDS];
export const TEST_COURIER_ID_LIST = [...TEST_COURIER_IDS];

/** PostgREST `in` / `not.in` list literal, e.g. `(uuid1,uuid2)`. */
export function postgrestInList(ids: Iterable<string>): string {
  return `(${[...ids].join(',')})`;
}

const TEST_MERCHANT_NAME = /cluckin\s*bell/i;
const TEST_COURIER_NAME = /daniel\s*ogarekpe/i;

export function isTestMerchant(
  id?: string | null,
  name?: string | null,
  isTestFlag?: boolean | null,
): boolean {
  if (isTestFlag === true) return true;
  if (id && TEST_MERCHANT_IDS.has(id)) return true;
  if (name && TEST_MERCHANT_NAME.test(String(name))) return true;
  return false;
}

export function isTestCourier(
  id?: string | null,
  name?: string | null,
  isTestFlag?: boolean | null,
): boolean {
  if (isTestFlag === true) return true;
  if (id && TEST_COURIER_IDS.has(id)) return true;
  if (name && TEST_COURIER_NAME.test(String(name))) return true;
  return false;
}

/** True when an order should be excluded from live commission / wallet / dashboard aggregates. */
export function isTestFinanceOrder(args: {
  merchantId?: string | null;
  merchantName?: string | null;
  merchantIsTest?: boolean | null;
  courierId?: string | null;
  courierName?: string | null;
  courierIsTest?: boolean | null;
}): boolean {
  return (
    isTestMerchant(args.merchantId, args.merchantName, args.merchantIsTest) ||
    isTestCourier(args.courierId, args.courierName, args.courierIsTest)
  );
}

/** Exclude known test merchants from an orders-style query (`merchant_id` column). */
export function excludeTestMerchants(query: any): any {
  if (TEST_MERCHANT_ID_LIST.length === 0) return query;
  return query.not('merchant_id', 'in', postgrestInList(TEST_MERCHANT_ID_LIST));
}

/** Exclude known test couriers from an orders-style query (`courier_id` column). */
export function excludeTestCouriers(query: any): any {
  if (TEST_COURIER_ID_LIST.length === 0) return query;
  return query.not('courier_id', 'in', postgrestInList(TEST_COURIER_ID_LIST));
}
