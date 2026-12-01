(() => {
  const form = document.querySelector('#login-form');
  const message = document.querySelector('#login-message');
  const button = document.querySelector('#login-button');
  const password = document.querySelector('#password');

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.textContent = '';
    button.disabled = true;
    button.textContent = 'Signing in…';
    try {
      const response = await fetch('/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: form.elements.username.value,
          password: password.value,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        password.value = '';
        message.textContent = data.error || 'Sign-in failed. Try again.';
        return;
      }
      form.reset();
      window.location.replace('/');
    } catch {
      message.textContent = 'Could not reach LifeLedger. Check your connection and try again.';
    } finally {
      button.disabled = false;
      button.textContent = 'Sign in';
    }
  });
})();

