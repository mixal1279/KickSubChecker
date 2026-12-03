/**
*  * Kick Sub Checker - Cloudflare Worker
* ------------------------------------
* Odpowiada za:
*  1. /authorize   -> generuje link OAuth dla Ljaya (PKCE)
*  2. /callback    -> łapie `code` z Kicka, wymienia na tokeny, zapisuje w KV
*  3. /webhook     -> odbiera eventy subskrypcyjne z Kicka, aktualizuje KV
*  4. /api/check   -> API dla Discord bota (chronione sekretem) - "czy user X ma suba"
*
* Webhooki są weryfikowane kryptograficznie, a powtórzone i stare zdarzenia są odrzucane.
*/

const KICK_AUTHORIZE_URL = "https://id.kick.com/oauth/authorize";
const KICK_TOKEN_URL = "https://id.kick.com/oauth/token";
const KICK_PUBLIC_KEY_URL = "https://api.kick.com/public/v1/public-key";
const KICK_EVENTS_SUBSCRIBE_URL = "https://api.kick.com/public/v1/events/subscriptions";

// ---------- Pomocnicze: PKCE ----------
function base64UrlEncode(buffer) {
return btoa(String.fromCharCode(...new Uint8Array(buffer)))
.replace(/\+/g, "-")
.replace(/\//g, "_")
.replace(/=+$/, "");
}

async function sha256(input) {
const data = new TextEncoder().encode(input);
return await crypto.subtle.digest("SHA-256", data);
}

function randomString(length = 64) {
const arr = new Uint8Array(length);
crypto.getRandomValues(arr);
return base64UrlEncode(arr.buffer);
}

// ---------- Weryfikacja podpisu webhooka ----------
async function verifyWebhookSignature(env, headers, rawBody) {
const messageId = headers.get("Kick-Event-Message-Id");
const timestamp = headers.get("Kick-Event-Message-Timestamp");
const signatureB64 = headers.get("Kick-Event-Signature");

if (!messageId || !timestamp || !signatureB64) return false;
const timestampMs = Date.parse(timestamp);
if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 5 * 60 * 1000) return false;
if (messageId.length > 200 || !/^[A-Za-z0-9._:-]+$/.test(messageId)) return false;

const publicKeyPem = await getKickPublicKey(env);
const signedPayload = `${messageId}.${timestamp}.${rawBody}`;

const key = await importRsaPublicKey(publicKeyPem);
const signature = Uint8Array.from(atob(signatureB64), (c) => c.charCodeAt(0));

return crypto.subtle.verify(
{ name: "RSASSA-PKCS1-v1_5" },
key,
signature,
new TextEncoder().encode(signedPayload)
);
}

async function getKickPublicKey(env) {
const cached = await env.SUBS_KV.get("kick:public_key");
if (cached) return cached;

const res = await fetch(KICK_PUBLIC_KEY_URL);
if (!res.ok) throw new Error('Kick public key endpoint returned HTTP ' + res.status);
const data = await res.json();
const pem = data && data.data && typeof data.data.public_key === 'string' ? data.data.public_key : '';
if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Kick public key response is invalid.');
await env.SUBS_KV.put("kick:public_key", pem, { expirationTtl: 86400 });
return pem;
}

async function importRsaPublicKey(pem) {
const pemBody = pem
.replace(/-----BEGIN PUBLIC KEY-----/, "")
.replace(/-----END PUBLIC KEY-----/, "")
.replace(/\s+/g, "");
const binaryDer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));
return crypto.subtle.importKey(
"spki",
binaryDer.buffer,
{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
false,
["verify"]
);
}

// ---------- Token management (Ljay) ----------
async function getBroadcasterAccessToken(env) {
const raw = await env.SUBS_KV.get("ljay:tokens", "json");
if (!raw) throw new Error("Brak zapisanych tokenów Ljaya - trzeba przejść /authorize");

if (Date.now() < raw.expires_at - 60_000) {
return raw.access_token;
}

const res = await fetch(KICK_TOKEN_URL, {
method: "POST",
headers: { "Content-Type": "application/x-www-form-urlencoded" },
body: new URLSearchParams({
grant_type: "refresh_token",
refresh_token: raw.refresh_token,
client_id: env.KICK_CLIENT_ID,
client_secret: env.KICK_CLIENT_SECRET,
}),
});

if (!res.ok) throw new Error("Nie udało się odświeżyć tokenu: HTTP " + res.status);

const tokens = await res.json();
await saveTokens(env, tokens);
return tokens.access_token;
}

async function saveTokens(env, tokens) {
  if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token) {
    throw new Error("Kick nie zwrócił poprawnego access_token.");
  }
  const expiresIn = Number(tokens.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("Kick nie zwrócił poprawnego expires_in; token nie został zapisany.");
  }
  const previous = await env.SUBS_KV.get("ljay:tokens", "json");
  const refreshToken = typeof tokens.refresh_token === "string" && tokens.refresh_token
    ? tokens.refresh_token
    : previous?.refresh_token;
  if (!refreshToken) {
    throw new Error("Brak refresh_token w odpowiedzi Kicka i w zapisanych danych; wymagana ponowna autoryzacja.");
  }
  await env.SUBS_KV.put("ljay:tokens", JSON.stringify({
    access_token: tokens.access_token,
    refresh_token: refreshToken,
    expires_at: Date.now() + expiresIn * 1000,
  }));
}

// ---------- Routes ----------
async function handleBotApi(request, env) {
const auth = request.headers.get('Authorization') || '';
if (auth !== `Bearer ${env.BOT_API_SECRET}`) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const url = new URL(request.url);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
if (url.pathname === '/api/check') {
const username = (url.searchParams.get('username') || '').replace(/^@/, '').trim(); const userId = (url.searchParams.get('user_id') || '').trim();
if (userId && !/^[0-9]{1,20}$/.test(userId)) return json({ error: 'invalid_user_id' }, 400);
if (!/^[a-zA-Z0-9_-]{1,25}$/.test(username) && !userId) return json({ error: 'invalid_username' }, 400);
let record = userId ? await env.SUBS_KV.get('sub:user_id:' + userId, 'json') : null;
if (!record && /^[a-zA-Z0-9_-]{1,25}$/.test(username)) { const byName = await env.SUBS_KV.get('sub:' + username.toLowerCase(), 'json'); if (!userId || (byName && String(byName.user_id || '') === userId)) record = byName; }
const expiry = record ? Date.parse(record.expires_at) : NaN; const known = Boolean(record && Number.isFinite(expiry)); const subscribed = known && expiry > Date.now();
return json({ username: record && record.username || username || null, known, status: !known ? 'unknown' : (subscribed ? 'active' : 'inactive'), subscribed, expires_at: known ? record.expires_at : null });
}
if (url.pathname === '/api/owner/start') {
if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
const ownerToken = randomString(32); await env.SUBS_KV.put('owner-start:' + ownerToken, '1', { expirationTtl: 600 });
return json({ url: url.origin + '/authorize?' + new URLSearchParams({ owner_token: ownerToken }).toString() });
}
if (url.pathname === '/api/link/start') {
if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
const discordId = String(body?.discord_id || '');
if (!/^\d{17,20}$/.test(discordId)) return json({ error: 'invalid_discord_id' }, 400);
const linkToken = randomString(32);
await env.SUBS_KV.put(`link-start:${linkToken}`, JSON.stringify({ discord_id: discordId, created_at: Date.now() }), { expirationTtl: 600 });
return json({ url: `${url.origin}/authorize?${new URLSearchParams({ link_token: linkToken })}` });
}
if (url.pathname === '/api/link') {
const discordId = url.searchParams.get('discord_id') || '';
if (!/^\d{17,20}$/.test(discordId)) return json({ error: 'invalid_discord_id' }, 400);
const record = await env.SUBS_KV.get(`link:discord:${discordId}`, 'json');
return json({ username: record?.username || null, kick_user_id: record?.kick_user_id || null, linked_at: record?.linked_at || null });
}
if (url.pathname === '/api/links') {
const links = []; let cursor;
do {
const page = await env.SUBS_KV.list({ prefix: 'link:discord:', cursor, limit: 1000 });
for (const key of page.keys) {
const record = await env.SUBS_KV.get(key.name, 'json');
if (record?.discord_id && record?.username) links.push({ discord_id: record.discord_id, username: record.username, kick_user_id: record.kick_user_id || null });
}
cursor = page.list_complete ? undefined : page.cursor;
} while (cursor);
return json({ links });
}
return json({ error: 'not_found' }, 404);
}

export default {
async fetch(request, env, ctx) {
const url = new URL(request.url);

if (url.pathname === "/ljay-live" || url.pathname === "/ljay-live/start") {
  if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
  const verifier = randomString(64); const challenge = base64UrlEncode(await sha256(verifier)); const state = randomString(24);
  await env.SUBS_KV.put("pkce:" + state, JSON.stringify({ verifier, discord_id: null, owner: true, expected_username: "ljaylive" }), { expirationTtl: 600 });
  const params = new URLSearchParams({ response_type: "code", client_id: env.KICK_CLIENT_ID, redirect_uri: env.REDIRECT_URI, scope: "user:read channel:read events:subscribe", code_challenge: challenge, code_challenge_method: "S256", state });
  return Response.redirect(KICK_AUTHORIZE_URL + "?" + params.toString(), 302);
}
if (url.pathname === "/authorize") return handleAuthorize(request, env);
if (url.pathname === "/preview") return new Response(previewPage(), { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } });
if (url.pathname === "/callback") return handleCallback(request, env);
if (url.pathname === "/webhook") return handleWebhook(request, env);
if (url.pathname === "/register-events") return handleRegisterEvents(request, env);
if (url.pathname.startsWith("/api/")) return handleBotApi(request, env);

if (url.pathname === "/") return new Response("Kick Sub Checker Worker działa.", { status: 200, headers: { "Cache-Control": "no-store" } });
return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
},
};

async function handleAuthorize(request, env) {
  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
  const url = new URL(request.url); const linkToken = url.searchParams.get('link_token'); const ownerToken = url.searchParams.get('owner_token');
  if (linkToken && ownerToken) return new Response('Nieprawidłowe parametry OAuth.', { status: 400 });
  let discordId = null; let owner = false;
  if (linkToken) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(linkToken)) return new Response('Nieprawidłowy link łączenia kont.', { status: 403 });
    const pendingLink = await env.SUBS_KV.get('link-start:' + linkToken, 'json');
    if (!pendingLink || !/^[0-9]{17,20}$/.test(String(pendingLink.discord_id || ''))) return new Response('Link łączenia kont wygasł lub został użyty. Uruchom /polacz-konto ponownie.', { status: 403 });
    await env.SUBS_KV.delete('link-start:' + linkToken); discordId = String(pendingLink.discord_id);
  } else if (ownerToken) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(ownerToken) || !await env.SUBS_KV.get('owner-start:' + ownerToken)) return new Response('Link administracyjny wygasł lub został już użyty.', { status: 403 });
    await env.SUBS_KV.delete('owner-start:' + ownerToken); owner = true;
  } else return new Response('Użyj /polacz-konto na Discordzie. Autoryzację właściciela kanału uruchamia administrator.', { status: 403 });
  const verifier = randomString(64); const challenge = base64UrlEncode(await sha256(verifier)); const state = randomString(24);
  await env.SUBS_KV.put('pkce:' + state, JSON.stringify({ verifier, discord_id: discordId, owner, expected_username: owner ? 'ljaylive' : null }), { expirationTtl: 600 });
  const params = new URLSearchParams({ response_type: 'code', client_id: env.KICK_CLIENT_ID, redirect_uri: env.REDIRECT_URI, scope: 'user:read channel:read events:subscribe', code_challenge: challenge, code_challenge_method: 'S256', state });
  return Response.redirect(KICK_AUTHORIZE_URL + '?' + params.toString(), 302);
}
async function handleCallback(request, env) {
  const url = new URL(request.url);
  const oauthError = url.searchParams.get('error');
  if (oauthError) return new Response('Logowanie Kick zostało anulowane lub odrzucone. Wróć na stronę i spróbuj ponownie.', { status: 400, headers: { 'Cache-Control': 'no-store' } });
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return new Response('Brak code/state w odpowiedzi Kicka.', { status: 400 });
  const stateKey = `pkce:${state}`;
  const stateRaw = await env.SUBS_KV.get(stateKey);
  if (!stateRaw) return new Response('Nieznany lub wygasły state - uruchom autoryzację ponownie.', { status: 400 });
  await env.SUBS_KV.delete(stateKey);
  let pending;
  try { pending = JSON.parse(stateRaw); } catch { return new Response('Nieprawidłowy stan OAuth. Uruchom autoryzację ponownie.', { status: 400 }); }
  if (!pending || typeof pending !== 'object' || typeof pending.verifier !== 'string' || !pending.verifier) return new Response('Nieprawidłowy stan OAuth. Uruchom autoryzację ponownie.', { status: 400 });
  const verifier = pending.verifier;
  const tokenRes = await fetch(KICK_TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: env.KICK_CLIENT_ID, client_secret: env.KICK_CLIENT_SECRET, redirect_uri: env.REDIRECT_URI, code, code_verifier: verifier }),
  });
  if (!tokenRes.ok) {
    console.error('Kick token exchange failed:', tokenRes.status);
    return new Response('Kick nie zaakceptował wymiany kodu OAuth. Uruchom łączenie konta ponownie.', { status: 502 });
  }
  const tokens = await tokenRes.json();
  if (pending && pending.discord_id) {
    try {
      const headers = { Authorization: 'Bearer ' + tokens.access_token, Accept: 'application/json' };
      const response = await fetch('https://api.kick.com/public/v1/users', { headers });
      if (!response.ok) throw new Error('Kick users endpoint returned HTTP ' + response.status);
      const data = await response.json(); const user = Array.isArray(data.data) ? data.data[0] : (data.data || data.user || data);
      if (!user || user.user_id == null) throw new Error('Kick response lacks user_id');
      const channelResponse = await fetch('https://api.kick.com/public/v1/channels', { headers });
      if (!channelResponse.ok) throw new Error('Kick channels endpoint returned HTTP ' + channelResponse.status);
      const channelData = await channelResponse.json(); const channel = Array.isArray(channelData.data) ? channelData.data[0] : channelData.data;
      const kickName = channel && (channel.slug || channel.channel_slug);
      if (!kickName) throw new Error('Kick channels response lacks slug');
      if (channel.broadcaster_user_id != null && String(channel.broadcaster_user_id) !== String(user.user_id)) throw new Error('Kick channel user_id mismatch');
      const username = String(kickName).replace(/^@/, '').trim().toLowerCase();
      if (!/^[a-zA-Z0-9_-]{1,25}$/.test(username)) {
        console.error('Kick returned a name that cannot be used as a username:', username);
        return new Response('Kick zwrócił nazwę, której nie można użyć jako nicku konta. Sprawdź profil Kick.', { status: 400 });
      }
      const discordId = String(pending.discord_id);
      const previous = await env.SUBS_KV.get(`link:discord:${discordId}`, 'json');
      const existing = await env.SUBS_KV.get(`link:kick:${username}`, 'json');
      if (existing && existing.discord_id !== discordId) return new Response('To konto Kick jest już połączone z innym kontem Discord.', { status: 409 });
      const record = { discord_id: discordId, username, kick_user_id: String(user.user_id), linked_at: new Date().toISOString() };
      await env.SUBS_KV.put('link:discord:' + discordId, JSON.stringify(record));
      try {
        await env.SUBS_KV.put('link:kick:' + username, JSON.stringify(record));
      } catch (writeError) {
        try { if (previous) await env.SUBS_KV.put('link:discord:' + discordId, JSON.stringify(previous)); else await env.SUBS_KV.delete('link:discord:' + discordId); } catch (rollbackError) { console.error('Kick link rollback failed after KV write error.'); }
        throw writeError;
      }
      if (previous?.username && previous.username.toLowerCase() !== username) {
        try {
          const oldReverse = await env.SUBS_KV.get('link:kick:' + previous.username.toLowerCase(), 'json');
          if (oldReverse && String(oldReverse.discord_id) === discordId) await env.SUBS_KV.delete('link:kick:' + previous.username.toLowerCase());
        } catch (cleanupError) { console.error('Stale Kick link cleanup failed.'); }
      }
      return new Response(withAssemblyAnimation(linkSuccessPage(username)), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } });
    } catch (error) {
      console.error('Błąd łączenia konta Kick:', error?.message || String(error));
      return new Response('Nie udało się potwierdzić konta Kick. Szczegóły zapisano w logach Workera; uruchom /polacz-konto ponownie.', { status: 502 });
    }
  }
  if (!pending.owner) return new Response('Nieprawidłowy przepływ OAuth. Uruchom autoryzację ponownie.', { status: 400 });
  if (pending.expected_username) {
    const headers = { Authorization: "Bearer " + tokens.access_token, Accept: "application/json" };
    const response = await fetch("https://api.kick.com/public/v1/channels", { headers });
    if (!response.ok) return new Response("Nie udało się zweryfikować kanału Kick. Spróbuj ponownie.", { status: 502 });
    const data = await response.json(); const channel = Array.isArray(data.data) ? data.data[0] : data.data;
    const actual = String(channel && (channel.slug || channel.channel_slug) || "").replace(/^@/, "").toLowerCase();
    if (actual !== pending.expected_username) return new Response(wrongOwnerPage(), { status: 403, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } });
  }
  await saveTokens(env, tokens);
  return new Response(withAssemblyAnimation(ownerSuccessPage()), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'" } });
}

const KICK_WEBHOOK_EVENTS = Object.freeze([
  'channel.subscription.new',
  'channel.subscription.renewal',
  'channel.subscription.gifts',
]);
const KICK_WEBHOOK_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const KICK_USER_ID_RE = /^[0-9]{1,32}$/;
const KICK_USERNAME_RE = /^[a-zA-Z0-9_-]{1,25}$/;
const KV_MAX_GIFT_RECIPIENTS = 200;

function validateKickWebhookRegistration(data) {
  const results = data?.data;
  if (!Array.isArray(results)) return { ok: false, ids: null, missing: [...KICK_WEBHOOK_EVENTS] };
  const ids = {};
  const rejected = [];
  for (const item of results) {
    if (
      !KICK_WEBHOOK_EVENTS.includes(item?.name)
      || item?.version !== 1
      || (typeof item?.error === 'string' && item.error.length > 0)
      || typeof item?.subscription_id !== 'string'
      || !KICK_WEBHOOK_ID_RE.test(item.subscription_id)
      || Object.hasOwn(ids, item.name)
    ) {
      rejected.push({
        name: typeof item?.name === 'string' ? item.name : null,
        version: item?.version ?? null,
        error: typeof item?.error === 'string' ? item.error.slice(0, 160) : null,
      });
      continue;
    }
    ids[item.name] = item.subscription_id;
  }
  const missing = KICK_WEBHOOK_EVENTS.filter((name) => !ids[name]);
  return {
    ok: rejected.length === 0 && missing.length === 0 && results.length === KICK_WEBHOOK_EVENTS.length,
    ids: missing.length === 0 ? ids : null,
    missing,
    rejected,
  };
}

function validKickBroadcaster(payload, expectedId) {
  if (typeof expectedId !== 'string' || !KICK_USER_ID_RE.test(expectedId)) return false;
  const actual = payload?.broadcaster?.user_id;
  return (typeof actual === 'string' || typeof actual === 'number')
    && KICK_USER_ID_RE.test(String(actual))
    && String(actual) === expectedId;
}

async function readBodyWithLimit(request, maxBytes) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('invalid_utf8');
  }
}

/*
 * ZASTĄP istniejący handleRegisterEvents tą funkcją.
 * Zachowuje dotychczasowe uwierzytelnienie BOT_API_SECRET i magazyn KV.
 */
async function handleRegisterEvents(request, env) {
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if ((request.headers.get('Authorization') || '') !== 'Bearer ' + env.BOT_API_SECRET) {
    return json({ error: 'unauthorized' }, 401);
  }
  const broadcasterId = String(env.KICK_BROADCASTER_ID || '');
  if (!KICK_USER_ID_RE.test(broadcasterId)) return json({ error: 'invalid_broadcaster_configuration' }, 503);
  try {
    const accessToken = await getBroadcasterAccessToken(env);
    const response = await fetch(KICK_EVENTS_SUBSCRIBE_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        broadcaster_user_id: Number(broadcasterId),
        events: KICK_WEBHOOK_EVENTS.map((name) => ({ name, version: 1 })),
        method: 'webhook',
      }),
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch {
      return json({ error: 'invalid_kick_response' }, 502);
    }
    if (!response.ok) {
      console.error('Kick event registration failed:', response.status, raw.slice(0, 300));
      return json({ error: 'kick_registration_failed', upstream_status: response.status }, 502);
    }
    const validation = validateKickWebhookRegistration(data);
    if (!validation.ok) {
      console.error('Kick returned incomplete webhook registrations:', JSON.stringify(validation).slice(0, 500));
      return json({
        error: 'incomplete_registration',
        missing_events: validation.missing,
        rejected_events: validation.rejected,
      }, 502);
    }
    // Store only after all three registrations have been validated.
    await env.SUBS_KV.put('kick:webhook:subscription_ids', JSON.stringify(validation.ids));
    return json({
      success: true,
      broadcaster_user_id: broadcasterId,
      registered_events: KICK_WEBHOOK_EVENTS,
    });
  } catch (error) {
    console.error('Kick event registration error:', String(error?.message || error).slice(0, 300));
    return json({ error: 'registration_failed' }, 502);
  }
}

/*
 * ZASTĄP istniejący handleWebhook tą funkcją.
 * verifyWebhookSignature(env, headers, rawBody) w obecnym Workerze zwraca boolean.
 */
async function handleWebhook(request, env) {
  const text = (body, status = 200, extraHeaders = {}) => new Response(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders },
  });
  if (request.method !== 'POST') return text('Method Not Allowed', 405, { Allow: 'POST' });
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > 256000) return text('Payload Too Large', 413);

  let rawBody;
  try {
    rawBody = await readBodyWithLimit(request, 256000);
  } catch {
    return text('Invalid request body', 400);
  }
  if (rawBody === null) return text('Payload Too Large', 413);
  if (!rawBody) return text('Empty body', 400);

  let validSignature = false;
  try { validSignature = await verifyWebhookSignature(env, request.headers, rawBody); } catch (error) {
    console.error('Webhook signature verification failed:', String(error?.message || error).slice(0, 200));
  }
  if (validSignature !== true) return text('Invalid signature or stale event', 401);

  const eventId = request.headers.get('Kick-Event-Message-Id') || '';
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)) return text('Invalid event id', 400);

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return text('Invalid JSON', 400); }

  const eventType = request.headers.get('Kick-Event-Type') || '';
  const eventVersion = request.headers.get('Kick-Event-Version') || '';
  if (!KICK_WEBHOOK_EVENTS.includes(eventType) || eventVersion !== '1') {
    return text('Unsupported event type or version', 400);
  }

  const registeredIds = await env.SUBS_KV.get('kick:webhook:subscription_ids', 'json');
  const subscriptionId = request.headers.get('Kick-Event-Subscription-Id') || '';
  if (
    !KICK_WEBHOOK_ID_RE.test(subscriptionId)
    || !registeredIds
    || registeredIds[eventType] !== subscriptionId
  ) {
    return text('Unknown webhook subscription', 403);
  }

  const broadcasterId = String(env.KICK_BROADCASTER_ID || '');
  if (!validKickBroadcaster(payload, broadcasterId)) return text('Broadcaster mismatch', 403);

  const expiryMs = typeof payload?.expires_at === 'string' ? Date.parse(payload.expires_at) : NaN;
  if (!Number.isFinite(expiryMs)) return text('Invalid subscription expiry', 400);
  const expiryIso = new Date(expiryMs).toISOString();
  let subscribers;
  if (eventType === 'channel.subscription.new' || eventType === 'channel.subscription.renewal') {
    subscribers = [payload?.subscriber];
  } else {
    subscribers = payload?.giftees;
    if (!Array.isArray(subscribers) || subscribers.length === 0) {
      return text('Invalid gift recipients', 400);
    }
    if (subscribers.length > KV_MAX_GIFT_RECIPIENTS) {
      return text('Gift recipient limit exceeded for KV backend', 413);
    }
  }

  // Walidacja CAŁEJ listy przed pierwszym zapisem — brak częściowego zapisu
  // z powodu błędnego odbiorcy w środku gift eventu.
  const normalized = [];
  for (const subscriber of subscribers) {
    const username = typeof subscriber?.username === 'string' ? subscriber.username.trim() : '';
    const userId = subscriber?.user_id == null ? '' : String(subscriber.user_id);
    if (!KICK_USERNAME_RE.test(username) || (userId && !KICK_USER_ID_RE.test(userId))) {
      return text('Invalid subscription recipient', 400);
    }
    normalized.push({ username, userId });
  }

  const eventKey = 'kick:event:' + eventId;
  if (await env.SUBS_KV.get(eventKey)) return text('Duplicate event', 200);

  const updatedAt = new Date().toISOString();
  for (const subscriber of normalized) {
    const record = {
      user_id: subscriber.userId,
      username: subscriber.username,
      expires_at: expiryIso,
      updated_at: updatedAt,
      source: eventType,
    };
    const keys = ['sub:' + subscriber.username.toLowerCase()];
    if (subscriber.userId) keys.push('sub:user_id:' + subscriber.userId);
    for (const key of keys) {
      const previous = await env.SUBS_KV.get(key, 'json');
      const previousExpiry = previous ? Date.parse(previous.expires_at) : NaN;
      if (!Number.isFinite(previousExpiry) || expiryMs >= previousExpiry) {
        await env.SUBS_KV.put(key, JSON.stringify(record));
      }
    }
  }

  // Marker dopiero po poprawnym przetworzeniu całego eventu.
  await env.SUBS_KV.put(eventKey, '1', { expirationTtl: 86400 });
  return text('OK');
}

function previewPage() {
  const html = withAssemblyAnimation(linkSuccessPage("przykladowy_nick"));
  const controls = '<style>.pre

--- TRUNCATED ---
Response was ~10,562 tokens (limit: 6,000). Use more specific queries to reduce response size.