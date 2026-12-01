import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import artworks from '../artworks.js';

process.env.DATABASE_URL = 'postgres://local-payment-expiry:unused@127.0.0.1:1/payment_expiry_test';
const { createPostgresStore } = await import('../data/inventory-postgres-store.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
for (const file of ['001_initial_schema.sql', '002_refund_required_payment_status.sql']) {
  await db.exec(await fs.readFile(path.join(root, 'db/migrations', file), 'utf8'));
}
const catalog = artworks.filter(item => item.availability === 'Available' && item.price).slice(0, 5);
assert.equal(catalog.length, 5, 'the local fixture has enough unique originals for independent cases');
const store = createPostgresStore({
  query: db.query.bind(db),
  transaction: work => db.transaction(tx => work(tx)),
  catalog,
  fixtureConfig: { enabled: false }
});
const customer = { name: 'Synthetic Buyer', email: 'buyer@example.invalid', country: 'India' };

async function createOrder(index, requestId) {
  const item = catalog[index];
  const result = await store.createCartOrder({
    customer,
    items: [{ inventoryCode: item.inventoryCode, purchaseType: 'original', quantity: 1 }],
    clientRequestId: requestId
  });
  assert.equal(result.success, true, `order ${requestId} is created`);
  return { order: result.order, code: item.inventoryCode };
}

async function forceExpiredHold(orderId, code) {
  await db.query(`UPDATE inventory SET reserved_until=clock_timestamp()-interval '1 second'
    WHERE inventory_code=$1 AND reserved_order_id=$2`, [code, orderId]);
}

async function paymentStatus(orderId) {
  const result = await db.query('SELECT payment_status, razorpay_payment_id, order_data FROM orders WHERE order_id=$1', [orderId]);
  return result.rows[0];
}

try {
  await store.initializeInventory();

  // Capture while the database-clock reservation is still active fulfills normally.
  const beforeExpiry = await createOrder(0, 'expiry-before');
  const confirmed = await store.updateOrderPaymentStatus(beforeExpiry.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_before',
    eventId: 'evt_expiry_before', eventType: 'payment.captured'
  });
  assert.equal(confirmed.success, true);
  assert.equal(confirmed.order.paymentStatus, 'confirmed');
  assert.equal((await store.getArtworkInventory(beforeExpiry.code)).status, 'Sold');

  const duplicateFirstCapture = await store.updateOrderPaymentStatus(beforeExpiry.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_before',
    eventId: 'evt_expiry_before', eventType: 'payment.captured'
  });
  assert.equal(duplicateFirstCapture.success, true);
  assert.equal(duplicateFirstCapture.duplicate, true, 'same captured payment delivery is idempotent');

  const additionalCapture = await store.updateOrderPaymentStatus(beforeExpiry.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_before_additional',
    eventId: 'evt_expiry_before_additional', eventType: 'payment.captured'
  });
  assert.equal(additionalCapture.success, true);
  assert.equal(additionalCapture.order.paymentStatus, 'refund_required');
  assert.equal(additionalCapture.order.reconciliationReason, 'multiple_captured_payments');
  assert.equal(additionalCapture.order.razorpayPaymentId, 'pay_expiry_before',
    'the first confirmed payment remains the canonical payment reference');
  assert.deepEqual(additionalCapture.order.capturedPaymentIds,
    ['pay_expiry_before', 'pay_expiry_before_additional'],
    'each distinct captured payment is durably represented');
  assert.equal((await store.getArtworkInventory(beforeExpiry.code)).status, 'Sold',
    'additional capture does not release or resell the confirmed artwork');

  const duplicateAdditionalCapture = await store.updateOrderPaymentStatus(beforeExpiry.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_before_additional',
    eventId: 'evt_expiry_before_additional', eventType: 'payment.captured'
  });
  assert.equal(duplicateAdditionalCapture.success, true);
  assert.equal(duplicateAdditionalCapture.duplicate, true);
  assert.equal(duplicateAdditionalCapture.order.reconciliationReason, 'multiple_captured_payments');

  const originalCaptureRetry = await store.updateOrderPaymentStatus(beforeExpiry.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_before',
    eventId: 'evt_expiry_before', eventType: 'payment.captured'
  });
  assert.equal(originalCaptureRetry.success, true);
  assert.equal(originalCaptureRetry.duplicate, true);
  assert.equal(originalCaptureRetry.order.paymentStatus, 'refund_required',
    'a later original-capture retry cannot clear the additional-capture exception');
  assert.equal(originalCaptureRetry.order.reconciliationReason, 'multiple_captured_payments');
  assert.equal(originalCaptureRetry.order.razorpayPaymentId, 'pay_expiry_before');
  assert.equal((await store.getArtworkInventory(beforeExpiry.code)).status, 'Sold');

  // No cleanup is called between expiring the hold and recording the capture.
  const late = await createOrder(1, 'expiry-late');
  await forceExpiredHold(late.order.orderId, late.code);
  const lateCapture = await store.updateOrderPaymentStatus(late.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_late',
    eventId: 'evt_expiry_late', eventType: 'payment.captured'
  });
  assert.equal(lateCapture.success, true, 'the authenticated capture is durably accepted for reconciliation');
  assert.equal(lateCapture.requiresRefund, true);
  assert.equal(lateCapture.order.paymentStatus, 'refund_required');
  assert.equal(lateCapture.order.reconciliationReason, 'capture_after_reservation_expiry');
  assert.deepEqual(lateCapture.order.capturedPaymentIds, ['pay_expiry_late']);
  const lateInventory = await store.getArtworkInventory(late.code);
  assert.equal(lateInventory.status, 'Available', 'late capture never consumes the expired artwork');
  assert.equal(lateInventory.reservationType, null);
  const lateRow = await paymentStatus(late.order.orderId);
  assert.equal(lateRow.payment_status, 'refund_required');
  assert.equal(lateRow.razorpay_payment_id, 'pay_expiry_late');
  assert.equal(lateRow.order_data.reconciliationReason, 'capture_after_reservation_expiry');

  const duplicateLate = await store.updateOrderPaymentStatus(late.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_late',
    eventId: 'evt_expiry_late', eventType: 'payment.captured'
  });
  assert.equal(duplicateLate.success, true);
  assert.equal(duplicateLate.duplicate, true);
  const lateEvents = await db.query('SELECT count(*)::int AS count FROM payment_events WHERE order_id=$1', [late.order.orderId]);
  assert.equal(lateEvents.rows[0].count, 1, 'duplicate webhook delivery leaves one financial event');
  assert.equal((await store.getArtworkInventory(late.code)).status, 'Available');

  // Expiry cleanup and capture serialize on the order row and converge to an exception state.
  const racing = await createOrder(2, 'expiry-race');
  await forceExpiredHold(racing.order.orderId, racing.code);
  const [cleanupResult, racingCapture] = await Promise.all([
    store.cleanExpiredReservations(),
    store.updateOrderPaymentStatus(racing.order.orderId, {
      paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_race',
      eventId: 'evt_expiry_race', eventType: 'payment.captured'
    })
  ]);
  void cleanupResult;
  assert.equal(racingCapture.success, true);
  assert.equal((await paymentStatus(racing.order.orderId)).payment_status, 'refund_required');
  assert.equal((await store.getArtworkInventory(racing.code)).status, 'Available');

  // A later buyer's reservation is never released or converted by the old capture.
  const reservedElsewhere = await createOrder(3, 'expiry-other-reserved-a');
  await forceExpiredHold(reservedElsewhere.order.orderId, reservedElsewhere.code);
  await store.cleanExpiredReservations();
  const laterReservation = await createOrder(3, 'expiry-other-reserved-b');
  const lateAgainstReservation = await store.updateOrderPaymentStatus(reservedElsewhere.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_other_reserved',
    eventId: 'evt_expiry_other_reserved', eventType: 'payment.captured'
  });
  assert.equal(lateAgainstReservation.order.paymentStatus, 'refund_required');
  const stillReserved = await store.getArtworkInventory(laterReservation.code);
  assert.equal(stillReserved.reservedOrderId, laterReservation.order.orderId);
  assert.equal(stillReserved.reservationType, 'checkout_hold');

  // A later buyer's completed sale is left untouched by the original late capture.
  const soldElsewhere = await createOrder(4, 'expiry-other-sold-a');
  await forceExpiredHold(soldElsewhere.order.orderId, soldElsewhere.code);
  await store.cleanExpiredReservations();
  const laterSale = await createOrder(4, 'expiry-other-sold-b');
  const laterConfirmed = await store.updateOrderPaymentStatus(laterSale.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_other_sold',
    eventId: 'evt_expiry_other_sold', eventType: 'payment.captured'
  });
  assert.equal(laterConfirmed.order.paymentStatus, 'confirmed');
  const lateAgainstSale = await store.updateOrderPaymentStatus(soldElsewhere.order.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_expiry_after_sale',
    eventId: 'evt_expiry_after_sale', eventType: 'payment.captured'
  });
  assert.equal(lateAgainstSale.order.paymentStatus, 'refund_required');
  const remainsSold = await store.getArtworkInventory(laterSale.code);
  assert.equal(remainsSold.status, 'Sold');
  assert.equal(remainsSold.orderId, laterSale.order.orderId);

  console.log('Payment reservation expiry tests passed (PGlite only; no external services).');
} finally {
  await db.close();
}
