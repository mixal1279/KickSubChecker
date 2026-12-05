# Backend v2 — migracja KV → D1

## Docelowa instalacja

Ta instalacja jest przypięta do produkcyjnego kanału Kick `ljaylive` (`broadcaster_id = 78095619`). W `wrangler.toml` musi pozostać `KICK_BROADCASTER_ID = "78095619"`; nie używaj ID kanału testowego `CzituchAI` ani nie polegaj wyłącznie na wartości odczytanej z KV. Zmiana kanału wymaga osobnej, kontrolowanej procedury.

Ta instalacja obsługuje dokładnie:
- jeden kanał Kick, identyfikowany przez `broadcaster_id`;
- jeden serwer Discord, identyfikowany przez `guild_id`;
- jedną rolę subskrybenta na tym serwerze.

Nie implementujemy multi-channel ani multi-guild. Bot zapisuje `guildId` i `roleId` w swoim lokalnym `config.json`; konfiguracja roli nie jest obecnie odczytywana z tabeli `guild_configs`. Komendy konfiguracyjne muszą blokować zmianę serwera po pierwszej konfiguracji.

Dane subskrypcji, zweryfikowane powiązania kont i deduplikacja webhooków są w D1, zawsze z kluczem `broadcaster_id`. OAuth state, jednorazowe linki oraz autorytatywne tokeny właściciela są przechowywane w SQLite Durable Object; KV pozostaje magazynem cache klucza publicznego i konfiguracji potrzebnej po cutoverze. Tokeny nie trafiają do logów.

## Kompatybilność z działającym Workerem

Zmiana zachowuje endpointy:
- `/ljay-live` i `/ljay-live/start` — legacy OAuth dla kanału `ljaylive`; wymagają stabilnego `KICK_BROADCASTER_ID=78095619` i wiążą ten ID ze stanem callbacka. Nie są metodą pierwszego ustalenia kanału;
- `/preview` — strona podglądu;
- `/authorize`, `/callback`, `/webhook`, `/register-events`;
- dotychczasowe endpointy `/api/*`.

`/api/check` obsługuje zarówno `username`, jak i `user_id`. Odczyt po ID ma pierwszeństwo, a odpowiedź zachowuje format statusu `active`, `inactive` lub `unknown`. KV utrzymuje indeksy `sub:<username>` i `sub:user_id:<id>`.

Odświeżanie OAuth używa SQLite Durable Object jako źródła prawdy. Przy pierwszym odczycie istniejący `ljay:tokens` z KV jest importowany atomowo tylko wtedy, gdy magazyn DO jest pusty. Rotacja wymaga aktywnej blokady oraz zgodności poprzedniego refresh tokena (CAS); zapis po wygaśnięciu lease lub z nieaktualnym tokenem jest odrzucany. Worker wymaga nowego `refresh_token` w odpowiedzi Kick i odrzuca niekompletną odpowiedź bez zmiany zapisanych poświadczeń. Przy pierwszym ustaleniu kanału Worker potwierdza ID przez autoryzowany endpoint Kick. Callback właściciela nie zapisze tokenów ani konfiguracji, jeśli ID autoryzowanego konta różni się od istniejącego `config:broadcaster_id` lub `KICK_BROADCASTER_ID`. Zmiana kanału wymaga osobnej procedury.

## Migracje SQL

- `0001_backend_v2.sql` tworzy tabele kanałów, konfiguracji, powiązań, subskrypcji, webhooków i audytu.
- `0002_legacy_subscription_sources.sql` rozszerza dozwolone źródła subskrypcji, zachowując rekordy już zapisane w D1. Wspiera stare wartości `gift`, `new`, `renewal` oraz nowe nazwy eventów Kick.
- `0003_require_broadcaster_id.sql` dodaje triggery blokujące `NULL` w `channels.broadcaster_id` przy INSERT i UPDATE. Nie przebudowuje tabel ani nie modyfikuje istniejących rekordów.
- `0004_kv_migration_runs.sql` tworzy trwały stan migracji per kanał: fazę, cursor, liczniki i lease, z CASCADE po usunięciu kanału.
- `0005_kv_migration_items.sql` tworzy unikalne markery idempotencji dla źródłowych kluczy KV w fazach `links` i `subscriptions`, również z CASCADE.
- `0006_subscriptions_kick_user_id_idx.sql` dodaje indeks złożony dla zapytań subskrypcji po zweryfikowanym ID Kick i dacie wygaśnięcia.
- `0007_webhook_processing_lease.sql` dodaje token właściciela i termin lease dla przetwarzania webhooków. Każdy batch odnawia lease, a zapisy i finalizacja wymagają aktualnego tokena; spóźniona instancja nie może zakończyć ani oznaczyć jako błędnego eventu przejętego przez nowsze żądanie.
- `0008_legacy_unknown_subscription_source.sql` dodaje zachowawcze źródło `legacy_unknown`, aby nie przypisywać niezweryfikowanej historii do aktywnej subskrypcji ani roli.
- `0009_role_grants.sql` dodaje trwały rejestr nadań i odebrań ról Discord, z generacjami operacji, lease, retry i audytem.

- 0009_role_grants.sql tworzy trwały rejestr grant/revoke Discord z generacją operacji, lease, retry, indeksami kolejki i ograniczeniem ON DELETE RESTRICT, aby usunięcie kanału nie skasowało niepotwierdzonych revoke.

Migrator KV→D1 również stosuje fencing na poziomie każdego rekordu: `INSERT` powiązania, marker idempotencji i zapis subskrypcji sprawdzają w tej samej transakcji aktywny `migration_runs.lease_token` oraz termin lease według zegara SQLite. Odczyt kontrolny w batchu rozróżnia konflikt danych od utraty lease; stary Worker przerywa pracę zamiast kontynuować zapisy po przejęciu migracji przez inną instancję.

Migracje SQL nie modyfikują KV. Nie edytuj już zastosowanych migracji — zmiany schematu wprowadzaj kolejnymi numerowanymi migracjami. Migracje należy wykonywać dokładnie raz i zapisywać ich zastosowanie w dokumentacji wdrożenia; repozytorium nie ma jeszcze automatycznego rejestru migracji.



## Trwały rejestr ról Discord — migracja 0009

Migracja 0009_role_grants.sql dodaje rejestr operacji grant/revoke. Klucz logiczny obejmuje kanał Kick, serwer Discord, użytkownika Discord, stabilny Kick User ID i rolę. Tabela zawiera intencję desired_state, generację operacji, licznik prób, termin retry, lease oraz czasy potwierdzenia grant/revoke. Tokeny OAuth i sekrety nie są przechowywane.

account_links, guild_configs, subscriptions i audit_log pozostają źródłami prawdy dla powiązania, konfiguracji, uprawnienia i historii. role_grants jest trwałą kolejką/rejestrem skutków ubocznych Discord API. Unikalność jest ograniczona do pełnej tożsamości w obrębie kanału i serwera. FK ON DELETE RESTRICT chroni rejestr przed kaskadowym usunięciem wraz z kanałem.

Worker udostępnia autoryzowane endpointy dla konfiguracji roli, kolejki, claim/result, globalnego i członkowego reconcile, wake po ponownym dołączeniu oraz unlink. Bot pobiera kolejkę keyset-paginacją, przejmuje lease i weryfikuje wynik przez Discord REST. Szczegóły stanów, procedury unlink, retry, awarii i rollbacku znajdują się w docs/role-grants.md.

## Budżet zapytań D1 dla migratora

Import przetwarza maksymalnie 16 rekordów KV na jedno żądanie. Każdy rekord wymaga jednego odczytu KV i jednego atomowego `D1 batch`, który zawiera również odczyt markera. Końcowa strona zużywa około 22 wywołań D1 i 42 subrequests; przy odświeżaniu wygasłego OAuth budżet rośnie do około 46 subrequests. Pozostaje margines do limitu 50 subrequests na Worker invocation w planie Free.

Dry-run jest stronicowany: jedno żądanie skanuje maksymalnie 12 rekordów powiązań i 12 rekordów subskrypcji. Zwraca `preflight_id`, flagi ukończenia obu prefiksów i `has_more`. Kolejne żądania muszą używać tego samego `preflight_id`; Durable Object zapisuje kursory, liczniki, błędy i identyfikatory, dzięki czemu duplikaty Discord/Kick są wykrywane globalnie między stronami (`duplicate_check_scope=global`). `cutover_ready=true` jest zwracane wyłącznie po ukończeniu obu skanów, przy zerowych skipach, duplikatach i błędach. Dry-run nie zapisuje danych biznesowych do KV ani D1; zapisuje wyłącznie tymczasowe metadane preflightu w SQLite Durable Object. Dry-run musi być wykonywany po aktywowaniu write freeze i opróżnieniu starych wersji Workera, zgodnie z `docs/cutover-runbook.md`.

## Testy integracyjne D1

`test/migration-worker-d1.integration.test.js` uruchamia rzeczywisty `worker.fetch()` z fixture KV oraz adapterem interfejsu D1, który wykonuje SQL przez Cloudflare D1 API na wskazanej testowej bazie. Test obejmuje dry-run, import obu faz, retry, markery, izolację broadcaster ID i sprzątanie CASCADE. To pełny test logiki handlera na rzeczywistej D1, ale nie uruchomienie kodu wewnątrz natywnego runtime Cloudflare Workers.

Test `test/d1-remote.integration.test.js` łączy się z Cloudflare D1 przez REST API i sprawdza rzeczywiste ograniczenia SQL, dozwolone źródła subskrypcji, unikalność powiązań, deduplikację webhooków, klucze obce oraz `ON DELETE CASCADE`.

Test celowo odmawia pracy na produkcyjnej bazie i dodatkowo sprawdza, czy wskazana baza ma dokładną nazwę `kick-sub-checker-test`. Bez kompletu zmiennych środowiskowych test jest pomijany.

W GitHub Actions dodaj sekrety repozytorium:
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN` — token z uprawnieniami do odczytu metadanych D1 oraz wykonywania zapytań D1;
- `D1_TEST_DATABASE_ID` — ID bazy `kick-sub-checker-test`, nigdy produkcyjnej.

Lokalnie ustaw te same zmienne środowiskowe i uruchom `npm test`. Test używa wyłącznie danych tymczasowych z unikalnym `broadcaster_id` i usuwa je w bloku `finally`.

## Kolejność bezpiecznego przełączenia

**Kolejność przygotowania cutoveru:** najpierw zastosuj migracje D1 `0001`–`0009` w środowisku docelowym, następnie wykonaj wdrożenie przygotowawcze Workera z `D1_ENABLED=false` i `MIGRATION_WRITE_FREEZE=false`, bindingami `DB`, `SUBS_KV` i `OAUTH_TOKENS`, migracją klasy Durable Object `v1` oraz stałą `KICK_BROADCASTER_ID`. Wdrożenie przygotowawcze aktualizuje kod i uruchamia wymagane Durable Objects, ale nadal obsługuje subskrypcje i powiązania przez KV — nie jest przełączeniem danych. Sprawdź health endpointy i logi. Od wydania ostatniego linku OAuth utworzonego przez poprzednią wersję odczekaj co najmniej 10 minut albo unieważnij te linki i wygeneruj je ponownie, ponieważ nowe jednorazowe stany OAuth są przechowywane w DO, a nie w KV. Następnie wykonuj kroki poniżej w podanej kolejności. Osobny staging jest niedostępny i nie będzie tworzony; nie uruchamiaj poleceń z `wrangler.staging.toml`. Nie wykonuj żadnego deployu w ramach tej procedury bez osobnej, jawnej zgody.

1. Zastosuj migracje D1 `0001` → `0002` → `0003` → `0004` → `0005` → `0006` → `0007` → `0008` → `0009` w środowisku docelowym.
2. Wdroż wersję przygotowawczą z `D1_ENABLED=false`, `MIGRATION_WRITE_FREEZE=false`, bindingami `DB`, `SUBS_KV`, `OAUTH_TOKENS` i stabilnym `KICK_BROADCASTER_ID`. To nie jest cutover danych. Nie uruchamiaj tego wdrożenia w ramach audytu; wymaga osobnej zgody.
3. Włącz `MIGRATION_WRITE_FREEZE=true` i wdroż konfigurację freeze. Wyłącz gradual deployments. Potwierdź w panelu Cloudflare, że wszystkie instancje obsługujące ruch korzystają z wersji zawierającej globalny registry i latch DO oraz że poprzednia wersja nie obsługuje już żądań.
4. Odczekaj co najmniej 2 minuty od zakończenia wdrożenia freeze i potwierdzenia wycofania poprzednich wersji. Sam upływ czasu nie zastępuje weryfikacji wersji. Utrzymuj freeze.
5. Wykonaj pełny globalny preflight przez `POST /api/admin/migrate-kv?dry_run=true`. Przekazuj ten sam `preflight_id` do kolejnych stron. Wymagaj `complete=true`, `cutover_ready=true`, zerowych skipów/duplikatów i pustej listy błędów. Każdy inny wynik oznacza NO-GO; naprawiaj źródło KV, nie produkcyjne D1, a po naprawie rozpocznij nowy pełny preflight.
6. Dopiero po zielonym CI dla dokładnego SHA, pełnym preflight, świadomym zaakceptowaniu ryzyka braku stagingu i osobnej jawnej zgodzie uruchom `POST /api/admin/migrate-kv?dry_run=false`. Utrzymuj freeze przez cały import. Import jest stronicowany i wznawialny; każda odpowiedź musi być sprawdzona, a skipy, konflikty i błędy blokują finalizację.
7. Porównaj liczbę rekordów, markery, raport i próbki kont po nicku oraz ID. Historyczne subskrypcje bez ID są wiązane z ID wyłącznie przez jednoznaczne, istniejące powiązania kont.
8. Po pozytywnej weryfikacji migrator zapisuje nieodwracalny latch `d1` w SQLite Durable Object `cutover-<broadcaster_id>`, a następnie pomocniczy marker KV `config:d1_cutover_complete`. Globalny singleton rejestru przypisuje instalację do jednego `broadcaster_id`. Nie zmieniaj `KICK_BROADCASTER_ID` po cutoverze.
9. W jednym kontrolowanym wdrożeniu ustaw `D1_ENABLED=true` i `MIGRATION_WRITE_FREEZE=false`. Nie zdejmuj freeze wcześniej. Worker blokuje ruch fail-closed przy braku zgodnego latcha, rejestru lub bindingu D1.
10. Zweryfikuj `/api/check`, `/api/link` oraz obsługę webhooków po przełączeniu. Nie usuwaj KV — nadal przechowuje stan PKCE, jednorazowe linki i cache klucza publicznego. Nie usuwaj `config:d1_cutover_complete`.


Endpoint migracyjny, tworzenie linku OAuth właściciela (`/api/owner/start`) oraz rejestracja webhooków (`/register-events`) wymagają osobnego `ADMIN_API_SECRET`, niezależnego od `BOT_API_SECRET` i nieudostępnianego botowi. Nie umieszczaj sekretów w repozytorium ani w logach. Ustaw go w Cloudflare jako secret przed użyciem tych endpointów. KV pozostaje aktywne po przełączeniu, ponieważ nadal przechowuje stan PKCE, jednorazowe linki i cache klucza publicznego. Tokeny właściciela są w SQLite Durable Object; stary wpis `ljay:tokens` służy wyłącznie jako źródło jednorazowego importu, gdy magazyn DO jest pusty. Nie traktuj zgodności liczby markerów jako dowodu braku utraconych zapisów — gwarancję domknięcia luki daje wyłącznie utrzymany freeze zapisu od opróżnienia żądań in-flight do atomowego przełączenia na D1.


## Rollback i zakaz powrotu do KV po cutoverze

**Worker egzekwuje kierunek cutoveru przez silnie spójny Durable Object:** dla kanału `broadcaster_id` używa osobnej instancji `OAUTH_TOKENS.getByName('cutover-' + broadcaster_id)`. SQLite DO przechowuje pojedynczy, monotoniczny stan `d1`; nie ma metody cofnięcia go do KV. Zwykły request odczytuje latch przed routingiem: po `d1` backend KV jest blokowany, a `D1_ENABLED=true` bez latcha również jest blokowane. Brak bindingu, niezgodność kanału, nieznany stan lub błąd odczytu oznacza HTTP 503 (fail-closed). Marker `config:d1_cutover_complete` w KV jest tylko sygnałem zgodności/naprawy, nigdy źródłem autoryzacji D1. Wyjątkiem jest autoryzowany endpoint migracji, który może ponowić aktywację latcha i zapis markera. Nie usuwaj markera KV podczas porządkowania danych.

**Po pierwszym uruchomieniu Workera z `D1_ENABLED=true` nie wolno cofać backendu przez ustawienie `D1_ENABLED=false`.** D1 staje się wtedy źródłem prawdy. KV zawiera kopię sprzed cutoveru i nie otrzymuje już zapisów subskrypcji ani powiązań z endpointów obsługiwanych przez D1. Powrót do KV może więc zwracać nieaktualne dane i nadpisać nowszy stan.

- Przed rozpoczęciem importu można wrócić do konfiguracji KV, o ile nie rozpoczęto importu i nie odblokowano zapisów po stronie KV.
- Po rozpoczęciu importu, ale przed cutoverem, utrzymuj `MIGRATION_WRITE_FREEZE=true`. Nie wznawiaj zapisów KV na podstawie samego ustawienia `D1_ENABLED=false`. Jeśli trzeba porzucić import, najpierw ustal stan `migration_runs` i `migration_items`; reset częściowo zaimportowanych danych/markerów wymaga osobnej, kontrolowanej procedury pod freeze. Bez takiego resetu ponowny import może pominąć zmienione rekordy oznaczone już jako zaimportowane.
- Po cutoverze rollback wersji aplikacji jest dopuszczalny wyłącznie wtedy, gdy cofana wersja nadal obsługuje D1 i aktualny schemat. Zachowaj `D1_ENABLED=true` oraz binding DB.
- Jeśli nowa wersja aplikacji nie działa z D1, utrzymaj freeze i wdrażaj poprawkę naprzód. Odtworzenie danych wykonuj z backupu D1 lub przez kontrolowaną naprawę D1. Nie traktuj starego KV jako backupu po cutoverze.
- Przed cutoverem wykonaj i zweryfikuj backup D1 oraz zachowaj raport migracji. Potwierdź też, że produkcyjna baza ma wszystkie migracje `0001–0008`. Nie usuwaj starych kluczy KV ani migracyjnych markerów w ramach samego przełączenia.

## Dodatkowe zabezpieczenia webhooków

Worker przed zapisem zdarzenia sprawdza:
- `Kick-Event-Version: 1` oraz jeden z trzech obsługiwanych typów subskrypcji;
- `payload.broadcaster.user_id` zgodny z kanałem skonfigurowanym w KV;
- poprawność identyfikatorów użytkowników w payloadzie;
- limit rozmiaru payloadu liczony w bajtach.

Rejestracja eventów przekazuje `broadcaster_user_id` do Kick i wymaga dokładnie trzech poprawnych odpowiedzi z `name`, `version` oraz `subscription_id`. Identyfikatory subskrypcji są zapisywane w KV. Gdy mapa nie istnieje, Worker ma ograniczony bootstrap: przyjmuje wyłącznie poprawnie podpisane zdarzenia dla przypiętego broadcastera, maksymalnie 12 godzin od pierwszej dostawy. Po rejestracji mapa przechowuje listę aktualnego i poprzednich ID dla każdego event type, aby poprawnie obsłużyć dostawy w czasie rotacji; nieznane ID są tolerowane jeszcze przez 12 godzin, potem wymagane jest dokładne dopasowanie `Kick-Event-Subscription-Id` do listy danego event type. Stare ID są zachowywane w KV przy ponownej rejestracji, ponieważ lista GET Kick może być niespójna bezpośrednio po POST. Ten nagłówek nie jest objęty podpisem Kick, dlatego pozostaje dodatkową kontrolą konfiguracji, a nie samodzielnym dowodem autentyczności. `POST /register-events` wymaga jawnej autoryzacji administratora. Samo HTTP 200 nie jest dowodem, że wszystkie subskrypcje zostały utworzone.

W ścieżce KV pojedynczy webhook prezentów jest ograniczony do 200 odbiorców. Każdy odbiorca może wymagać czterech operacji KV (odczyt i zapis rekordu po nicku oraz indeksu po ID); limit pozostawia zapas w limicie 1000 operacji usług wewnętrznych na wywołanie Workera. Lease i blokada subskrypcji są odnawiane przed pierwszym zapisem, a następnie co 15 odbiorców — nie przy każdym rekordzie — aby zachować margines do limitu 50 subrequests w planie Free. Większy payload otrzymuje HTTP 413 przed jakimkolwiek zapisem. Po przełączeniu na D1 limit wynosi 500 odbiorców; zapisy są wykonywane porcjami maksymalnie 44 odbiorców, z dodatkowym zapisem heartbeat lease (do 89 instrukcji SQL w jednym batchu). Oba backendy traktują listę `giftees` atomowo: jeśli choć jeden odbiorca ma niepoprawny nick lub ID, cały event jest odrzucany kodem HTTP 400 przed zapisaniem któregokolwiek odbiorcy. Nie ma cichego częściowego importu prezentów.

Repozytorium D1 używa 5-minutowego lease z fencing tokenem dla każdego eventu. Przy ponowieniu po wygaśnięciu lease poprzednia instancja traci prawo do zapisu, finalizacji i oznaczenia eventu jako błędnego. Lease jest odnawiany przy każdej porcji odbiorców. Metoda przejęcia zwraca jawny stan `acquired`, `processing`, `processed` albo `conflict`: tylko `processed` dostaje HTTP 200, aktywny `processing` dostaje HTTP 503 z `Retry-After`, a ponowne użycie tego samego ID z innym typem eventu dostaje HTTP 409. Event `failed` lub `processing` z wygasłym lease może zostać atomowo przejęty ponownie. Dzięki temu równoległa dostawa nie jest fałszywie potwierdzana jako zakończona. Dla webhooków metadane subskrypcji (nick, źródło i `updated_at_ms`) są aktualizowane wyłącznie wtedy, gdy `expires_at_ms` przychodzącego eventu jest **ściśle większe** od zapisanego. Przy identycznym terminie kolejność eventów jest niejednoznaczna, więc istniejące metadane wygrywają; może to opóźnić aktualizację nicku/źródła do kolejnego eventu z późniejszym terminem, ale zapobiega nadpisaniu nowszych danych przez spóźniony webhook. W D1 regułę egzekwuje atomowy upsert. W KV ten sam warunek stosuje rekord po nicku i indeks po ID, a SQLite Durable Object serializuje webhooki jednego kanału, aby dwa różne eventy nie wykonały równoległego read-modify-write. Brakujące `kick_user_id` może nadal zostać uzupełnione przez jednoznaczne, zweryfikowane powiązanie kont; samo dopasowanie historycznego nicku nie wystarcza.



## Dodatkowe poprawki spójności i limitów

- `GET /api/links` zwraca maksymalnie 100 powiązań na stronę i `next_cursor`. Runner synchronizacji ról Discord pobiera wszystkie strony; nie wolno zakładać, że pierwsza odpowiedź zawiera całą listę.
- Odbudowa indeksu `link:kick-id` w KV przetwarza maksymalnie 200 rekordów na jedno wywołanie i zapisuje cursor. Nie zatwierdza `link:index-ready` przed ukończeniem wszystkich stron. Osierocony indeks jest usuwany tylko wtedy, gdy nie istnieje odpowiadający mu rekord źródłowy `link:discord`; rzeczywisty duplikat blokuje operację.
- Zapis powiązania D1 i backfill historycznych subskrypcji odbywają się w jednym batchu. Błąd backfillu nie może pozostawić częściowo zapisanego linku.
- W KV webhook z nowym Kick User ID nie dziedziczy terminu z rekordu po nicku przypisanego do innego ID ani z historycznego rekordu bez ID. Zdarzenie bez stabilnego ID nie przedłuża rekordu przypisanego do ID. W D1 rekordy bez ID używają klucza źródłowego opartego na evencie/terminie, a nie wspólnego `name:<nick>`.
- OAuth używa osobnego licznika prób i committed fence. Rozpoczęcie niezweryfikowanego flow nie unieważnia starszego, poprawnego callbacka; dopiero zweryfikowany zapis tokenów lub refresh przesuwa committed fence i odrzuca spóźnione próby.
- Przy imporcie subskrypcji marker `migration_items` jest zapisywany dopiero po zapisie subskrypcji. Dodatkowy guard z ograniczeniem CHECK wymusza rollback całego batcha, jeżeli lease wygasł między zapisem rekordu a markerem.

## Jednorazowość OAuth — Durable Objects

Tokeny `oauth-state`, `owner-start` i `link-start` są przechowywane w shardowanym Durable Object. Shard jest wybierany deterministycznie z pierwszego znaku losowego tokena, dzięki czemu operacje dla jednego tokena trafiają do tej samej instancji bez kierowania całego ruchu do jednego globalnego obiektu. Zapis, rezerwacja, zwolnienie i zużycie wykonują się w transakcjach Durable Object. Callback OAuth najpierw uzyskuje krótką rezerwację (lease), więc tylko jedno równoległe żądanie może wymieniać dany kod. Po błędzie wymiany rezerwacja jest zwalniana; po sukcesie token jest definitywnie zużywany. Awaria procesu zwalnia token do ponowienia po wygaśnięciu 120-sekundowej rezerwacji. Tokeny startowe linkowania i właściciela są konsumowane atomowo w jednej transakcji.

Po dodaniu bindingu wymagane jest wdrożenie migracji `v1` Durable Object. Stare, jeszcze aktywne linki zapisane w KV nie będą rozpoznawane przez nową ścieżkę — przed przełączeniem należy odczekać co najmniej 10 minut od wydania ostatnich linków albo unieważnić je i wygenerować ponownie. Nie wdrażaj konfiguracji produkcyjnej bez wcześniejszego sprawdzenia namespace i migracji w środowisku testowym.


## Testy wymagane przed cutoverem

- testy adaptera D1 i walidacji danych;
- testy integracyjne z prawdziwym D1 opisane wyżej;
- testy OAuth: zachowanie refresh tokena i weryfikacja oczekiwanego kanału;
- testy `/api/check` po nicku i po ID;
- testy webhooków: podpis, stary timestamp, duplikat, ponowienie po błędzie i zapis prezentów;
- test migratora na kopii danych z kontrolą źródeł `gift`, `new`, `renewal`;
- retencja D1 usuwa rekordy webhooków starsze niż 30 dni (również porzucone `processing`) raz dziennie; ponowienie zdarzenia `failed` lub porzuconego `processing` nadal zależy od ponownej dostawy webhooka przez Kick (Worker nie przechowuje surowego payloadu do samodzielnego odtworzenia);
- test zgodności endpointów `/ljay-live` i `/preview`.

Nie wdrażaj Workera na produkcję ani nie przełączaj `D1_ENABLED` na podstawie samych testów mockowych.


## Tokeny właściciela — Durable Object jako źródło prawdy

Tokeny właściciela kanału są przechowywane w tabeli `oauth_credentials` w SQLite Durable Object o nazwie `refresh-owner`. Jest to oddzielne od D1 i od shardowanych DO używanych do jednorazowych stanów OAuth. Przy pierwszym odczycie Worker pobiera legacy `ljay:tokens` z KV i wykonuje atomowe `INSERT ... ON CONFLICT DO NOTHING`; równoległe inicjalizacje nie nadpisują już istniejących tokenów. Po udanym imporcie wszystkie odczyty i rotacje korzystają z DO.

Odświeżanie odbywa się pod lease `broadcaster`. Zapis nowego zestawu tokenów jest transakcyjny: DO sprawdza, czy lease nadal należy do wywołania oraz czy zapisany refresh token jest dokładnie tym, którego użyto w żądaniu do Kick. Dopiero wtedy aktualizuje access token, refresh token i termin wygaśnięcia. Spóźniona odpowiedź po utracie lease albo zapis oparty na starym refresh tokenie jest odrzucany. Dzięki temu eventual consistency KV nie uczestniczy już w rotacji tokenów.

Callback ponownej autoryzacji właściciela zapisuje tokeny bezpośrednio do DO dopiero po potwierdzeniu tożsamości i zgodności broadcaster ID. Każda odpowiedź OAuth musi zawierać nowy `refresh_token`, zgodnie z kontraktem Kick; niekompletna odpowiedź nie może nadpisać istniejących poświadczeń. Nie usuwaj starego klucza KV ręcznie przed pierwszym poprawnym odczytem po wdrożeniu. Zmiana nie wymaga ponownego OAuth, ale przed wdrożeniem należy sprawdzić binding `OAUTH_TOKENS` i migrację klasy `OAuthTokenStore` w środowisku testowym.


## Ograniczenie spójności markera cutoveru

**Wcześniejszy bloker architektoniczny — rozwiązany w kodzie, wymaga poprawnej konfiguracji wdrożenia:** `config:d1_cutover_complete` w KV nie jest globalnym, silnie spójnym latch'em. KV zapewnia eventual consistency; odczyt w innej lokalizacji może przez pewien czas zwrócić brak lub starszą wartość po udanym zapisie. Dlatego źródłem prawdy jest obecnie per-broadcaster SQLite Durable Object, a marker KV służy wyłącznie do kontroli zgodności i naprawy. `KICK_BROADCASTER_ID` musi być stabilnie ustawione przed wdrożeniem.

Latch został zaimplementowany w istniejącej klasie SQLite Durable Object `OAuthTokenStore`, bez tworzenia nowego namespace ani zmiany migracji klas: instancja kanału jest partycjonowana nazwą `cutover-<broadcaster_id>`, a tabela `cutover_state` wiąże ją dodatkowo z dokładnym ID kanału. Osobny singleton `cutover-registry` przechowuje niezmienny identyfikator kanału instalacji i globalny stan `d1`, dzięki czemu błędna zmiana zmiennej środowiskowej nie otwiera drogi do innej, pustej partycji DO. Każdy zapis jest atomowy w obrębie swojego DO, idempotentny i monotoniczny. Rejestr instalacji jest zapisywany pierwszy; jeśli zapis latcha kanału później zawiedzie, gate blokuje ruch do czasu retry. Worker sprawdza go przed zwykłym routingiem; awaria lub brak bindingu jest fail-closed. Testy jednostkowe obejmują izolację kanałów, niezgodny ID i idempotencję, a testy Workera obejmują brak latcha, awarię bindingu i blokadę rollbacku. Produkcyjny cutover nadal wymaga osobnej walidacji wdrożenia i drainu starych instancji.

Sam latch nie może ochronić starej wersji Workera, która go nie odczytuje. Procedura wdrożenia nadal musi utrzymywać `MIGRATION_WRITE_FREEZE=true`, wyłączyć wdrożenia stopniowe na czas przełączenia, odczekać na zakończenie żądań in-flight i potwierdzić, że ruch obsługuje wyłącznie wersja zgodna z D1. Po aktywacji D1 rollback aplikacji jest dozwolony tylko do wersji obsługującej D1; rollback danych wymaga backupu D1 lub kontrolowanej naprawy D1.


## Testy Durable Objects w runtime workerd

Testy klasy `OAuthTokenStore` działają dodatkowo przez oficjalną integrację Vitest Cloudflare (`@cloudflare/vitest-plugin`). Uruchamiają kod w lokalnym runtime `workerd`, z osobną konfiguracją `wrangler.do-test.toml`. Konfiguracja testowa definiuje wyłącznie binding `OAUTH_TOKENS` i migrację SQLite klasy DO — nie zawiera produkcyjnego KV, D1, sekretów ani identyfikatorów zasobów. Nie należy dodawać do niej bindingów zdalnych (`remote = true`).

Uruchomienie lokalne: `npm install`, następnie `npm run test:do`. CI wykonuje ten zestaw na Node 24, niezależnie od dotychczasowego zestawu Node `node:test`. Testy weryfikują inicjalizację schematu SQLite, transakcyjny rollback po wyjątku, wyłączność równoległych rezerwacji, niezmienność rejestru cutoveru, odtworzenie stanu po evikcji DO oraz idempotentne dokończenie sekwencji rejestr → latch kanału.

To nadal test lokalnego runtime `workerd`, a nie wdrożonego namespace Cloudflare. Nie potwierdza zachowania na infrastrukturze produkcyjnej. Osobny staging jest niedostępny i nie będzie tworzony; to jawne ryzyko operacyjne, które trzeba uwzględnić przed cutoverem. CI nie wykonuje deployu i nie korzysta z produkcyjnych zasobów Cloudflare.


## Nieznane pochodzenie rekordów legacy

Migracja SQL `0008_legacy_unknown_subscription_source.sql` dodaje do ograniczenia CHECK źródła `subscriptions` wartość `legacy_unknown`. Migrator mapuje brakujące, puste i nieobsługiwane wartości pola `source` na `legacy_unknown`; nie zakłada, że rekord został dodany przez administratora. Aliasowanie znanych wartości `gift`, `new` i `renewal` pozostaje bez zmian. `legacy_unknown` jest kategorią wyłącznie historyczną i nie jest akceptowane jako źródło nowego webhooka.

Migracja przebudowuje tabelę `subscriptions`, kopiuje wszystkie rekordy i odtwarza indeksy `idx_subscriptions_username`, `idx_subscriptions_expiry` oraz `idx_subscriptions_broadcaster_user_expiry`. Zastosowanie jej do produkcyjnej D1 wymaga osobnej zgody; sam plik w repo nie zmienia produkcyjnej bazy.
