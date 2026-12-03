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

/*
 * KickSubChecker — patch webhooków dla PRODUKCYJNEGO KV Workera.
 *
 * To jest patch do ręcznego włączenia w istniejącym, jednoplikowym Workerze.
 * Nie wymaga D1 ani Durable Objects. Korzysta wyłącznie z istniejącego SUBS_KV
 * oraz istniejącego getBroadcasterAccessToken(env).
 *
 * WYMAGANE: skonfigurować zwykłą zmienną KICK_BROADCASTER_ID=78095619.
 * Nie wklejać tego pliku jako osobnego Workera i nie wdrażać bez testów.
 */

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
  const controls = '<style>.preview-replay{position:fixed;z-index:10001;bottom:20px;left:50%;transform:translateX(-50%);border:0;border-radius:999px;background:#53fc18;color:#101010;font-weight:800;padding:12px 18px;font-size:14px;cursor:pointer;box-shadow:0 0 24px #53fc1855}.preview-replay:focus-visible{outline:3px solid white;outline-offset:3px}</style><button class="preview-replay" id="replay" type="button">Odtwórz animację ponownie</button>';
  return html.replace("</head>", controls + "</head>").replace("</body>", '<script>document.getElementById("replay").addEventListener("click",function(){const old=document.querySelector(".assembly");if(!old)return;const fresh=old.cloneNode(true);old.replaceWith(fresh);});</script></body>');
}

function withAssemblyAnimation(html){const css="<style>.assembly{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;overflow:hidden;background:radial-gradient(ellipse,#10240b,#030403 70%);animation:assemblyOut .6s 3.6s forwards}.assemblyGrid{position:absolute;inset:-30%;background-image:linear-gradient(#53fc1822 1px,transparent 1px),linear-gradient(90deg,#53fc1822 1px,transparent 1px);background-size:38px 38px;transform:perspective(500px) rotateX(58deg);animation:gridIn 1s both}.assemblyCore{position:relative;width:220px;height:220px;display:grid;place-items:center}.assemblyRing{position:absolute;inset:0;border:1px solid #53fc1888;border-radius:50%;box-shadow:0 0 28px #53fc1833;animation:ringIn .8s .3s both,spin 8s 1s linear infinite}.assemblyRing:after{content:'';position:absolute;inset:18px;border:1px dashed #53fc1888;border-radius:50%}.assemblyPanel{position:absolute;width:260px;height:84px;border:1px solid #53fc1888;border-radius:12px;background:#53fc1812;opacity:0}.p1{animation:panel1 .7s .7s forwards}.p2{animation:panel2 .7s .85s forwards}.assemblyK{width:84px;height:84px;display:grid;place-items:center;background:#53fc18;color:#071005;font-size:62px;font-weight:1000;clip-path:polygon(0 0,38% 0,38% 22%,52% 22%,52% 0,100% 0,100% 35%,78% 50%,100% 65%,100% 100%,52% 100%,52% 78%,38% 78%,38% 100%,0 100%);opacity:0;transform:scale(.1) rotate(-25deg);animation:build 1s .8s forwards}.assemblyCheck{position:absolute;right:8px;bottom:8px;border:2px solid #53fc18;border-radius:50%;background:#071005;color:#53fc18;width:40px;height:40px;display:grid;place-items:center;font-size:25px;opacity:0;transform:scale(.2);animation:check .4s 2.8s forwards}.assemblyProgress{position:absolute;bottom:calc(50% - 165px);width:220px;height:4px;background:#172216}.assemblyProgress:after{content:'';display:block;height:100%;width:0;background:#53fc18;box-shadow:0 0 12px #53fc18;animation:fill 2.9s .2s forwards}.assemblyLabel{position:absolute;bottom:calc(50% - 192px);font-size:11px;letter-spacing:2px;color:#b9ff9e}@keyframes gridIn{from{opacity:0;transform:perspective(500px) rotateX(70deg) scale(1.4)}to{opacity:.22;transform:perspective(500px) rotateX(58deg)}}@keyframes ringIn{to{opacity:1}}@keyframes spin{to{transform:rotate(360deg)}}@keyframes panel1{to{opacity:1;transform:translate(-10px,-10px) rotate(-5deg)}}@keyframes panel2{to{opacity:1;transform:translate(10px,10px) rotate(5deg)}}@keyframes build{65%{opacity:1;transform:scale(1.12) rotate(4deg)}to{opacity:1;transform:scale(1) rotate(0)}}@keyframes check{to{opacity:1;transform:scale(1)}}@keyframes fill{to{width:100%}}@keyframes assemblyOut{to{opacity:0;visibility:hidden;pointer-events:none}}@media(prefers-reduced-motion:reduce){.assembly{display:none}}</style>";const overlay="<div class=\"assembly\"><div class=\"assemblyGrid\"></div><div class=\"assemblyCore\"><div class=\"assemblyRing\"></div><div class=\"assemblyPanel p1\"></div><div class=\"assemblyPanel p2\"></div><div class=\"assemblyK\">K</div><div class=\"assemblyCheck\">✓</div></div><div class=\"assemblyProgress\"></div><div class=\"assemblyLabel\">SKŁADANIE INTERFEJSU…</div></div>";return html.replace("</head>",css+"</head>").replace("<body>","<body>"+overlay)}
function wrongOwnerPage() { return "<!doctype html><html lang=\"pl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#101010\"><title>Nieprawidłowe konto Kick | LjayLIVE</title><style>:root{color-scheme:dark;--bg:#101010;--line:#303030;--orange:#ff8a24;--muted:#aaa;--white:#f7f7f7}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#382113 0,transparent 48%),var(--bg);font-family:Inter,system-ui,-apple-system,\"Segoe UI\",sans-serif;color:var(--white)}.card{width:min(100%,460px);padding:34px 28px;border:1px solid var(--line);border-radius:24px;background:linear-gradient(155deg,#1d1d1d,#141414);box-shadow:0 24px 90px #0008;text-align:center}.brand{display:inline-flex;align-items:center;gap:10px;font-weight:800;font-size:14px}.mark{width:38px;height:38px;display:grid;place-items:center;border-radius:11px;background:var(--orange);color:#17100a;font-size:23px;font-weight:900;box-shadow:0 0 24px #ff8a2438;animation:brandIn 1s cubic-bezier(.16,1,.3,1) both}.status{position:relative;margin:30px auto 20px;width:112px;height:112px;border-radius:50%;display:grid;place-items:center;background:#ff8a2409;border:1px solid #ff8a2466;color:var(--orange);font-size:50px;box-shadow:0 0 38px #ff8a2418;animation:logoReveal .8s cubic-bezier(.16,1,.3,1) both}.status:before,.status:after{content:'';position:absolute;inset:-9px;border:1px solid #ff8a2466;border-radius:50%;animation:ringReveal 1s ease-out both}.status:after{inset:-18px;border-color:#ff8a242b;animation-delay:.15s}@keyframes brandIn{from{opacity:0;transform:scale(.6) rotate(-10deg)}to{opacity:1;transform:scale(1) rotate(0)}}@keyframes logoReveal{from{opacity:0;transform:scale(.6);filter:blur(6px)}to{opacity:1;transform:scale(1);filter:blur(0)}}@keyframes ringReveal{from{opacity:0;transform:scale(.7)}to{opacity:.8;transform:scale(1)}}h1{font-size:clamp(25px,6vw,32px);line-height:1.15;margin:0 0 12px;letter-spacing:-.8px}.lead{color:#c6c6c6;font-size:15px;line-height:1.65;margin:0 auto;max-width:350px}.account{display:inline-flex;margin-top:20px;padding:9px 14px;border:1px solid #ff8a2455;border-radius:999px;background:#ff8a2410;color:#ffb36f;font-weight:700;font-size:13px}.details{margin:24px 0 20px;padding:15px 16px;border:1px solid var(--line);border-radius:14px;background:#111;text-align:left}.detail{display:flex;align-items:flex-start;gap:10px;font-size:13px;line-height:1.55;color:#dedede}.bullet{width:8px;height:8px;flex:0 0 8px;margin-top:5px;border-radius:50%;background:var(--orange);box-shadow:0 0 10px #ff8a2477}.detail+.detail{margin-top:12px}.actions{display:grid;gap:10px;margin-top:22px}.btn{display:block;padding:13px 16px;border-radius:12px;text-decoration:none;font-size:14px;font-weight:750;transition:transform .18s,filter .18s}.btn:hover{transform:translateY(-1px);filter:brightness(1.08)}.primary{background:var(--orange);color:#17100a}.secondary{border:1px solid #383838;background:#191919;color:#eee}.note{color:var(--muted);font-size:12px;line-height:1.6;margin:18px 0 0}.footer{margin-top:24px;color:#777;font-size:11px;letter-spacing:.4px}@media(max-width:380px){.card{padding:28px 20px}}@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}}</style></head><body><main class=\"card\"><div class=\"brand\"><span class=\"mark\" aria-hidden=\"true\">!</span><span>KICK <span style=\"color:var(--orange)\">×</span> LJAYLIVE</span></div><div class=\"status\" aria-hidden=\"true\">×</div><h1>To nie to konto</h1><p class=\"lead\">Autoryzacja została zatrzymana, ponieważ zalogowane konto Kick nie jest kontem <strong>@LjayLIVE</strong>.</p><div class=\"account\">Wymagane konto: @LjayLIVE</div><div class=\"details\"><div class=\"detail\"><span class=\"bullet\"></span><span>Żadne tokeny nie zostały zapisane.</span></div><div class=\"detail\"><span class=\"bullet\"></span><span>Przełącz konto na Kick na właściwe, a następnie ponów autoryzację.</span></div></div><div class=\"actions\"><a class=\"btn primary\" href=\"/ljay-live\">Spróbuj ponownie</a><a class=\"btn secondary\" href=\"https://kick.com/\">Otwórz Kick i zmień konto</a></div><p class=\"note\">Jeśli Kick automatycznie wybiera niewłaściwe konto, wyloguj się z niego przed ponowną próbą.</p><div class=\"footer\">LJAYLIVE · KICK AUTHORIZATION</div></main></body></html>"; }
function ownerSuccessPage() {
  return `<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#101010">
<title>Kick połączony | CzituchBot</title>
<style>
:root{color-scheme:dark;--bg:#101010;--panel:#191919;--line:#2d2d2d;--green:#53fc18;--muted:#a5a5a5;--white:#f7f7f7}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#203018 0,transparent 46%),var(--bg);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--white)}.card{width:min(100%,460px);padding:34px 28px;border:1px solid var(--line);border-radius:24px;background:linear-gradient(155deg,#1d1d1d,#141414);box-shadow:0 24px 90px #0008;text-align:center}.brand{display:inline-flex;align-items:center;gap:9px;font-weight:800;letter-spacing:.2px;font-size:14px}.kick{display:grid;place-items:center;width:38px;height:38px;flex:0 0 38px;border-radius:11px;background:var(--green);box-shadow:0 0 24px #53fc1840;animation:brandIn 1.25s cubic-bezier(.16,1,.3,1) both}.kick svg{width:26px;height:26px;display:block;fill:#101010}.status{position:relative;margin:30px auto 18px;width:112px;height:112px;border-radius:50%;display:grid;place-items:center;background:#53fc1808;border:1px solid #53fc1866;color:var(--green);font-size:42px;box-shadow:0 0 38px #53fc181c;animation:logoReveal 2.1s cubic-bezier(.16,1,.3,1) both}.status:before,.status:after{content:'';position:absolute;inset:-9px;border:2px solid #53fc1870;border-radius:50%;animation:ringReveal 1.8s ease-out both}.status:after{inset:-18px;border-color:#53fc1830;animation-delay:.2s}.status svg{width:66px;height:66px;fill:var(--green);filter:drop-shadow(0 0 13px #53fc1880);animation:logoSettle 2.25s cubic-bezier(.16,1,.3,1) both}.status .check{position:absolute;right:-5px;bottom:-2px;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:#101010;border:2px solid var(--green);color:var(--green);font-size:20px;font-weight:900;animation:checkIn .5s 1.85s cubic-bezier(.16,1,.3,1) both;transform:scale(0)}@keyframes brandIn{from{opacity:0;transform:scale(.55) rotate(-12deg)}to{opacity:1;transform:scale(1) rotate(0)}}@keyframes logoReveal{0%{opacity:0;transform:scale(.55);filter:blur(8px)}65%{opacity:1;transform:scale(1.06);filter:blur(0)}100%{transform:scale(1)}}@keyframes logoSettle{0%{opacity:0;transform:scale(.25);clip-path:inset(0 50% 0 50%)}55%{opacity:1;clip-path:inset(0 0 0 0)}100%{transform:scale(1)}}@keyframes ringReveal{0%{opacity:0;transform:scale(.72) rotate(-35deg)}60%{opacity:1}100%{opacity:.7;transform:scale(1) rotate(0)}}@keyframes checkIn{to{transform:scale(1)}}h1{font-size:clamp(25px,6vw,32px);line-height:1.15;margin:0 0 12px;letter-spacing:-.8px}.lead{color:#c6c6c6;font-size:15px;line-height:1.65;margin:0 auto;max-width:340px}.details{margin:26px 0 22px;padding:15px 16px;border:1px solid var(--line);border-radius:14px;background:#111;text-align:left}.detail{display:flex;align-items:center;gap:10px;font-size:13px;color:#dedede}.dot{width:8px;height:8px;flex:0 0 8px;border-radius:50%;background:var(--green);box-shadow:0 0 10px #53fc1877}.detail+.detail{margin-top:12px}.note{color:var(--muted);font-size:12px;line-height:1.6;margin:0}.footer{margin-top:24px;color:#777;font-size:11px;letter-spacing:.4px}@media(max-width:380px){.card{padding:28px 20px}}
</style>
</head>
<body><main class="card"><div class="brand"><span class="kick" aria-label="Kick"><svg viewBox="0 0 266.667 300" aria-hidden="true" preserveAspectRatio="xMidYMid meet"><path d="M0 0H100V66.6667H133.333V33.3333H166.667V0H266.667V100H233.333V133.333H200V166.667H233.333V200H266.667V300H166.667V266.667H133.333V233.333H100V300H0V0Z"/></svg></span><span>KICK <span style="color:var(--green)">×</span> CZITUCHBOT</span></div><div class="status" aria-hidden="true"><svg viewBox="0 0 266.667 300" preserveAspectRatio="xMidYMid meet"><path d="M0 0H100V66.6667H133.333V33.3333H166.667V0H266.667V100H233.333V133.333H200V166.667H233.333V200H266.667V300H166.667V266.667H133.333V233.333H100V300H0V0Z"/></svg><span class="check">✓</span></div><h1>Autoryzacja zakończona</h1><p class="lead">Konto Kick zostało pomyślnie autoryzowane. Dane dostępowe zapisano bezpiecznie.</p><div class="details"><div class="detail"><span class="dot"></span>Połączenie z Kick — aktywne</div><div class="detail"><span class="dot"></span>Tokeny — zapisane</div></div><p class="note">Możesz zamknąć tę stronę i wrócić do Discorda. Nie udostępniaj linków autoryzacyjnych innym osobom.</p><div class="footer">CZITUCHBOT · KICK INTEGRATION</div></main></body></html>`;
}

function linkSuccessPage(username) {
  const safeUsername = String(username).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  return `<!doctype html>
<html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#101010"><title>Konto Kick połączone | CzituchBot</title><style>
:root{color-scheme:dark;--bg:#101010;--panel:#191919;--line:#2d2d2d;--green:#53fc18;--muted:#aaa;--white:#f7f7f7}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#203018 0,transparent 46%),var(--bg);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--white)}.card{width:min(100%,460px);padding:34px 28px;border:1px solid var(--line);border-radius:24px;background:linear-gradient(155deg,#1d1d1d,#141414);box-shadow:0 24px 90px #0008;text-align:center}.brand{display:inline-flex;align-items:center;gap:9px;font-weight:800;font-size:14px}.kick{display:grid;place-items:center;width:38px;height:38px;flex:0 0 38px;border-radius:11px;background:var(--green);box-shadow:0 0 24px #53fc1840;animation:brandIn 1.25s cubic-bezier(.16,1,.3,1) both}.kick svg{width:26px;height:26px;display:block;fill:#101010}.status{position:relative;margin:30px auto 18px;width:112px;height:112px;border-radius:50%;display:grid;place-items:center;background:#53fc1808;border:1px solid #53fc1866;color:var(--green);font-size:42px;box-shadow:0 0 38px #53fc181c;animation:logoReveal 2.1s cubic-bezier(.16,1,.3,1) both}.status:before,.status:after{content:'';position:absolute;inset:-9px;border:2px solid #53fc1870;border-radius:50%;animation:ringReveal 1.8s ease-out both}.status:after{inset:-18px;border-color:#53fc1830;animation-delay:.2s}.status svg{width:66px;height:66px;fill:var(--green);filter:drop-shadow(0 0 13px #53fc1880);animation:logoSettle 2.25s cubic-bezier(.16,1,.3,1) both}.status .check{position:absolute;right:-5px;bottom:-2px;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:#101010;border:2px solid var(--green);color:var(--green);font-size:20px;font-weight:900;animation:checkIn .5s 1.85s cubic-bezier(.16,1,.3,1) both;transform:scale(0)}@keyframes brandIn{from{opacity:0;transform:scale(.55) rotate(-12deg)}to{opacity:1;transform:scale(1) rotate(0)}}@keyframes logoReveal{0%{opacity:0;transform:scale(.55);filter:blur(8px)}65%{opacity:1;transform:scale(1.06);filter:blur(0)}100%{transform:scale(1)}}@keyframes logoSettle{0%{opacity:0;transform:scale(.25);clip-path:inset(0 50% 0 50%)}55%{opacity:1;clip-path:inset(0 0 0 0)}100%{transform:scale(1)}}@keyframes ringReveal{0%{opacity:0;transform:scale(.72) rotate(-35deg)}60%{opacity:1}100%{opacity:.7;transform:scale(1) rotate(0)}}@keyframes checkIn{to{transform:scale(1)}}h1{font-size:clamp(25px,6vw,32px);line-height:1.15;margin:0 0 12px;letter-spacing:-.8px}.lead{color:#c6c6c6;font-size:15px;line-height:1.65;margin:0 auto;max-width:340px}.account{display:inline-block;margin-top:18px;padding:9px 14px;border:1px solid #53fc1855;border-radius:999px;background:#53fc1810;color:var(--green);font-weight:700;font-size:14px}.details{margin:26px 0 22px;padding:15px 16px;border:1px solid var(--line);border-radius:14px;background:#111;text-align:left}.detail{display:flex;align-items:center;gap:10px;font-size:13px;color:#dedede}.dot{width:8px;height:8px;flex:0 0 8px;border-radius:50%;background:var(--green);box-shadow:0 0 10px #53fc1877}.detail+.detail{margin-top:12px}.note{color:var(--muted);font-size:12px;line-height:1.6;margin:0}.footer{margin-top:24px;color:#777;font-size:11px;letter-spacing:.4px}@media(max-width:380px){.card{padding:28px 20px}}
</style></head><body><main class="card"><div class="brand"><span class="kick" aria-label="Kick"><svg viewBox="0 0 266.667 300" aria-hidden="true" preserveAspectRatio="xMidYMid meet"><path d="M0 0H100V66.6667H133.333V33.3333H166.667V0H266.667V100H233.333V133.333H200V166.667H233.333V200H266.667V300H166.667V266.667H133.333V233.333H100V300H0V0Z"/></svg></span><span>KICK <span style="color:var(--green)">×</span> CZITUCHBOT</span></div><div class="status" aria-hidden="true"><svg viewBox="0 0 266.667 300" preserveAspectRatio="xMidYMid meet"><path d="M0 0H100V66.6667H133.333V33.3333H166.667V0H266.667V100H233.333V133.333H200V166.667H233.333V200H266.667V300H166.667V266.667H133.333V233.333H100V300H0V0Z"/></svg><span class="check">✓</span></div><h1>Konto połączone</h1><p class="lead">Twoje konto Kick zostało pomyślnie połączone z Discordem.</p><div class="account">@${safeUsername}</div><div class="details"><div class="detail"><span class="dot"></span>Autoryzacja Kick — zakończona</div><div class="detail"><span class="dot"></span>Powiązanie kont — zapisane</div></div><p class="note">Możesz zamknąć tę stronę i wrócić na Discorda. Rola zostanie zsynchronizowana w ciągu 10 minut.</p><div class="footer">CZITUCHBOT · KICK INTEGRATION</div></main></body></html>`;
}
