/** Kick Sub Checker — Cloudflare Worker. */
import { utworzRepozytoriumD1 } from './d1-repository.js';
import { pobierzTokenMigracji } from './kv-migrator.js';
import { walidujBroadcasteraWebhooka, walidujIdSubskrypcjiWebhooka, walidujTypIWersjeWebhooka, walidujWynikRejestracjiWebhookow } from './webhook-validation.js';
export { OAuthTokenStore } from './oauth-token-store.js';

const TOKEN_TTL_MS = 10 * 60 * 1000;
// W trybie KV odbiorca prezentu zużywa maksymalnie 4 operacje KV.
// Limit 200 pozostawia zapas w budżecie 1000 operacji usług wewnętrznych Workera.
const MAX_KV_GIFT_RECIPIENTS = 200;
function magazynTokenow(env, token) {
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu OAUTH_TOKENS — wymagane wdrożenie migracji Durable Object.');
  }
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) {
    throw new Error('Nieprawidłowy token jednorazowy.');
  }
  return env.OAUTH_TOKENS.getByName(`token-${token[0]}`);
}

function magazynLinkowKV(env, broadcasterId) {
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu OAUTH_TOKENS — wymagane wdrożenie migracji Durable Object.');
  }
  if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
    throw new Error('Nieprawidłowy ID kanału dla blokady powiązań KV.');
  }
  return env.OAUTH_TOKENS.getByName(`links-${broadcasterId}`);
}

async function sprawdzLimitZadan(env, identity, bucket, limit, windowMs) {
  if (typeof identity !== 'string' || !identity || identity.length > 256
    || typeof bucket !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(bucket)) {
    throw new TypeError('Nieprawidłowa tożsamość lub zakres limitu żądań.');
  }
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    return { allowed: false, retryAfterSeconds: 60, unavailable: true };
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const identityHash = base64UrlEncode(digest);
  const store = env.OAUTH_TOKENS.getByName(`rate-limit-${identityHash[0]}`);
  if (!store || typeof store.consumujLimitZadania !== 'function') {
    return { allowed: false, retryAfterSeconds: 60, unavailable: true };
  }
  const result = await store.consumujLimitZadania(`${identityHash}:${bucket}`, limit, windowMs);
  return {
    allowed: result?.allowed === true,
    retryAfterSeconds: result?.allowed === true ? 0 : Math.max(1, Math.ceil((result?.retryAfterMs || 60_000) / 1000)),
    unavailable: false,
  };
}

async function uzupelnijIndeksIdKickKV(env, broadcasterId, odnówBlokade) {
  const markerKey = `link:index-ready:${broadcasterId}`;
  if (await env.SUBS_KV.get(markerKey) === '1') return { complete: true, alreadyReady: true };

  const cursorKey = `link:index-cursor:${broadcasterId}`;
  const cursor = await env.SUBS_KV.get(cursorKey);
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length > 2048)) {
    throw new Error('Zapisany kursor indeksu Kick ID jest nieprawidłowy.');
  }
  if (!await odnówBlokade()) throw new Error('Utracono blokadę przed budowaniem indeksu Kick ID.');
  const page = await env.SUBS_KV.list({ prefix: 'link:discord:', cursor: cursor || undefined, limit: 200 });
  if (!page || !Array.isArray(page.keys) || typeof page.list_complete !== 'boolean') {
    throw new Error('KV zwróciło nieprawidłową stronę podczas budowania indeksu Kick ID.');
  }

  for (let index = 0; index < page.keys.length; index++) {
    if (index > 0 && index % 25 === 0 && !await odnówBlokade()) {
      throw new Error('Utracono blokadę podczas budowania indeksu Kick ID.');
    }
    const item = page.keys[index];
    if (!item || typeof item.name !== 'string' || !item.name.startsWith('link:discord:')) {
      throw new Error('KV zwróciło nieprawidłowy klucz powiązania.');
    }
    const record = await env.SUBS_KV.get(item.name, 'json');
    if (!record || record.kick_user_id == null) continue;
    const kickId = String(record.kick_user_id);
    const discordId = String(record.discord_id || '');
    if (!/^[0-9]{1,32}$/.test(kickId) || !/^[0-9]{17,20}$/.test(discordId)) {
      throw new Error('Istniejące powiązanie KV ma nieprawidłowe ID; indeks Kick ID nie został zatwierdzony.');
    }
    const indexKey = `link:kick-id:${kickId}`;
    const indexed = await env.SUBS_KV.get(indexKey, 'json');
    if (indexed && indexed.discord_id !== discordId) {
      const indexedOwner = await env.SUBS_KV.get(`link:discord:${indexed.discord_id}`, 'json');
      // link:discord jest źródłem prawdy. Brak rekordu właściciela oznacza
      // osierocony indeks po przerwanym zapisie; można go bezpiecznie odbudować.
      if (indexedOwner && String(indexedOwner.kick_user_id || '') === kickId) {
        throw new Error('Wykryto duplikat Kick User ID w istniejących powiązaniach KV. Wymagana ręczna naprawa przed dalszym łączeniem kont.');
      }
      await env.SUBS_KV.delete(indexKey);
    }
    await env.SUBS_KV.put(indexKey, JSON.stringify(record));
  }

  if (page.list_complete) {
    await env.SUBS_KV.delete(cursorKey);
    if (!await odnówBlokade()) throw new Error('Utracono blokadę przed zatwierdzeniem indeksu Kick ID.');
    await env.SUBS_KV.put(markerKey, '1');
    return { complete: true, processed: page.keys.length };
  }
  if (typeof page.cursor !== 'string' || !page.cursor || page.cursor === cursor) {
    throw new Error('Paginacja KV nie zakończyła się poprawnie; indeks Kick ID nie został zatwierdzony.');
  }
  await env.SUBS_KV.put(cursorKey, page.cursor, { expirationTtl: 86_400 });
  return { complete: false, processed: page.keys.length };
}

async function zapiszTokenJednorazowy(env, token, typ, dane) {
  return magazynTokenow(env, token).zapisz(token, typ, dane, Date.now() + TOKEN_TTL_MS);
}
async function zuzyjTokenJednorazowy(env, token, typ) {
  return magazynTokenow(env, token).zuzyj(token, typ);
}
async function zarezerwujTokenOAuth(env, token) {
  return magazynTokenow(env, token).zarezerwuj(token, 'oauth-state', 120_000);
}
async function zakonczTokenOAuth(env, token, rezerwacjaId) {
  return magazynTokenow(env, token).zakoncz(token, 'oauth-state', rezerwacjaId);
}
async function zwolnijTokenOAuth(env, token, rezerwacjaId) {
  return magazynTokenow(env, token).zwolnij(token, 'oauth-state', rezerwacjaId);
}

const KICK_AUTHORIZE_URL = 'https://id.kick.com/oauth/authorize';
const KICK_TOKEN_URL = 'https://id.kick.com/oauth/token';
const KICK_USERS_URL = 'https://api.kick.com/public/v1/users';
const KICK_PUBLIC_KEY_URL = 'https://api.kick.com/public/v1/public-key';
const KICK_EVENTS_URL = 'https://api.kick.com/public/v1/events/subscriptions';
const USERNAME_RE = /^[a-zA-Z0-9_-]{1,25}$/;
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const text = (body, status = 200, extra = {}) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });

function base64UrlEncode(buffer) {
  const bytes = new Uint8Array(buffer); let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomString(length = 48) { const bytes = new Uint8Array(length); crypto.getRandomValues(bytes); return base64UrlEncode(bytes); }
async function sha256(value) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)); }
async function hmac(value, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64UrlEncode(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
}
async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  // Workers ma natywne timingSafeEqual; fallback Node zachowuje stałą długość porównania.
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(hashA, hashB);
  }
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let roznica = 0;
  for (let i = 0; i < bytesA.length; i++) roznica |= bytesA[i] ^ bytesB[i];
  return roznica === 0;
}
async function bearerAuthorized(request, env) {
  const sekret = env.BOT_API_SECRET;
  if (typeof sekret !== 'string' || !sekret) return false;
  const value = request.headers.get('Authorization') || '';
  return constantTimeEqual(value, `Bearer ${sekret}`);
}
async function adminBearerAuthorized(request, env) {
  const sekret = env.ADMIN_API_SECRET;
  if (typeof sekret !== 'string' || !sekret) return false;
  const sekretBota = env.BOT_API_SECRET;
  if (
    typeof sekretBota === 'string' && sekretBota
    && await constantTimeEqual(sekret, sekretBota)
  ) return false;
  const value = request.headers.get('Authorization') || '';
  return constantTimeEqual(value, `Bearer ${sekret}`);
}
async function parseJsonResponse(response, label) {
  const raw = await response.text();
  let data; try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`${label}: odpowiedź API nie jest poprawnym JSON-em.`); }
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  return data;
}
async function fetchKickPublicKey(env, { forceRefresh = false } = {}) {
  const cacheKey = 'kick:public_key';
  const cooldownKey = 'kick:public_key:refresh_cooldown';
  const readCached = async () => {
    const cached = await env.SUBS_KV.get(cacheKey);
    if (!cached) return null;
    try {
      await importRsaPublicKey(cached);
      return cached;
    } catch {
      await env.SUBS_KV.delete(cacheKey);
      return null;
    }
  };

  if (!forceRefresh) {
    const cached = await readCached();
    if (cached) return cached;
  } else if (await env.SUBS_KV.get(cooldownKey)) {
    const cached = await readCached();
    if (cached) return cached;
  }

  const coordinator = env.OAUTH_TOKENS?.getByName?.('kick-public-key');
  if (!coordinator || typeof coordinator.zarezerwujBlokade !== 'function'
    || typeof coordinator.zwolnijBlokade !== 'function') {
    throw new Error('Brak Durable Object do koordynacji odświeżania klucza publicznego Kick.');
  }
  const cachedBeforeLock = await env.SUBS_KV.get(cacheKey);
  const lockId = await coordinator.zarezerwujBlokade('public-key', 30_000);
  if (!lockId) {
    // Inny request pobiera właśnie klucz. Poczekaj na jego zapis zamiast
    // wysyłać równoległe żądanie do Kick API.
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const cached = await readCached();
      const cooldown = forceRefresh ? await env.SUBS_KV.get(cooldownKey) : null;
      if (cached && (!forceRefresh || cached !== cachedBeforeLock || cooldown)) return cached;
    }
    throw new Error('Odświeżanie klucza publicznego Kick jest już wykonywane.');
  }

  try {
    if (forceRefresh) {
      if (await env.SUBS_KV.get(cooldownKey)) {
        const cached = await readCached();
        if (cached) return cached;
      }
    } else {
      const cached = await readCached();
      if (cached) return cached;
    }

    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(KICK_PUBLIC_KEY_URL, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok && (response.status === 429 || response.status >= 500) && attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }
        const data = await parseJsonResponse(response, 'Pobieranie klucza publicznego Kick');
        const pem = data.public_key || data.data?.public_key;
        if (typeof pem !== 'string' || !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----$/.test(pem.trim())) {
          throw new Error('Kick API nie zwróciło poprawnego klucza publicznego.');
        }
        await importRsaPublicKey(pem);
        await env.SUBS_KV.put(cacheKey, pem, { expirationTtl: 3600 });
        if (forceRefresh) await env.SUBS_KV.put(cooldownKey, '1', { expirationTtl: 60 });
        return pem;
      } catch (error) {
        lastError = error;
        if (attempt === 0 && (error.name === 'TypeError' || /HTTP (429|5\d\d)/.test(error.message))) {
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }
        break;
      }
    }
    throw lastError || new Error('Nie udało się pobrać klucza publicznego Kick.');
  } finally {
    await coordinator.zwolnijBlokade('public-key', lockId);
  }
}
async function importRsaPublicKey(pem) {
  const body = pem.replace(/-----BEGIN PUBLIC KEY-----/, '').replace(/-----END PUBLIC KEY-----/, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), c => c.charCodeAt(0));
  return crypto.subtle.importKey('spki', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}
async function verifyWebhookSignature(env, headers, rawBody) {
  const id = headers.get('Kick-Event-Message-Id');
  const timestamp = headers.get('Kick-Event-Message-Timestamp');
  const encodedSignature = headers.get('Kick-Event-Signature');
  if (!id || !/^[A-Za-z0-9._:-]{1,200}$/.test(id) || !timestamp || !encodedSignature) return false;
  const eventTime = Date.parse(timestamp);
  if (!Number.isFinite(eventTime) || Math.abs(Date.now() - eventTime) > 5 * 60 * 1000) return false;
  try {
    let pem = await fetchKickPublicKey(env);
    const signature = Uint8Array.from(atob(encodedSignature), c => c.charCodeAt(0));
    const payload = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`);
    let key = await importRsaPublicKey(pem);
    let valid = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, payload);

    if (!valid) {
      // Helper serializuje refresh przez Durable Object i respektuje cooldown.
      // Dzięki temu równoległe webhooki nie odpytują Kick API jednocześnie.
      pem = await fetchKickPublicKey(env, { forceRefresh: true });
      key = await importRsaPublicKey(pem);
      valid = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, payload);
    }
    if (!valid) return false;
    // Deduplikacja i zapis ID są wykonywane dopiero po udanym przetworzeniu payloadu.
    // Dzięki temu błąd zapisu nie blokuje ponownej dostawy tego samego webhooka.
    return { valid: true, id };
  } catch (error) { console.error('Weryfikacja webhooka nie powiodła się:', error.message); return false; }
}
function repozytorium(env, wymus = false) {
  if (env.D1_ENABLED !== undefined && !['true', 'false'].includes(env.D1_ENABLED)) {
    throw new Error('D1_ENABLED musi mieć dokładnie wartość true albo false.');
  }
  if (env.D1_ENABLED === 'true') {
    if (!env.DB || typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function') {
      throw new Error('D1_ENABLED=true wymaga poprawnego bindingu DB; przełączenie na KV jest zabronione.');
    }
    return utworzRepozytoriumD1(env.DB);
  }
  if (wymus && env.DB && typeof env.DB.prepare === 'function' && typeof env.DB.batch === 'function') {
    return utworzRepozytoriumD1(env.DB);
  }
  return null;
}
function zapisyZamrozone(env) {
  // Brak zmiennej zachowuje zgodność starszych testów/środowisk; każda jawna,
  // nieznana wartość jest traktowana jak aktywny freeze (fail-closed).
  return env.MIGRATION_WRITE_FREEZE !== undefined
    && env.MIGRATION_WRITE_FREEZE !== 'false';
}
function sprawdzKonfiguracjeBackendu(env) {
  if (env.D1_ENABLED !== undefined && !['true', 'false'].includes(env.D1_ENABLED)) {
    throw new Error('D1_ENABLED musi mieć dokładnie wartość true albo false.');
  }
  if (env.D1_ENABLED === 'true' && (
    !env.DB || typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function'
  )) {
    throw new Error('D1_ENABLED=true wymaga poprawnego bindingu DB; przełączenie na KV jest zabronione.');
  }
}
function magazynCutoveru(env, broadcasterId) {
  if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
    throw new Error('Nieprawidłowy broadcaster ID dla latcha cutoveru.');
  }
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu Durable Object wymaganego do weryfikacji cutoveru.');
  }
  const magazyn = env.OAUTH_TOKENS.getByName(`cutover-${broadcasterId}`);
  if (
    typeof magazyn.pobierzStanCutoveru !== 'function'
    || typeof magazyn.oznaczCutoverD1 !== 'function'
  ) throw new Error('Durable Object nie obsługuje latcha cutoveru. Wdróż nową wersję Workera.');
  return magazyn;
}

function magazynPreflightMigracji(env, broadcasterId) {
  if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
    throw new Error('Nieprawidłowy broadcaster ID dla preflightu migracji.');
  }
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu Durable Object wymaganego do globalnego preflightu migracji.');
  }
  const magazyn = env.OAUTH_TOKENS.getByName(`migration-preflight-${broadcasterId}`);
  if (
    typeof magazyn.utworzPreflightMigracji !== 'function'
    || typeof magazyn.pobierzPreflightMigracji !== 'function'
    || typeof magazyn.zapiszStronePreflightMigracji !== 'function'
  ) throw new Error('Durable Object nie obsługuje globalnego preflightu migracji. Wdróż nową wersję Workera.');
  return magazyn;
}

function rejestrCutoveru(env) {
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu Durable Object wymaganego do weryfikacji rejestru cutoveru.');
  }
  const rejestr = env.OAUTH_TOKENS.getByName('cutover-registry');
  if (
    typeof rejestr.pobierzGlobalnyStanCutoveru !== 'function'
    || typeof rejestr.oznaczGlobalnyCutoverD1 !== 'function'
  ) throw new Error('Durable Object nie obsługuje rejestru cutoveru. Wdróż nową wersję Workera.');
  return rejestr;
}

async function blokujPowrotDoKvPoMigracji(env, pathname) {
  if (['/', '/preview', '/api/admin/migrate-kv'].includes(pathname)) return null;
  if (!env.SUBS_KV || typeof env.SUBS_KV.get !== 'function') {
    return 'd1_cutover_marker_unavailable';
  }
  // ID środowiska jest silnie spójnym kluczem partycji DO.
  // KV nie może być źródłem ID, bo jego odczyt może być chwilowo nieaktualny.
  const configuredId = String(env.KICK_BROADCASTER_ID || '').trim();
  if (!/^[0-9]{1,32}$/.test(configuredId)) {
    return 'd1_cutover_broadcaster_unavailable';
  }
  const storedId = await env.SUBS_KV.get('config:broadcaster_id');
  if (storedId && storedId !== configuredId) {
    return 'd1_cutover_broadcaster_mismatch';
  }

  let rejestr;
  let stanGlobalny;
  let backendKanalu;
  try {
    rejestr = rejestrCutoveru(env);
    stanGlobalny = await rejestr.pobierzGlobalnyStanCutoveru();
    if (stanGlobalny && stanGlobalny.broadcaster_id !== configuredId) {
      return 'd1_cutover_broadcaster_mismatch';
    }
    if (stanGlobalny && stanGlobalny.backend !== 'd1') {
      return 'd1_cutover_registry_invalid';
    }
    backendKanalu = await magazynCutoveru(env, configuredId).pobierzStanCutoveru(configuredId);
  } catch (error) {
    console.error('Odczyt rejestru/latcha cutoveru nie powiódł się:', error.message);
    return 'd1_cutover_latch_unavailable';
  }

  if (stanGlobalny?.backend === 'd1') {
    if (backendKanalu !== 'd1') return 'd1_cutover_channel_latch_incomplete';
    return env.D1_ENABLED === 'true' ? null : 'd1_cutover_requires_d1_backend';
  }
  if (stanGlobalny !== null && stanGlobalny !== undefined) return 'd1_cutover_registry_invalid';
  if (backendKanalu === 'd1') return 'd1_cutover_registry_repair_required';
  if (backendKanalu !== null) return 'd1_cutover_latch_invalid';

  // Marker KV może wykryć stary cutover wymagający jednorazowej promocji do DO,
  // ale nigdy samodzielnie nie autoryzuje przełączenia na D1.
  const marker = await env.SUBS_KV.get('config:d1_cutover_complete');
  if (marker != null) {
    if (String(marker) !== configuredId) return 'd1_cutover_broadcaster_mismatch';
    return 'd1_cutover_latch_repair_required';
  }
  return env.D1_ENABLED === 'true' ? 'd1_cutover_requires_completed_migration' : null;
}

async function oznaczWymaganyBackendD1(env, broadcasterId) {
  const id = String(broadcasterId);
  const zapisanyId = await env.SUBS_KV.get('config:broadcaster_id');
  const skonfigurowanyId = String(env.KICK_BROADCASTER_ID || '').trim();
  if (
    (zapisanyId && zapisanyId !== id)
    || (skonfigurowanyId && skonfigurowanyId !== id)
  ) throw new Error('Broadcaster ID nie zgadza się z ukończoną migracją D1.');
  if (!zapisanyId) {
    if (skonfigurowanyId !== id) {
      throw new Error('Przed cutoverem skonfiguruj KICK_BROADCASTER_ID albo utrwal config:broadcaster_id.');
    }
    // Jeśli ID nie było wcześniej zapisane, wymagamy stałej konfiguracji środowiska,
    // aby gate mógł znaleźć partycję DO mimo eventual consistency KV.
    await env.SUBS_KV.put('config:broadcaster_id', id);
  }
  // Rejestr instalacji jest punktem zatwierdzenia cutoveru.
  // Po jego zapisie brak latcha kanału blokuje ruch aż do bezpiecznego retry.
  await rejestrCutoveru(env).oznaczGlobalnyCutoverD1(id);
  await magazynCutoveru(env, id).oznaczCutoverD1(id);
  const klucz = 'config:d1_cutover_complete';
  const obecny = await env.SUBS_KV.get(klucz);
  if (obecny && obecny !== id) {
    throw new Error('Znacznik cutoveru D1 wskazuje inny kanał Kick.');
  }
  if (obecny !== id) await env.SUBS_KV.put(klucz, id);
}
function odpowiedzZamrozenia() {
  return text('Operacje zapisu są czasowo wstrzymane na czas migracji backendu. Spróbuj ponownie po zakończeniu przełączenia.', 503, { 'Retry-After': '120' });
}
async function pobierzBroadcasterId(env) {
  const configured = String(env.KICK_BROADCASTER_ID || '').trim();
  const stored = await env.SUBS_KV.get('config:broadcaster_id');
  if (stored && !/^[0-9]{1,32}$/.test(stored)) throw new Error('Zapisany ID kanału Kick jest nieprawidłowy.');
  if (configured && !/^[0-9]{1,32}$/.test(configured)) throw new Error('KICK_BROADCASTER_ID ma nieprawidłowy format.');
  if (stored && configured && stored !== configured) {
    throw new Error('KICK_BROADCASTER_ID nie zgadza się z autoryzowanym kanałem Kick.');
  }
  if (stored) {
    const repo = repozytorium(env);
    if (repo) {
      let username = await env.SUBS_KV.get('config:broadcaster_username');
      if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        const owner = await kickCurrentUser(await getBroadcasterAccessToken(env));
        if (owner.user_id !== stored) throw new Error('Token OAuth należy do innego kanału Kick niż zapisany broadcaster ID.');
        username = owner.username;
        await env.SUBS_KV.put('config:broadcaster_username', username);
      }
      // Naprawia częściowy zapis KV→D1 po wcześniejszej awarii; operacja jest idempotentna.
      await repo.zapiszKanal({ broadcasterId: stored, username });
    }
    return stored;
  }

  // Przy pierwszej konfiguracji potwierdzamy ID przez autoryzowany token właściciela.
  const owner = await kickCurrentUser(await getBroadcasterAccessToken(env));
  if (configured && configured !== owner.user_id) {
    throw new Error('Token OAuth należy do innego kanału Kick niż KICK_BROADCASTER_ID.');
  }
  await env.SUBS_KV.put('config:broadcaster_id', owner.user_id);
  await env.SUBS_KV.put('config:broadcaster_username', owner.username);
  const repo = repozytorium(env);
  if (repo) await repo.zapiszKanal({ broadcasterId: owner.user_id, username: owner.username });
  return owner.user_id;
}
function magazynBlokadOdświeżania(env) {
  if (!env.OAUTH_TOKENS || typeof env.OAUTH_TOKENS.getByName !== 'function') {
    throw new Error('Brak bindingu OAUTH_TOKENS — odświeżanie tokenu wymaga Durable Object.');
  }
  const magazyn = env.OAUTH_TOKENS.getByName('refresh-owner');
  const wymagane = [
    'pobierzTokeny', 'zainicjujTokeny', 'zapiszTokeny', 'nowaGeneracjaOAuth',
    'zapiszOdswiezoneTokeny', 'zarezerwujBlokade', 'zwolnijBlokade',
  ];
  if (wymagane.some((metoda) => typeof magazyn[metoda] !== 'function')) {
    throw new Error('Binding OAUTH_TOKENS ma nieaktualną klasę Durable Object. Wdróż nową wersję Workera.');
  }
  return magazyn;
}
async function saveTokens(env, tokens, opcje = {}) {
  const expiresIn = Number(tokens?.expires_in);
  if (typeof tokens?.access_token !== 'string' || !tokens.access_token
    || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > 31_536_000) {
    throw new Error('Kick OAuth zwrócił niekompletne lub nieprawidłowe tokeny.');
  }
  const magazyn = magazynBlokadOdświeżania(env);
  // Kick zwraca nowy refresh_token zarówno dla authorization_code, jak i refresh_token.
  // Nie wolno zachowywać starego tokena po udanej rotacji, bo provider mógł go unieważnić.
  if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) {
    throw new Error('Kick OAuth nie zwrócił wymaganego refresh_token.');
  }
  const refreshToken = tokens.refresh_token;
  const dane = {
    access_token: tokens.access_token,
    refresh_token: refreshToken,
    expires_at: Date.now() + expiresIn * 1000,
  };
  if (opcje.idBlokady) {
    const zapisano = await magazyn.zapiszOdswiezoneTokeny(
      dane, opcje.idBlokady, opcje.poprzedniRefreshToken,
    );
    if (!zapisano) throw new Error('Odrzucono zapis tokenów: blokada wygasła lub refresh token został już zmieniony.');
    return;
  }
  if (!Number.isSafeInteger(opcje.generacja) || opcje.generacja < 1) {
    throw new Error('Brak poprawnej generacji autoryzacji właściciela.');
  }
  const zapisano = await magazyn.zapiszTokeny(dane, opcje.generacja);
  if (!zapisano) {
    throw new Error('Odrzucono zapis tokenów: istnieje nowsza autoryzacja właściciela.');
  }
}
async function pobierzTokenyWlasciciela(env) {
  const magazyn = magazynBlokadOdświeżania(env);
  let dane = await magazyn.pobierzTokeny();
  if (dane) return dane;
  // Jednorazowy, atomowy import ze starego KV. Po nim KV nie jest już źródłem prawdy.
  const legacy = await env.SUBS_KV.get('ljay:tokens', 'json');
  if (!legacy) return null;
  if (typeof legacy.access_token !== 'string' || typeof legacy.refresh_token !== 'string'
    || !Number.isSafeInteger(legacy.expires_at) || legacy.expires_at <= 0) {
    throw new Error('Stary zapis tokenów Kick w KV jest niekompletny.');
  }
  dane = await magazyn.zainicjujTokeny(legacy);
  return dane;
}
async function getBroadcasterAccessToken(env, timeoutMs = 10_000) {
  const blokady = magazynBlokadOdświeżania(env);
  const tokenWazny = (dane) => (
    typeof dane?.access_token === 'string' && dane.access_token
    && Number.isSafeInteger(dane.expires_at) && Date.now() < dane.expires_at - 60_000
  );
  const pobierzZapisane = () => pobierzTokenyWlasciciela(env);

  let raw = await pobierzZapisane();
  if (!raw) throw new Error('Brak tokenów właściciela kanału. Administrator musi wygenerować link przez /api/owner/start.');
  if (tokenWazny(raw)) return raw.access_token;

  const czasFetch = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : 10_000;
  const czasOczekiwania = Date.now() + Math.min(czasFetch, 10_000) + 2_000;
  const czasLease = Math.min(Math.max(czasFetch + 10_000, 20_000), 120_000);
  let rezerwacjaId = null;

  // SQLite w Durable Object jest jedynym źródłem prawdy dla rotowanych tokenów.
  while (!rezerwacjaId) {
    rezerwacjaId = await blokady.zarezerwujBlokade('broadcaster', czasLease);
    if (rezerwacjaId) break;
    raw = await blokady.pobierzTokeny();
    if (tokenWazny(raw)) return raw.access_token;
    if (Date.now() >= czasOczekiwania) {
      throw new Error('Odświeżanie tokenu Kick jest już przetwarzane. Spróbuj ponownie za chwilę.');
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  try {
    raw = await pobierzZapisane();
    if (!raw) throw new Error('Brak tokenów właściciela kanału.');
    if (tokenWazny(raw)) return raw.access_token;
    if (typeof raw.refresh_token !== 'string' || !raw.refresh_token) {
      throw new Error('Brak refresh_token właściciela kanału.');
    }
    const opcjeFetch = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: raw.refresh_token,
        client_id: env.KICK_CLIENT_ID, client_secret: env.KICK_CLIENT_SECRET,
      }),
      signal: AbortSignal.timeout(czasFetch),
    };
    const response = await fetch(KICK_TOKEN_URL, opcjeFetch);
    const tokens = await parseJsonResponse(response, 'Odświeżanie tokenu Kick');
    await saveTokens(env, tokens, {
      idBlokady: rezerwacjaId,
      poprzedniRefreshToken: raw.refresh_token,
    });
    return tokens.access_token;
  } finally {
    await blokady.zwolnijBlokade('broadcaster', rezerwacjaId)
      .catch((error) => console.error('Zwolnienie blokady odświeżania OAuth:', error.message));
  }
}
async function kickCurrentUser(accessToken, timeoutMs = 10_000) {
  const opcje = { headers: { Authorization: `Bearer ${accessToken}` } };
  if (timeoutMs > 0) opcje.signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(KICK_USERS_URL, opcje);
  const data = await parseJsonResponse(response, 'Pobieranie tożsamości Kick');
  const user = Array.isArray(data.data) ? data.data[0] : data.data;
  if (
    !user || typeof user.username !== 'string' || !USERNAME_RE.test(user.username)
    || user.user_id == null || !/^[0-9]{1,32}$/.test(String(user.user_id))
  ) throw new Error('Nie udało się potwierdzić poprawnej tożsamości konta Kick.');
  return { username: user.username, user_id: String(user.user_id) };
}
async function handleAuthorize(request, env) {
  if (zapisyZamrozone(env)) return odpowiedzZamrozenia();
  if (request.method !== 'GET') return text('Method Not Allowed', 405);
  const url = new URL(request.url); const linkToken = url.searchParams.get('link_token'); const ownerToken = url.searchParams.get('owner_token');
  let linkDiscordId = null; let ownerFlow = false;
  if (linkToken && ownerToken) return text('Nieprawidłowe parametry OAuth.', 400);
  if (linkToken) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(linkToken)) return text('Nieprawidłowy lub wygasły link łączenia kont.', 403);
    const pendingLink = await zuzyjTokenJednorazowy(env, linkToken, 'link-start');
    if (!pendingLink || !/^\d{17,20}$/.test(String(pendingLink.discord_id || ''))) return text('Link łączenia kont wygasł lub został już użyty. Uruchom /polacz-konto ponownie.', 403);
    linkDiscordId = String(pendingLink.discord_id);
  } else if (ownerToken) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(ownerToken) || !await zuzyjTokenJednorazowy(env, ownerToken, 'owner-start')) return text('Link administracyjny wygasł lub został już użyty.', 403);
    ownerFlow = true;
  } else {
    return text('Aby połączyć konto widza, użyj /polacz-konto na Discordzie. Autoryzację właściciela kanału uruchamia administrator.', 403);
  }
  const verifier = randomString(64); const challenge = base64UrlEncode(await sha256(verifier)); const state = randomString(24);
  const generacja = ownerFlow ? await magazynBlokadOdświeżania(env).nowaGeneracjaOAuth() : null;
  await zapiszTokenJednorazowy(env, state, 'oauth-state', {
    verifier, discord_id: linkDiscordId, owner: ownerFlow, created_at: Date.now(),
    ...(ownerFlow ? { generacja } : {}),
  });
  const scope = ownerFlow ? 'user:read events:subscribe' : 'user:read';
  const params = new URLSearchParams({ response_type: 'code', client_id: env.KICK_CLIENT_ID, redirect_uri: env.REDIRECT_URI, scope, code_challenge: challenge, code_challenge_method: 'S256', state });
  return Response.redirect(`${KICK_AUTHORIZE_URL}?${params}`, 302);
}
async function handleCallback(request, env) {
  if (zapisyZamrozone(env)) return odpowiedzZamrozenia();
  if (request.method !== 'GET') return text('Method Not Allowed', 405, { Allow: 'GET' });
  const url = new URL(request.url);
  if (url.searchParams.has('error')) return text('Logowanie Kick zostało anulowane lub odrzucone. Uruchom autoryzację ponownie.', 400);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || code.length > 2048 || !state || !/^[A-Za-z0-9_-]{20,200}$/.test(state)) {
    return text('Brak kodu OAuth lub nieprawidłowy parametr state.', 400);
  }
  const rezerwacja = await zarezerwujTokenOAuth(env, state);
  if (!rezerwacja || !rezerwacja.dane
    || !Number.isSafeInteger(rezerwacja.dane.created_at)
    || rezerwacja.dane.created_at <= 0
    || rezerwacja.dane.created_at > Date.now() + 30_000
    || Date.now() - rezerwacja.dane.created_at > TOKEN_TTL_MS
    || (rezerwacja.dane.owner === true
      && (!Number.isSafeInteger(rezerwacja.dane.generacja) || rezerwacja.dane.generacja < 1))) {
    return text('Link wygasł, jest nieprawidłowy lub autoryzacja jest już przetwarzana. Spróbuj ponownie za chwilę.', 400);
  }
  const pending = rezerwacja.dane;
  let tokens;
  try {
    const response = await fetch(KICK_TOKEN_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: env.KICK_CLIENT_ID,
        client_secret: env.KICK_CLIENT_SECRET, redirect_uri: env.REDIRECT_URI,
        code, code_verifier: pending.verifier,
      }),
    });
    tokens = await parseJsonResponse(response, 'Wymiana kodu OAuth');
    if (!await zakonczTokenOAuth(env, state, rezerwacja.id)) {
      throw new Error('Nie udało się zatwierdzić wykorzystania stanu OAuth.');
    }
  } catch (error) {
    await zwolnijTokenOAuth(env, state, rezerwacja.id).catch((releaseError) => {
      console.error('Nie udało się zwolnić rezerwacji OAuth:', releaseError.message);
    });
    console.error('Wymiana kodu OAuth:', error.message);
    return text('Nie udało się zakończyć autoryzacji Kick. Jeśli błąd się powtórzy, uruchom autoryzację ponownie.', 502);
  }
  if (pending.discord_id) {
    let subscriptionBackfillPending = false;
    try {
      const user = await kickCurrentUser(tokens.access_token, 10_000);
      const username = user.username.toLowerCase();
      if (!USERNAME_RE.test(username)) return text('Kick zwrócił nieobsługiwany nick. Skontaktuj się z administratorem.', 400);
      const record = { discord_id: pending.discord_id, username, kick_user_id: user.user_id, linked_at: new Date().toISOString() };
      const repo = repozytorium(env);
      if (repo) {
        const broadcasterId = await pobierzBroadcasterId(env);
        try {
          // Link i backfill historycznych subskrypcji są jednym batch-em D1.
          // Nie raportujemy callbacka jako nieudanego po częściowym zapisaniu linku.
          await repo.polaczKonto({
            broadcasterId, discordUserId: pending.discord_id,
            kickUserId: user.user_id, kickUsername: username,
          });
        } catch (error) {
          if (/UNIQUE|constraint/i.test(error.message)) return text('To konto Kick jest już połączone z innym kontem Discord na tym kanale.', 409);
          throw error;
        }
      } else {
        // KV nie oferuje transakcji ani compare-and-set. Wspólna blokada DO
        // serializuje wszystkie relinkowania tego kanału, a indeks po Kick ID
        // zapobiega duplikatom mimo zmiany nicku.
        const linkStore = magazynLinkowKV(env, await pobierzBroadcasterId(env));
        const lockId = await linkStore.zarezerwujBlokade('account-links', 120_000);
        if (!lockId) return text('Łączenie kont jest chwilowo zajęte. Spróbuj ponownie za chwilę.', 503, { 'Retry-After': '2' });
        try {
          const odnówBlokade = () => linkStore.odnówBlokade('account-links', lockId, 120_000);
          if (!await odnówBlokade()) throw new Error('Nie udało się potwierdzić blokady powiązań KV.');
          const indexBuild = await uzupelnijIndeksIdKickKV(env, await pobierzBroadcasterId(env), odnówBlokade);
          if (!indexBuild.complete) {
            return text('Indeks powiązań jest budowany. Ponów komendę /polacz-konto za chwilę, aby dokończyć łączenie.', 503, { 'Retry-After': '5' });
          }
          const discordKey = `link:discord:${pending.discord_id}`;
          const kickIdKey = `link:kick-id:${user.user_id}`;
          const kickNameKey = `link:kick:${username}`;
          const previous = await env.SUBS_KV.get(discordKey, 'json');
          const [existingById, existingByName] = await Promise.all([
            env.SUBS_KV.get(kickIdKey, 'json'),
            env.SUBS_KV.get(kickNameKey, 'json'),
          ]);

          if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
          if (existingById && existingById.discord_id !== pending.discord_id) {
            // Po przerwanym relinkowaniu indeks może wskazywać poprzednie konto.
            // Jest nieaktualny tylko wtedy, gdy jego rekord Discord wskazuje już inne Kick ID.
            const indexedOwner = await env.SUBS_KV.get(`link:discord:${existingById.discord_id}`, 'json');
            if (indexedOwner && String(indexedOwner.kick_user_id || '') === String(user.user_id)) {
              return text('To konto Kick jest już połączone z innym kontem Discord. Skontaktuj się z administratorem.', 409);
            }
            if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
            await env.SUBS_KV.delete(kickIdKey);
          }

          if (existingByName && existingByName.discord_id !== pending.discord_id) {
            const oldKickId = existingByName.kick_user_id == null ? null : String(existingByName.kick_user_id);
            const nameOwner = await env.SUBS_KV.get(`link:discord:${existingByName.discord_id}`, 'json');
            const ownerKickId = nameOwner?.kick_user_id == null ? null : String(nameOwner.kick_user_id);
            const ownerUsername = String(nameOwner?.username || '').toLowerCase();
            const staleNameIndex = !nameOwner
              || ownerUsername !== username.toLowerCase()
              || ownerKickId !== oldKickId;
            if (staleNameIndex) {
              if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
              await env.SUBS_KV.delete(kickNameKey);
            } else {
              // Nick bez stabilnego ID to legacy wpis: konflikt rozstrzygamy zachowawczo.
              if (oldKickId === null || oldKickId === String(user.user_id)) {
                return text('Ten nick Kick jest już powiązany z innym kontem Discord. Skontaktuj się z administratorem.', 409);
              }
              // Nick mógł zostać zwolniony i ponownie przydzielony przez Kick.
            }
          }

          // Najpierw zapisujemy indeks unikalności. Jeśli Worker przerwie się
          // przed zapisem link:discord, kolejna próba rozpozna i usunie osierocony indeks.
          if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
          await env.SUBS_KV.put(kickIdKey, JSON.stringify(record));
          if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
          await env.SUBS_KV.put(discordKey, JSON.stringify(record));
          if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
          await env.SUBS_KV.put(kickNameKey, JSON.stringify(record));

          // Stare indeksy usuwamy dopiero po zapisaniu nowego powiązania.
          // Pozostawione po awarii wpisy są wykrywane jako nieaktualne przy następnym linkowaniu.
          if (previous?.kick_user_id && String(previous.kick_user_id) !== String(user.user_id)) {
            const oldIdKey = `link:kick-id:${previous.kick_user_id}`;
            const oldIdRecord = await env.SUBS_KV.get(oldIdKey, 'json');
            if (oldIdRecord?.discord_id === pending.discord_id) {
              if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
              await env.SUBS_KV.delete(oldIdKey);
            }
          }
          if (previous?.username && previous.username.toLowerCase() !== username) {
            const oldNameKey = `link:kick:${previous.username.toLowerCase()}`;
            const oldNameRecord = await env.SUBS_KV.get(oldNameKey, 'json');
            if (oldNameRecord?.discord_id === pending.discord_id) {
              if (!await odnówBlokade()) throw new Error('Utracono blokadę powiązań KV.');
              await env.SUBS_KV.delete(oldNameKey);
            }
          }
          // Backfill wykonujemy jeszcze pod blokadą powiązań. Funkcja pobiera
          // wspólny lease subskrypcji, współdzielony z webhookami KV.
          try {
            await uzupelnijIdSubskrypcjiPoNickuKV(env, {
              broadcasterId: await pobierzBroadcasterId(env),
              discordUserId: pending.discord_id,
              kickUserId: user.user_id, kickUsername: username,
            });
          } catch (error) {
            // The account link is already committed. A busy subscription lease
            // must not turn a successful OAuth link into a misleading 502.
            subscriptionBackfillPending = true;
            console.error('Konto Kick połączono, ale backfill subskrypcji wymaga ponowienia:', error.message);
          }
        } finally {
          await linkStore.zwolnijBlokade('account-links', lockId).catch((error) => {
            console.error('Nie udało się zwolnić blokady powiązań KV:', error.message);
          });
        }
      }
      return text(subscriptionBackfillPending
        ? `Połączono konto Kick @${username}, ale aktualizacja danych subskrypcji jest opóźniona. Jeśli rola nie pojawi się w ciągu 10 minut, uruchom /polacz-konto ponownie.`
        : `Połączono konto Kick @${username}. Możesz wrócić na Discorda; rola zostanie zsynchronizowana w ciągu 10 minut.`);
    } catch (error) { console.error('Błąd łączenia konta Kick:', error.message); return text('Nie udało się zweryfikować konta Kick. Spróbuj ponownie.', 502); }
  }
  if (!pending.owner) return text('Nieprawidłowy przepływ OAuth. Uruchom autoryzację ponownie.', 400);
  try {
    // Tokeny właściciela są przechowywane atomowo w SQLite Durable Object.
    const owner = await kickCurrentUser(tokens.access_token);
    const configuredId = String(env.KICK_BROADCASTER_ID || '').trim();
    const storedId = await env.SUBS_KV.get('config:broadcaster_id');
    if (configuredId && !/^[0-9]{1,32}$/.test(configuredId)) {
      return text('KICK_BROADCASTER_ID ma nieprawidłowy format.', 500);
    }
    if (storedId && !/^[0-9]{1,32}$/.test(storedId)) {
      return text('Zapisany ID kanału Kick jest nieprawidłowy.', 500);
    }
    if (
      (pending.expected_username && owner.username.toLowerCase() !== pending.expected_username)
      || (pending.expected_broadcaster_id && owner.user_id !== pending.expected_broadcaster_id)
      || (configuredId && owner.user_id !== configuredId)
      || (storedId && owner.user_id !== storedId)
    ) {
      return text('Autoryzowane konto Kick nie jest wcześniej skonfigurowanym kanałem. Zmiana kanału wymaga osobnej procedury.', 403);
    }
    // Nie zapisujemy tokenów ani konfiguracji, dopóki tożsamość kanału nie przejdzie kontroli.
    await saveTokens(env, tokens, { generacja: pending.generacja });
    await env.SUBS_KV.put('config:broadcaster_id', owner.user_id);
    await env.SUBS_KV.put('config:broadcaster_username', owner.username);
    const repo = repozytorium(env);
    if (repo) await repo.zapiszKanal({ broadcasterId: owner.user_id, username: owner.username });
  } catch (error) {
    console.error('Zapis autoryzacji właściciela:', error.message);
    if (error.message === 'Odrzucono zapis tokenów: istnieje nowsza autoryzacja właściciela.') {
      return text('Odrzucono spóźniony callback OAuth. Nowsze tokeny właściciela pozostają bez zmian.', 409);
    }
    return text('Kick autoryzował aplikację, ale zapis konfiguracji kanału się nie powiódł. Tokeny pozostają w Durable Object; ponów próbę konfiguracji bez ponownego OAuth.', 500);
  }
  return text('Autoryzacja właściciela kanału zakończona. Tokeny są zapisane w Durable Object. Administrator może teraz zarejestrować webhooki.');
}
async function handleRegisterEvents(request, env) {
  if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  if (!await adminBearerAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
  try {
    const broadcasterId = await pobierzBroadcasterId(env);
    const broadcasterNumber = Number(broadcasterId);
    if (!Number.isSafeInteger(broadcasterNumber) || broadcasterNumber <= 0) {
      return json({ error: 'invalid_broadcaster_id' }, 500);
    }
    const accessToken = await getBroadcasterAccessToken(env);
    const response = await fetch(KICK_EVENTS_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        broadcaster_user_id: broadcasterNumber,
        events: [
          { name: 'channel.subscription.new', version: 1 },
          { name: 'channel.subscription.renewal', version: 1 },
          { name: 'channel.subscription.gifts', version: 1 },
        ],
        method: 'webhook',
      }),
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch {
      return json({ error: 'invalid_kick_response' }, 502);
    }
    if (!response.ok) {
      console.error('Kick odrzucił rejestrację webhooków:', response.status, raw.slice(0, 300));
      return json({ error: 'kick_registration_failed', upstream_status: response.status }, 502);
    }
    const kontrola = walidujWynikRejestracjiWebhookow(data);
    if (!kontrola.ok) {
      console.error('Kick nie potwierdził wszystkich webhooków:', JSON.stringify(kontrola).slice(0, 500));
      return json({
        error: 'incomplete_registration',
        missing_events: kontrola.brakujace,
        rejected_events: kontrola.niepoprawne,
      }, 502);
    }
    // Zachowaj ID poprzednich rejestracji: Kick może jeszcze dostarczać
    // webhooki ze starej subskrypcji, a endpoint GET bywa niespójny po POST.
    const poprzednieId = await env.SUBS_KV.get('kick:webhook:subscription_ids', 'json');
    const identyfikatory = Object.fromEntries(
      OBSLUGIWANE_EVENTY_KICK.map((event) => {
        const previous = poprzednieId?.[event];
        const ids = Array.isArray(previous) ? previous : typeof previous === 'string' ? [previous] : [];
        return [event, [...new Set(ids.filter((id) => typeof id === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)))]];
      }),
    );
    for (const { name, subscription_id } of data.data) {
      if (!identyfikatory[name].includes(subscription_id)) identyfikatory[name].push(subscription_id);
    }
    await env.SUBS_KV.put('kick:webhook:subscription_ids', JSON.stringify(identyfikatory));
    // Zachowujemy krótki okres przejściowy dla wcześniej zarejestrowanych
    // webhooków, których ID nie było zapisane w starej wersji KV.
    await env.SUBS_KV.put(
      'kick:webhook:subscription_ids:strict_after',
      String(Date.now() + 12 * 60 * 60 * 1000),
    );
    await env.SUBS_KV.delete('kick:webhook:subscription_ids:bootstrap_started_at');
    return json({
      success: true,
      broadcaster_user_id: broadcasterId,
      registered_events: data.data.map(({ name, version, subscription_id }) => ({ name, version, subscription_id })),
    });
  } catch (error) {
    console.error('Rejestracja webhooków:', error.message);
    return json({ error: 'registration_failed' }, 502);
  }
}
async function odczytajBodyZLimitem(request, limitBajtow) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const fragmenty = [];
  let rozmiar = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      rozmiar += value.byteLength;
      if (rozmiar > limitBajtow) {
        await reader.cancel();
        return null;
      }
      fragmenty.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const dane = new Uint8Array(rozmiar);
  let offset = 0;
  for (const fragment of fragmenty) {
    dane.set(fragment, offset);
    offset += fragment.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(dane);
}

async function handleWebhook(request, env) {
  if (zapisyZamrozone(env)) return text('Migration write freeze', 503, { 'Retry-After': '120' });
  if (request.method !== 'POST') return text('Method Not Allowed', 405);
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > 256_000) return text('Payload Too Large', 413);
  let rawBody;
  try {
    rawBody = await odczytajBodyZLimitem(request, 256_000);
  } catch {
    return text('Invalid request body', 400);
  }
  if (rawBody === null) return text('Payload Too Large', 413);
  const verification = await verifyWebhookSignature(env, request.headers, rawBody);
  if (!verification || verification.valid !== true) return text('Invalid signature or stale event', 401);

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return text('Invalid JSON', 400); }
  const eventType = request.headers.get('Kick-Event-Type') || '';
  const eventVersion = request.headers.get('Kick-Event-Version') || '';
  if (!walidujTypIWersjeWebhooka(eventType, eventVersion)) {
    return text('Unsupported event type or version', 400);
  }
  const subscriptionId = request.headers.get('Kick-Event-Subscription-Id') || '';
  const repo = repozytorium(env);
  const broadcasterId = await pobierzBroadcasterId(env);
  const payloadBroadcasterId = String(payload?.broadcaster?.user_id ?? '');
  if (!walidujBroadcasteraWebhooka(payload, broadcasterId)) {
    console.warn('Odrzucono webhook dla innego kanału:', {
      eventId: verification.id,
      expectedBroadcasterId: broadcasterId,
      receivedBroadcasterId: payloadBroadcasterId || null,
    });
    return text('Broadcaster mismatch', 403);
  }
  const zapisaneSubskrypcje = await env.SUBS_KV.get('kick:webhook:subscription_ids', 'json');
  const poprawneSubscriptionId = /^[^\s\x00-\x1F\x7F]{1,128}$/u.test(subscriptionId);
  if (!poprawneSubscriptionId) return text('Unknown webhook subscription', 403);
  if (zapisaneSubskrypcje === null) {
    const bootstrapKey = 'kick:webhook:subscription_ids:bootstrap_started_at';
    let bootstrapStartedAt = Number(await env.SUBS_KV.get(bootstrapKey));
    if (!Number.isSafeInteger(bootstrapStartedAt) || bootstrapStartedAt <= 0) {
      bootstrapStartedAt = Date.now();
      await env.SUBS_KV.put(bootstrapKey, String(bootstrapStartedAt));
    }
    if (Date.now() - bootstrapStartedAt > 12 * 60 * 60 * 1000) {
      return text('Webhook subscription map bootstrap expired', 403);
    }
    console.warn('Webhook subscription map is not initialized; accepting signed event for pinned broadcaster during bootstrap.');
  } else if (!walidujIdSubskrypcjiWebhooka(subscriptionId, eventType, zapisaneSubskrypcje)) {
    const strictAfter = Number(await env.SUBS_KV.get('kick:webhook:subscription_ids:strict_after'));
    if (!Number.isSafeInteger(strictAfter) || Date.now() >= strictAfter) {
      console.warn('Odrzucono webhook z nieznanym ID subskrypcji:', {
        eventId: verification.id,
        eventType,
        subscriptionId,
      });
      return text('Unknown webhook subscription', 403);
    }
    console.warn('Accepting signed webhook with previous subscription ID during registration grace period.');
  }
  
  if (repo) {
    const przejecie = await repo.przejmijWebhook({ broadcasterId, eventId: verification.id, eventType });
    if (przejecie.status === 'processed') return text('Duplicate event', 200);
    if (przejecie.status === 'processing') {
      return text('Event is already processing', 503, { 'Retry-After': '5' });
    }
    if (przejecie.status === 'conflict') return text('Webhook event ID conflict', 409);
    if (przejecie.status !== 'acquired' || typeof przejecie.leaseToken !== 'string') {
      return text('Webhook coordinator unavailable', 503, { 'Retry-After': '30' });
    }
    const leaseToken = przejecie.leaseToken;
    try {
      const subscriptions = [];
      const validExpiry = typeof payload?.expires_at === 'string' && Number.isFinite(Date.parse(payload.expires_at));
      const expiresAtMs = validExpiry ? Date.parse(payload.expires_at) : null;
      if (eventType === 'channel.subscription.new' || eventType === 'channel.subscription.renewal') {
        const subscriber = payload?.subscriber;
        if (
          !subscriber
          || typeof subscriber.username !== 'string'
          || !USERNAME_RE.test(subscriber.username)
          || !validExpiry
          || (subscriber.user_id != null && !/^[0-9]{1,32}$/.test(String(subscriber.user_id)))
        ) {
          throw new Error('Invalid subscription payload');
        }
        subscriptions.push({
          kickUserId: subscriber.user_id == null ? null : String(subscriber.user_id),
          kickUsername: subscriber.username, expiresAtMs, source: eventType,
        });
      } else if (eventType === 'channel.subscription.gifts') {
        const giftees = payload?.giftees;
        if (!Array.isArray(giftees) || !giftees.length || !validExpiry) {
          throw new Error('Invalid gifted subscription payload');
        }
        if (giftees.length > 500) {
          throw new Error('Gift recipient limit exceeded for D1 backend');
        }
        for (const giftee of giftees) {
          if (
            typeof giftee?.username !== 'string'
            || !USERNAME_RE.test(giftee.username)
            || (giftee.user_id != null && !/^[0-9]{1,32}$/.test(String(giftee.user_id)))
          ) throw new Error('Gift webhook contains no valid recipients');
          subscriptions.push({
            kickUserId: giftee.user_id == null ? null : String(giftee.user_id),
            kickUsername: giftee.username, expiresAtMs, source: eventType,
          });
        }
        if (!subscriptions.length) throw new Error('Gift webhook contains no valid recipients');
      }
      await repo.zakonczWebhook({ broadcasterId, eventId: verification.id, leaseToken, subscriptions });
      return text('OK');
    } catch (error) {
      await repo.oznaczWebhookNieudany({ broadcasterId, eventId: verification.id, leaseToken }).catch((markError) => {
        console.error('Nie udało się oznaczyć webhooka jako failed:', markError.message);
      });
      if (error.message === 'Invalid subscription payload') {
        return text('Invalid subscription payload', 400);
      }
      if (error.message === 'Invalid gifted subscription payload') {
        return text('Invalid gifted subscription payload', 400);
      }
      if (error.message === 'Gift webhook contains no valid recipients') {
        return text('Invalid gifted subscription recipients', 400);
      }
      if (error.message === 'Gift recipient limit exceeded for D1 backend') {
        return text('Gift recipient limit exceeded for D1 backend', 413);
      }
      console.error('Błąd przetwarzania webhooka D1:', error.message);
      return text('Webhook processing failed', 500);
    }
  }

  const validExpiry = typeof payload?.expires_at === 'string' && Number.isFinite(Date.parse(payload.expires_at));
  const expiryIso = validExpiry ? new Date(payload.expires_at).toISOString() : null;
  const subscriptions = [];
  if (eventType === 'channel.subscription.new' || eventType === 'channel.subscription.renewal') {
    const subscriber = payload?.subscriber;
    if (
      typeof subscriber?.username !== 'string'
      || !USERNAME_RE.test(subscriber.username)
      || !validExpiry
      || (subscriber.user_id != null && !/^[0-9]{1,32}$/.test(String(subscriber.user_id)))
    ) {
      return text('Invalid subscription payload', 400);
    }
    subscriptions.push({ username: subscriber.username, user_id: subscriber.user_id, expires_at: expiryIso, source: eventType });
  } else if (eventType === 'channel.subscription.gifts') {
    const giftees = payload?.giftees;
    if (!Array.isArray(giftees) || !giftees.length || !validExpiry) return text('Invalid gifted subscription payload', 400);
    if (giftees.length > MAX_KV_GIFT_RECIPIENTS) {
      return text('Gift recipient limit exceeded for KV backend', 413);
    }
    for (const giftee of giftees) {
      if (
        typeof giftee?.username !== 'string'
        || !USERNAME_RE.test(giftee.username)
        || (giftee.user_id != null && !/^[0-9]{1,32}$/.test(String(giftee.user_id)))
      ) return text('Invalid gifted subscription recipients', 400);
      subscriptions.push({ username: giftee.username, user_id: giftee.user_id, expires_at: expiryIso, source: eventType });
    }
    if (!subscriptions.length) return text('Invalid gifted subscription recipients', 400);
  }

  // KV nie zapewnia atomowego read-modify-write ani globalnej spójności.
  // Deduplikację i lease dla backendu KV prowadzi więc silnie spójny Durable Object.
  const koordynator = env.OAUTH_TOKENS?.getByName?.(`webhook-${broadcasterId}`);
  if (!koordynator
    || typeof koordynator.przejmijWebhookKV !== 'function'
    || typeof koordynator.odnówWebhookKV !== 'function'
    || typeof koordynator.zakonczWebhookKV !== 'function'
    || typeof koordynator.oznaczWebhookKVNieudany !== 'function') {
    console.error('Brak obsługi koordynacji webhooków KV w Durable Object.');
    return text('Webhook coordinator unavailable', 503, { 'Retry-After': '30' });
  }

  const przejecie = await koordynator.przejmijWebhookKV({ eventId: verification.id, eventType });
  if (przejecie.status === 'processed') return text('Duplicate event', 200);
  if (przejecie.status === 'processing') {
    return text('Event is already processing', 503, { 'Retry-After': '5' });
  }
  if (przejecie.status === 'conflict') return text('Webhook event ID conflict', 409);
  if (przejecie.status !== 'acquired' || typeof przejecie.leaseToken !== 'string') {
    return text('Webhook coordinator unavailable', 503, { 'Retry-After': '30' });
  }

  const subscriptionLockId = await koordynator.zarezerwujBlokade('subscriptions', 120_000);
  if (!subscriptionLockId) {
    await koordynator.oznaczWebhookKVNieudany({
      eventId: verification.id, leaseToken: przejecie.leaseToken,
    }).catch((error) => console.error('Nie udało się zwolnić webhooka po kolizji blokady subskrypcji:', error.message));
    return text('Subscription updates are busy', 503, { 'Retry-After': '5' });
  }
  try {
    const initialLockRenewed = await koordynator.odnówBlokade('subscriptions', subscriptionLockId, 120_000);
    if (!initialLockRenewed) throw new Error('Utracono blokadę subskrypcji KV przed zapisem.');
    const initialLeaseRenewed = await koordynator.odnówWebhookKV({
      eventId: verification.id,
      leaseToken: przejecie.leaseToken,
    });
    if (!initialLeaseRenewed) throw new Error('Utracono lease webhooka KV przed zapisem subskrypcji.');
    for (let index = 0; index < subscriptions.length; index++) {
      if (index > 0 && index % 15 === 0) {
        const lockOdnowiony = await koordynator.odnówBlokade('subscriptions', subscriptionLockId, 120_000);
        if (!lockOdnowiony) throw new Error('Utracono blokadę subskrypcji KV przed zapisem.');
        const leaseOdnowiony = await koordynator.odnówWebhookKV({
          eventId: verification.id,
          leaseToken: przejecie.leaseToken,
        });
        if (!leaseOdnowiony) throw new Error('Utracono lease webhooka KV przed zapisem subskrypcji.');
      }
      await saveSubscription(env, subscriptions[index]);
    }
    const zakonczono = await koordynator.zakonczWebhookKV({
      eventId: verification.id, leaseToken: przejecie.leaseToken,
    });
    if (!zakonczono) throw new Error('Utracono lease webhooka KV przed finalizacją.');
    return text('OK');
  } catch (error) {
    await koordynator.oznaczWebhookKVNieudany({
      eventId: verification.id, leaseToken: przejecie.leaseToken,
    }).catch((markError) => console.error('Nie udało się oznaczyć webhooka KV jako failed:', markError.message));
    console.error('Błąd przetwarzania webhooka KV:', error.message);
    return text('Webhook processing failed', 500);
  } finally {
    await koordynator.zwolnijBlokade('subscriptions', subscriptionLockId).catch((error) => {
      console.error('Nie udało się zwolnić blokady subskrypcji KV:', error.message);
    });
  }
}

async function zapiszIndeksSubskrypcjiPoId(env, record) {
  if (!/^[0-9]{1,32}$/.test(String(record?.user_id || ''))) return;
  const userIdKey = `sub:user_id:${record.user_id}`;
  const oldById = await env.SUBS_KV.get(userIdKey, 'json');
  const oldByIdExpiry = Date.parse(oldById?.expires_at || '');
  const recordExpiry = Date.parse(record.expires_at);
  if (!Number.isFinite(oldByIdExpiry) || recordExpiry > oldByIdExpiry) {
    await env.SUBS_KV.put(userIdKey, JSON.stringify(record));
  }
}

async function uzupelnijIdSubskrypcjiPoNickuKV(env, { broadcasterId, discordUserId, kickUserId, kickUsername }) {
  const kickId = String(kickUserId ?? '');
  const discordId = String(discordUserId ?? '');
  if (!/^[0-9]{1,32}$/.test(kickId) || !/^[0-9]{17,20}$/.test(discordId)
    || typeof kickUsername !== 'string' || !USERNAME_RE.test(kickUsername)) return false;
  if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
    throw new Error('Brak poprawnego broadcaster ID do bezpiecznego uzupełnienia subskrypcji.');
  }
  // Wspólny lease serializuje backfill z webhookami KV. Bez niego callback OAuth
  // mógłby zapisać stary rekord po nowszym webhooku i cofnąć expires_at.
  const koordynator = env.OAUTH_TOKENS?.getByName?.(`webhook-${broadcasterId}`);
  if (!koordynator || typeof koordynator.zarezerwujBlokade !== 'function'
    || typeof koordynator.odnówBlokade !== 'function'
    || typeof koordynator.zwolnijBlokade !== 'function') {
    throw new Error('Brak blokady współbieżności dla aktualizacji subskrypcji KV.');
  }
  const lockId = await koordynator.zarezerwujBlokade('subscriptions', 120_000);
  if (!lockId) throw new Error('Aktualizacja subskrypcji jest chwilowo zajęta.');
  try {
    if (!await koordynator.odnówBlokade('subscriptions', lockId, 120_000)) {
      throw new Error('Utracono blokadę aktualizacji subskrypcji.');
    }
    const [linkByDiscord, linkByKick, indexedById] = await Promise.all([
      env.SUBS_KV.get(`link:discord:${discordId}`, 'json'),
      env.SUBS_KV.get(`link:kick-id:${kickId}`, 'json'),
      env.SUBS_KV.get(`sub:user_id:${kickId}`, 'json'),
    ]);
    if (
      !linkByDiscord || String(linkByDiscord.kick_user_id || '') !== kickId
      || !linkByKick || String(linkByKick.discord_id || '') !== discordId
      || String(linkByDiscord.username || '').toLowerCase() !== kickUsername.toLowerCase()
    ) return false;

    const key = `sub:${kickUsername.toLowerCase()}`;
    const oldByName = await env.SUBS_KV.get(key, 'json');
    if (oldByName && String(oldByName.user_id || '') && String(oldByName.user_id) !== kickId) return false;

    const candidates = [oldByName, indexedById].filter((record) => (
      record && String(record.user_id || '') === kickId
      && typeof record.expires_at === 'string'
      && Number.isFinite(Date.parse(record.expires_at))
    ));
    // A verified stable ID is authoritative when the subscriber changed nick
    // and no canonical record exists under the new username yet.
    const sourceRecord = candidates.sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0]
      || (oldByName && !oldByName.user_id
        && typeof oldByName.expires_at === 'string'
        && Number.isFinite(Date.parse(oldByName.expires_at)) ? oldByName : null);
    if (!sourceRecord) return false;

    const record = {
      ...sourceRecord,
      user_id: kickId,
      username: kickUsername,
      updated_at: new Date().toISOString(),
    };
    if (!await koordynator.odnówBlokade('subscriptions', lockId, 120_000)) {
      throw new Error('Utracono blokadę przed zapisem uzupełnienia subskrypcji.');
    }
    await env.SUBS_KV.put(key, JSON.stringify(record));
    if (!await koordynator.odnówBlokade('subscriptions', lockId, 120_000)) {
      throw new Error('Utracono blokadę przed aktualizacją indeksu subskrypcji.');
    }
    await env.SUBS_KV.put(`sub:user_id:${kickId}`, JSON.stringify(record));

    const previousUsername = String(indexedById?.username || sourceRecord.username || '').toLowerCase();
    if (previousUsername && previousUsername !== kickUsername.toLowerCase()) {
      const previousKey = `sub:${previousUsername}`;
      const previousRecord = await env.SUBS_KV.get(previousKey, 'json');
      if (previousRecord && String(previousRecord.user_id || '') === kickId) {
        if (!await koordynator.odnówBlokade('subscriptions', lockId, 120_000)) {
          throw new Error('Utracono blokadę przed usunięciem starego indeksu nicku subskrypcji.');
        }
        await env.SUBS_KV.delete(previousKey);
      }
    }
    return true;
  } finally {
    await koordynator.zwolnijBlokade('subscriptions', lockId).catch((error) => {
      console.error('Nie udało się zwolnić blokady aktualizacji subskrypcji:', error.message);
    });
  }
}
async function saveSubscription(env, subscription) {
  const username = subscription.username.trim();
  const key = `sub:${username.toLowerCase()}`;
  const old = await env.SUBS_KV.get(key, 'json');
  const expiry = Date.parse(subscription.expires_at);
  if (!Number.isFinite(expiry)) throw new TypeError('Nieprawidłowa data wygaśnięcia subskrypcji.');
  const oldExpiry = Date.parse(old?.expires_at || '');
  const incomingUserId = String(subscription.user_id ?? '');
  const oldUserId = String(old?.user_id || '');
  const poprawnyIncomingId = /^[0-9]{1,32}$/.test(incomingUserId);

  // Nick Kick może zostać ponownie użyty. Nie przenosimy starego expires_at
  // na nowe ID ani nie przedłużamy starego ID zdarzeniem bez stabilnego ID.
  if (poprawnyIncomingId && old && oldUserId !== incomingUserId) {
    await zapiszIndeksSubskrypcjiPoId(env, {
      user_id: incomingUserId, username, expires_at: subscription.expires_at,
      source: subscription.source, updated_at: new Date().toISOString(),
    });
    return;
  }
  if (oldUserId && !poprawnyIncomingId) {
    console.warn('Pominięto webhook bez stabilnego Kick User ID dla nicku przypisanego do innego rekordu ID.');
    return;
  }

  const nowszyEvent = !old || !Number.isFinite(oldExpiry) || expiry > oldExpiry;
  const record = nowszyEvent
    ? {
        user_id: poprawnyIncomingId ? incomingUserId : '',
        username,
        expires_at: subscription.expires_at,
        source: subscription.source,
        updated_at: new Date().toISOString(),
      }
    : { ...old, user_id: poprawnyIncomingId ? incomingUserId : '' };

  if (nowszyEvent || record.user_id !== oldUserId) {
    await env.SUBS_KV.put(key, JSON.stringify(record));
  }
  await zapiszIndeksSubskrypcjiPoId(env, record);
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const administracyjny = url.pathname === '/api/admin/migrate-kv' || url.pathname === '/api/owner/start';
  const autoryzowany = administracyjny
    ? await adminBearerAuthorized(request, env)
    : await bearerAuthorized(request, env);
  if (!autoryzowany) return json({ error: 'unauthorized' }, 401);
  if (['/api/check', '/api/link', '/api/links', '/api/role-grants'].includes(url.pathname) && request.method !== 'GET') {
    return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }
  if (['/api/role-grants/claim', '/api/role-grants/result', '/api/role-grants/reconcile', '/api/link/unlink'].includes(url.pathname) && request.method !== 'POST') {
    return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (url.pathname === '/api/role-grants') {
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const rawLimit = url.searchParams.get('limit') || '50';
    const rawCursor = url.searchParams.get('after_id') || '0';
    if (!/^\\d{1,3}$/.test(rawLimit) || !/^\\d{1,16}$/.test(rawCursor)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const limit = Number(rawLimit);
    const afterId = Number(rawCursor);
    if (limit < 1 || limit > 100 || !Number.isSafeInteger(afterId)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const tasks = await repo.pobierzOczekujaceRole({
      broadcasterId: await pobierzBroadcasterId(env), limit, afterId,
    });
    return json({ tasks, next_cursor: tasks.length === limit ? String(tasks[tasks.length - 1].id) : null });
  }
  if (url.pathname === '/api/role-grants/reconcile') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.body !== null) return json({ error: 'unexpected_request_body' }, 400);
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const changed = await repo.uzgodnijRoleSubskrybentow({
      broadcasterId: await pobierzBroadcasterId(env),
    });
    return json({ reconciled: true, changed });
  }
  if (url.pathname === '/api/role-grants/claim') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\\/json(?:\\s*;|\\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['id', 'operation_generation'].includes(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const leaseToken = randomString(32);
    const claimed = await repo.przejmijZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken, leaseMs: 60_000,
    });
    return json(claimed ? { claimed: true, lease_token: leaseToken } : { claimed: false }, claimed ? 200 : 409);
  }
  if (url.pathname === '/api/role-grants/result') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\\/json(?:\\s*;|\\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 2048); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    const allowed = new Set(['id', 'operation_generation', 'lease_token', 'status', 'last_error', 'next_retry_at_ms']);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !allowed.has(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0
      || typeof body.lease_token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(body.lease_token)
      || !['granted', 'revoked', 'retry', 'failed'].includes(body.status)
      || (body.last_error != null && (typeof body.last_error !== 'string' || body.last_error.length > 500))
      || (body.next_retry_at_ms != null && (!Number.isSafeInteger(body.next_retry_at_ms) || body.next_retry_at_ms < 0))) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const saved = await repo.zakonczZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken: body.lease_token,
      status: body.status, lastError: body.last_error || null,
      nextRetryAtMs: body.next_retry_at_ms || 0,
    });
    return json(saved ? { saved: true } : { saved: false }, saved ? 200 : 409);
  }
  if (url.pathname === '/api/check') {
    const username = (url.searchParams.get('username') || '').replace(/^@/, '').trim();
    const userId = (url.searchParams.get('user_id') || '').trim();
    if (userId && !/^[0-9]{1,32}$/.test(userId)) return json({ error: 'invalid_user_id' }, 400);
    if (!userId && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    if (username && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    // Nick służy wyłącznie do prezentacji. Tożsamość subskrybenta
    // weryfikujemy stabilnym Kick User ID, nigdy historycznym nickiem.
    if (!userId) {
      return json({ username: username || null, known: false, status: 'unknown', subscribed: null, expires_at: null });
    }

    const repo = repozytorium(env);
    if (repo) {
      const status = await repo.sprawdzSubskrypcje({
        broadcasterId: await pobierzBroadcasterId(env),
        kickUserId: userId || null,
        kickUsername: username || null,
      });
      return json({
        username: status.username || username || null, known: status.status !== 'unknown',
        status: status.status, subscribed: status.subscribed,
        expires_at: status.expires_at_ms ? new Date(status.expires_at_ms).toISOString() : null,
      });
    }

    let record = userId ? await env.SUBS_KV.get(`sub:user_id:${userId}`, 'json') : null;
    if (!record && username) {
      const byName = await env.SUBS_KV.get(`sub:${username.toLowerCase()}`, 'json');
      if (!userId || (byName && String(byName.user_id || '') === userId)) record = byName;
    }
    const expiry = record ? Date.parse(record.expires_at) : NaN;
    if (!record || !Number.isFinite(expiry)) {
      return json({ username: record?.username || username || null, known: false, status: 'unknown', subscribed: null, expires_at: record?.expires_at || null });
    }
    const subscribed = expiry > Date.now();
    return json({ username: record.username || username || null, known: true, status: subscribed ? 'active' : 'inactive', subscribed, expires_at: record.expires_at });
  }
  if (url.pathname === '/api/owner/start') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const ownerToken = randomString(32);
    await zapiszTokenJednorazowy(env, ownerToken, 'owner-start', { created_at: Date.now() });
    return json({ url: `${url.origin}/authorize?${new URLSearchParams({ owner_token: ownerToken })}` });
  }
  if (url.pathname === '/api/link/unlink') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'discord_id')
      || typeof body.discord_id !== 'string' || !/^\d{17,20}$/.test(body.discord_id)) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const rateLimit = await sprawdzLimitZadan(env, `discord:${body.discord_id}`, 'unlink-account', 3, 10 * 60_000);
    if (!rateLimit.allowed) {
      return json({ error: rateLimit.unavailable ? 'rate_limit_unavailable' : 'rate_limited' },
        rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'durable_unlink_requires_d1' }, 409);
    const broadcasterId = await pobierzBroadcasterId(env);
    const linked = await repo.pobierzPowiazanie({ broadcasterId, discordUserId: body.discord_id });
    if (!linked) return json({ error: 'account_not_linked' }, 404);
    await repo.odlaczKonto({ broadcasterId, discordUserId: body.discord_id });
    return json({ unlinked: true, revoke_queued: true });
  }
  if (url.pathname === '/api/role-grants') {
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const rawLimit = url.searchParams.get('limit') || '50';
    const rawCursor = url.searchParams.get('after_id') || '0';
    if (!/^\d{1,3}$/.test(rawLimit) || !/^\d{1,16}$/.test(rawCursor)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const limit = Number(rawLimit);
    const afterId = Number(rawCursor);
    if (limit < 1 || limit > 100 || !Number.isSafeInteger(afterId)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const tasks = await repo.pobierzOczekujaceRole({
      broadcasterId: await pobierzBroadcasterId(env), limit, afterId,
    });
    return json({ tasks, next_cursor: tasks.length === limit ? String(tasks[tasks.length - 1].id) : null });
  }
  if (url.pathname === '/api/role-grants/reconcile') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.body !== null) return json({ error: 'unexpected_request_body' }, 400);
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const changed = await repo.uzgodnijRoleSubskrybentow({
      broadcasterId: await pobierzBroadcasterId(env),
    });
    return json({ reconciled: true, changed });
  }
  if (url.pathname === '/api/role-grants/claim') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['id', 'operation_generation'].includes(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const leaseToken = randomString(32);
    const claimed = await repo.przejmijZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken, leaseMs: 60_000,
    });
    return json(claimed ? { claimed: true, lease_token: leaseToken } : { claimed: false }, claimed ? 200 : 409);
  }
  if (url.pathname === '/api/role-grants/result') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 2048); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    const allowed = new Set(['id', 'operation_generation', 'lease_token', 'status', 'last_error', 'next_retry_at_ms']);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !allowed.has(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0
      || typeof body.lease_token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(body.lease_token)
      || !['granted', 'revoked', 'retry', 'failed'].includes(body.status)
      || (body.last_error != null && (typeof body.last_error !== 'string' || body.last_error.length > 500))
      || (body.next_retry_at_ms != null && (!Number.isSafeInteger(body.next_retry_at_ms) || body.next_retry_at_ms < 0))) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const saved = await repo.zakonczZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken: body.lease_token,
      status: body.status, lastError: body.last_error || null,
      nextRetryAtMs: body.next_retry_at_ms || 0,
    });
    return json(saved ? { saved: true } : { saved: false }, saved ? 200 : 409);
  }
  if (url.pathname === '/api/check') {
    const username = (url.searchParams.get('username') || '').replace(/^@/, '').trim();
    const userId = (url.searchParams.get('user_id') || '').trim();
    if (userId && !/^[0-9]{1,32}$/.test(userId)) return json({ error: 'invalid_user_id' }, 400);
    if (!userId && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    if (username && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    // Nick służy wyłącznie do prezentacji. Tożsamość subskrybenta
    // weryfikujemy stabilnym Kick User ID, nigdy historycznym nickiem.
    if (!userId) {
      return json({ username: username || null, known: false, status: 'unknown', subscribed: null, expires_at: null });
    }

    const repo = repozytorium(env);
    if (repo) {
      const status = await repo.sprawdzSubskrypcje({
        broadcasterId: await pobierzBroadcasterId(env),
        kickUserId: userId || null,
        kickUsername: username || null,
      });
      return json({
        username: status.username || username || null, known: status.status !== 'unknown',
        status: status.status, subscribed: status.subscribed,
        expires_at: status.expires_at_ms ? new Date(status.expires_at_ms).toISOString() : null,
      });
    }

    let record = userId ? await env.SUBS_KV.get(`sub:user_id:${userId}`, 'json') : null;
    if (!record && username) {
      const byName = await env.SUBS_KV.get(`sub:${username.toLowerCase()}`, 'json');
      if (!userId || (byName && String(byName.user_id || '') === userId)) record = byName;
    }
    const expiry = record ? Date.parse(record.expires_at) : NaN;
    if (!record || !Number.isFinite(expiry)) {
      return json({ username: record?.username || username || null, known: false, status: 'unknown', subscribed: null, expires_at: record?.expires_at || null });
    }
    const subscribed = expiry > Date.now();
    return json({ username: record.username || username || null, known: true, status: subscribed ? 'active' : 'inactive', subscribed, expires_at: record.expires_at });
  }
  if (url.pathname === '/api/owner/start') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const ownerToken = randomString(32);
    await zapiszTokenJednorazowy(env, ownerToken, 'owner-start', { created_at: Date.now() });
    return json({ url: `${url.origin}/authorize?${new URLSearchParams({ owner_token: ownerToken })}` });
  }
  if (url.pathname === '/api/link/unlink') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'discord_id')
      || typeof body.discord_id !== 'string' || !/^\d{17,20}$/.test(body.discord_id)) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const rateLimit = await sprawdzLimitZadan(env, `discord:${body.discord_id}`, 'unlink-account', 3, 10 * 60_000);
    if (!rateLimit.allowed) {
      return json({ error: rateLimit.unavailable ? 'rate_limit_unavailable' : 'rate_limited' },
        rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'durable_unlink_requires_d1' }, 409);
    const broadcasterId = await pobierzBroadcasterId(env);
    const linked = await repo.pobierzPowiazanie({ broadcasterId, discordUserId: body.discord_id });
    if (!linked) return json({ error: 'account_not_linked' }, 404);
    await repo.odlaczKonto({ broadcasterId, discordUserId: body.discord_id });
    return json({ unlinked: true, revoke_queued: true });
  }
  if (url.pathname === '/api/role-grants') {
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const rawLimit = url.searchParams.get('limit') || '50';
    const rawCursor = url.searchParams.get('after_id') || '0';
    if (!/^\d{1,3}$/.test(rawLimit) || !/^\d{1,16}$/.test(rawCursor)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const limit = Number(rawLimit);
    const afterId = Number(rawCursor);
    if (limit < 1 || limit > 100 || !Number.isSafeInteger(afterId)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const tasks = await repo.pobierzOczekujaceRole({
      broadcasterId: await pobierzBroadcasterId(env), limit, afterId,
    });
    return json({ tasks, next_cursor: tasks.length === limit ? String(tasks[tasks.length - 1].id) : null });
  }
  if (url.pathname === '/api/role-grants/reconcile') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.body !== null) return json({ error: 'unexpected_request_body' }, 400);
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const changed = await repo.uzgodnijRoleSubskrybentow({
      broadcasterId: await pobierzBroadcasterId(env),
    });
    return json({ reconciled: true, changed });
  }
  if (url.pathname === '/api/role-grants/claim') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['id', 'operation_generation'].includes(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const leaseToken = randomString(32);
    const claimed = await repo.przejmijZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken, leaseMs: 60_000,
    });
    return json(claimed ? { claimed: true, lease_token: leaseToken } : { claimed: false }, claimed ? 200 : 409);
  }
  if (url.pathname === '/api/role-grants/result') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 2048); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    const allowed = new Set(['id', 'operation_generation', 'lease_token', 'status', 'last_error', 'next_retry_at_ms']);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !allowed.has(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0
      || typeof body.lease_token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(body.lease_token)
      || !['granted', 'revoked', 'retry', 'failed'].includes(body.status)
      || (body.last_error != null && (typeof body.last_error !== 'string' || body.last_error.length > 500))
      || (body.next_retry_at_ms != null && (!Number.isSafeInteger(body.next_retry_at_ms) || body.next_retry_at_ms < 0))) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const saved = await repo.zakonczZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken: body.lease_token,
      status: body.status, lastError: body.last_error || null,
      nextRetryAtMs: body.next_retry_at_ms || 0,
    });
    return json(saved ? { saved: true } : { saved: false }, saved ? 200 : 409);
  }
  if (url.pathname === '/api/check') {
    const username = (url.searchParams.get('username') || '').replace(/^@/, '').trim();
    const userId = (url.searchParams.get('user_id') || '').trim();
    if (userId && !/^[0-9]{1,32}$/.test(userId)) return json({ error: 'invalid_user_id' }, 400);
    if (!userId && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    if (username && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    // Nick służy wyłącznie do prezentacji. Tożsamość subskrybenta
    // weryfikujemy stabilnym Kick User ID, nigdy historycznym nickiem.
    if (!userId) {
      return json({ username: username || null, known: false, status: 'unknown', subscribed: null, expires_at: null });
    }

    const repo = repozytorium(env);
    if (repo) {
      const status = await repo.sprawdzSubskrypcje({
        broadcasterId: await pobierzBroadcasterId(env),
        kickUserId: userId || null,
        kickUsername: username || null,
      });
      return json({
        username: status.username || username || null, known: status.status !== 'unknown',
        status: status.status, subscribed: status.subscribed,
        expires_at: status.expires_at_ms ? new Date(status.expires_at_ms).toISOString() : null,
      });
    }

    let record = userId ? await env.SUBS_KV.get(`sub:user_id:${userId}`, 'json') : null;
    if (!record && username) {
      const byName = await env.SUBS_KV.get(`sub:${username.toLowerCase()}`, 'json');
      if (!userId || (byName && String(byName.user_id || '') === userId)) record = byName;
    }
    const expiry = record ? Date.parse(record.expires_at) : NaN;
    if (!record || !Number.isFinite(expiry)) {
      return json({ username: record?.username || username || null, known: false, status: 'unknown', subscribed: null, expires_at: record?.expires_at || null });
    }
    const subscribed = expiry > Date.now();
    return json({ username: record.username || username || null, known: true, status: subscribed ? 'active' : 'inactive', subscribed, expires_at: record.expires_at });
  }
  if (url.pathname === '/api/owner/start') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const ownerToken = randomString(32);
    await zapiszTokenJednorazowy(env, ownerToken, 'owner-start', { created_at: Date.now() });
    return json({ url: `${url.origin}/authorize?${new URLSearchParams({ owner_token: ownerToken })}` });
  }
  if (url.pathname === '/api/link/unlink') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'discord_id')
      || typeof body.discord_id !== 'string' || !/^\d{17,20}$/.test(body.discord_id)) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const rateLimit = await sprawdzLimitZadan(env, `discord:${body.discord_id}`, 'unlink-account', 3, 10 * 60_000);
    if (!rateLimit.allowed) {
      return json({ error: rateLimit.unavailable ? 'rate_limit_unavailable' : 'rate_limited' },
        rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'durable_unlink_requires_d1' }, 409);
    const broadcasterId = await pobierzBroadcasterId(env);
    const linked = await repo.pobierzPowiazanie({ broadcasterId, discordUserId: body.discord_id });
    if (!linked) return json({ error: 'account_not_linked' }, 404);
    await repo.odlaczKonto({ broadcasterId, discordUserId: body.discord_id });
    return json({ unlinked: true, revoke_queued: true });
  }
  if (url.pathname === '/api/role-grants') {
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const rawLimit = url.searchParams.get('limit') || '50';
    const rawCursor = url.searchParams.get('after_id') || '0';
    if (!/^\d{1,3}$/.test(rawLimit) || !/^\d{1,16}$/.test(rawCursor)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const limit = Number(rawLimit);
    const afterId = Number(rawCursor);
    if (limit < 1 || limit > 100 || !Number.isSafeInteger(afterId)) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const tasks = await repo.pobierzOczekujaceRole({
      broadcasterId: await pobierzBroadcasterId(env), limit, afterId,
    });
    return json({ tasks, next_cursor: tasks.length === limit ? String(tasks[tasks.length - 1].id) : null });
  }
  if (url.pathname === '/api/role-grants/reconcile') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.body !== null) return json({ error: 'unexpected_request_body' }, 400);
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const changed = await repo.uzgodnijRoleSubskrybentow({
      broadcasterId: await pobierzBroadcasterId(env),
    });
    return json({ reconciled: true, changed });
  }
  if (url.pathname === '/api/role-grants/claim') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['id', 'operation_generation'].includes(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const leaseToken = randomString(32);
    const claimed = await repo.przejmijZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken, leaseMs: 60_000,
    });
    return json(claimed ? { claimed: true, lease_token: leaseToken } : { claimed: false }, claimed ? 200 : 409);
  }
  if (url.pathname === '/api/role-grants/result') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 2048); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    const allowed = new Set(['id', 'operation_generation', 'lease_token', 'status', 'last_error', 'next_retry_at_ms']);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !allowed.has(key))
      || !Number.isSafeInteger(body.id) || body.id <= 0
      || !Number.isSafeInteger(body.operation_generation) || body.operation_generation <= 0
      || typeof body.lease_token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(body.lease_token)
      || !['granted', 'revoked', 'retry', 'failed'].includes(body.status)
      || (body.last_error != null && (typeof body.last_error !== 'string' || body.last_error.length > 500))
      || (body.next_retry_at_ms != null && (!Number.isSafeInteger(body.next_retry_at_ms) || body.next_retry_at_ms < 0))) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'role_grants_unavailable' }, 404);
    const saved = await repo.zakonczZadanieRoli({
      id: body.id, generation: body.operation_generation, leaseToken: body.lease_token,
      status: body.status, lastError: body.last_error || null,
      nextRetryAtMs: body.next_retry_at_ms || 0,
    });
    return json(saved ? { saved: true } : { saved: false }, saved ? 200 : 409);
  }
  if (url.pathname === '/api/check') {
    const username = (url.searchParams.get('username') || '').replace(/^@/, '').trim();
    const userId = (url.searchParams.get('user_id') || '').trim();
    if (userId && !/^[0-9]{1,32}$/.test(userId)) return json({ error: 'invalid_user_id' }, 400);
    if (!userId && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    if (username && !USERNAME_RE.test(username)) return json({ error: 'invalid_username' }, 400);
    // Nick służy wyłącznie do prezentacji. Tożsamość subskrybenta
    // weryfikujemy stabilnym Kick User ID, nigdy historycznym nickiem.
    if (!userId) {
      return json({ username: username || null, known: false, status: 'unknown', subscribed: null, expires_at: null });
    }

    const repo = repozytorium(env);
    if (repo) {
      const status = await repo.sprawdzSubskrypcje({
        broadcasterId: await pobierzBroadcasterId(env),
        kickUserId: userId || null,
        kickUsername: username || null,
      });
      return json({
        username: status.username || username || null, known: status.status !== 'unknown',
        status: status.status, subscribed: status.subscribed,
        expires_at: status.expires_at_ms ? new Date(status.expires_at_ms).toISOString() : null,
      });
    }

    let record = userId ? await env.SUBS_KV.get(`sub:user_id:${userId}`, 'json') : null;
    if (!record && username) {
      const byName = await env.SUBS_KV.get(`sub:${username.toLowerCase()}`, 'json');
      if (!userId || (byName && String(byName.user_id || '') === userId)) record = byName;
    }
    const expiry = record ? Date.parse(record.expires_at) : NaN;
    if (!record || !Number.isFinite(expiry)) {
      return json({ username: record?.username || username || null, known: false, status: 'unknown', subscribed: null, expires_at: record?.expires_at || null });
    }
    const subscribed = expiry > Date.now();
    return json({ username: record.username || username || null, known: true, status: subscribed ? 'active' : 'inactive', subscribed, expires_at: record.expires_at });
  }
  if (url.pathname === '/api/owner/start') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const ownerToken = randomString(32);
    await zapiszTokenJednorazowy(env, ownerToken, 'owner-start', { created_at: Date.now() });
    return json({ url: `${url.origin}/authorize?${new URLSearchParams({ owner_token: ownerToken })}` });
  }
  if (url.pathname === '/api/link/unlink') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\\/json(?:\\s*;|\\s*$)/i.test(contentType)) return json({ error: 'content_type_must_be_json' }, 415);
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch { return json({ error: 'invalid_request_body' }, 400); }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'discord_id')
      || typeof body.discord_id !== 'string' || !/^\\d{17,20}$/.test(body.discord_id)) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    const rateLimit = await sprawdzLimitZadan(env, `discord:${body.discord_id}`, 'unlink-account', 3, 10 * 60_000);
    if (!rateLimit.allowed) {
      return json({ error: rateLimit.unavailable ? 'rate_limit_unavailable' : 'rate_limited' },
        rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
    }
    const repo = repozytorium(env);
    if (!repo) return json({ error: 'durable_unlink_requires_d1' }, 409);
    const broadcasterId = await pobierzBroadcasterId(env);
    const linked = await repo.pobierzPowiazanie({ broadcasterId, discordUserId: body.discord_id });
    if (!linked) return json({ error: 'account_not_linked' }, 404);
    await repo.odlaczKonto({ broadcasterId, discordUserId: body.discord_id });
    return json({ unlinked: true, revoke_queued: true });
  }
  if (url.pathname === '/api/link/start') {
    if (zapisyZamrozone(env)) return json({ error: 'migration_write_freeze' }, 503, { 'Retry-After': '120' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const contentType = request.headers.get('Content-Type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
      return json({ error: 'content_type_must_be_json' }, 415);
    }
    let rawBody;
    try { rawBody = await odczytajBodyZLimitem(request, 1024); } catch {
      return json({ error: 'invalid_request_body' }, 400);
    }
    if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
    let body;
    try { body = JSON.parse(rawBody); } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => key !== 'discord_id')) {
      return json({ error: 'invalid_request_body' }, 400);
    }
    if (typeof body.discord_id !== 'string' || !/^\d{17,20}$/.test(body.discord_id)) {
      return json({ error: 'invalid_discord_id' }, 400);
    }
    const discordId = body.discord_id;
    const rateLimit = await sprawdzLimitZadan(env, `discord:${discordId}`, 'link-start', 5, 10 * 60_000);
    if (!rateLimit.allowed) {
      return json({ error: rateLimit.unavailable ? 'rate_limit_unavailable' : 'rate_limited' }, rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
    }
    const linkToken = randomString(32);
    await zapiszTokenJednorazowy(env, linkToken, 'link-start', { discord_id: discordId, created_at: Date.now() });
    return json({ url: `${url.origin}/authorize?${new URLSearchParams({ link_token: linkToken })}` });
  }
  if (url.pathname === '/api/link') {
    const discordId = url.searchParams.get('discord_id') || '';
    if (!/^\d{17,20}$/.test(discordId)) return json({ error: 'invalid_discord_id' }, 400);
    const repo = repozytorium(env);
    if (repo) {
      const record = await repo.pobierzPowiazanie({ broadcasterId: await pobierzBroadcasterId(env), discordUserId: discordId });
      return json({ username: record?.kick_username || null, kick_user_id: record?.kick_user_id || null, linked_at: record?.linked_at_ms ? new Date(record.linked_at_ms).toISOString() : null });
    }
    const record = await env.SUBS_KV.get(`link:discord:${discordId}`, 'json');
    return json({ username: record?.username || null, kick_user_id: record?.kick_user_id || null, linked_at: record?.linked_at || null });
  }
  if (url.pathname === '/api/admin/migrate-kv') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    const dozwoloneParametry = new Set([
      'dry_run', 'preflight_id', 'links_cursor', 'subscriptions_cursor', 'links_done', 'subscriptions_done',
    ]);
    const nieznaneParametry = [...url.searchParams.keys()].filter((parametr) => !dozwoloneParametry.has(parametr));
    if (nieznaneParametry.length > 0) return json({ error: 'invalid_query_parameter' }, 400);
    if (request.body !== null) return json({ error: 'unexpected_request_body' }, 400);
    for (const parametr of dozwoloneParametry) {
      if (parametr !== 'dry_run' && url.searchParams.getAll(parametr).length > 1) {
        return json({ error: 'duplicate_query_parameter' }, 400);
      }
    }
    const parametryDryRun = url.searchParams.getAll('dry_run');
    if (parametryDryRun.length > 1 || (parametryDryRun.length === 1 && !['true', 'false'].includes(parametryDryRun[0]))) {
      return json({ error: 'invalid_dry_run' }, 400);
    }
    const dryRun = parametryDryRun[0] !== 'false';
    const preflightId = url.searchParams.get('preflight_id');
    if (preflightId !== null && !/^[0-9a-f-]{36}$/i.test(preflightId)) {
      return json({ error: 'invalid_preflight_id' }, 400);
    }
    const legacyPagination = ['links_cursor', 'subscriptions_cursor', 'links_done', 'subscriptions_done'];
    if (!dryRun && legacyPagination.some((parametr) => url.searchParams.has(parametr))) {
      return json({ error: 'pagination_only_available_for_dry_run' }, 400);
    }
    for (const parametr of ['links_done', 'subscriptions_done']) {
      const wartosc = url.searchParams.get(parametr);
      if (wartosc !== null && !['true', 'false'].includes(wartosc)) {
        return json({ error: 'invalid_pagination_flag' }, 400);
      }
    }
    for (const parametr of ['links_cursor', 'subscriptions_cursor']) {
      const wartosc = url.searchParams.get(parametr);
      if (wartosc !== null && (!wartosc || wartosc.length > 2048)) {
        return json({ error: 'invalid_pagination_cursor' }, 400);
      }
    }
    if (
      (url.searchParams.get('links_done') === 'true' && url.searchParams.has('links_cursor'))
      || (url.searchParams.get('subscriptions_done') === 'true' && url.searchParams.has('subscriptions_cursor'))
    ) return json({ error: 'conflicting_pagination_parameters' }, 400);
    if (legacyPagination.some((parametr) => url.searchParams.has(parametr))) {
      return json({ error: 'legacy_pagination_unsupported_use_preflight_id' }, 400);
    }
    const repo = repozytorium(env, true);
    if (!repo) return json({ error: 'd1_not_configured' }, 503);
    if (!zapisyZamrozone(env)) return json({ error: 'migration_write_freeze_required' }, 409);
    if (!dryRun && preflightId === null) {
      return json({ error: 'preflight_required' }, 409);
    }
    if (!env.SUBS_KV || typeof env.SUBS_KV.get !== 'function' || typeof env.SUBS_KV.list !== 'function') {
      return json({ error: 'kv_not_configured' }, 503);
    }
    const tokenDoMigracji = await pobierzTokenMigracji({
      env,
      dryRun,
      pobierzToken: async (srodowisko) => {
        const zapis = await pobierzTokenyWlasciciela(srodowisko);
        return zapis ? { access_token: zapis.access_token, expires_at: zapis.expires_at } : null;
      },
      odswiezToken: (srodowisko) => getBroadcasterAccessToken(srodowisko, 10_000),
    });
    const owner = await kickCurrentUser(tokenDoMigracji, 10_000);
    const configuredId = String(env.KICK_BROADCASTER_ID || '').trim();
    const storedId = await env.SUBS_KV.get('config:broadcaster_id');
    if (
      (configuredId && configuredId !== owner.user_id)
      || (storedId && storedId !== owner.user_id)
    ) return json({ error: 'broadcaster_mismatch' }, 409);

    if (!dryRun) {
      if (env.D1_ENABLED !== 'false') {
        return json({ error: 'migration_requires_kv_backend' }, 409);
      }
      const magazynPreflightu = magazynPreflightMigracji(env, owner.user_id);
      const preflight = await magazynPreflightu.pobierzPreflightMigracji({
        broadcasterId: owner.user_id, sessionId: preflightId,
      });
      if (!preflight) {
        // Ukończona migracja może wymagać ponowienia wyłącznie końcowych markerów
        // cutoveru. Nie uzależniamy tej ścieżki naprawczej od 24-godzinnego TTL preflightu.
        const existingMigration = await repo.pobierzStanMigracji({ broadcasterId: owner.user_id });
        if (existingMigration?.status !== 'completed') {
          return json({ error: 'preflight_not_found_or_expired' }, 410);
        }
      } else {
        const counts = preflight.counts;
        const polaLicznikowPreflightu = [
          'links_seen', 'links_valid', 'links_skipped', 'links_duplicates',
          'subscriptions_seen', 'subscriptions_valid', 'subscriptions_skipped',
        ];
        const licznikiPreflightuPoprawne = counts && typeof counts === 'object'
          && !Array.isArray(counts)
          && polaLicznikowPreflightu.every((pole) => Number.isSafeInteger(counts[pole]) && counts[pole] >= 0)
          && counts.links_seen === counts.links_valid + counts.links_skipped
          && counts.subscriptions_seen === counts.subscriptions_valid + counts.subscriptions_skipped;
        const preflightReady = preflight.broadcaster_id === owner.user_id
          && Number.isSafeInteger(preflight.expires_at_ms) && preflight.expires_at_ms > Date.now()
          && preflight.complete === true
          && preflight.links_complete === true
          && preflight.subscriptions_complete === true
          && licznikiPreflightuPoprawne
          && counts.links_skipped === 0
          && counts.links_duplicates === 0
          && counts.subscriptions_skipped === 0
          && Array.isArray(counts.errors) && counts.errors.length === 0
          && counts.errors_truncated === false;
        if (!preflightReady) {
          return json({
            error: 'preflight_not_ready',
            preflight_id: preflightId,
            complete: preflight.complete === true,
            cutover_ready: false,
          }, 409);
        }
      }
      const leaseToken = randomString(32);
      const teraz = Date.now();
      const przejeto = await repo.zapewnijKanalIPrzejmijMigracje({
        broadcasterId: owner.user_id, username: owner.username,
        leaseToken, teraz, leaseMs: 240_000,
      });
      if (!przejeto) {
        const stan = await repo.pobierzStanMigracji({ broadcasterId: owner.user_id });
        if (stan?.status === 'completed') {
          let zakonczoneLiczniki = {};
          try {
            zakonczoneLiczniki = JSON.parse(stan.counts_json || '{}');
          } catch {
            return json({ error: 'migration_state_invalid' }, 500);
          }
          if (!zakonczoneLiczniki || typeof zakonczoneLiczniki !== 'object' || Array.isArray(zakonczoneLiczniki)) {
            return json({ error: 'migration_state_invalid' }, 500);
          }
          const nierozliczone = ['links_skipped', 'links_conflicts', 'subscriptions_skipped']
            .some((pole) => Number(zakonczoneLiczniki[pole] || 0) > 0)
            || (Array.isArray(zakonczoneLiczniki.errors) && zakonczoneLiczniki.errors.length > 0)
            || zakonczoneLiczniki.errors_truncated === true;
          if (nierozliczone) {
            return json({
              error: 'migration_incomplete_requires_repair',
              complete: false,
              blocked: true,
              counts: zakonczoneLiczniki,
            }, 409);
          }
          await oznaczWymaganyBackendD1(env, owner.user_id);
          return json({ success: true, already_completed: true, broadcaster_id: owner.user_id });
        }
        return json({ error: 'migration_locked', retry_after_ms: Math.max(0, Number(stan?.lease_expires_at_ms || teraz) - teraz) }, 409);
      }

      try {
        const stan = await repo.pobierzStanMigracji({ broadcasterId: owner.user_id });
        if (!stan || stan.status !== 'running' || stan.lease_token !== leaseToken) {
          return json({ error: 'migration_state_unavailable' }, 409);
        }
        let counts;
        try {
          if (typeof stan.counts_json !== 'string') throw new Error('invalid_counts_type');
          counts = JSON.parse(stan.counts_json);
        } catch {
          throw new Error('Nieprawidłowe liczniki zapisane w stanie migracji.');
        }
        if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
          throw new Error('Liczniki migracji muszą być obiektem JSON.');
        }
        if (!['links', 'subscriptions', 'completed'].includes(stan.phase)) {
          throw new Error('Nieprawidłowa faza zapisana w stanie migracji.');
        }
        if (stan.cursor != null && (
          typeof stan.cursor !== 'string' || !stan.cursor || stan.cursor.length > 2048
        )) {
          throw new Error('Nieprawidłowy kursor zapisany w stanie migracji.');
        }
        const polaLicznikow = [
          'links_seen', 'links_valid', 'links_imported', 'links_skipped', 'links_conflicts',
          'subscriptions_seen', 'subscriptions_valid', 'subscriptions_imported', 'subscriptions_skipped',
        ];
        for (const pole of polaLicznikow) {
          const wartosc = counts[pole] ?? 0;
          if (!Number.isSafeInteger(wartosc) || wartosc < 0) {
            throw new Error(`Nieprawidłowy licznik migracji: ${pole}.`);
          }
        }
        if (
          (counts.errors !== undefined && (!Array.isArray(counts.errors) || counts.errors.length > 50))
          || (counts.errors_truncated !== undefined && typeof counts.errors_truncated !== 'boolean')
          || (counts.scan_blocked !== undefined && typeof counts.scan_blocked !== 'boolean')
        ) throw new Error('Nieprawidłowy trwały raport błędów migracji.');
        // Po zablokowanym pełnym skanie kolejna próba zaczyna nowy przebieg od
        // początku. Markery D1 zachowują idempotencję już poprawnie zaimportowanych rekordów.
        if (counts.scan_blocked === true) {
          counts = {
            links_seen: 0, links_valid: 0, links_imported: 0, links_skipped: 0, links_conflicts: 0,
            subscriptions_seen: 0, subscriptions_valid: 0, subscriptions_imported: 0, subscriptions_skipped: 0,
            errors: [], errors_truncated: false,
          };
        }
        const raport = {
          dry_run: false, broadcaster_id: owner.user_id,
          links_seen: counts.links_seen ?? 0,
          links_valid: counts.links_valid ?? 0,
          links_imported: counts.links_imported ?? 0,
          links_skipped: counts.links_skipped ?? 0,
          links_conflicts: counts.links_conflicts ?? 0,
          subscriptions_seen: counts.subscriptions_seen ?? 0,
          subscriptions_valid: counts.subscriptions_valid ?? 0,
          subscriptions_imported: counts.subscriptions_imported ?? 0,
          subscriptions_skipped: counts.subscriptions_skipped ?? 0,
          errors: Array.isArray(counts.errors) ? [...counts.errors] : [],
          errors_truncated: counts.errors_truncated === true,
        };
        if (raport.errors.length > 50) throw new Error('Nieprawidłowy raport błędów migracji.');
        const dodajBlad = (typ, key, reason) => {
          if (raport.errors.length < 50) raport.errors.push({ type: typ, key, reason });
          else raport.errors_truncated = true;
        };
        // Czysty checkpoint completed wymaga wyłącznie finalizacji. Jeśli zawiera błędy,
        // poniższa gałąź wraca do pełnego skanu, aby nie zatwierdzić niekompletnych danych.
        if (stan.phase === 'completed') {
          const nierozliczone = raport.links_skipped > 0 || raport.links_conflicts > 0
            || raport.subscriptions_skipped > 0 || raport.errors.length > 0 || raport.errors_truncated;
          if (nierozliczone) {
            const zapisano = await repo.zapiszPostepMigracji({
              broadcasterId: owner.user_id, leaseToken, phase: 'links', cursor: null,
              counts: {
                ...counts, scan_blocked: true,
                errors: raport.errors, errors_truncated: raport.errors_truncated,
              },
              teraz: Date.now(), leaseMs: 240_000,
            });
            if (!zapisano) return json({ error: 'migration_lease_lost' }, 409);
            return json({
              success: false, complete: false, blocked: true, needs_rescan: true,
              phase: 'links', has_more: false, processed_this_request: 0, ...raport,
            }, 409);
          }
          const trwaleZaimportowane = await repo.policzElementyMigracji({ broadcasterId: owner.user_id });
          const oczekiwaneLinki = raport.links_valid - raport.links_conflicts;
          if (
            oczekiwaneLinki < 0
            || trwaleZaimportowane.links !== oczekiwaneLinki
            || trwaleZaimportowane.subscriptions !== raport.subscriptions_valid
          ) {
            throw new Error('Niezgodność liczby zaimportowanych rekordów KV i trwałych markerów D1.');
          }
          raport.links_imported = trwaleZaimportowane.links;
          raport.subscriptions_imported = trwaleZaimportowane.subscriptions;
          const zakonczono = await repo.zakonczMigracje({
            broadcasterId: owner.user_id, leaseToken, teraz: Date.now(),
          });
          if (!zakonczono) return json({ error: 'migration_lease_lost' }, 409);
          await oznaczWymaganyBackendD1(env, owner.user_id);
          return json({
            success: true, complete: true, phase: 'completed',
            has_more: false, processed_this_request: 0, ...raport,
          });
        }

        const phase = stan.phase;
        const prefix = phase === 'links' ? 'link:discord:' : 'sub:';
        // 16 rekordów × (odczyt KV + jeden D1 batch) + operacje stałe
        // zostawiają margines do limitu 50 subrequests na Worker invocation w planie Free.
        const pageLimit = 16;
        const page = await env.SUBS_KV.list({
          prefix, cursor: stan.cursor || undefined, limit: pageLimit,
        });
        if (
          !page || !Array.isArray(page.keys) || page.keys.length > pageLimit
          || typeof page.list_complete !== 'boolean'
          || (!page.list_complete && (
            typeof page.cursor !== 'string' || !page.cursor || page.cursor.length > 2048
          ))
        ) {
          throw new Error('KV zwróciło niekompletną lub nieprawidłową stronę migracji.');
        }

        if (phase === 'links') {
          for (const key of page.keys) {
            raport.links_seen++;
            const record = await env.SUBS_KV.get(key.name, 'json');
            const discordIdZKlucza = key.name.slice('link:discord:'.length);
            const discordId = String(record?.discord_id || '');
            const kickId = String(record?.kick_user_id || '');
            const username = record?.username;
            if (
              !/^\d{17,20}$/.test(discordIdZKlucza)
              || discordId !== discordIdZKlucza
              || !/^\d{17,20}$/.test(discordId)
              || !/^[0-9]{1,32}$/.test(kickId)
              || typeof username !== 'string' || !USERNAME_RE.test(username)
            ) {
              raport.links_skipped++;
              dodajBlad('link', key.name, 'invalid_record');
              continue;
            }
            raport.links_valid++;
            try {
              const linkedAtMs = Date.parse(record?.linked_at || '');
              const nowy = await repo.importujPowiazanieMigracja({
                broadcasterId: owner.user_id, sourceKey: key.name,
                discordUserId: discordId, kickUserId: kickId, kickUsername: username,
                linkedAtMs: Number.isSafeInteger(linkedAtMs) && linkedAtMs > 0 ? linkedAtMs : undefined,
                leaseToken,
              });
              if (nowy) {
                raport.links_imported++;
              } else {
                raport.links_skipped++;
                raport.links_conflicts++;
                dodajBlad('link', key.name, 'unique_conflict');
              }
            } catch (error) {
              if (/UNIQUE|constraint/i.test(String(error.message))) {
                raport.links_skipped++;
                raport.links_conflicts++;
                dodajBlad('link', key.name, 'unique_conflict');
              } else {
                throw error;
              }
            }
          }
        } else {
          for (const key of page.keys) {
            if (key.name.startsWith('sub:user_id:')) continue;
            raport.subscriptions_seen++;
            const record = await env.SUBS_KV.get(key.name, 'json');
            const expiry = Date.parse(record?.expires_at || '');
            const username = record?.username;
            const expectedKey = typeof username === 'string' ? `sub:${username.toLowerCase()}` : '';
            const kickId = record?.user_id == null || record.user_id === '' ? null : String(record.user_id);
            if (
              typeof username !== 'string' || !USERNAME_RE.test(username)
              || key.name !== expectedKey
              || !Number.isSafeInteger(expiry) || expiry <= 0
              || (kickId !== null && !/^[0-9]{1,32}$/.test(kickId))
            ) {
              raport.subscriptions_skipped++;
              dodajBlad('subscription', key.name, 'invalid_record');
              continue;
            }
            raport.subscriptions_valid++;
            try {
              const nowa = await repo.importujSubskrypcjeMigracja({
                broadcasterId: owner.user_id, sourceKey: key.name,
                kickUserId: kickId, kickUsername: username, expiresAtMs: expiry,
                source: ['channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'].includes(record.source) ? record.source : 'legacy_unknown',
                leaseToken,
              });
              if (nowa) raport.subscriptions_imported++;
            } catch (error) {
              throw error;
            }
          }
        }

        let nextPhase = phase;
        let nextCursor = page.list_complete ? null : page.cursor;
        if (phase === 'links' && page.list_complete) {
          nextPhase = 'subscriptions';
          nextCursor = null;
        }
        const zakonczone = phase === 'subscriptions' && page.list_complete;
        const nierozliczone = raport.links_skipped > 0 || raport.links_conflicts > 0
          || raport.subscriptions_skipped > 0 || raport.errors.length > 0 || raport.errors_truncated;
        const zablokowane = zakonczone && nierozliczone;
        if (zakonczone && !zablokowane) {
          const trwaleZaimportowane = await repo.policzElementyMigracji({ broadcasterId: owner.user_id });
          const oczekiwaneLinki = raport.links_valid - raport.links_conflicts;
          if (
            oczekiwaneLinki < 0
            || trwaleZaimportowane.links !== oczekiwaneLinki
            || trwaleZaimportowane.subscriptions !== raport.subscriptions_valid
          ) {
            throw new Error('Niezgodność liczby zaimportowanych rekordów KV i trwałych markerów D1.');
          }
          raport.links_imported = trwaleZaimportowane.links;
          raport.subscriptions_imported = trwaleZaimportowane.subscriptions;
        }
        const zapisano = await repo.zapiszPostepMigracji({
          broadcasterId: owner.user_id, leaseToken,
          phase: zablokowane ? 'links' : (zakonczone ? 'completed' : nextPhase),
          cursor: zablokowane ? null : nextCursor,
          counts: {
            links_seen: raport.links_seen, links_valid: raport.links_valid,
            links_imported: raport.links_imported, links_skipped: raport.links_skipped,
            links_conflicts: raport.links_conflicts,
            subscriptions_seen: raport.subscriptions_seen,
            subscriptions_valid: raport.subscriptions_valid,
            subscriptions_imported: raport.subscriptions_imported,
            subscriptions_skipped: raport.subscriptions_skipped,
            errors: raport.errors,
            errors_truncated: raport.errors_truncated,
            scan_blocked: zablokowane,
          },
          teraz: Date.now(), leaseMs: 240_000,
        });
        if (!zapisano) return json({ error: 'migration_lease_lost' }, 409);
        if (zakonczone && !zablokowane) {
          const zakonczono = await repo.zakonczMigracje({
            broadcasterId: owner.user_id, leaseToken, teraz: Date.now(),
          });
          if (!zakonczono) return json({ error: 'migration_lease_lost' }, 409);
          await oznaczWymaganyBackendD1(env, owner.user_id);
        }
        return json({
          success: true, complete: zakonczone && !zablokowane,
          blocked: zablokowane, needs_rescan: zablokowane,
          phase: zablokowane ? 'links' : (zakonczone ? 'completed' : nextPhase),
          has_more: !zakonczone,
          processed_this_request: page.keys.length,
          ...raport,
        }, zablokowane ? 409 : 200);
      } finally {
        await repo.zwolnijMigracje({
          broadcasterId: owner.user_id, leaseToken, teraz: Date.now(),
        }).catch((error) => console.error('Zwolnienie blokady migracji:', error.message));
      }
    }

    const magazynPreflightu = magazynPreflightMigracji(env, owner.user_id);
    let preflight = preflightId
      ? await magazynPreflightu.pobierzPreflightMigracji({
        broadcasterId: owner.user_id, sessionId: preflightId,
      })
      : await magazynPreflightu.utworzPreflightMigracji({ broadcasterId: owner.user_id });
    if (!preflight) return json({ error: 'preflight_not_found_or_expired' }, 410);

    const dryRunPageLimit = 12;
    const przetworzStrone = async (kind) => {
      const links = kind === 'links';
      const cursorField = links ? 'links_cursor' : 'subscriptions_cursor';
      const completeField = links ? 'links_complete' : 'subscriptions_complete';
      if (preflight[completeField]) return { status: 'ok' };
      const inputCursor = preflight[cursorField] || null;
      const prefix = links ? 'link:discord:' : 'sub:';
      const page = await env.SUBS_KV.list({
        prefix, cursor: inputCursor || undefined, limit: dryRunPageLimit,
      });
      if (
        !page || !Array.isArray(page.keys) || page.keys.length > dryRunPageLimit
        || typeof page.list_complete !== 'boolean'
        || (!page.list_complete && (
          typeof page.cursor !== 'string' || !page.cursor || page.cursor.length > 2048
        ))
      ) throw new Error(`KV zwróciło niekompletną lub nieprawidłową stronę preflightu: ${kind}.`);

      const summary = { seen: 0, valid: 0, skipped: 0, errors: [] };
      const identifiers = [];
      for (const key of page.keys) {
        if (!links && key.name.startsWith('sub:user_id:')) continue;
        summary.seen++;
        const record = await env.SUBS_KV.get(key.name, 'json');
        if (links) {
          const discordIdZKlucza = key.name.slice('link:discord:'.length);
          const discordId = String(record?.discord_id || '');
          const kickId = String(record?.kick_user_id || '');
          const username = record?.username;
          if (
            !/^\d{17,20}$/.test(discordIdZKlucza)
            || discordId !== discordIdZKlucza
            || !/^\d{17,20}$/.test(discordId)
            || !/^[0-9]{1,32}$/.test(kickId)
            || typeof username !== 'string' || !USERNAME_RE.test(username)
          ) {
            summary.skipped++;
            if (summary.errors.length < 50) summary.errors.push({ type: 'link', key: key.name, reason: 'invalid_record' });
            continue;
          }
          summary.valid++;
          identifiers.push({ source_key: key.name, discord_user_id: discordId, kick_user_id: kickId });
        } else {
          const expiry = Date.parse(record?.expires_at || '');
          const username = record?.username;
          const expectedKey = typeof username === 'string' ? `sub:${username.toLowerCase()}` : '';
          const kickId = record?.user_id == null || record.user_id === '' ? null : String(record.user_id);
          if (
            typeof username !== 'string' || !USERNAME_RE.test(username)
            || key.name !== expectedKey
            || !Number.isSafeInteger(expiry) || expiry <= 0
            || (kickId !== null && !/^[0-9]{1,32}$/.test(kickId))
          ) {
            summary.skipped++;
            if (summary.errors.length < 50) summary.errors.push({ type: 'subscription', key: key.name, reason: 'invalid_record' });
            continue;
          }
          summary.valid++;
        }
      }
      const result = await magazynPreflightu.zapiszStronePreflightMigracji({
        broadcasterId: owner.user_id, sessionId: preflight.session_id, kind,
        inputCursor, nextCursor: page.list_complete ? null : page.cursor,
        complete: page.list_complete, summary, identifiers,
      });
      if (!result || !['ok', 'already_complete'].includes(result.status)) return result || { status: 'failed' };
      preflight = result.state || preflight;
      return result;
    };

    const wynikLinkow = await przetworzStrone('links');
    if (!['ok', 'already_complete'].includes(wynikLinkow.status)) {
      return json({ error: 'preflight_page_conflict', preflight_id: preflight.session_id }, 409);
    }
    const wynikSubskrypcji = await przetworzStrone('subscriptions');
    if (!['ok', 'already_complete'].includes(wynikSubskrypcji.status)) {
      return json({ error: 'preflight_page_conflict', preflight_id: preflight.session_id }, 409);
    }
    preflight = await magazynPreflightu.pobierzPreflightMigracji({
      broadcasterId: owner.user_id, sessionId: preflight.session_id,
    });
    if (!preflight) return json({ error: 'preflight_expired' }, 410);
    const preflightCounts = preflight.counts;
    const ready = preflight.complete
      && preflightCounts.links_skipped === 0
      && preflightCounts.links_duplicates === 0
      && preflightCounts.subscriptions_skipped === 0
      && preflightCounts.errors.length === 0
      && preflightCounts.errors_truncated === false;
    return json({
      dry_run: true, broadcaster_id: owner.user_id,
      preflight_id: preflight.session_id, preflight_expires_at_ms: preflight.expires_at_ms,
      ...preflightCounts,
      links_complete: preflight.links_complete,
      subscriptions_complete: preflight.subscriptions_complete,
      complete: preflight.complete, has_more: !preflight.complete,
      cutover_ready: ready, counts_scope: 'global',
      duplicate_check_scope: 'global', duplicate_check_method: 'durable_object_sqlite',
    });
  }
  if (url.pathname === '/api/links') {
    const allowedParams = new Set(['limit', 'cursor']);
    if ([...url.searchParams.keys()].some((key) => !allowedParams.has(key))) {
      return json({ error: 'invalid_query_parameter' }, 400);
    }
    const limitRaw = url.searchParams.get('limit') || '100';
    const limit = Number(limitRaw);
    const cursor = url.searchParams.get('cursor') || null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || (cursor !== null && (cursor.length > 2048 || !cursor))) {
      return json({ error: 'invalid_pagination' }, 400);
    }
    const repo = repozytorium(env);
    if (repo) {
      const broadcasterId = await pobierzBroadcasterId(env);
      const page = await repo.pobierzPowiazania({
        broadcasterId, limit: limit + 1, afterDiscordUserId: cursor || '',
      });
      const hasMore = page.length > limit;
      const visible = hasMore ? page.slice(0, limit) : page;
      return json({
        links: visible.map((record) => ({
          discord_id: record.discord_user_id,
          username: record.kick_username,
          kick_user_id: record.kick_user_id,
        })),
        next_cursor: hasMore ? visible[visible.length - 1].discord_user_id : null,
      });
    }
    const page = await env.SUBS_KV.list({
      prefix: 'link:discord:',
      cursor: cursor || undefined,
      limit,
    });
    if (!page || !Array.isArray(page.keys) || typeof page.list_complete !== 'boolean') {
      return json({ error: 'invalid_kv_page' }, 503, { 'Retry-After': '10' });
    }
    const links = [];
    for (const key of page.keys) {
      const record = await env.SUBS_KV.get(key.name, 'json');
      if (record?.discord_id && record?.username) {
        links.push({
          discord_id: record.discord_id,
          username: record.username,
          kick_user_id: record.kick_user_id || null,
        });
      }
    }
    return json({ links, next_cursor: page.list_complete ? null : page.cursor });
  }
  return json({ error: 'not_found' }, 404);
}
function previewPage() {
  return `<!doctype html>
<html lang="pl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>KickSubChecker — podgląd</title>
  <style>
    :root{color-scheme:dark;font-family:system-ui,sans-serif;background:#101114;color:#f3f4f6}
    body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;box-sizing:border-box}
    main{width:min(560px,100%);padding:32px;border:1px solid #34363d;border-radius:18px;background:#191b20}
    h1{margin:0 0 12px;font-size:1.7rem}p{line-height:1.6;color:#c4c7cf}
    a{color:#a5b4fc}small{color:#8b909b}
  </style>
</head>
<body><main><h1>KickSubChecker</h1><p>Podgląd integracji subskrypcji Kick z Discordem.</p><p>Autoryzacja konta widza odbywa się wyłącznie przez komendę <strong>/polacz-konto</strong> na skonfigurowanym serwerze Discord.</p><small>Ta strona nie wyświetla ani nie modyfikuje danych subskrybentów.</small></main></body>
</html>`;
}

async function handleLjayLive(request, env) {
  if (zapisyZamrozone(env)) return odpowiedzZamrozenia();
  if (request.method !== 'GET') return text('Method Not Allowed', 405, { Allow: 'GET' });
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (!clientIp || clientIp.length > 64) {
    return text('Nie można zweryfikować źródła żądania.', 503, { 'Retry-After': '60' });
  }
  const rateLimit = await sprawdzLimitZadan(env, `ip:${clientIp}`, 'ljay-live', 5, 60_000);
  if (!rateLimit.allowed) {
    return text(rateLimit.unavailable ? 'Limit żądań jest chwilowo niedostępny.' : 'Zbyt wiele prób autoryzacji. Spróbuj ponownie za chwilę.', rateLimit.unavailable ? 503 : 429, { 'Retry-After': String(rateLimit.retryAfterSeconds) });
  }
  const configuredId = String(env.KICK_BROADCASTER_ID || '').trim();
  const storedId = await env.SUBS_KV.get('config:broadcaster_id');
  if ((configuredId && !/^[0-9]{1,32}$/.test(configuredId))
    || (storedId && !/^[0-9]{1,32}$/.test(storedId))
    || (configuredId && storedId && configuredId !== storedId)) {
    return text('Konfiguracja ID kanału Kick jest nieprawidłowa lub niespójna.', 503);
  }
  const expectedBroadcasterId = configuredId || storedId;
  if (!expectedBroadcasterId) {
    return text('Legacy OAuth wymaga wcześniej skonfigurowanego KICK_BROADCASTER_ID.', 503);
  }
  const verifier = randomString(64);
  const challenge = base64UrlEncode(await sha256(verifier));
  const state = randomString(24);
  // Ten legacy start także podlega fencingowi generacji OAuth właściciela.
  const generacja = await magazynBlokadOdświeżania(env).nowaGeneracjaOAuth();
  await zapiszTokenJednorazowy(env, state, 'oauth-state', {
    verifier, discord_id: null, owner: true, generacja, expected_username: 'ljaylive',
    expected_broadcaster_id: expectedBroadcasterId, created_at: Date.now(),
  });
  const params = new URLSearchParams({
    response_type: 'code', client_id: env.KICK_CLIENT_ID, redirect_uri: env.REDIRECT_URI,
    scope: 'user:read events:subscribe', code_challenge: challenge,
    code_challenge_method: 'S256', state,
  });
  return Response.redirect(`${KICK_AUTHORIZE_URL}?${params}`, 302);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      sprawdzKonfiguracjeBackendu(env);
      const bladCutoveru = await blokujPowrotDoKvPoMigracji(env, url.pathname);
      if (bladCutoveru) return json({ error: bladCutoveru }, 503, { 'Retry-After': '120' });
      if (url.pathname === '/ljay-live' || url.pathname === '/ljay-live/start') return handleLjayLive(request, env);
      if (url.pathname === '/preview') return new Response(previewPage(), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } });
      if (url.pathname === '/authorize') return handleAuthorize(request, env);
      if (url.pathname === '/callback') return handleCallback(request, env);
      if (url.pathname === '/webhook') return handleWebhook(request, env);
      if (url.pathname === '/register-events') return handleRegisterEvents(request, env);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env);
      if (url.pathname === '/') return text('Kick Sub Checker Worker działa.');
      return text('Not Found', 404);
    } catch (error) {
      console.error('Worker error:', error.message);
      return url.pathname.startsWith('/api/') ? json({ error: 'internal_error' }, 500) : text('Wystąpił wewnętrzny błąd serwera.', 500);
    }
  },

  async scheduled(_event, env, ctx) {
    const bladCutoveru = await blokujPowrotDoKvPoMigracji(env, '/scheduled');
    if (bladCutoveru) {
      console.error('Pominięto retencję webhooków:', bladCutoveru);
      return;
    }
    const repo = repozytorium(env);
    if (!repo) return;
    ctx.waitUntil(
      repo.oczyscWebhooki({ retentionBeforeMs: Date.now() - 30 * 24 * 60 * 60 * 1000 })
        .then((usuniete) => console.log(`Retencja webhooków: usunięto ${usuniete} starych rekordów.`))
        .catch((error) => console.error('Czyszczenie retencji webhooków nie powiodło się:', error.message)),
    );
  },
};
export { fetchKickPublicKey };
