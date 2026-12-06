import assert from 'node:assert/strict';
import fs from 'node:fs';
import { publicOrder, publicOrderStatus } from '../api/public-order.js';

const internalOrder = {
  orderId: 'ORD-PUBLIC-TEST',
  artworkTitle: 'Synthetic Artwork',
  inventoryCode: 'SS-TEST-001',
  paymentStatus: 'refund_required',
  status: 'quotation_pending',
  quotationStatus: 'quote_required',
  total: 'INR 1,000',
  razorpayOrderId: 'order_internal',
  razorpayPaymentId: 'pay_original',
  capturedPaymentIds: ['pay_original', 'pay_additional'],
  capturedAt: '2026-01-01T00:00:00.000Z',
  refundRequiredAt: '2026-01-01T00:01:00.000Z',
  reconciliationReason: 'multiple_captured_payments',
  customer: {
    name: 'Synthetic Customer', email: 'customer@example.invalid',
    phone: '+10000000000', address: 'Private address'
  }
};

const publicValue = publicOrder(internalOrder);
assert.equal(publicValue.orderId, internalOrder.orderId);
assert.equal(publicValue.artworkTitle, internalOrder.artworkTitle);
assert.equal(publicValue.total, internalOrder.total);
assert.equal(publicValue.status, 'quotation_pending', 'customer-safe order status survives public projection');
assert.equal(publicValue.quotationStatus, 'quote_required', 'quotation state survives public projection');
for (const field of [
  'razorpayOrderId', 'razorpayPaymentId', 'capturedPaymentIds', 'capturedAt',
  'refundRequiredAt', 'reconciliationReason', 'customer'
]) assert.equal(Object.hasOwn(publicValue, field), false, `${field} is not public`);

assert.equal(internalOrder.razorpayPaymentId, 'pay_original', 'sanitizing a response does not mutate stored order data');
assert.deepEqual(internalOrder.capturedPaymentIds, ['pay_original', 'pay_additional']);
assert.deepEqual(publicOrderStatus(internalOrder), {
  success: true, status: 'refund_required', refundScenario: 'additional_capture'
});
assert.deepEqual(publicOrderStatus({
  paymentStatus: 'refund_required', reconciliationReason: 'capture_after_reservation_expiry'
}), { success: true, status: 'refund_required', refundScenario: 'reservation_unavailable' });
assert.deepEqual(publicOrderStatus({ paymentStatus: 'confirmed' }), {
  success: true, status: 'confirmed'
});

const confirmationPage = fs.readFileSync(new URL('../order-confirmation.html', import.meta.url), 'utf8');
assert.match(confirmationPage, /expired or became unavailable/);
assert.match(confirmationPage, /additional payment for an order already recorded as confirmed/);
assert.match(confirmationPage, /a refund has not been confirmed/);
assert.doesNotMatch(confirmationPage, /reconciliationReason|multiple_captured_payments/);

console.log('Public order response sanitization and refund message tests passed.');
