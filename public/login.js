'use strict';
// The sign-in page of a phone: sends the 6-digit code, gets a cookie back, and opens the dashboard.
const form = document.getElementById('form'), input = document.getElementById('code'), msg = document.getElementById('msg'), go = document.getElementById('go');
input.oninput = () => {
  const d = input.value.replace(/\D/g, '').slice(0, 6);
  input.value = d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
  msg.textContent = '';
};
form.onsubmit = async e => {
  e.preventDefault();
  const code = input.value.replace(/\D/g, '');
  if (code.length !== 6) { msg.textContent = 'The code has 6 digits.'; input.focus(); return; }
  go.disabled = true;
  try {
    const r = await fetch('api/pair', { method: 'POST', body: code, headers: { 'Content-Type': 'text/plain' }, cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    msg.textContent = 'Connected. Opening…';
    location.replace('./');
  } catch (err) {
    msg.textContent = err.message || 'Could not reach Claude Watch.';
    go.disabled = false;
    input.select();
  }
};
