# Audyt zgodności KV ↔ D1 — faza 1

Data: 2026-11-27  
Zakres: statyczny przegląd gałęzi `feature/kicksubchecker-v2-backend`, HEAD `b521d0078595de31a45d35872ee950c025f3cade`.  
Status: audyt w toku; bez wdrożeń, migracji danych i zmian zasobów Cloudflare.

## Cel

Przejście z KV na D1 ma zmienić warstwę trwałego przechowywania, a nie kontrakt aplikacji. Endpointy Workera, odpowiedzi API, komendy bota, OAuth i integracja Kick powinny zachować dotychczasowe zachowanie, poza celowymi poprawkami bezpieczeństwa i spójności opisanymi poniżej.

## Mapa odpowiedzialności

| Obszar | KV | D1 / inne trwałe magazyny | Ocena |
|---|---|---|---|
| Powiązania Discord ↔ Kick | `link:discord:` i `link:kick:` | `account_links` | D1 jest ścieżką odczytu/zapisu po `D1_ENABLED=true`; unikalność opiera się na stabilnym Kick User ID. |
| Subskrypcje | `sub:<nick>` i indeks `sub:user_id:<id>` | `subscriptions` | D1 jest ścieżką odczytu/zapisu; rekordy są kluczowane po Kick User ID, a bez ID po nicku. |
| Deduplikacja webhooków | Durable Object koordynuje eventy KV | `webhook_events` w D1 z lease i fencing tokenem | Obie ścieżki mają osobne mechanizmy; D1 nie powinno potwierdzać aktywnego duplikatu HTTP 200. |
| OAuth state i jednorazowe linki | Nie jest to już zwykły KV | Durable Object `OAUTH_TOKENS` | Celowo wspólne dla obu backendów. |
| Tokeny właściciela i refresh | Legacy `ljay:tokens` tylko do importu | SQLite Durable Object `refresh-owner` | Celowo niezależne od wyboru KV/D1. |
| Klucz publiczny Kick i cooldown rotacji | `kick:public_key`, `kick:public_key:refresh_cooldown` | Brak odpowiednika w D1 | KV pozostaje cache'em, nie główną bazą biznesową. |
| ID kanału i konfiguracja webhooków Kick | `config:broadcaster_id`, `config:broadcaster_username`, `kick:webhook:subscription_ids` | Kanał jest też odzwierciedlany w `channels` | KV pozostaje częścią konfiguracji/control plane. |
| Stan migracji KV → D1 | Źródłowe rekordy KV | Tabele migracji D1 i Durable Objects cutover | Tymczasowa ścieżka migracyjna, nie normalna obsługa aplikacji. |
| Konfiguracja roli Discord | Lokalny `config.json` bota | Metody `ustawRole`/`pobierzRole` istnieją w repozytorium D1, ale Worker ich obecnie nie wywołuje | Nie jest to brak migracji funkcji KV; rola bota nie jest przechowywana w KV. |

## Potwierdzone zachowanie

- `/api/check`, `/api/link` i `/api/links` wybierają repozytorium D1, gdy `D1_ENABLED=true`; w przeciwnym razie korzystają z KV.
- Callback OAuth widza zapisuje powiązanie w D1 albo w KV zależnie od wybranego backendu.
- Webhooki mają oddzielne ścieżki KV i D1. D1 zapisuje subskrypcje w batchach, a KV zapisuje je przez odczyt i zapis rekordów.
- D1 nie robi fallbacku z podanego Kick User ID na nick. To celowe zabezpieczenie przed przypisaniem subskrypcji niewłaściwej osobie.
- KV pozostaje wymagane po cutoverze dla cache klucza publicznego, metadanych konfiguracji i elementów pomocniczych. Nie wolno usuwać namespace KV po migracji.
- Limity prezentów różnią się: KV przyjmuje maksymalnie 200 odbiorców, D1 maksymalnie 500. To różnica w pojemności, nie utrata funkcji; trzeba ją jawnie przetestować i udokumentować.
- Bot Discord komunikuje się z Workerem przez ten sam zestaw endpointów i nie musi znać typu backendu.

## Luki w pokryciu testami

### P1 — wymagane przed uznaniem D1 za gotowe

1. **Pełna ścieżka udanego webhooka na D1.** Obecne testy Workera dla nowych subskrypcji, odnowień i giftów sprawdzają ścieżkę KV. Testy Workera z `D1_ENABLED=true` obejmują obecnie tylko aktywny duplikat (503), zakończony duplikat (200) i konflikt typu eventu (409). Test rzeczywistej D1 sprawdza koordynację webhooka z pustą listą subskrypcji, ale nie pełne przetwarzanie payloadu przez Worker.
2. **Callback OAuth widza na D1.** Obecne testy callbacku sprawdzają OAuth i zapis powiązania bez włączonego D1. Potrzebny jest test Worker → callback → `account_links`, w tym konflikt unikalnego Kick User ID i zachowanie HTTP 409.
3. **Kontrakty odpowiedzi API.** Brakuje zestawu porównującego odpowiedzi KV i D1 dla `/api/check`, `/api/link` oraz `/api/links` przy tych samych danych i przypadkach brzegowych. Porównanie ma obejmować status HTTP, pola JSON, wartości null, format dat i semantykę `unknown`.

### P2 — przed cutoverem produkcyjnym

4. **Współbieżne, różne eventy dla tego samego użytkownika.** Dodać test dwóch eventów o różnych ID, przetwarzanych równolegle, oraz eventów dostarczonych poza kolejnością. Należy potwierdzić monotoniczne `expires_at_ms`, brak cofania źródła/nicku i poprawny indeks po Kick User ID.
5. **Gifty na granicach limitów.** Przetestować D1: 0, 1, 500 i 501 odbiorców; KV: 0, 1, 200 i 201. Odrzucenie zbyt dużego eventu musi nastąpić przed częściowym zapisem.
6. **Paginacja listy powiązań D1.** `/api/links` pobiera strony po 1000 rekordów przez LIMIT/OFFSET. Dodać test granicy 1000/1001 oraz zmian listy między stronami, aby wykryć pominięcia lub duplikaty.
7. **Testy awarii D1 w pełnym Workerze.** Sprawdzić błąd batcha, utratę lease, nieudaną finalizację webhooka i retry bez fałszywego HTTP 200.
8. **Weryfikacja semantyki danych po migracji.** Zestawić wynikowe rekordy i zachowanie zapytań po nicku oraz ID, zwłaszcza przy historycznych rekordach bez ID, zmianie nicku i wielu rekordach źródłowych.

## Kolejność dalszych prac

1. Dodać testy Worker-level D1 dla udanych eventów `new`, `renewal` i `gifts`.
2. Dodać test callbacku OAuth z D1 oraz testy kontraktowe API KV ↔ D1.
3. Dodać testy współbieżności, limitów i paginacji.
4. Uruchomić pełne CI i rzeczywiste testy wyłącznie na odizolowanej testowej bazie D1.
5. Dopiero po zielonych testach przygotować staging i próbę cutoveru.

## Ograniczenia audytu

- Nie wykonano prawdziwych dostaw webhooków Kick; testy muszą pozostać syntetyczne.
- Nie wykonano deployu Workera, migracji danych ani zmian w produkcyjnych zasobach KV, D1 lub Durable Objects.
- Nie zmieniono `D1_ENABLED`, konfiguracji produkcyjnej ani statusu PR.
- Ten dokument jest raportem fazy 1, a nie końcowym zatwierdzeniem migracji.
