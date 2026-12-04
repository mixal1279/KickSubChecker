# Audyt zgodności KV ↔ D1 — raport fazy 2

> **Archiwalny snapshot audytu (2026-11-27).** Wyniki CI i SHA poniżej opisują stan historyczny, nie aktualny HEAD PR. Aktualny stan, poprawki i CI sprawdzaj bezpośrednio w [PR #1](https://github.com/mixal1279/KickSubChecker/pull/1) oraz w [cutover runbook](cutover-runbook.md). Nie używaj historycznego SHA jako podstawy do wdrożenia lub cutoveru.\n\n
Data: 2026-11-27  
Audytowany HEAD repozytorium: `37c75485d706ba24f0cb72149f5c55ba69f2a5ad` (kod migratora bez zmian względem poprzedniego audytu; rozszerzono przegląd logiki cutoveru).  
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

Najnowszy pełny CI dla kodowego SHA `40927d9fe18958c8c6cce0467b41228a0527f194`: [run 46078748258](https://github.com/mixal1279/KickSubChecker/actions/runs/46078748258) — **PASS**.

| Kontrola | Wynik |
|---|---:|
| Node 18.17 — testy | 188 passed, 2 skipped, 0 failed |
| Node 18.17 — syntetyczne webhooki | PASS |
| Node 24 — testy | 190 passed, 0 skipped, 0 failed |
| Node 24 — syntetyczne webhooki | PASS |
| Durable Objects w runtime `workerd` | 21 passed |
| Integracyjne testy rzeczywistej testowej D1 | PASS |
| `npm audit --audit-level=moderate` | 0 vulnerabilities |

Testy webhooków używają syntetycznych payloadów i kontrolowanych fixture'ów. Testy zdalnej D1 są ograniczone do nazwanej bazy testowej i zawierają zabezpieczenia odmawiające użycia produkcyjnego database ID. Testy globalnego preflightu obejmują rzeczywiste SQLite Durable Object w runtime `workerd`.

## Zmienione pliki

- `index.js` — zgodność statusów błędów webhooków, keyset pagination, fail-closed finalizacja migracji i globalny preflight dry-run.
- `d1-repository.js` — zapytanie keyset po Discord ID i bezpieczne uzgadnianie rekordów migracji.
- `oauth-token-store.js` — sesje globalnego preflightu, trwałe liczniki/błędy i indeksy identyfikatorów w SQLite Durable Object.
- `oauth-token-store.runtime.vitest.js` — testy preflightu w rzeczywistym runtime `workerd`.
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


## Audyt migratora i zabezpieczeń cutoveru — 2026-11-27

**Werdykt: P1 i P2 naprawione w kodzie; pełny CI PASS. Produkcyjny cutover nadal NO-GO do osobnej, jawnej zgody użytkownika.** Przegląd obejmuje `index.js` (endpoint `/api/admin/migrate-kv`), `d1-repository.js`, migracje `0004`–`0005`, `oauth-token-store.js`, testy migratora i runbook. Nie wykonano deployu, produkcyjnego dry-run ani operacji na danych.

### P1 — finalizacja migracji z pominiętymi rekordami

Wcześniejszy audyt wykazał, że migrator mógł zapisać `phase=completed` i latch D1 mimo `links_skipped`, `links_conflicts` lub `subscriptions_skipped`. To było krytyczne, ponieważ po zapisaniu globalnego rejestru Worker wymaga D1.

**Naprawione i pokryte regresjami:**
- finalizacja i latch są blokowane przy każdym niezerowym skip/conflict albo błędzie;
- błędy wcześniejszych stron są zachowywane w `counts_json`, maksymalnie 50 szczegółów, z jawnym `errors_truncated`; truncation także blokuje cutover;
- niekompletny skan zapisuje `scan_blocked=true` i przy wznowieniu wraca do pełnego skanu;
- markery idempotencji pozostają zachowane; poprawione źródło KV może zostać ponownie uzgodnione z D1 bez ręcznego kasowania markerów;
- stary marker nie maskuje zmienionego Kick ID/nicku; uzgadnianie zachowuje unikalność stabilnego Kick User ID;
- wznowienie ze starego checkpointu `completed` nie może zatwierdzić niekompletnego raportu.

### P2 — globalna kontrola duplikatów dry-run

**Naprawione.** Dry-run używa teraz sesji preflightu zapisanej w SQLite Durable Object, osobnej dla broadcastera. Identyfikatory Discord i Kick są sprawdzane globalnie, również między stronami. Wynik zwraca `duplicate_check_scope=global` i globalne liczniki.

- Pierwsze żądanie `POST /api/admin/migrate-kv?dry_run=true` tworzy sesję i zwraca `preflight_id`.
- Każde następne żądanie przekazuje ten sam `preflight_id`; Worker sam pobiera zapisane kursory, więc klient nie przekazuje cursorów KV.
- Strona jest zatwierdzana atomowo. Dwa równoległe żądania ze starym kursorem nie mogą policzyć tej samej strony dwa razy; drugie otrzyma konflikt kursora.
- Sesja wygasa po 24 godzinach. Rozpoczęcie nowej sesji dla kanału unieważnia poprzednią i usuwa jej tymczasowe identyfikatory.
- Duplikaty zmniejszają `links_valid`, zwiększają `links_skipped` i są jawnie raportowane jako `duplicate_discord_id`, `duplicate_kick_id` albo konflikt obu ID.

### P2 — błędy i liczniki dry-run między stronami

**Naprawione.** Liczniki, błędy walidacji, duplikaty i znacznik `errors_truncated` są przechowywane w sesji preflightu. Każda odpowiedź zawiera raport globalny, a nie tylko wynik ostatniej strony. `cutover_ready=true` pojawia się wyłącznie po ukończeniu obu skanów, przy zerowych pominięciach, duplikatach i błędach.

### Spójność źródła i freeze

Dry-run wymaga `MIGRATION_WRITE_FREEZE=true` przed rozpoczęciem sesji i podczas każdego kolejnego żądania. Import również wymaga freeze. Procedura operacyjna musi utrzymać freeze bez przerwy od opróżnienia żądań rozpoczętych przed freeze, przez cały preflight, aż do ukończenia importu. Jeżeli freeze zostanie zdjęty, poprzednią sesję należy uznać za nieważną i wykonać nowy pełny preflight po ponownym zamrożeniu.

Dry-run **nie wykonuje zapytań D1 ani zapisów KV**, ale zapisuje tymczasowy stan walidacji i identyfikatory w SQLite Durable Object. Jest to celowy, ograniczony zapis metadanych preflightu, a nie zapis danych biznesowych. Nie dodano migracji D1 ani nowej klasy Durable Object; wykorzystano istniejący binding `OAuthTokenStore` i tworzenie tabel przy inicjalizacji obiektu.

### Pokrycie regresyjne po remediacji

Testy obejmują:
1. błędny rekord KV na wcześniejszej stronie, zachowanie błędu i brak latcha;
2. konflikt UNIQUE na późniejszej stronie i zablokowany cutover;
3. wznowienie starego checkpointu `completed` z pominięciami;
4. naprawę źródła KV i pełny rescan bez ręcznych zmian D1;
5. uzgodnienie zmienionego powiązania mimo istniejącego markera;
6. rzeczywistą dedykowaną testową D1;
7. globalne wykrywanie Discord/Kick ID między stronami;
8. globalną agregację błędów z wcześniejszych stron;
9. konflikt kursora przy równoległym żądaniu;
10. wygaśnięcie sesji preflightu;
11. rzeczywisty runtime `workerd` i SQLite dla nowych tabel oraz operacji preflightu.

### Wyniki CI

CI run [46078748258](https://github.com/mixal1279/KickSubChecker/actions/runs/46078748258), kodowy SHA `40927d9fe18958c8c6cce0467b41228a0527f194` — **PASS**:

| Kontrola | Wynik |
|---|---:|
| Node 24 | 190 zaliczone, 0 błędów |
| Node 18.17 | 188 zaliczone, 2 pominięte, 0 błędów |
| Syntetyczne webhooki | PASS |
| Durable Objects / workerd | 21 zaliczone |
| `npm audit` | 0 podatności |

### Decyzje i ograniczenia

- Brak stagingu pozostaje zaakceptowanym ograniczeniem infrastrukturalnym; nie udajemy, że test lokalny jest testem stagingowym.
- Nie uruchamiano migratora na produkcyjnych danych.
- Nie wykonano deployu, nie zmieniono produkcyjnego `D1_ENABLED`, produkcyjnego KV ani D1.
- Nie wykonywano prawdziwych operacji webhooków Kick.
- PR #1 pozostaje otwarty i niescalony.

**Ocena końcowa:** P1 i P2 są naprawione oraz pokryte zielonym CI. Produkcyjny cutover nadal ma status **NO-GO** do czasu osobnej, jawnej zgody użytkownika i przeprowadzenia przyszłej procedury z aktywnym freeze.

## Audyt uzupełniający — 2026-11-28

**Audytowany HEAD:** `7ebaca6685f4f308989743c0ea057aec49e23809`  
**PR:** [#1](https://github.com/mixal1279/KickSubChecker/pull/1), nadal otwarty i niescalony.  
**CI:** [run 46131683540](https://github.com/mixal1279/KickSubChecker/actions/runs/46131683540) — `success`.  
**Zakres:** odczyt aktualnego kodu i konfiguracji, weryfikacja statusu CI oraz wątków review. Bez deployu, bez zmian Cloudflare, bez zapisów do KV/D1 i bez uruchamiania migratora.

### Wyniki kontroli aktualnego HEAD

| Kontrola | Wynik |
|---|---|
| Node 24 — instalacja z lockfile, składnia, testy, webhooki, npm audit i workerd DO | PASS |
| Node 18.17 — instalacja zależności produkcyjnych, składnia, testy i webhooki | PASS |
| Wątki inline review | 16 rozwiązanych, 0 nierozwiązanych |
| PR | otwarty, niescalony |
| Produkcyjny deploy / migracja / zmiana `D1_ENABLED` | niewykonane |

### Niezależna kontrola ścieżek krytycznych

1. **Import subskrypcji i powiązań:** operacje importu sprawdzają aktywny lease migracji według zegara SQLite D1. Marker idempotencji i zapis danych są wykonywane w tym samym `db.batch`; wynik kontrolny odróżnia utratę lease od poprawnego importu. Konflikt unikalności powiązania nie jest zaliczany jako zaimportowany rekord.
2. **Finalizacja migracji:** handler porównuje trwałe markery z licznikami raportu. Każdy skip, konflikt, błąd lub truncation blokuje finalizację i latch. Wznowienie po zablokowanym skanie rozpoczyna pełny rescan, zachowując markery poprawnych rekordów.
3. **Globalny preflight:** sesja i identyfikatory Discord/Kick są przechowywane w SQLite Durable Object. Zapis strony sprawdza kursor i aktualizuje identyfikatory/liczniki w transakcji; duplikaty między stronami są raportowane i blokują `cutover_ready`.
4. **Webhook D1:** przejęcie eventu jest atomowe. Każda porcja odnawia lease, zapisy subskrypcji sprawdzają aktywny token, a finalizacja i oznaczenie błędu wymagają tego samego tokena. Aktywny duplikat nie dostaje fałszywego HTTP 200.
5. **Gate cutoveru:** zwykły routing sprawdza globalny rejestr DO i latch kanału. Brak bindingu, niezgodny broadcaster ID, niekompletny latch lub próba powrotu do KV po cutoverze blokują ruch. Marker KV nie jest samodzielnym źródłem autoryzacji D1.
6. **Konfiguracja i migracje SQL:** `wrangler.toml` nadal ustawia `D1_ENABLED=false`. Stabilny `KICK_BROADCASTER_ID` musi zostać skonfigurowany w środowisku przed przyszłym wdrożeniem. Migracje `0001`–`0008` wymagają ręcznego zastosowania i potwierdzenia; repozytorium nie prowadzi automatycznego rejestru ich wykonania.

### Ryzyka i ograniczenia pozostające bez zmian

- Brak stagingu jest zaakceptowanym ograniczeniem. CI i lokalny `workerd` nie potwierdzają konfiguracji ani zachowania wdrożonego namespace Cloudflare.
- KV przyjmuje maksymalnie 200 odbiorców gift webhooka, a D1 maksymalnie 500 — świadoma różnica.
- D1 rozpoznaje aktualny nick i stabilny Kick User ID; historyczne nicki nie są aliasami.
- Instalacja pozostaje ograniczona do jednego kanału Kick i jednego serwera Discord.
- Po zapisaniu latcha D1 nie wolno wracać do KV przez `D1_ENABLED=false`. Ewentualny rollback aplikacji musi nadal obsługiwać D1.

### Werdykt po uzupełnieniu

**Aktualny kod i CI: PASS. Nie wykryto nowego blokera implementacyjnego w sprawdzonych ścieżkach migracji, preflightu, webhooków i latcha. Produkcyjny cutover: NO-GO bez osobnej, jawnej zgody oraz wykonania procedury z `docs/cutover-runbook.md`.**

Ten audyt jest przeglądem kodu i wyników CI dla wskazanego SHA. Nie stanowi testu stagingowego, testu produkcyjnego ani potwierdzenia, że migracje SQL zostały zastosowane na docelowej bazie.

## Uzupełnienie — synchronizacja ról Discord i subskrypcje historyczne

**Audytowany kod bota:** `KickSubChecker.cjs`  
**Moduł polityki ról:** `role-sync.cjs`  
**Testy regresyjne:** `test/role-sync.test.cjs`

### Zachowanie synchronizacji

- Bot pobiera zweryfikowane powiązania z `GET /api/links`; Worker D1 stronicuje je po `discord_user_id` (keyset, 1000 rekordów na stronę), a bot sprawdza powiązane konta.
- Sprawdzenie subskrypcji przekazuje Kick User ID i nick. D1 używa ID jako identyfikatora nadrzędnego i nie przechodzi na nick, gdy rekord po ID nie istnieje.
- Jawny `active` może nadać rolę; jawny `inactive` może ją odebrać. `unknown`, błędny payload i starsza odpowiedź z samym `subscribed=false` nie powodują zmiany roli.
- Bot nie odbiera ról osobom bez zweryfikowanego powiązania OAuth. Nieobecność użytkownika na serwerze jest pomijana.
- Konfiguracja roli pozostaje w lokalnym `config.json`; tabela `guild_configs` nie jest jeszcze źródłem konfiguracji bota. To świadomie ograniczona instalacja: jeden kanał Kick, jeden serwer Discord i jedna rola.

### Subskrypcje historyczne

- Migrator przenosi wyłącznie rekordy, które faktycznie istnieją w KV. Nie odtwarza subskrypcji sprzed uruchomienia webhooków, jeśli KV nie zawierało ich zapisu.
- Historyczny rekord bez Kick User ID może otrzymać ID przy imporcie, gdy istnieje jednoznaczne zweryfikowane powiązanie konta. Test pełnego handlera migracji na D1 sprawdza taki przypadek.
- Po późniejszym połączeniu konta przez OAuth Worker wywołuje `uzupelnijIdSubskrypcjiPoNicku`; aktualizacja jest dozwolona tylko dla historycznych rekordów bez ID, gdy nazwa jest powiązana z dokładnie jednym Kick User ID.
- Gdy brak historycznego rekordu lub dopasowanie nicku jest niejednoznaczne, status pozostaje `unknown`. Bot nie przyznaje wtedy roli i nie odbiera już posiadanej roli.

### Testy i ograniczenia

- Dodano `role-sync.cjs` jako wspólną, czystą funkcję decyzji o roli i podłączono ją do bota bez zmiany dotychczasowej polityki.
- Dodano 5 testów: jawne active, jawne inactive, unknown/subscribed=false, błędne payloady i zgodność ze starszą odpowiedzią `subscribed=true`.
- Testy obejmują politykę decyzji, nie pełną integrację z Discord API. Nie wykonywano logowania bota ani operacji na prawdziwym serwerze Discord.
- Brak danych historycznych w KV pozostaje ograniczeniem źródła danych, a nie błędem migracji D1.

**Werdykt:** polityka nadawania i odbierania ról jest zachowawcza i zgodna z modelem `active/inactive/unknown`. Nie wykryto błędu blokującego przejście API bota z KV na D1 w sprawdzonym zakresie. Nadal nie wolno traktować braku rekordu jako potwierdzenia braku subskrypcji.


## Audyt końcowej procedury cutoveru — 2026-11-28

**Werdykt: procedura dokumentacyjna została uzgodniona z kodem; nie wykryto nowego blokera implementacyjnego w sprawdzonych ścieżkach. Produkcyjny cutover pozostaje NO-GO bez osobnej, jawnej zgody i wykonania runbooka.**

Przejrzano ponownie `docs/cutover-runbook.md`, `docs/backend-v2-migration.md`, `wrangler.toml`, `.github/workflows/ci.yml`, handler migracji i gate'y w `index.js`, a także metody rejestru/latcha w `oauth-token-store.js`.

### Uzgodnienia i korekty

- Runbook uzupełniono o wymagany etap wdrożenia przygotowawczego przed freeze: `D1_ENABLED=false`, `MIGRATION_WRITE_FREEZE=false`, bindingi KV/D1/DO, migracja klasy DO `v1` i stabilny `KICK_BROADCASTER_ID`. To wdrożenie nie przełącza backendu biznesowego z KV na D1.
- Dodano wymóg odczekania 10 minut od ostatniego linku OAuth wydanego przez poprzednią wersję albo unieważnienia i ponownego wygenerowania takich linków. Wynika to z przeniesienia jednorazowych stanów OAuth do SQLite Durable Object.
- Doprecyzowano kolejność finalizacji zgodną z `oznaczWymaganyBackendD1()`: globalny rejestr `cutover-registry` → latch kanału `cutover-<broadcaster_id>` → pomocniczy marker KV. Awaria pomiędzy rejestrem a latch'em blokuje zwykły ruch fail-closed do czasu bezpiecznego ponowienia.
- Potwierdzono, że handler callbacku OAuth, webhooki, rejestracja eventów i endpointy tworzenia linków respektują write-freeze. Endpoint migracji pozostaje wyjątkiem administracyjnym, ale sam wymaga aktywnego freeze.
- Potwierdzono, że cron retencji przechodzi przez gate cutoveru i wykonuje czyszczenie tylko przy skonfigurowanym backendzie D1.
- Konfiguracja repozytorium nadal deklaruje `D1_ENABLED=false`; bindingi `SUBS_KV`, `DB` i `OAUTH_TOKENS` oraz migracja SQLite DO `v1` są obecne. `KICK_BROADCASTER_ID` pozostaje wartością środowiskową do jawnego potwierdzenia przed wdrożeniem.

### CI i zakres operacji

- Commit dokumentacyjny: `ed7aead94af6a13d4bae2308b165325799eca4dd`.
- GitHub Actions run `46133614641`: **PASS** — Node 18.17 oraz Node 24; na Node 24 przeszły także testy, syntetyczne webhooki, `npm audit` i testy Durable Objects w `workerd`.
- Nie wykonano deployu, produkcyjnego preflightu ani importu, nie zmieniono produkcyjnego KV/D1 ani `D1_ENABLED`, nie wysłano prawdziwych webhooków i nie scalono PR.
- Staging pozostaje niedostępny; lokalny `workerd` nie zastępuje wdrożonego testu end-to-end. To nadal zaakceptowane, jawne ryzyko operacyjne.

**Ocena końcowa:** sprawdzona sekwencja przygotowanie → freeze/drain → globalny preflight → import → weryfikacja → rejestr/latch → atomowe przełączenie jest spójna z aktualnym kodem i runbookiem. To potwierdza gotowość dokumentacji i CI, nie stanowi zgody ani dowodu gotowości konkretnego środowiska produkcyjnego.


## Aktualizacja 2026-12-04 — pochodzenie legacy source

Migracja `0008_legacy_unknown_subscription_source.sql` dodaje jawny status `legacy_unknown` do CHECK tabeli `subscriptions`. Brakujące, puste lub nieobsługiwane pole `source` w rekordzie KV nie jest już mapowane na `admin`. Wartość `legacy_unknown` jest wyłącznie historyczna i nie może pochodzić z webhooka. Testy D1 i migratora obejmują tę semantykę. Produkcyjna D1 nie ma jeszcze migracji `0008`; nie wolno importować rekordów, dopóki migracja nie zostanie osobno zatwierdzona i zastosowana w ramach planowanej operacji.
