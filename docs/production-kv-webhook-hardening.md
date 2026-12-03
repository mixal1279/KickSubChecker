# Produkcyjna aktualizacja webhooków — wariant KV

## Cel

Przygotować utwardzenie webhooków na obecnym produkcyjnym Workerze `kick-auth` bez migracji do D1 i bez zmiany modelu OAuth. Patch korzysta z istniejącego `SUBS_KV`, `BOT_API_SECRET`, `getBroadcasterAccessToken` i `verifyWebhookSignature`.

## Co zawiera patch

Plik `patches/production-kv-webhook-hardening.js` zawiera gotowe funkcje do przeniesienia do obecnego jednoplikowego Workera:

- limitowanie body według rzeczywistej liczby bajtów i rygorystyczne UTF-8;
- walidację typu oraz wersji eventu;
- sprawdzanie `Kick-Event-Subscription-Id` względem ID zapisanych po rejestracji;
- sprawdzanie `payload.broadcaster.user_id` względem skonfigurowanego kanału;
- walidację wszystkich odbiorców przed pierwszym zapisem;
- walidację odpowiedzi rejestracji i zapis identyfikatorów dopiero po potwierdzeniu wszystkich trzech eventów;
- limit 200 odbiorców giftów, zgodny z dotychczasowym limitem KV;
- zapis markera deduplikacji dopiero po zakończeniu przetwarzania eventu.

## Wymagana konfiguracja

Dodać jako zwykłą zmienną Workera (nie secret):

```
KICK_BROADCASTER_ID=78095619
```

Nie zmieniać istniejących sekretów OAuth, `BOT_API_SECRET`, `REDIRECT_URI` ani bindingu `SUBS_KV`.

## Integracja

1. Zachować obecne funkcje OAuth, callback, odświeżanie tokenów, strony HTML i API bota.
2. Dodać stałe i helpery z patcha.
3. Zastąpić wyłącznie `handleRegisterEvents` i `handleWebhook`.
4. Nie kopiować żadnego kodu wymagającego `OAUTH_TOKENS`, D1, repozytorium D1 ani `ADMIN_API_SECRET`.
5. Sprawdzić składnię całego scalonego Workera i wykonać testy kontraktowe.
6. Dopiero po przeglądzie diffu można przygotować wdrożenie. Ten patch sam w sobie nie jest wdrożeniem.

## Ważne ograniczenie

KV nie zapewnia atomowego compare-and-set ani transakcji. Sprawdzenie i zapis klucza `kick:event:<id>` nadal ma wyścig przy równoległym dostarczeniu tego samego eventu. Pełne zabezpieczenie współbieżności wymaga koordynatora Durable Object. Celowo nie dodano go tutaj, bo aktualna produkcja nie ma takiego bindingu, a ten etap ma zachować działający OAuth i KV bez migracji infrastruktury.

Podobnie wielokluczowy zapis subskrypcji nie jest transakcją. Patch waliduje całą zawartość przed zapisem i zapisuje marker dopiero po zakończeniu, ale awaria w trakcie zapisów może pozostawić część odbiorców zapisanych; ponowienie eventu dokończy zapis.

## Status

- [x] Osobny branch przygotowawczy utworzony od aktualnego commita backendu.
- [x] Patch KV-only przygotowany.
- [x] Wymagana konfiguracja opisana.
- [ ] Patch nie został jeszcze scalony z produkcyjnym skryptem.
- [ ] Nie wykonano testów pełnego scalonego Workera.
- [ ] Nie zmieniono Cloudflare ani danych KV.
- [ ] Nie zarejestrowano webhooków Kick.
- [ ] Nie wykonano deployu.
