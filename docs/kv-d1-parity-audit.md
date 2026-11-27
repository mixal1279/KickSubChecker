# Audyt zgodności KV ↔ D1 — raport fazy 2

Data: 2026-11-27  
Audytowany kod i testy: `3b67dab333d5507a600e7a13d94c1d68c110ab2c`  
Gałąź: `feature/kicksubchecker-v2-backend`  
PR: [#1](https://github.com/mixal1279/KickSubChecker/pull/1) — otwarty, niescalony.  
Zakres bezpieczeństwa: bez deployu produkcyjnego, bez zmiany `D1_ENABLED`, bez migracji produkcyjnych danych i bez prawdziwych webhooków Kick.

## Werdykt

**Testy automatyczne są zielone. Użytkownik zaakceptował świadome rozszerzenia D1 i rezygnuje z osobnego stagingu z powodu braku dostępnej infrastruktury.**

Zaakceptowane decyzje: (1) D1 rozpoznaje bieżący nick i stabilny Kick User ID; historyczny nick nie jest aliasem, (2) limit gift subscriptions pozostaje 500 w D1 wobec 200 w KV, (3) unikalność kont jest egzekwowana po stabilnym Kick User ID. Te różnice są zamierzone, jawnie opisane i pokryte testami.

Brak stagingu nie jest traktowany jako błąd implementacji ani powód do tworzenia fikcyjnej walidacji. Zwiększa jednak ryzyko wdrożenia, ponieważ nie ma osobnego testu end-to-end na wdrożonym Workerze z rzeczywistą konfiguracją środowiska. Lokalna/testowa D1 i syntetyczne webhooki nie dowodzą poprawności wszystkich ustawień Cloudflare produkcji.

## Macierz funkcjonalna

| Obszar | KV | D1 | Ocena / różnica |
|---|---|---|---|
| 1. Łączenie Discord ↔ Kick | Rekordy `link:discord:` i indeks `link:kick:` | `account_links`, zapis transakcyjny | Funkcja zachowana. D1 wymusza unikalność stabilnego Kick User ID, więc konflikt zwraca 409 również wtedy, gdy nick uległ zmianie. To celniejsze zabezpieczenie niż indeks nicku KV. |
| 2. Odłączanie kont | Brak publicznego endpointu/komendy unlink w aktualnym kontrakcie Workera | Metoda repozytorium `odlaczKonto` istnieje, ale Worker jej nie wywołuje | Brak publicznej funkcji w obu ścieżkach. Nie należy uznawać samej metody repozytorium za nową funkcję aplikacji. |
| 3. Wyszukiwanie powiązań | Odczyt po Discord ID i lista KV | `pobierzPowiazanie`, `pobierzPowiazania` | Zgodność odpowiedzi `/api/link` i `/api/links` potwierdzona testami. Paginacja D1 używa keyset po Discord ID. |
| 4. Odczyt subskrypcji | Indeks po ID, następnie warunkowy odczyt po nicku | Zapytanie po ID albo po nicku; ID ma pierwszeństwo | D1 nie wykonuje fallbacku z podanego ID na nick. To celowo bardziej restrykcyjna identyfikacja; brak rekordu po ID daje `unknown`. |
| 5. Nowe subskrypcje | Zapis rekordu po nicku i indeksu ID | Webhook D1, lease i batch SQL | Ścieżka Worker → D1 przetestowana syntetycznym payloadem. |
| 6. Odnowienia | Zapis z ochroną przed starszym eventem | UPSERT z monotonicznym `expires_at_ms` | Zachowanie potwierdzone testem Worker oraz współbieżnym testem rzeczywistej D1. |
| 7. Gift subscriptions | Maks. 200 odbiorców | Maks. 500 odbiorców, batch maks. 44 odbiorców | Świadoma różnica pojemności. Przetestowano 200 dla KV, 500 dla D1 oraz odrzucenie 201/501. Nadlimit jest odrzucany przed zapisem odbiorców. |
| 8. Cofanie i wygaszanie | Status wynika z `expires_at`; starszy event nie powinien cofnąć indeksu | Status wynika z `expires_at_ms`; aktualizacja metadanych zależy od nowszego eventu | Brak osobnego eventu anulowania w obsługiwanym zestawie webhooków. Wygasanie jest wyliczane przy odczycie. Status `inactive` i `unknown` ma osobne testy. |
| 9. Zmiany nicków | Zostaje stary klucz `sub:<nick>`; nowy nick tworzy kolejny rekord | Rekord `id:<KickUserID>` aktualizuje bieżący nick | **Różnica widoczna dla lookupu po dawnym nicku.** Test pokazuje: KV może zwrócić dawny rekord jako aktywny, D1 zwraca `unknown`. Odczyt po stabilnym ID nadal wskazuje bieżący rekord. Wymaga decyzji, czy zachowywać historyczne aliasy nicków. |
| 10. Stabilny Kick User ID | Indeks pomocniczy `sub:user_id:` | Główny klucz rekordu `id:<id>` i indeks D1 | D1 lepiej rozdziela tożsamość od nicku. Migrator uzupełnia ID historyczne tylko przy jednoznacznym dopasowaniu do powiązania konta. |
| 11. Deduplikacja webhooków | Koordynacja Durable Objects dla ścieżki KV | `webhook_events`, lease i fencing token | D1 rozróżnia `acquired`, `processing`, `processed` i `conflict`. Aktywny duplikat otrzymuje retryable 503, zakończony 200, konflikt typu 409. |
| 12. OAuth i callback | Wspólny magazyn jednorazowego state w Durable Objects; zapis linku do KV | Ten sam state w DO; callback zapisuje link do D1 | Callback widza z D1 oraz konflikt unikalności przetestowane na poziomie Workera. Walidacja OAuth i PKCE pozostaje wspólna. |
| 13. Refresh i unieważnianie tokenów | Tokeny właściciela nie są zwykłą częścią migracji KV→D1 | Tokeny właściciela i lease refresh w SQLite Durable Object | Celowo poza D1. CAS, kontrola generacji i ochrona przed spóźnioną rotacją są testowane w runtime `workerd`. |
| 14. Endpointy administracyjne | KV jako źródło konfiguracji i źródło migracji | D1 dla migracji i danych biznesowych; DO dla latcha cutoveru | Migrator wymaga osobnego `ADMIN_API_SECRET`; brak automatycznego fallbacku do KV po włączeniu D1. Testy API administracyjnego pozostają aktywne. |
| 15. Worker ↔ bot Discord | Bot korzysta z kontraktu HTTP Workera | Ten sam kontrakt HTTP, backend wybierany po stronie Workera | Komendy Discorda i plik bota nie były przebudowywane. Testy kontraktowe obejmują `/api/check`, `/api/link`, `/api/links`. |
| 16. Błędy i ponawianie | Błędy walidacji webhooków są odrzucane przed zapisem; duplikat ma własną ścieżkę | Błędy D1 mogą oznaczyć event jako failed i pozwolić na retry | Naprawiono różnicę: niepoprawny payload subskrypcji w D1 zwraca HTTP 400, a nie 500. Testy obejmują retry po błędzie repozytorium, lease i finalizację. |

## Wykryte i naprawione problemy

1. **Niezgodny status HTTP dla błędnego payloadu.** Ścieżka D1 zwracała 500, podczas gdy KV zwracało 400. D1 mapuje teraz błędy walidacji na HTTP 400 i oznacza przejęty event jako failed, aby nie pozostawić aktywnego lease.
2. **Brak testów udanego przetwarzania D1 w Workerze.** Dodano scenariusze `new`, `renewal`, `gifts`, w tym weryfikację zapisywanych pól i źródeł.
3. **Brak testu callbacku OAuth z D1.** Dodano udany callback widza oraz konflikt unikalnego Kick User ID (409).
4. **Brak porównania kontraktu API.** Dodano porównanie statusów HTTP, JSON, wartości `null`, dat aktywnych i wygasłych subskrypcji oraz list powiązań.
5. **Ryzyko paginacji LIMIT/OFFSET.** Zastąpiono ją kursorem keyset po `discord_user_id`. Test 1001 rekordów wstawia nowy rekord przed kursorem w trakcie pobierania i sprawdza brak duplikatów pierwotnego zestawu.
6. **Brak testu monotoniczności dla różnych eventów.** Dodano współbieżne zakończenie dwóch eventów w rzeczywistej testowej D1; starszy event nie może cofnąć `expires_at_ms`, nicku ani źródła nowszego rekordu.

## Migrator KV → D1

| Wymaganie | Wynik |
|---|---|
| Paginacja KV | Testowana strona po stronie, z kursorem |
| Wznowienie po przerwaniu | Checkpoint i lease migracji; testy wznowienia |
| Idempotencja | `migration_items` i ograniczenia unikalności |
| Konflikty powiązań | Liczone osobno, bez oznaczania niezaimportowanego linku jako poprawnie zaimportowanego |
| Liczba rekordów | Liczniki raportu porównywane z trwałymi markerami D1 |
| Nicki i stabilne ID | ID z rekordu KV albo jednoznaczne dopasowanie do `account_links`; niejednoznaczne historyczne rekordy pozostają bez ID |
| Historyczne rekordy bez ID | Zachowywane; nie są automatycznie przypisywane na podstawie niejednoznacznego nicku |
| Migracja produkcyjna | **Nie wykonano** |

## Wyniki testów i CI

Workflow: [CI — run 46073800941](https://github.com/mixal1279/KickSubChecker/actions/runs/46073800941)

| Kontrola | Wynik |
|---|---|
| Node 18.17 — składnia | PASS |
| Node 18.17 — testy | 182 passed, 2 skipped, 0 failed |
| Node 18.17 — syntetyczne webhooki | PASS |
| Node 24 — składnia | PASS |
| Node 24 — testy | 184 passed, 0 skipped, 0 failed |
| Node 24 — syntetyczne webhooki | PASS |
| Durable Objects w runtime `workerd` | PASS |
| Integracyjne testy rzeczywistej testowej D1 | PASS w jobie Node 24 |
| `npm audit --audit-level=moderate` | 0 vulnerabilities |

Testy webhooków używają syntetycznych payloadów i kontrolowanych fixture'ów. Testy zdalnej D1 są ograniczone do nazwanej bazy testowej i zawierają zabezpieczenia odmawiające użycia produkcyjnego database ID.

## Zmienione pliki

- `index.js` — zgodność statusów błędów webhooków oraz keyset pagination dla listy powiązań.
- `d1-repository.js` — zapytanie keyset po Discord ID.
- `package.json` — kontrola składni nowego testu kontraktowego.
- `test/webhook-worker.integration.test.js` — pełne ścieżki D1 new/renewal/gifts, błędy i limity prezentów.
- `test/oauth-callback.integration.test.js` — callback widza przez D1 i konflikt unikalności.
- `test/d1-remote.integration.test.js` — współbieżne eventy i monotoniczność subskrypcji na testowej D1.
- `test/d1-repository.test.js` — test keyset pagination.
- `test/api-contract-parity.test.js` — porównanie kontraktów API, wygasanie, paginacja 1001 rekordów i różnica historycznych nicków.

Nie dodano nowej migracji SQL. Nie zmieniono kodu komend bota Discord.

## Ograniczenia i decyzje przed cutoverem

1. **Historyczne nicki:** świadomie zaakceptowane. D1 rozpoznaje aktualny nick i stabilny Kick User ID; stary nick nie jest zachowywany jako alias.
2. **Limit giftów:** świadomie zaakceptowany. D1 przyjmuje do 500 odbiorców; KV nadal ma limit 200.
3. **Staging:** użytkownik nie ma możliwości uruchomienia osobnego stagingu. Nie wykonujemy testów na stagingu i nie udajemy, że testy lokalne są ich odpowiednikiem.
4. **Produkcja:** nie wykonano deployu, migracji danych, zmiany `D1_ENABLED`, zapisu do produkcyjnego KV/D1 ani rejestracji prawdziwych webhooków. Te zakazy pozostają w mocy.

## Ocena gotowości

**Automatyczna jakość kodu i testy: PASS. Zgodność funkcjonalna według zaakceptowanego zakresu: PASS. Staging: niedostępny. Produkcyjny cutover: wymaga osobnej, jawnej zgody użytkownika i ostrożnej procedury.**

Zaakceptowane różnice nie blokują już zgodności w uzgodnionym zakresie. Brak stagingu pozostaje jawnym ograniczeniem i ryzykiem operacyjnym, ale nie jest podstawą do twierdzenia, że testy stagingowe się odbyły. PR pozostaje otwarty i niescalony.
