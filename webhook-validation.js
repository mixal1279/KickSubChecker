export const OBSLUGIWANE_EVENTY_KICK = Object.freeze([
  'channel.subscription.new',
  'channel.subscription.renewal',
  'channel.subscription.gifts',
]);

export function walidujTypIWersjeWebhooka(typ, wersja) {
  return OBSLUGIWANE_EVENTY_KICK.includes(typ) && wersja === '1';
}

export function walidujBroadcasteraWebhooka(payload, oczekiwanyId) {
  if (typeof oczekiwanyId !== 'string' || !/^[0-9]{1,32}$/.test(oczekiwanyId)) return false;
  const otrzymanyId = payload?.broadcaster?.user_id;
  if (typeof otrzymanyId !== 'number' && typeof otrzymanyId !== 'string') return false;
  const id = String(otrzymanyId);
  return /^[0-9]{1,32}$/.test(id) && id === oczekiwanyId;
}

const KICK_SUBSCRIPTION_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function zbierzIstniejaceIdSubskrypcjiWebhookow(data, broadcasterId) {
  const wynik = Object.fromEntries(OBSLUGIWANE_EVENTY_KICK.map((event) => [event, []]));
  if (!Array.isArray(data?.data) || !/^[0-9]{1,32}$/.test(String(broadcasterId))) return wynik;
  for (const subscription of data.data) {
    const event = subscription?.event;
    const id = subscription?.id;
    if (
      !OBSLUGIWANE_EVENTY_KICK.includes(event)
      || subscription.version !== 1
      || subscription.method !== 'webhook'
      || String(subscription.broadcaster_user_id ?? '') !== String(broadcasterId)
      || typeof id !== 'string'
      || !KICK_SUBSCRIPTION_ID_RE.test(id)
    ) continue;
    if (!wynik[event].includes(id)) wynik[event].push(id);
  }
  return wynik;
}

export function walidujWynikRejestracjiWebhookow(data, oczekiwaneEventy = OBSLUGIWANE_EVENTY_KICK) {
  const oczekiwane = Array.isArray(oczekiwaneEventy)
    ? oczekiwaneEventy.filter((event) => OBSLUGIWANE_EVENTY_KICK.includes(event))
    : [];
  const wyniki = data?.data;
  if (!Array.isArray(wyniki)) {
    return { ok: false, powod: 'missing_results', niepoprawne: [], brakujace: [...oczekiwane] };
  }

  const niepoprawne = [];
  const zaakceptowane = new Set();
  for (const wynik of wyniki) {
    const nazwa = wynik?.name;
    const wersja = wynik?.version;
    if (
      !oczekiwane.includes(nazwa)
      || wersja !== 1
      || typeof wynik.error === 'string' && wynik.error.length > 0
      || typeof wynik.subscription_id !== 'string'
      || !KICK_SUBSCRIPTION_ID_RE.test(wynik.subscription_id)
      || zaakceptowane.has(nazwa)
    ) {
      niepoprawne.push({
        name: typeof nazwa === 'string' ? nazwa : null,
        version: Number.isInteger(wersja) ? wersja : null,
        error: typeof wynik?.error === 'string' ? wynik.error.slice(0, 200) : null,
      });
      continue;
    }
    zaakceptowane.add(nazwa);
  }

  const brakujace = oczekiwane.filter((nazwa) => !zaakceptowane.has(nazwa));
  return {
    ok: niepoprawne.length === 0 && brakujace.length === 0
      && wyniki.length === oczekiwane.length
      && oczekiwane.length > 0,
    powod: null,
    niepoprawne,
    brakujace,
  };
}

export function walidujIdSubskrypcjiWebhooka(idNaglowka, typ, zapisaneId) {
  if (typeof idNaglowka !== 'string' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(idNaglowka)) return false;
  if (!OBSLUGIWANE_EVENTY_KICK.includes(typ) || !zapisaneId || typeof zapisaneId !== 'object') return false;
  const allowed = zapisaneId[typ];
  return Array.isArray(allowed) ? allowed.includes(idNaglowka) : allowed === idNaglowka;
}
