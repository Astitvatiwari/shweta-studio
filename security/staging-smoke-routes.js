export function isStagingSmokeRoute(method, pathname) {
  return (method === 'GET' && pathname === '/api/inventory') ||
    (method === 'POST' && pathname === '/api/checkout/quote');
}
