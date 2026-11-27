# Audyt zgodności KV ↔ D1 — raport fazy 2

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

Workflow: [CI — run 46074716602](https://github.com/mixal1279/KickSubChecker/actions/runs/46074716602) — Node 18.17 i Node 24: oba joby PASS. To potwierdza testy na aktualnym HEAD, ale nie pokrywa opisanych niżej scenariuszy pominiętych rekordów.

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


## Audyt migratora i zabezpieczeń cutoveru — 2026-11-27

**Werdykt tej części: NO-GO dla produkcyjnego cutoveru do czasu usunięcia blokera P1 i dodania regresji.** Przegląd obejmuje `index.js` (endpoint `/api/admin/migrate-kv`), `d1-repository.js`, migracje `0004`–`0005`, testy migracji Workera oraz runbook. Nie wykonano żadnego wywołania produkcyjnego endpointu, deployu ani operacji na danych.

### P1 — migrator może zatwierdzić cutover mimo pominiętych rekordów

W końcowej fazie `index.js` porównuje liczbę markerów `migration_items` z `links_valid - links_conflicts` oraz `subscriptions_valid`. To sprawdza, czy zaakceptowane przez bieżącą logikę importy mają markery, ale **nie wymaga zerowej liczby**:
- `links_skipped`,
- `links_conflicts`,
- `subscriptions_skipped`.

Rekordy z błędną strukturą są pomijane i zwiększają liczniki `skipped`. Konflikt powiązania może zostać policzony jako `unique_conflict`. Mimo to końcowa ścieżka może zapisać fazę `completed`, zakończyć `migration_runs` i wywołać `oznaczWymaganyBackendD1()`. Oznacza to zapis globalnego rejestru/latcha D1 nawet wtedy, gdy część rekordów źródłowych nie została przeniesiona.

Konsekwencja: po takim przebiegu Worker zaczyna wymagać D1, a KV nie jest już aktualnym źródłem biznesowym. Nie można bezpiecznie potraktować tego jako zwykłego ostrzeżenia w raporcie.

**Wymagana poprawka przed cutoverem:** ukończenie migracji i zapis latcha muszą być zablokowane, dopóki wszystkie rekordy źródłowe nie zostaną rozliczone. `skipped` i `conflicts` muszą domyślnie zatrzymywać cutover. Ewentualne wyjątki muszą być jawnie zatwierdzane i trwale audytowane, a nie pomijane automatycznie. Mechanizm wznowienia/ponownego skanowania musi pozwalać naprawić rekordy bez ręcznego grzebania w produkcyjnym D1 ani utraty już poprawnie zaimportowanych danych.

### P2 — dry-run wykrywa duplikaty tylko w obrębie jednej strony

Dry-run tworzy zbiory `discordIds` i `kickIds` od nowa przy każdym żądaniu. Raport sam deklaruje `duplicate_check_scope: current_page`. Duplikat rozdzielony pomiędzy dwie strony nie zostanie więc wykryty przez dry-run. Ograniczenia UNIQUE D1 mogą wykryć go podczas importu, ale obecna logika P1 pozwala zakończyć migrację z konfliktem.

**Wymagana poprawka:** globalna walidacja konfliktów albo trwały, stronicowany rejestr wyników preflightu. Do czasu poprawki pełny dry-run nie może być przedstawiany jako dowód braku duplikatów w całym KV.

### P2 — szczegóły błędów w dry-run pozostają stronicowane

Ścieżka importu została poprawiona: błędy z poprzednich stron są zapisywane w `counts_json`, a raport końcowy zachowuje do 50 szczegółów i jawny `errors_truncated`. Każdy błąd lub truncation blokuje cutover.

Dry-run nadal buduje `errors` od nowa dla bieżącego żądania, podobnie jak liczniki. Klient wykonujący wielostronicowy dry-run musi zachować i agregować odpowiedzi wszystkich stron. Nie wolno traktować pustej listy błędów z ostatniej strony jako dowodu, że wcześniejsze strony były czyste.

**Pozostała poprawka:** globalny, trwały raport preflightu albo jawna agregacja po stronie klienta. Do tego czasu dry-run pozostaje kontrolą pomocniczą; ostateczną blokadę kompletności egzekwuje import.

### P2 — dry-run i import nie korzystają automatycznie z tego samego zamrożonego obrazu danych

Dry-run można wykonać przed freeze. W międzyczasie KV może się zmienić, więc wcześniejszy raport nie jest dowodem, że import zobaczy identyczny zbiór. Runbook powinien wymagać ponownego pełnego dry-run po włączeniu freeze i odczekaniu na zakończenie żądań rozpoczętych przed freeze, bez zdejmowania freeze przed importem.

### Co działa poprawnie w sprawdzonym zakresie

- Import wymaga jawnego `MIGRATION_WRITE_FREEZE`; bez freeze zwraca 409.
- Dry-run nie wykonuje zapytań D1 ani zapisów KV; to potwierdzają testy.
- Import jest stronicowany i używa trwałego checkpointu oraz lease.
- Operacje importu używają `migration_items` jako markerów idempotencji.
- D1 batch łączy zapis markera i danych docelowych; ścieżki importu weryfikują aktywny lease.
- `D1_ENABLED=true` bez poprawnego bindingu DB kończy się błędem, bez cichego fallbacku do KV.
- Po zapisaniu globalnego rejestru cutoveru brak latcha kanału blokuje ruch fail-closed.
- Endpoint migracji wymaga osobnego `ADMIN_API_SECRET`; ten sekret nie może być równy `BOT_API_SECRET`.
- Test zdalnej D1 ma jawne zabezpieczenia przed użyciem produkcyjnego database ID. Testy webhooków korzystają z syntetycznych fixture'ów.

### Pokrycie regresyjne po remediacji

Dodano testy, które:
1. wprowadzają niepoprawny rekord KV na wcześniejszej stronie i potwierdzają, że błędy są zachowane, a latch nie powstaje;
2. wprowadzają konflikt UNIQUE na późniejszej stronie i potwierdzają, że cutover pozostaje zablokowany;
3. rozpoczynają wznowienie ze starego checkpointu `phase=completed` z pominięciami i potwierdzają powrót do pełnego skanu;
4. naprawiają źródło KV, ponawiają skan i potwierdzają ukończenie bez ręcznych zmian D1;
5. zmieniają rekord powiązania, który miał już marker, i sprawdzają, że D1 zostaje uzgodnione z poprawionym źródłem;
6. powtarzają blokadę i wznowienie na rzeczywistej, dedykowanej testowej D1.

Pozostaje niepokryte globalne wykrywanie duplikatów i agregacja szczegółów błędów w wielostronicowym dry-run. Import wykrywa konflikty UNIQUE w D1 i blokuje cutover, ale nie zastępuje to globalnego preflightu.

### Remediacja P1 — kod i testy dodane

W commicie `0f349698c8be9c4ddac9147eb9560cf3581a4f7f` i kolejnych poprawkach testów:

- finalizacja i zapis latcha są blokowane, jeśli którykolwiek z liczników `links_skipped`, `links_conflicts`, `subscriptions_skipped` jest niezerowy albo raport zawiera błędy;
- błędy z poprzednich stron są przenoszone w `counts_json`, z limitem 50 szczegółów i jawnym `errors_truncated`; samo przekroczenie limitu również blokuje cutover;
- pełny skan zakończony błędami zapisuje checkpoint z `scan_blocked=true`, fazą `links` i pustym kursorem; kolejna próba rozpoczyna pełny rescan po poprawie KV;
- już poprawnie zaimportowane rekordy pozostają chronione przez `migration_items`; ponowny skan nie wymaga kasowania markerów ani ręcznych zmian D1;
- jeżeli rekord powiązania z istniejącym markerem zmienił Kick ID lub nick, import aktualizuje ten sam Discord ID tylko wtedy, gdy nowy Kick ID nie należy do innego konta; końcowa weryfikacja markera łączy go z aktualnym rekordem docelowym, więc stary marker nie maskuje rozbieżności;
- wznowienie ze starego checkpointu `phase=completed` ponownie sprawdza liczniki i nie zapisuje latcha, jeśli raport jest niekompletny;
- dodano testy handlera z błędem na wcześniejszej stronie, blokadą latcha i naprawą KV oraz test integracyjny rzeczywistej testowej D1.

**P1 w aktualnym kodzie: naprawiony, oczekuje na zielone CI.** P2 dotyczący globalnego zakresu duplicate-check w dry-run pozostaje otwarty. Import nadal egzekwuje UNIQUE w D1, a konflikt importu zatrzymuje finalizację; raport dry-run nie jest jednak globalnym dowodem braku duplikatów.


### Decyzje i ograniczenia

- Brak stagingu pozostaje zaakceptowanym ograniczeniem infrastrukturalnym; nie udajemy, że test lokalny jest testem stagingowym.
- Nie uruchamiano migratora na produkcyjnych danych.
- Nie wykonano deployu, nie zmieniono produkcyjnego `D1_ENABLED`, nie zmieniono produkcyjnego KV ani D1.
- Nie wykonywano prawdziwych operacji webhooków Kick.
- PR #1 pozostaje otwarty i niescalony.

**Ocena końcowa po remediacji:** P1 jest naprawiony i zweryfikowany. CI run [46077111467](https://github.com/mixal1279/KickSubChecker/actions/runs/46077111467) dla kodowego SHA `ae37cf93e112afa648b401e92cdccc73ec396a95` zakończył się PASS: Node 24 — 187/187, Node 18.17 — 185/187 (2 pominięte, 0 błędów), syntetyczne webhooki PASS, Durable Objects/workerd — 19/19, `npm audit` — 0 podatności. Produkcyjny cutover nadal ma status **NO-GO** do czasu jawnej decyzji w sprawie pozostałych ograniczeń dry-run i osobnej zgody użytkownika.
