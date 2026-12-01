// Pure canonical artwork-to-inventory mapping shared by the PostgreSQL seed and local checks.
export function catalogRecord(art, calculatePreparationTime) {
  if (typeof calculatePreparationTime !== 'function') {
    throw new TypeError('calculatePreparationTime must be a function.');
  }

  const code = art.inventoryCode.trim().toUpperCase();
  const status = art.availability || 'Available';
  const reserved = status === 'Reserved';
  const item = {
    id: art.id,
    inventoryCode: code,
    slug: art.slug,
    title: art.title,
    category: art.category,
    medium: art.medium,
    price: art.price,
    initialAvailability: art.availability,
    originalQuantity: reserved ? 0 : 1,
    status,
    reservationType: reserved ? 'manual_studio' : null,
    reservedUntil: null,
    reservedOrderId: null,
    preparationTime: calculatePreparationTime(art),
    image: art.cardImage || art.images?.[0] || null,
    cardImage: art.cardImage || art.images?.[0] || null,
    soldAt: null,
    orderId: null,
    lastUpdated: new Date().toISOString()
  };
  return { code, item };
}
