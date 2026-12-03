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
