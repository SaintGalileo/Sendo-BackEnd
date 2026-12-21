import assert from 'assert';
import dotenv from 'dotenv';
import { locationService } from '../modules/orders/location.service';

dotenv.config();

async function testDistance() {
    // 1. Single-leg fee & courier earning assertions
    await locationService.refreshPricing(true);
    assert.strictEqual(locationService.calculateDeliveryFee(7.55, 'bike'), 1900, '7.55km by bike at ₦250/km should be ₦1,900');
    assert.strictEqual(locationService.calculateCourierEarning(1900), 1710, '90% of ₦1,900 should be ₦1,710');
    assert.strictEqual(locationService.calculateDeliveryFee(1, 'bike'), 500, 'Short trips are held at the ₦500 minimum');

    // 2. Two-leg trip (courier -> merchant -> customer in Lagos)
    const courier = { lat: 6.4969, lng: 3.3553 }; // Surulere
    const merchant = { lat: 6.4547, lng: 3.3888 }; // Marina
    const consumer = { lat: 6.5244, lng: 3.3792 }; // Ikeja

    console.log('Testing Two-Leg Distance Calculation...');
    const twoLeg = await locationService.calculateTwoLegTrip(courier, merchant, consumer);
    console.log('- Two-Leg Result:', twoLeg);

    assert.strictEqual(twoLeg.includesPickupLeg, true, 'Two-leg trip should include pickup leg');
    assert.ok(twoLeg.pickupDistanceKm > 0, 'Pickup leg distance should be > 0');
    assert.ok(twoLeg.dropoffDistanceKm > 0, 'Dropoff leg distance should be > 0');
    assert.ok(
        Math.abs(twoLeg.totalDistanceKm - (twoLeg.pickupDistanceKm + twoLeg.dropoffDistanceKm)) <= 0.02,
        'Total distance should equal pickup + dropoff',
    );
    assert.ok(twoLeg.fee >= 500, 'Fee should be at least the ₦500 minimum');
    assert.strictEqual(
        twoLeg.courierEarning,
        Math.round(twoLeg.fee * 0.9 * 100) / 100,
        'Courier earning should be 90% of total fee',
    );

    // 3. Null courier location on a customer quote is dropoff only (no POS flat pickup)
    const singleLeg = await locationService.calculateTwoLegTrip(null, merchant, consumer);
    console.log('- Null Courier Fallback Result:', singleLeg);

    assert.strictEqual(singleLeg.includesPickupLeg, false, 'Fallback should not include pickup leg');
    assert.strictEqual(singleLeg.pickupDistanceKm, 0, 'Fallback pickup distance should be 0');
    assert.ok(singleLeg.fee <= twoLeg.fee, 'Single-leg fee should be <= two-leg fee');

    console.log('SUCCESS: All single-leg, two-leg, and fallback fee assertions passed.');
}

testDistance().catch((err) => {
    console.error('FAILURE:', err);
    process.exit(1);
});
