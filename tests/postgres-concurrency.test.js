import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import pg from 'pg';
import artworks from '../artworks.js';
import { postgresConnectionOptions } from '../data/postgres-connection.js';

const { Pool } = pg;
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) {
  console.log('Skipped PostgreSQL multi-connection tests: TEST_DATABASE_URL is not configured.');
  process.exit(0);
}
const parsedTestUrl = new URL(testUrl);
const databaseName = decodeURIComponent(parsedTestUrl.pathname.replace(/^\//, ''));
if (!databaseName.toLowerCase().endsWith('_test') || /prod/i.test(databaseName) ||
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedTestUrl.hostname)) {
  throw new Error('Refusing destructive concurrency tests: TEST_DATABASE_URL must point to a loopback-only database whose name ends in _test.');
}

const schema = `shweta_test_${crypto.randomBytes(6).toString('hex')}`;
const connectionOptions = postgresConnectionOptions(testUrl);
const adminPool = new Pool(connectionOptions);
let scopedPool;

try {
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  scopedPool = new Pool({
    ...connectionOptions,
    options: `-c search_path=${schema}`,
    max: 8
  });
  for (const migrationFile of [
    '001_initial_schema.sql',
    '002_refund_required_payment_status.sql'
  ]) {
    const migration = await fs.readFile(new URL(`../db/migrations/${migrationFile}`, import.meta.url), 'utf8');
    await scopedPool.query(migration);
  }
  process.env.DATABASE_URL = testUrl;
  const { createPostgresStore } = await import('../data/inventory-postgres-store.js');
  const store = createPostgresStore({
    query: scopedPool.query.bind(scopedPool),
    transaction: async work => {
      const client = await scopedPool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    catalog: artworks
  });

  const customer = { name: 'Concurrency Test', email: 'concurrency@example.test', country: 'India' };
  const candidate = artworks.find(art => (!art.availability || art.availability === 'Available') && art.price && art.category !== 'Jewellery');
  assert.ok(candidate, 'catalog must contain a priced artwork for a race test');
  const code = candidate.inventoryCode.toUpperCase();
  const requests = ['race-a', 'race-b'].map(clientRequestId => store.createCartOrder({
    customer, items: [{ inventoryCode: code, purchaseType: 'original' }], clientRequestId
  }));
  const results = await Promise.all(requests);
  assert.equal(results.filter(result => result.success).length, 1, 'only one concurrent checkout may reserve a unique original');
  assert.equal(results.filter(result => result.statusCode === 409).length, 1, 'the other concurrent checkout must be rejected');

  const winner = results.find(result => result.success).order;

  const confirmations = await Promise.all([1, 2].map(() => store.updateOrderPaymentStatus(winner.orderId, {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_race_test',
    eventId: 'evt_race_test', eventType: 'payment.captured'
  })));
  assert.ok(confirmations.every(result => result.success), 'concurrent replay of one verified payment remains successful and idempotent');
  const eventCount = await scopedPool.query('SELECT count(*)::int AS count FROM payment_events WHERE event_id=$1', ['evt_race_test']);
  assert.equal(eventCount.rows[0].count, 1, 'concurrent payment replay records one event');
  assert.equal((await store.getArtworkInventory(code)).status, 'Sold', 'confirmed payment sells the reserved original once');

  const remaining = artworks.filter(art => (!art.availability || art.availability === 'Available') && art.price &&
    art.category !== 'Jewellery' && art.inventoryCode.toUpperCase() !== code);
  assert.ok(remaining.length > 1, 'catalog needs separate originals for duplicate and expiry scenarios');
  const duplicateCode = remaining[0].inventoryCode.toUpperCase();
  const duplicateRequests = await Promise.all([1, 2].map(() => store.createCartOrder({
    customer, items: [{ inventoryCode: duplicateCode, purchaseType: 'original' }], clientRequestId: 'same-request-id'
  })));
  assert.ok(duplicateRequests.every(result => result.success), 'concurrent retry with the same idempotency key returns success');
  assert.equal(new Set(duplicateRequests.map(result => result.order.orderId)).size, 1,
    'concurrent duplicate purchases with one request ID create one order');

  const expiryCode = remaining[1].inventoryCode.toUpperCase();
  const expiryOrder = await store.createCartOrder({
    customer, items: [{ inventoryCode: expiryCode, purchaseType: 'original' }], clientRequestId: 'expiry-request-id'
  });
  assert.equal(expiryOrder.success, true);
  await scopedPool.query(`UPDATE inventory SET reserved_until=now()-interval '1 second'
    WHERE inventory_code=$1 AND reserved_order_id=$2`, [expiryCode, expiryOrder.order.orderId]);
  const expired = await store.getArtworkInventory(expiryCode);
  assert.equal(expired.status, 'Available', 'expired checkout reservation is released');
  const expiredOrderStatus = await scopedPool.query(
    'SELECT payment_status FROM orders WHERE order_id=$1', [expiryOrder.order.orderId]);
  assert.equal(expiredOrderStatus.rows[0].payment_status, 'expired');
  const replacement = await store.createCartOrder({
    customer, items: [{ inventoryCode: expiryCode, purchaseType: 'original' }], clientRequestId: 'replacement-request-id'
  });
  assert.equal(replacement.success, true, 'a new purchaser may reserve an artwork after expiry');
  const latePayment = {
    paymentStatus: 'confirmed', razorpayPaymentId: 'pay_late_test',
    eventId: 'evt_late_test', eventType: 'payment.captured'
  };
  const lateCapture = await store.updateOrderPaymentStatus(expiryOrder.order.orderId, latePayment);
  assert.equal(lateCapture.success, true, 'a verified late capture is durably accepted for reconciliation');
  assert.equal(lateCapture.requiresRefund, true);
  assert.equal(lateCapture.order.paymentStatus, 'refund_required');
  assert.equal(lateCapture.order.reconciliationReason, 'capture_after_expired');
  assert.equal(lateCapture.order.razorpayPaymentId, 'pay_late_test');
  assert.deepEqual(lateCapture.order.capturedPaymentIds, ['pay_late_test']);
  assert.ok(lateCapture.order.capturedAt, 'the provider-confirmed capture timestamp is retained');
  assert.ok(lateCapture.order.refundRequiredAt, 'the reconciliation timestamp is retained');
  const lateReplay = await store.updateOrderPaymentStatus(expiryOrder.order.orderId, latePayment);
  assert.equal(lateReplay.success, true);
  assert.equal(lateReplay.duplicate, true, 'replaying the verified late capture is idempotent');
  assert.equal(lateReplay.order.paymentStatus, 'refund_required');
  const lateEventCount = await scopedPool.query(
    'SELECT count(*)::int AS count FROM payment_events WHERE event_id=$1', ['evt_late_test']);
  assert.equal(lateEventCount.rows[0].count, 1, 'late capture replay records one payment event');
  const persistedLateOrder = await scopedPool.query(
    'SELECT payment_status, razorpay_payment_id, order_data FROM orders WHERE order_id=$1',
    [expiryOrder.order.orderId]);
  assert.equal(persistedLateOrder.rows[0].payment_status, 'refund_required');
  assert.equal(persistedLateOrder.rows[0].razorpay_payment_id, 'pay_late_test');
  assert.deepEqual(persistedLateOrder.rows[0].order_data.capturedPaymentIds, ['pay_late_test']);
  assert.ok(persistedLateOrder.rows[0].order_data.capturedAt);
  assert.ok(persistedLateOrder.rows[0].order_data.refundRequiredAt);
  const protectedReplacement = await store.getArtworkInventory(expiryCode);
  assert.equal(protectedReplacement.status, 'Reserved',
    'the late capture cannot consume or release the replacement buyer artwork');
  assert.equal(protectedReplacement.reservationType, 'checkout_hold');
  assert.equal(protectedReplacement.reservedOrderId, replacement.order.orderId,
    'the late capture cannot release or steal the replacement reservation');
  assert.equal(protectedReplacement.originalQuantity, 0);
  console.log('PostgreSQL multi-connection concurrency and expiry tests passed.');
} finally {
  if (scopedPool) await scopedPool.end();
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await adminPool.end();
}
