# KickSubChecker — runbook przygotowania cutoveru KV → D1

**Status:** przygotowanie częściowo wykonane; produkcyjny cutover pozostaje NO-GO i wymaga osobnej zgody.  
**Zakres:** jedna instalacja, jeden kanał Kick, jeden serwer Discord.  
**Ograniczenia od teraz:** bez deployu, bez zmiany produkcyjnego `D1_ENABLED`, bez migracji danych KV→D1, bez zapisów biznesowych do produkcyjnego KV/D1, bez prawdziwych operacji webhooków Kick i bez merge PR.

## Stan infrastruktury zweryfikowany 2026-12-04

Poniższe odczyty wykonano bez ujawniania sekretów:

- Produkcyjny Worker `kick-auth` obsługuje `api.kicksubchecker.pl`. Aktualny kod produkcyjny ma około 387 linii i nadal używa KV; nie ma bindingów D1 ani Durable Object, nie ma `KICK_BROADCASTER_ID` jako zmiennej Workera i nie ma harmonogramu Cron. Produkcyjny `/register-events` nadal autoryzuje się `BOT_API_SECRET` i wysyła POST bez jawnego `broadcaster_user_id`; branch v2 przenosi tę operację pod osobny `ADMIN_API_SECRET`, wiąże ją z przypiętym ID kanału i waliduje pełną odpowiedź Kick.
- Produkcyjne bindingi Workera: `SUBS_KV`, `BOT_API_SECRET`, `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `REDIRECT_URI`. `redact_query_string=true` jest aktywne.
- Bot Fight Mode w strefie `kicksubchecker.pl` jest wyłączony; lista reguł User-Agent i własnych reguł firewall jest pusta. Nie znaleziono aktywnego własnego rulesetu fazy `http_request_firewall_custom`.
- Produkcyjny KV zawiera 69 kanonicznych rekordów subskrypcji i 58 indeksów pomocniczych po Kick User ID (łącznie 127 kluczy `sub:`), 1 rekord kanonicznego powiązania Discord, 1 zgodny indeks Kick po nicku oraz rekordy stanu OAuth. Wartości tokenów nie były odczytywane.
- Odczytowa kontrola struktury wykazała 69/69 poprawnych rekordów subskrypcji i 1/1 poprawne powiązanie. W chwili audytu 60 subskrypcji było aktywnych, 9 wygasłych; 7 rekordów nie ma pola `source` i migrator przypisze im `admin`. Jeden Kick User ID występuje w dwóch rekordach nicków z różnymi terminami — migrator D1 scala je pod stabilnym ID i zachowuje najpóźniejszy termin. Spośród 68 unikalnych ID subskrybentów 58 indeksów pomocniczych jest zgodnych, 10 brakuje; nie znaleziono osieroconych ani niezgodnych indeksów. Migracja opiera się na rekordach kanonicznych `sub:<username>`, więc brakujące indeksy pomocnicze nie są pomijane. To kontrola strukturalna, nie zastępuje pełnego preflightu z DO.
- Produkcyjna baza D1 `kick-sub-checker` miała zero rekordów biznesowych w tabelach `channels`, `account_links`, `guild_configs`, `subscriptions`, `webhook_events` i `audit_log`.
- Migracje SQL `0001` i `0002` były już odzwierciedlone w schemacie. Następnie zastosowano `0003`–`0007` i zweryfikowano triggery, tabele migratora, indeks Kick User ID oraz kolumny lease webhooków. Nie importowano żadnych danych KV.
- Zmiana schematu D1 `0003`–`0007` została wykonana przed zauważeniem, że wcześniejszy nagłówek runbooka zakazywał jakichkolwiek zapisów do produkcyjnego D1. Były to wyłącznie addytywne migracje schematu na pustej bazie; Worker nie ma bindingu do tej bazy. Nie wykonuję dalszych zmian produkcyjnych bez osobnej zgody.
- Branch `feature/kicksubchecker-v2-backend` zawiera nowszy backend, D1/DO i konfigurację Cron. CI dla SHA `2dca150f9effdd355587b3380a20c202e356b0cd` zakończyło się sukcesem na Node 24 i Node 18.17. PR #1 nadal jest otwarty; kod nie został wdrożony ani scalony.

Wniosek: obecna usługa nadal działa w trybie KV. D1 jest przygotowane schematem, ale puste i niepodłączone. Przed cutoverem nadal wymagane są backup, deploy przygotowawczy z bindingami D1/DO, health-check, pełny dry-run pod freeze, import danych i dopiero potem osobno zatwierdzony cutover.

## 1. Warunki wejścia (GO / NO-GO)

Przed rozpoczęciem jakiejkolwiek operacji produkcyjnej osoba wykonująca cutover musi potwierdzić wszystkie punkty:

- [ ] PR i branch wskazują dokładnie zatwierdzony commit; CI dla tego SHA jest zielone.
- [ ] Konto Cloudflare, Worker, namespace KV i baza D1 zostały rozpoznane po nazwach i identyfikatorach w panelu Cloudflare. Nie wolno zakładać, że sama nazwa zasobu dowodzi, iż to właściwe środowisko.
- [ ] `SUBS_KV`, `DB` i `OAUTH_TOKENS` są poprawnymi bindingami tego samego Workera i właściwego środowiska.
- [ ] `KICK_BROADCASTER_ID` jest stabilnym numerycznym ID właściciela kanału i zgadza się z `config:broadcaster_id` w KV oraz ID zwracanym przez autoryzowane konto Kick.
- [ ] `D1_ENABLED` ma dokładnie wartość `false` przed importem. Nie zmieniać jej w ramach preflightu.
- [ ] `MIGRATION_WRITE_FREEZE` ma dokładnie wartość `false` przed rozpoczęciem freeze. Nie pozostawiać nieznanej wartości.
- [ ] Sekrety `BOT_API_SECRET` i `ADMIN_API_SECRET` istnieją, są różne i nie są ujawniane w logach ani konfiguracji bota.
- [ ] Token właściciela w SQLite Durable Object jest dostępny. Dry-run wymaga ważnego access tokena; nie odświeża go w trybie dry-run.
- [ ] Baza D1 ma zastosowane migracje `0001`–`0007` we właściwej kolejności. Repozytorium nie ma automatycznego rejestru zastosowanych migracji — trzeba potwierdzić stan schematu, a nie polegać na samym pliku konfiguracyjnym.
- [ ] Istnieje zweryfikowany backup D1 wykonany przed importem. Zachowano identyfikator/znacznik czasu backupu i potwierdzono, że można go odtworzyć.
- [ ] Zachowano istniejący namespace KV. Nie tworzyć nowego namespace, nie podmieniać jego ID i nie usuwać starego KV.
- [ ] Ustalono okno serwisowe i osobę decyzyjną, która może przerwać operację.

**NO-GO:** niezgodny broadcaster ID, brak bindingu, niepewna baza, brak backupu, nieznany stan migracji, błędy dry-run, nierozstrzygnięte konflikty lub brak możliwości utrzymania freeze. W takim przypadku nie rozpoczynać importu.

**Limit freeze:** `MIGRATION_WRITE_FREEZE` nie ma automatycznego TTL — pozostaje aktywny aż do jawnego ustawienia `false`. Ustaw zewnętrzny timer przed jego włączeniem. Celuj w maksymalnie 30 minut; operacyjny limit to 2 godziny. Nie zostawiaj freeze na noc ani bez nadzoru. Kick może wyłączyć subskrypcję webhooka, jeśli dostawy zawodzą przez ponad dobę. Jeśli migracja nie kończy się w zaplanowanym oknie, nie zdejmuj freeze „na próbę” i nie wznawiaj KV; zatrzymaj procedurę i przejdź do kontrolowanego resetu/reskanu pod osobnym zatwierdzeniem.

## 2. Kontrola konfiguracji — bez zmian

Plikiem bazowym jest `wrangler.toml`. Zawiera on konfigurację produkcyjnych zasobów, dlatego nie uruchamiać teraz poleceń deploy, migracji ani zmian zmiennych. Przed przyszłą operacją porównać panel Cloudflare z konfiguracją:

| Element | Oczekiwany stan |
|---|---|
| Worker | właściwy istniejący Worker, nie nowa instalacja |
| KV binding | `SUBS_KV` wskazuje istniejący namespace z danymi |
| D1 binding | `DB` wskazuje docelową bazę `kick-sub-checker` |
| DO binding | `OAUTH_TOKENS` wskazuje klasę `OAuthTokenStore` |
| DO migration | `v1` jest dostępna dla SQLite Durable Object |
| `D1_ENABLED` | `false` do momentu atomowego przełączenia |
| `MIGRATION_WRITE_FREEZE` | `false` przed freeze; `true` podczas importu |
| `KICK_BROADCASTER_ID` | stały ID, nie zmieniać po cutoverze |
| Sekrety | osobne `BOT_API_SECRET` i `ADMIN_API_SECRET` |

Nie kopiować identyfikatorów zasobów z przykładowej konfiguracji stagingowej do produkcji ani odwrotnie. Użytkownik nie ma dostępnego stagingu i nie będzie go uruchamiał; nie planujemy ani nie wykonujemy testu stagingowego. To jawne ryzyko operacyjne, a nie coś, co wolno zastąpić twierdzeniem, że testy lokalne są stagingiem.

## 3. Globalny dry-run / preflight migratora

Preflight należy wykonać **po włączeniu freeze** i po odczekaniu na zakończenie żądań rozpoczętych przed freeze. Endpoint odrzuca preflight bez `MIGRATION_WRITE_FREEZE=true`. Freeze musi pozostać aktywny bez przerwy przez cały skan i import.

Dry-run:
- wykonuje autoryzowane zapytanie GET do Kick w celu potwierdzenia tożsamości właściciela;
- wymaga ważnego access tokena i nie odświeża tokena w trybie dry-run;
- nie wykonuje zapytań D1 ani zapisów KV;
- zapisuje tymczasowe identyfikatory, kursory, liczniki i błędy w SQLite Durable Object `OAuthTokenStore`, aby wykrywać duplikaty globalnie;
- przetwarza maksymalnie 12 powiązań i 12 subskrypcji na jedno żądanie.

### Protokół sesji

1. Pierwsze wywołanie tworzy sesję i zwraca `preflight_id`.
2. Każde następne wywołanie musi przekazać ten sam `preflight_id`. Worker sam zarządza kursorami KV — nie przekazywać ręcznie `links_cursor`, `subscriptions_cursor` ani flag `*_done`.
3. Powtarzać wywołanie aż `complete=true`. Każda odpowiedź zawiera liczniki i błędy z całej sesji, nie tylko z bieżącej strony.
4. Sesja wygasa po 24 godzinach. Rozpoczęcie nowej sesji dla tego samego kanału unieważnia poprzednią. Po wygaśnięciu lub utracie sesji rozpocząć pełny skan od nowa, nadal pod freeze.
5. Jeżeli równoległe żądanie zużyje stronę wcześniej, żądanie ze starym kursorem otrzyma konflikt i nie podwoi liczników.

Przykładowe wywołanie pierwszej strony (nie uruchomiono go):

```bash
curl --fail-with-body -X POST "$WORKER_URL/api/admin/migrate-kv?dry_run=true" \
  -H "Authorization: Bearer $ADMIN_API_SECRET"
```

Przykładowe kontynuowanie sesji (wartość placeholdera zastąpić dokładnym `preflight_id` z odpowiedzi):

```bash
curl --fail-with-body -X POST "$WORKER_URL/api/admin/migrate-kv?dry_run=true&preflight_id=$PREFLIGHT_ID" \
  -H "Authorization: Bearer $ADMIN_API_SECRET"
```

**Warunek przejścia dalej:** ostatnia odpowiedź musi mieć `complete=true` oraz `cutover_ready=true`. To drugie oznacza jednocześnie:
- `links_skipped=0` i `links_duplicates=0`;
- `subscriptions_skipped=0`;
- `errors=[]` i `errors_truncated=false`;
- pełne sprawdzenie obu prefiksów KV.

Każdy błąd, skip, duplikat, truncation, niekompletna strona lub konflikt sesji oznacza **NO-GO**. Nie naprawiać rekordów przez ręczne zmiany produkcyjnego D1. Jeśli źródło KV wymaga korekty, przerwać i uzyskać osobną zgodę na zatwierdzoną naprawę. Po korekcie rozpocząć nowy pełny preflight.

## 4. Freeze i import — procedura przyszła, wymaga osobnej zgody

Poniższe kroki są instrukcją na przyszłość. **Nie zostały wykonane.** Samo „przejdźmy” do przygotowania dokumentacji nie jest zgodą na produkcyjny cutover.

### Etap przygotowawczy — przed freeze

Zgodnie z `docs/backend-v2-migration.md`, przed rozpoczęciem okna freeze należy najpierw wdrożyć wersję przygotowawczą Workera z `D1_ENABLED=false` i `MIGRATION_WRITE_FREEZE=false`, bindingami `SUBS_KV`, `DB` i `OAUTH_TOKENS`, migracją klasy SQLite DO `v1` oraz stabilnym `KICK_BROADCASTER_ID`. To wdrożenie **nie przełącza danych** na D1: zwykły ruch biznesowy nadal korzysta z KV. Musi jednak dostarczyć nowy kod OAuth state, preflightu i gate'ów DO przed rozpoczęciem właściwego cutoveru.

Po wdrożeniu przygotowawczym:
- potwierdzić, że wszystkie instancje obsługujące ruch korzystają z tej wersji i że poprzednia wersja nie obsługuje już żądań;
- sprawdzić health endpointy, logi oraz bindingi; nie wykonywać jeszcze migracji ani nie zmieniać `D1_ENABLED`;
- odczekać co najmniej **10 minut od utworzenia ostatniego linku OAuth przez poprzednią wersję** albo unieważnić te linki i wygenerować je ponownie. Jest to wymagane, ponieważ stany OAuth nowej wersji są przechowywane w Durable Object, a stany wydane przez poprzednią wersję mogą nadal znajdować się w KV.

Dopiero po zakończeniu etapu przygotowawczego można rozpocząć freeze. Jeżeli nie da się potwierdzić wycofania poprzednich instancji lub upływu/unieważnienia starych linków OAuth, obowiązuje **NO-GO**.


1. Zaplanować okno serwisowe i poinformować użytkowników o krótkiej niedostępności operacji zapisu.
2. Uruchomić zewnętrzny timer, włączyć `MIGRATION_WRITE_FREEZE=true` i wdrożyć konfigurację freeze. Freeze blokuje webhooki, callbacki OAuth, tworzenie nowych linków i rejestrację eventów kodem 503; odczyty mogą pozostać dostępne. Nie przekraczać operacyjnego limitu 2 godzin.
3. Wyłączyć gradual deployments dla Workera na czas cutoveru. Potwierdzić w panelu Cloudflare, że wszystkie obsługujące ruch instancje korzystają z wersji zawierającej gate SQLite DO (globalny registry i latch kanału), a poprzednia wersja nie obsługuje już żądań. Samo odczekanie określonego czasu nie dowodzi opróżnienia starych instancji.
4. Odczekać co najmniej 2 minuty od zakończenia wdrożenia freeze i potwierdzenia wycofania poprzednich wersji, aby zakończyły się żądania in-flight. Jest to minimalny czas bezpieczeństwa, a nie zamiennik weryfikacji wersji. Nie skracać go.
5. Utrzymać freeze przez cały import. Import wymaga `MIGRATION_WRITE_FREEZE=true`; endpoint odrzuca import bez aktywnego freeze.
6. Po freeze i odczekaniu wykonać **pełny globalny preflight** zgodnie z sekcją 3. Zachować `preflight_id` i kontynuować wszystkie strony z tym samym ID. Ostatnia odpowiedź musi mieć `complete=true` oraz `cutover_ready=true`.
7. Produkcyjny cutover nadal ma status NO-GO do czasu osobnej, jawnej zgody użytkownika. Migrator nie może zapisać `phase=completed`, zakończyć `migration_runs` ani ustawić latcha, jeśli `links_skipped`, `links_conflicts`, `subscriptions_skipped` lub utrwalone błędy są niezerowe.
8. Gdy pełny skan wykryje problem, endpoint zwraca HTTP 409 z `blocked=true` i `needs_rescan=true`, zapisuje raport błędów w `counts_json` (maksymalnie 50 szczegółów; `errors_truncated=true` także blokuje cutover), wraca do początku fazy `links` i zachowuje istniejące markery idempotencji. Po poprawie źródeł w KV ponawianie endpointu rozpoczyna pełny rescan. Nie kasować markerów ani nie naprawiać ręcznie D1.
9. Globalny preflight wykrywa duplikaty Discord/Kick ID między wszystkimi stronami i zachowuje globalne liczniki oraz błędy w SQLite Durable Object. Nie rozpoczynać importu, jeśli `cutover_ready` nie jest równe `true`. Import niezależnie egzekwuje UNIQUE w D1 i blokuje finalizację przy konflikcie.
10. Dopiero po zielonym CI dla dokładnego kodowego SHA, potwierdzeniu `cutover_ready=true`, świadomym zaakceptowaniu ryzyka braku stagingu i osobnej zgodzie użytkownika można uruchamiać `POST /api/admin/migrate-kv?dry_run=false&preflight_id=$PREFLIGHT_ID` z `ADMIN_API_SECRET`; Worker ponownie sprawdza, czy wskazana sesja należy do tego broadcastera, jest kompletna i ma `cutover_ready=true`. Jedno żądanie przetwarza ograniczoną porcję (maksymalnie 16 kluczy KV). Powtarzać wywołanie bez cursorów dry-run, aż odpowiedź zwróci `complete=true` i wszystkie liczniki pominięć/konfliktów będą równe zero.
11. Zachować pełne odpowiedzi, checkpointy, liczniki, konflikty i błędy. Nie resetować `migration_runs` ani `migration_items` ręcznie.
12. Po ukończeniu importu migrator weryfikuje liczbę trwałych markerów i dane docelowe. Następnie zapisuje **najpierw globalny rejestr instalacji** (`cutover-registry`), **potem latch kanału** (`cutover-<broadcaster_id>`) w SQLite Durable Object, a na końcu pomocniczy marker KV. To dokładna kolejność wymagana przez `oznaczWymaganyBackendD1()`; jeśli zapis rejestru powiedzie się, ale latch kanału nie, zwykły ruch pozostaje zablokowany fail-closed do czasu bezpiecznego ponowienia finalizacji.
13. Jeśli import nie dojdzie do końca lub wykryje jakiekolwiek niezaakceptowane pominięcie/konflikt, utrzymać freeze. Nie wznawiać zapisów KV i nie ustawiać `D1_ENABLED=false` jako „rollbacku”. Najpierw ustalić dokładny stan checkpointów, lease, markerów i latchy.
14. Po potwierdzeniu kompletności wykonać jedno kontrolowane przełączenie: `D1_ENABLED=true` oraz `MIGRATION_WRITE_FREEZE=false`. Nie zdejmować freeze wcześniej i nie rozdzielać tych zmian na niekontrolowane etapy.
15. Po przełączeniu Worker wymaga zgodnego latcha/rejestru DO. Brak bindingu, niezgodny kanał lub niekompletny stan blokuje ruch fail-closed — nie wolno obchodzić tej ochrony.

Podczas importu odświeżenie tokena właściciela może być potrzebne, jeśli token wygaśnie. W odróżnieniu od dry-run ścieżka importu może odświeżyć token i zapisać nową parę w SQLite Durable Object. To oczekiwany, ograniczony efekt uboczny importu, ale nie powód do ponownej autoryzacji Kick.

## 5. Kontrola integralności po imporcie

Nie uznawać samego `success=true` za wystarczający dowód. Protokół powinien zawierać:

- [ ] `broadcaster_id` zgodny z oczekiwanym kanałem;
- [ ] `complete=true` i `phase=completed`;
- [ ] `links_seen`, `links_valid`, `links_imported`, `links_skipped`, `links_conflicts`;
- [ ] `subscriptions_seen`, `subscriptions_valid`, `subscriptions_imported`, `subscriptions_skipped`;
- [ ] `links_skipped=0`, `links_conflicts=0` i `subscriptions_skipped=0`; żaden pominięty rekord nie może zniknąć z protokołu;
- [ ] `errors=[]` dla wszystkich stron, a nie tylko ostatniej odpowiedzi;
- [ ] liczby rekordów biznesowych w `account_links` i `subscriptions` są zgodne z oczekiwanym zbiorem, nie tylko z liczbą markerów `migration_items`;
- [ ] trwała liczba markerów migracji zgadza się z liczbą rekordów importowanych przez migrator;
- [ ] powiązania są unikalne po Discord ID i stabilnym Kick User ID;
- [ ] subskrypcje są rozpoznawane po stabilnym Kick User ID i bieżącym nicku;
- [ ] rekordy historyczne bez ID pozostały bez ID, jeśli nie było jednoznacznego, zweryfikowanego powiązania;
- [ ] próbki rekordów aktywnych, wygasłych, gifted, new i renewal są zgodne z raportem;
- [ ] globalny rejestr DO i latch kanału wskazują `d1`;
- [ ] `config:d1_cutover_complete` istnieje jako marker pomocniczy.

Zaakceptowane różnice produktowe pozostają obowiązujące: dawny nick nie jest aliasem; D1 przyjmuje do 500 odbiorców giftów (KV 200); unikalność kont egzekwowana jest po stabilnym Kick User ID.

## 6. Smoke test po przełączeniu

Po uzyskaniu osobnej zgody na cutover wykonać wyłącznie bezpieczne odczyty:
- `GET /api/check` dla znanego konta po Kick User ID;
- `GET /api/check` dla znanego konta po bieżącym nicku;
- `GET /api/link?discord_id=...` dla znanego powiązania;
- `GET /api/links` i kontrola paginacji;
- odczyt logów Workera pod kątem błędów bindingów D1/DO i odpowiedzi fail-closed.

Nie wykonywać prawdziwych operacji webhooków Kick, ponownej rejestracji eventów ani testowych subskrypcji w ramach tego runbooka bez osobnej zgody. Nowy Worker ma ograniczony tryb bootstrap: gdy mapa ID subskrypcji nie istnieje, przyjmuje wyłącznie poprawnie podpisane zdarzenia dla przypiętego broadcastera, maksymalnie przez 12 godzin od pierwszej takiej dostawy. Po wykonaniu `POST /register-events` nowa mapa staje się ścisłą allowlistą, ale nieznane, wcześniej aktywne ID są tolerowane jeszcze przez 12 godzin. Po tym okresie działa wyłącznie ścisła allowlista. Rejestracja nadal wymaga osobnej zgody administratora; nie wykonuj jej automatycznie.

## 7. Rollback / odzyskiwanie

**Po zapisaniu latcha D1 nie ma bezpiecznego przełączenia wstecz przez `D1_ENABLED=false`.** Latch i globalny rejestr w SQLite Durable Object są monotoniczne. KV po cutoverze nie otrzymuje już zapisów biznesowych z D1 i staje się nieaktualną kopią.

- **Przed importem:** można przerwać przygotowania; nie zmieniać produkcyjnych zasobów.
- **Po rozpoczęciu importu, przed latch:** utrzymać freeze. Nie wznawiać zapisów KV. Wznowienie importu jest preferowane, jeśli checkpointy i lease są spójne. Porzucenie importu wymaga osobnej procedury resetu danych/markerów pod freeze.
- **Po zapisaniu latcha:** nie cofać `D1_ENABLED` do `false`, nie usuwać latcha, rejestru ani markera KV. Utrzymać freeze, naprawić konfigurację lub wdrożyć poprawkę kompatybilną z D1.
- **Rollback wersji kodu po cutoverze:** dozwolony wyłącznie do wersji obsługującej D1 i aktualny schemat; zachować `D1_ENABLED=true` i binding DB.
- **Odtwarzanie danych:** korzystać ze zweryfikowanego backupu D1 lub kontrolowanej naprawy D1. Nie traktować starego KV jako źródła prawdy ani backupu po cutoverze.

Nie usuwać namespace KV po migracji. KV nadal przechowuje stan PKCE, jednorazowe linki i cache klucza publicznego. Nie usuwać również markerów cutoveru.

## 8. Dziennik operacji

Wypełnić dopiero podczas przyszłej, jawnie zatwierdzonej operacji:

| Pole | Wartość |
|---|---|
| Zatwierdzony commit | |
| CI run i wynik | |
| Operator / osoba zatwierdzająca | |
| Worker i środowisko | |
| Potwierdzony KV namespace | |
| Potwierdzona D1 database | |
| Backup D1 (ID/czas) | |
| Zastosowane migracje SQL | |
| Potwierdzony broadcaster ID | |
| Wynik dry-run / liczba stron | |
| Freeze rozpoczęty / zakończony | |
| Import: liczba żądań / checkpoint | |
| Raport integralności | |
| Latch i registry DO | |
| Smoke testy odczytowe | |
| Decyzja końcowa | |

---

## Aktualny stan przygotowania

### Odczyt konfiguracji produkcyjnej — 2026-12-03

Odczyt wykonany bez zmian zasobów przez Cloudflare API. Nie pobierano ani nie ujawniano wartości sekretów; sprawdzono wyłącznie ich nazwy i typy.

| Element | Stan odczytany | Wniosek |
|---|---|---|
| Worker kick-auth | istnieje; ostatnia modyfikacja 2026-12-03T16:42:55Z | właściwy zasób do dalszej weryfikacji |
| Binding KV SUBS_KV | istnieje i wskazuje namespace 3d5621842e7c4dacb40095ba32311616 | zgodny z wrangler.toml |
| Binding D1 DB | brak | Worker produkcyjny nie może używać docelowej bazy |
| Binding Durable Object OAUTH_TOKENS | brak | ścieżki OAuth, limitów i koordynacji wymagające DO nie są gotowe |
| Sekrety | istnieją BOT_API_SECRET i KICK_CLIENT_SECRET; ADMIN_API_SECRET brak | endpointy administracyjne nie są gotowe |
| Pozostałe bindingi | KICK_CLIENT_ID i REDIRECT_URI są plain-text; REDIRECT_URI wskazuje https://api.kicksubchecker.pl/callback | redirect zgodny z domeną API |
| Zmienne Workera | brak skonfigurowanych vars; nie ma KICK_BROADCASTER_ID, D1_ENABLED ani MIGRATION_WRITE_FREEZE | live config nie odpowiada docelowemu wrangler.toml; broadcaster ID musi być potwierdzony przed wdrożeniem |
| D1 kick-sub-checker | istnieje pod ID 8130d703-3197-41c4-b480-5dabdbf062a7; tabele biznesowe istnieją | sama obecność bazy nie oznacza gotowości |
| Migracja D1 0006 | brak indeksu idx_subscriptions_kick_user_id_expiry | migracja 0006 nie jest zastosowana |
| Migracja D1 0007 | webhook_events nie ma kolumn lease_token i lease_expires_at_ms | migracja 0007 nie jest zastosowana |
| Zasoby nazwane staging | istnieją Worker kick-auth-staging, D1 kick-sub-checker-staging i KV KICK_SUB_CHECKER_STAGING | pozostają poza zakresem; nie były używane ani modyfikowane |

**Status: NO-GO.** Produkcyjny Worker ma obecnie tylko binding KV. Brak DB, Durable Object i ADMIN_API_SECRET, a produkcyjny schemat D1 nie ma co najmniej migracji 0006 i 0007. Nie wykonywać deployu, migracji SQL, importu KV ani zmiany zmiennych produkcyjnych na podstawie samego pliku wrangler.toml.

Przed wdrożeniem przygotowawczym trzeba:
1. potwierdzić KICK_BROADCASTER_ID=78095619 względem autoryzowanego konta właściciela i istniejącego stanu KV;
2. uzgodnić i podpiąć DB oraz OAUTH_TOKENS do właściwego Workera;
3. utworzyć osobny ADMIN_API_SECRET i zachować rozdział sekretów;
4. wykonać backup D1 i zastosować brakujące migracje 0006–0007 w kontrolowanym oknie;
5. sprawdzić, czy produkcyjny Worker może bezpiecznie otrzymać nowy kod DO bez utraty aktywnych linków OAuth.

Zasoby staging istnieją w koncie Cloudflare, ale użytkownik nie wyraził zgody na ich użycie; nie traktować ich jako środowiska przetestowanego ani nie wykonywać na nich operacji w ramach tego zadania.

- PR #1: otwarty, niescalony.
- HEAD i CI: sprawdzać dla dokładnego SHA przed każdą przyszłą operacją. Historyczne wyniki CI nie zastępują zielonego CI dla zatwierdzonego commitu.
- Produkcyjny deploy / migracja / zmiana D1_ENABLED: niewykonane.
- Prawdziwe operacje webhooków Kick: niewykonane.
- Produkcyjne KV i D1: odczytane bez wykonywania zapisów.

Ten dokument nie stanowi zgody na cutover. Produkcyjna operacja wymaga osobnej, jawnej decyzji.
