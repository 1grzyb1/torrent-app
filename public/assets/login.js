if (window.location.search) {
  window.history.replaceState(null, '', window.location.pathname);
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const errEl = document.getElementById('error');
  errEl.textContent = '';
  const res = await fetch('api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: f.username.value, password: f.password.value }),
  });
  const data = await res.json();
  if (!res.ok) {
    errEl.textContent = data.error || 'Błąd logowania';
    return;
  }
  window.location.href = './';
});
