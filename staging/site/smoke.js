const result = document.querySelector('#result');

async function showResponse(path, options) {
  result.textContent = 'Checking…';
  try {
    const response = await fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store' });
    const body = await response.json();
    result.textContent = JSON.stringify({ status: response.status, body }, null, 2);
  } catch {
    result.textContent = 'The staging API response could not be read.';
  }
}

document.querySelector('#inventory').addEventListener('click', () => {
  void showResponse('/api/inventory');
});

document.querySelector('#quotation').addEventListener('click', () => {
  void showResponse('/api/checkout/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      country: 'India',
      items: [{ inventoryCode: 'SS-STAGE-TEST-001', purchaseType: 'original', quantity: 1 }]
    })
  });
});

document.querySelector('#sign-out').addEventListener('click', async () => {
  try {
    await fetch('/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store'
    });
  } finally {
    window.location.replace('/');
  }
});
