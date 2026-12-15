if (window.location.search) {
  window.history.replaceState(null, '', window.location.pathname);
}

document.getElementById('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const username = f.username.value;
  const password = f.password.value;
  const password2 = f.password2.value;
  const errEl = document.getElementById('error');
  errEl.textContent = '';
  if (password !== password2) {
    errEl.textContent = 'Hasła nie są identyczne';
    return;
  }
  const res = await fetch('api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (!res.ok) {
    errEl.textContent = data.error || 'Błąd';
    return;
  }
  window.location.href = './';
});
