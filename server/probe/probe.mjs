// 開発用拡張の管理ページ内に限定。ページを閉じると認証状態を失う。
const endpoint = 'http://127.0.0.1:17323';
const permission = { origins: ['http://127.0.0.1/*'] };
const form = document.querySelector('form');
const code = document.querySelector('#code');
const result = document.querySelector('#result');
const submit = document.querySelector('[type=submit]');
const reset = document.querySelector('[type=reset]');
document.querySelector('#target').textContent = location.origin + '\n' + endpoint;
let token;

async function post(path, secret, fields) {
  return fetch(endpoint + path, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
}

form.onsubmit = async event => {
  event.preventDefault();
  submit.disabled = reset.disabled = true;
  try {
    if (!await chrome.permissions.request(permission)) {
      result.textContent = '403';
      return;
    }
    if (!token) {
      const name = document.querySelector('#device').value;
      const response = await post('/v1/pair', code.value, { name, endpoint });
      if (!response.ok) {
        result.textContent = String(response.status);
        return;
      }
      const value = (await response.json()).token;
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('INVALID_TOKEN');
      token = value;
      code.disabled = true;
    }
    const account = document.querySelector('#account').value;
    const response = await post('/v1/check', token, { account, scope: 'read' });
    if (response.status === 401) {
      token = undefined;
      code.disabled = false;
    }
    result.textContent = String(response.status);
  } catch {
    result.textContent = '×';
  } finally {
    code.value = '';
    submit.disabled = reset.disabled = false;
  }
};

form.onreset = async () => {
  token = undefined;
  result.textContent = '';
  code.disabled = false;
  await chrome.permissions.remove(permission);
};
