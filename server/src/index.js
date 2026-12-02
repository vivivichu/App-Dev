/**
 * LifeLedger bank sync server and private app host.
 *
 * The app is served only after a server-side username/password sign-in.
 * Plaid credentials and bank access tokens stay in Cloudflare.
 */
const PLAID_HOSTS = {
  sandbox: 'https://sandbox.plaid.com',
  production: 'https://production.plaid.com',
};
const MAX_PAGES_PER_ITEM = 8;
const ITEM_PREFIX = 'item:';
const LOGIN_FAIL_PREFIX = 'auth:login-fail:';
const SESSION_COOKIE = '__Host-lifeledger';
const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_ASSETS = new Set(['/login.html', '/login.css', '/login.js']);
const APP_ASSETS = new Set([
  '/index.html', '/styles.css', '/app.js', '/bank.js', '/manifest.json', '/icon.svg',
  '/vendor/pdfjs/pdf.min.mjs', '/vendor/pdfjs/pdf.worker.min.mjs', '/vendor/pdfjs/LICENSE',
]);
const APP_ASSET_PREFIXES = ['/vendor/pdfjs/cmaps/', '/vendor/pdfjs/standard_fonts/'];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }

    if (url.pathname === '/auth/login' && request.method === 'POST') return login(request, env);
    if (url.pathname === '/auth/logout' && request.method === 'POST') return logout(request);
    if (url.pathname === '/auth/session' && request.method === 'GET') {
      const authenticated = await hasValidSession(request, env);
      return json({ authenticated }, authenticated ? 200 : 401, cors || {});
    }

    if (url.pathname.startsWith('/api/')) {
      if (!cors) return json({ error: 'Origin not allowed' }, 403);
      try {
        if (!(await authorized(request, env))) return json({ error: 'Wrong passcode' }, 401, cors);
        const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
        const route = ROUTES[request.method + ' ' + url.pathname];
        if (!route) return json({ error: 'Not found' }, 404, cors);
        return json(await route(body, env), 200, cors);
      } catch (err) {
        const status = err.status || 500;
        return json({ error: err.message || 'Server error', code: err.code }, status, cors);
      }
    }

    if (request.method !== 'GET' || !env.ASSETS) {
      return json({ error: 'Not found' }, 404, cors || {});
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!(await hasValidSession(request, env))) {
        const loginRequest = new Request(new URL('/login.html', request.url), { method: 'GET' });
        return secureAssetResponse(await env.ASSETS.fetch(loginRequest), true);
      }
      const appRequest = new Request(new URL('/index.html', request.url), { method: 'GET' });
      return secureAssetResponse(await env.ASSETS.fetch(appRequest), false);
    }

    if (LOGIN_ASSETS.has(url.pathname)) {
      if (url.pathname === '/login.html' && await hasValidSession(request, env)) {
        return Response.redirect(new URL('/', request.url), 302);
      }
      return secureAssetResponse(await env.ASSETS.fetch(request), true);
    }

    if (APP_ASSETS.has(url.pathname) || APP_ASSET_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      if (!(await hasValidSession(request, env))) {
        return new Response('Sign in to LifeLedger first.', {
          status: 401,
          headers: securityHeaders(),
        });
      }
      return secureAssetResponse(await env.ASSETS.fetch(request), false);
    }

    return json({ error: 'Not found' }, 404, cors || {});
  },
};

const ROUTES = {
  'GET /api/ping': async (_b, env) => ({ ok: true, env: plaidEnv(env) }),

  // Start Plaid Link. With item_id, opens Link in "update mode" to fix a bank login.
  'POST /api/link-token': async ({ item_id }, env) => {
    const req = {
      user: { client_user_id: 'lifeledger-owner' },
      client_name: 'LifeLedger',
      country_codes: ['US'],
      language: 'en',
    };
    if (env.PLAID_REDIRECT_URI) req.redirect_uri = env.PLAID_REDIRECT_URI;
    if (item_id) {
      req.access_token = (await getItem(env, item_id)).access_token;
    } else {
      req.products = ['transactions'];
      req.transactions = { days_requested: 730 };
    }
    const res = await plaid(env, '/link/token/create', req);
    return { link_token: res.link_token };
  },

  // Finish Plaid Link: swap the one-time public token for a long-lived access token.
  'POST /api/exchange': async ({ public_token, institution }, env) => {
    if (!public_token) throw httpError(400, 'public_token is required');
    const res = await plaid(env, '/item/public_token/exchange', { public_token });
    const item = {
      item_id: res.item_id,
      access_token: res.access_token,
      institution: String(institution || 'Bank').slice(0, 80),
      created: new Date().toISOString(),
    };
    await env.ITEMS.put(ITEM_PREFIX + item.item_id, JSON.stringify(item));
    return { item_id: item.item_id, institution: item.institution };
  },

  // Pull new/changed/removed transactions for every connected bank.
  // Body: { cursors: { [item_id]: cursor } }. Returns per-item results + new cursors.
  'POST /api/sync': async ({ cursors = {} }, env) => {
    const items = await listItems(env);
    const results = [];
    for (const item of items) results.push(await syncItem(env, item, cursors[item.item_id] || null));
    return { items: results };
  },

  'POST /api/remove': async ({ item_id }, env) => {
    const item = await getItem(env, item_id);
    try {
      await plaid(env, '/item/remove', { access_token: item.access_token });
    } catch (err) {
      if (err.code !== 'ITEM_NOT_FOUND' && err.code !== 'INVALID_ACCESS_TOKEN') throw err;
    }
    await env.ITEMS.delete(ITEM_PREFIX + item_id);
    return { removed: item_id };
  },
};

async function login(request, env) {
  if (!sameOriginRequest(request)) return json({ error: 'Invalid sign-in request' }, 403, securityHeaders());

  const usernameExpected = env.LIFELEDGER_USERNAME;
  const passwordExpected = env.LIFELEDGER_PASSWORD;
  const sessionSecret = env.LIFELEDGER_SESSION_SECRET;
  if (!usernameExpected || !passwordExpected || passwordExpected.length < 14 || !sessionSecret || sessionSecret.length < 32) {
    return json({ error: 'LifeLedger login is not configured yet' }, 503, securityHeaders());
  }

  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > 2048) return json({ error: 'Request is too large' }, 413, securityHeaders());

  if (await isLoginLockedOut(request, env)) {
    return json({ error: 'Too many sign-in attempts. Wait 15 minutes and try again.' }, 429, securityHeaders());
  }

  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'Enter your username and password' }, 400, securityHeaders());
  }

  const username = typeof input?.username === 'string' ? input.username.slice(0, 128) : '';
  const password = typeof input?.password === 'string' ? input.password.slice(0, 256) : '';
  const [usernameMatches, passwordMatches] = await Promise.all([
    constantTimeEqual(username, usernameExpected),
    constantTimeEqual(password, passwordExpected),
  ]);

  if (!usernameMatches || !passwordMatches) {
    const locked = await recordLoginFailure(request, env);
    return json(
      { error: locked ? 'Too many sign-in attempts. Wait 15 minutes and try again.' : 'Sign-in failed. Check your username and password.' },
      locked ? 429 : 401,
      securityHeaders(),
    );
  }

  await clearLoginFailures(request, env);
  const token = await createSession(usernameExpected, sessionSecret);
  const headers = securityHeaders();
  headers['Set-Cookie'] = SESSION_COOKIE + '=' + token + '; Max-Age=' + SESSION_SECONDS + '; Path=/; HttpOnly; Secure; SameSite=Lax';
  return json({ ok: true }, 200, headers);
}

async function logout(request) {
  if (!sameOriginRequest(request)) return json({ error: 'Invalid sign-out request' }, 403, securityHeaders());
  const headers = securityHeaders();
  headers['Set-Cookie'] = SESSION_COOKIE + '=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax';
  return new Response(null, { status: 204, headers });
}

async function hasValidSession(request, env) {
  const secret = env.LIFELEDGER_SESSION_SECRET;
  const username = env.LIFELEDGER_USERNAME;
  if (!secret || secret.length < 32 || !username) return false;

  const cookieHeader = request.headers.get('Cookie') || '';
  const cookie = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(SESSION_COOKIE + '='));
  if (!cookie) return false;

  const token = cookie.slice(SESSION_COOKIE.length + 1);
  const pieces = token.split('.');
  if (pieces.length !== 2) return false;

  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const signature = base64UrlToBytes(pieces[1]);
    if (!(await crypto.subtle.verify('HMAC', key, signature, encoder.encode(pieces[0])))) return false;

    const payload = JSON.parse(decoder.decode(base64UrlToBytes(pieces[0])));
    return payload.sub === username && Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function createSession(username, secret) {
  const payload = {
    sub: username,
    exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    nonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
  const encodedPayload = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload)));
  return encodedPayload + '.' + bytesToBase64Url(signature);
}

async function constantTimeEqual(left, right) {
  const [a, b] = await Promise.all([sha256(left), sha256(right)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function sameOriginRequest(request) {
  return request.headers.get('Origin') === new URL(request.url).origin;
}

async function loginFailureKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  return LOGIN_FAIL_PREFIX + toHex(await sha256(ip));
}

async function isLoginLockedOut(request, env) {
  if (!env.ITEMS) return false;
  const key = await loginFailureKey(request);
  const state = await env.ITEMS.get(key, 'json');
  return Number(state?.blockedUntil) > Date.now();
}

async function recordLoginFailure(request, env) {
  if (!env.ITEMS) return false;
  const key = await loginFailureKey(request);
  const now = Date.now();
  let state = await env.ITEMS.get(key, 'json');
  if (!state || now - Number(state.startedAt) >= LOGIN_WINDOW_MS) state = { startedAt: now, count: 0, blockedUntil: 0 };
  state.count = Number(state.count || 0) + 1;
  if (state.count >= MAX_LOGIN_FAILURES) state.blockedUntil = now + LOGIN_WINDOW_MS;
  const ttl = Math.max(60, Math.ceil(((state.blockedUntil || state.startedAt + LOGIN_WINDOW_MS) - now) / 1000));
  await env.ITEMS.put(key, JSON.stringify(state), { expirationTtl: ttl });
  return Number(state.blockedUntil) > now;
}

async function clearLoginFailures(request, env) {
  if (!env.ITEMS) return;
  await env.ITEMS.delete(await loginFailureKey(request));
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function securityHeaders() {
  return {
    'Cache-Control': 'no-store, max-age=0',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
}

function secureAssetResponse(response, loginPage) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders())) headers.set(name, value);
  if (loginPage) {
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}


async function syncItem(env, item, startCursor) {
  const out = { item_id: item.item_id, institution: item.institution, added: [], modified: [], removed: [], accounts: [] };
  let cursor = startCursor;
  let restarts = 0;
  try {
    for (let page = 0; page < MAX_PAGES_PER_ITEM; page++) {
      let res;
      try {
        res = await plaid(env, '/transactions/sync', {
          access_token: item.access_token, cursor: cursor || undefined, count: 500,
          options: { include_personal_finance_category: true },
        });
      } catch (err) {
        // Plaid asks clients to restart pagination from the original cursor in this case.
        if (err.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && restarts++ < 2) {
          cursor = startCursor; out.added = []; out.modified = []; out.removed = []; page = -1;
          continue;
        }
        throw err;
      }
      out.added.push(...res.added.map(slimTx));
      out.modified.push(...res.modified.map(slimTx));
      out.removed.push(...res.removed.map((r) => r.transaction_id));
      if (res.accounts?.length) out.accounts = res.accounts.map(slimAccount);
      cursor = res.next_cursor;
      out.has_more = res.has_more;
      if (!res.has_more) break;
    }
    out.cursor = cursor;
    // Initial sync can return an empty page while Plaid is still fetching history.
    if (!out.accounts.length) {
      const acc = await plaid(env, '/accounts/get', { access_token: item.access_token });
      out.accounts = acc.accounts.map(slimAccount);
    }
  } catch (err) {
    // Report per bank so one broken login doesn't block the others.
    out.error = { code: err.code || 'ERROR', message: err.message };
    out.cursor = startCursor;
    out.added = []; out.modified = []; out.removed = [];
  }
  return out;
}

// Only what the app needs — keeps responses small and avoids leaking extra data.
function slimTx(t) {
  return {
    transaction_id: t.transaction_id,
    account_id: t.account_id,
    amount: t.amount, // Plaid: positive = money out, negative = money in
    currency: t.iso_currency_code || t.unofficial_currency_code || 'USD',
    date: t.date,
    name: t.name,
    merchant_name: t.merchant_name || null,
    pending: !!t.pending,
    category: t.personal_finance_category
      ? { primary: t.personal_finance_category.primary, detailed: t.personal_finance_category.detailed }
      : null,
  };
}

function slimAccount(a) {
  return {
    account_id: a.account_id,
    name: a.name || a.official_name || 'Account',
    mask: a.mask || '',
    type: a.type,
    subtype: a.subtype || '',
    balance: a.balances?.current ?? null,
    available: a.balances?.available ?? null,
    currency: a.balances?.iso_currency_code || a.balances?.unofficial_currency_code || 'USD',
  };
}

// ---------- helpers ----------

function plaidEnv(env) {
  return env.PLAID_ENV === 'production' ? 'production' : 'sandbox';
}

async function plaid(env, path, body) {
  const res = await fetch(PLAID_HOSTS[plaidEnv(env)] + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = httpError(res.status >= 500 ? 502 : 400, data.display_message || data.error_message || `Plaid error ${res.status}`);
    err.code = data.error_code;
    throw err;
  }
  return data;
}

async function listItems(env) {
  const items = [];
  let cursor;
  do {
    const page = await env.ITEMS.list({ prefix: ITEM_PREFIX, cursor });
    for (const k of page.keys) {
      const v = await env.ITEMS.get(k.name, 'json');
      if (v) items.push(v);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return items;
}

async function getItem(env, itemId) {
  if (!itemId || typeof itemId !== 'string') throw httpError(400, 'item_id is required');
  const item = await env.ITEMS.get(ITEM_PREFIX + itemId, 'json');
  if (!item) throw httpError(404, 'Unknown bank connection');
  return item;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  // Requests without an Origin (curl, health checks) still need the passcode.
  if (origin && !allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin || allowed[0] || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// Constant-time passcode check (compare SHA-256 digests).
async function authorized(request, env) {
  const expected = env.APP_PASSCODE;
  if (!expected || expected.length < 12) throw httpError(500, 'APP_PASSCODE is not set (min 12 characters)');
  const header = request.headers.get('Authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}


function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

