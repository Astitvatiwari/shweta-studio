-- Preserve provider-confirmed captures that cannot fulfill their reservation.
-- This is additive state-model evolution; do not edit an already-applied migration.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check CHECK (payment_status IN (
  'payment_pending', 'pending', 'demo_simulated', 'confirmed', 'failed', 'cancelled', 'expired',
  'refund_required'
));
