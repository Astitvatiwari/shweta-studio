const PUBLIC_ORDER_FIELDS = Object.freeze([
  'orderId', 'orderType', 'artworkTitle', 'inventoryCode', 'requestedDimensions',
  'price', 'preparationTime', 'items', 'currency', 'subtotal', 'subtotalNumeric',
  'total', 'paymentStatus', 'status', 'quotationStatus', 'reservationExpiresAt',
  'shippingNotice', 'createdAt'
]);

export function publicOrder(order) {
  if (!order || typeof order !== 'object') return order;
  const result = {};
  for (const field of PUBLIC_ORDER_FIELDS) {
    if (Object.hasOwn(order, field)) result[field] = order[field];
  }
  return result;
}

export function publicOrderStatus(order) {
  const result = { success: true, status: order.paymentStatus };
  if (order.paymentStatus === 'refund_required') {
    result.refundScenario = order.reconciliationReason === 'multiple_captured_payments'
      ? 'additional_capture' : 'reservation_unavailable';
  }
  return result;
}
