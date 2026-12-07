(() => {
  const status = document.querySelector('#status');
  const button = document.querySelector('#google-signin');
  const clientId = document.querySelector('meta[name="google-client-id"]')?.content || '';
  const csrfToken = document.querySelector('meta[name="login-csrf-token"]')?.content || '';
  const allowedClientId = /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/;

  function show(message) {
    status.textContent = message;
  }

  if (!allowedClientId.test(clientId) || !/^[a-f0-9]{64}$/.test(csrfToken)) {
    show('Secure sign-in has not been configured yet.');
    return;
  }

  async function handleCredential(response) {
    if (!response || typeof response.credential !== 'string') {
      show('Google did not return a valid sign-in response. Please try again.');
      return;
    }
    show('Verifying your Google account…');
    try {
      const result = await fetch('/auth/google', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-SS-CSRF': csrfToken
        },
        body: JSON.stringify({ credential: response.credential, csrfToken })
      });
      const body = await result.json();
      if (!result.ok || body.success !== true || body.redirect !== '/index.html') {
        show('Access denied. Sign in with the authorized Google account.');
        return;
      }
      window.location.replace('/index.html');
    } catch {
      show('Sign-in could not be completed. Please try again.');
    }
  }

  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  script.async = true;
  script.onload = () => {
    if (!window.google?.accounts?.id) {
      show('Google sign-in could not be loaded.');
      return;
    }
    window.google.accounts.id.initialize({
      client_id: clientId,
      callback: handleCredential,
      auto_select: false,
      cancel_on_tap_outside: true
    });
    window.google.accounts.id.renderButton(button, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'signin_with',
      shape: 'rectangular',
      width: 320
    });
    show('Only the authorized Google account can continue.');
  };
  script.onerror = () => show('Google sign-in could not be loaded. Please try again later.');
  document.head.appendChild(script);
})();
