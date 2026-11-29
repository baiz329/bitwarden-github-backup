'use strict';

const form = document.querySelector('form');
const errorBox = document.getElementById('error');
const submit = document.getElementById('submit');
const isSetup = Boolean(document.getElementById('setup-form'));

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

async function request(path, payload) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'bwb' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  const password = document.getElementById('password').value;

  if (isSetup) {
    const confirm = document.getElementById('confirm').value;
    if (password.length < 10) return showError('密码至少需要 10 个字符');
    if (password !== confirm) return showError('两次输入的密码不一致');
  }

  submit.disabled = true;
  submit.textContent = isSetup ? '创建中…' : '登录中…';
  try {
    await request(isSetup ? '/api/setup' : '/api/login', { password });
    window.location.replace('/');
  } catch (err) {
    showError(err.message);
    submit.disabled = false;
    submit.textContent = isSetup ? '创建并登录' : '登录';
    document.getElementById('password').select();
  }
});

fetch('/api/session')
  .then((res) => res.json())
  .then((data) => {
    if (data.authenticated) window.location.replace('/');
    else if (isSetup && data.initialized) window.location.replace('/login');
  })
  .catch(() => {});
