# Kick Sub Checker

Projekt ma dwie osobne części: `KickSubChecker.cjs` to bot Discord (Node.js), a `index.js` to Cloudflare Worker. Worker przyjmuje webhooki Kick, przechowuje stan subskrypcji w KV i udostępnia chronione API botowi. Konto Kick użytkownika jest wiązane z Discordem przez OAuth — ręczne wpisanie nicku nie nadaje uprawnień.

## Wymagania
- Node.js 18.17 lub nowszy i npm na hostingu bota.
- Konto Cloudflare, Wrangler (`npm install -g wrangler`) i KV namespace.
- Aplikacja Kick Developer z poprawnym Redirect URI.
- Bot Discord z włączonym **Server Members Intent** oraz uprawnieniami View Channels, Manage Roles; jego najwyższa rola musi być wyższa niż rola subskrybenta.

## 1. Cloudflare Worker

1. W katalogu projektu zaloguj Wrangler: `npx wrangler login`.
2. **Przy kontynuowaniu istniejącej instalacji zachowaj obecny namespace `SUBS_KV` z `wrangler.toml`.** Sprawdź jego istnienie przez `npx wrangler kv namespace list`; nie twórz nowego namespace i nie podmieniaj ID, bo odetniesz Workera od istniejących subskrypcji, tokenów OAuth i stanu webhooków.
3. Tylko przy zupełnie nowej instalacji utwórz namespace poleceniem `npx wrangler kv namespace create SUBS_KV` i wpisz otrzymane ID do `wrangler.toml`.
4. Utwórz aplikację na https://dev.kick.com. W jej ustawieniach ustaw Redirect URI dokładnie na `https://api.kicksubchecker.pl/callback`.
5. Ustaw `REDIRECT_URI` w `wrangler.toml` na ten sam adres i zastąp nazwę Workera/host w konfiguracji. Produkcyjny kanał tej instalacji jest przypięty przez `KICK_BROADCASTER_ID = "78095619"` (`ljaylive`). Nie usuwaj tej zmiennej ani nie zastępuj jej ID testowego kanału; zmiana kanału wymaga osobnej procedury.
6. Ustaw sekrety. `BOT_API_SECRET` musi być długim losowym sekretem, identycznym w Workerze i w `.env` bota. `ADMIN_API_SECRET` musi być innym, niezależnym sekretem i nie może trafić do konfiguracji bota:

   ```bash
   npx wrangler secret put KICK_CLIENT_ID
   npx wrangler secret put KICK_CLIENT_SECRET
   npx wrangler secret put BOT_API_SECRET
   npx wrangler secret put ADMIN_API_SECRET
   ```

7. Przed wdrożeniem sprawdź, czy ID KV i D1 w `wrangler.toml` wskazują zasoby właściwego konta Cloudflare oraz czy `REDIRECT_URI` jest poprawny. Przy istniejącej instalacji nie zastępuj tych ID nowymi zasobami.
> **Uwaga dla istniejącej instalacji produkcyjnej:** kroki 8–11 poniżej opisują standardowe pierwsze wdrożenie. Nie wykonuj ich jako aktualizacji działającego Workera KickSubChecker. Dla istniejącej instalacji przejście na backend v2 ma osobną, etapową procedurę w [docs/cutover-runbook.md](docs/cutover-runbook.md). W szczególności nie wdrażaj bez wcześniejszego potwierdzenia bindingów KV/D1/Durable Object, migracji klasy DO, sekretu `ADMIN_API_SECRET`, zgodności ID zasobów oraz planu zachowania aktywnych linków OAuth. Wdrożenie przygotowawcze wymaga osobnej decyzji; nie jest tym samym co cutover danych.

8. Wdróż Workera: `npx wrangler deploy`.
9. Administrator tworzy jednorazowy link OAuth właściciela kanału przez `POST https://api.kicksubchecker.pl/api/owner/start` z nagłówkiem `Authorization: Bearer TWÓJ_ADMIN_API_SECRET`, a następnie przekazuje zwrócone `url` właścicielowi kanału (np. Ljay). Użyj `ADMIN_API_SECRET`, nigdy `BOT_API_SECRET`. Link jest jednorazowy i wygasa po 10 minutach. Właściciel zatwierdza OAuth.

   ```bash
   curl -X POST 'https://api.kicksubchecker.pl/api/owner/start' \
     -H "Authorization: Bearer $ADMIN_API_SECRET"
   ```
   Otwórz pole `url` ze zwróconego JSON-a.
10. Zarejestruj eventy metodą POST z nagłówkiem `Authorization: Bearer TWÓJ_ADMIN_API_SECRET` na `https://api.kicksubchecker.pl/register-events`. Nie zapisuj `ADMIN_API_SECRET` w `.env` używanym przez bota; ustaw go tylko w środowisku administratora. Endpoint nie jest przeznaczony do otwierania w przeglądarce. Przykład:

   ```bash
   curl -X POST 'https://api.kicksubchecker.pl/register-events' \
     -H 'Authorization: Bearer TWÓJ_SEKRET'
   ```

11. W panelu Kick Developer włącz webhooks i ustaw adres `https://api.kicksubchecker.pl/webhook`. Endpoint weryfikuje podpis oraz odrzuca znaczniki czasu starsze niż 5 minut. ID zdarzenia zapisuje jako przetworzone dopiero po udanym zapisie danych; ponowiona dostawa po błędzie może więc dokończyć przetwarzanie.

## 2. Bot Discord

1. Skopiuj `.env.example` do `.env` i uzupełnij `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `WORKER_URL` oraz ten sam `BOT_API_SECRET`, którego używa Worker. `WORKER_URL` musi używać HTTPS; bot odrzuca adresy HTTP, adresy z danymi logowania oraz URL-e z query/fragmentem. Plik `.env` i lokalny `config.json` są ignorowane przez Git — nie dodawaj ich do repozytorium.
2. Zainstaluj zależności: `npm install`.
3. Sprawdź składnię: `npm run check`. Testy Workera uruchom przez `npm test`.
4. Uruchom bota: `npm start`.
5. Po zatwierdzonym cutoverze backendu D1 (`D1_ENABLED=true` i zastosowane migracje `0001`–`0009`) na serwerze Discord użyj `/config-rola` i wybierz dedykowaną rolę subskrybenta. Endpoint konfiguracji roli nie działa w trybie KV.
6. Użytkownicy uruchamiają `/polacz-konto`, otwierają jednorazowy link i logują się do Kick. `/odlacz-konto` usuwa własne powiązanie i planuje odebranie wcześniej potwierdzonej roli bota. Nick jest pobierany bezpośrednio z autoryzowanego konta. `/moj-status` pokazuje status. `/sprawdz-suba` pozwala sprawdzić publicznie status nicku, ale nie wiąże go z użytkownikiem. Docelowa synchronizacja ról działa co 10 minut; administrator może użyć `/sprawdz-teraz`. **Na branchu `feature/role-grant-ledger` synchronizacja używa eksperymentalnego D1 ledgeru i reconciliatora.** Wymaga migracji `0009`, działającego D1 i przejścia pełnych testów; nie wdrażaj tego branchu na produkcję ani nie stosuj migracji `0009` przed osobną zgodą i zielonym CI. Komendy sprawdzające mają 5-sekundowy cooldown na użytkownika, `/polacz-konto` i `/odlacz-konto` po 60 sekund, a ręczna synchronizacja 30 sekund. Dodatkowo Worker ogranicza `/api/link/start` do 5 prób na konto Discord w 10 minut, a publiczny `/ljay-live` do 5 prób z jednego adresu IP na minutę; limity są egzekwowane atomowo przez Durable Objects.

## Syntetyczny test webhooków

Aby lokalnie uruchomić testową symulację obsługiwanych eventów bez prawdziwych subskrypcji Kick:

```bash
npm run test:webhooks
```

Runner generuje tymczasową parę kluczy RSA, podpisuje testowe żądania i uruchamia kod Workera z atrapami KV oraz Durable Objects. Sprawdza nowe subskrypcje, odnowienia, gifty, deduplikację, błędny podpis, nieznany identyfikator subskrypcji, obcy kanał i nieobsługiwaną wersję eventu. Nie łączy się z Kick ani Cloudflare i nie zmienia żadnych danych staging/production. Test nie zastępuje potwierdzenia rzeczywistego dostarczenia webhooka przez Kick.

## API Workera
- `GET /authorize?owner_token=...` — jednorazowy OAuth właściciela kanału; link generuje administrator.
- `GET /authorize?link_token=...` — jednorazowy OAuth widza; link generuje `/polacz-konto`.
- `POST /api/owner/start` — tworzy jednorazowy link OAuth właściciela kanału, wymaga `ADMIN_API_SECRET`.
- `GET /callback` — callback OAuth właściciela albo widza.
- `POST /webhook` — podpisane eventy Kick.
- `POST /register-events` — administracyjna rejestracja eventów, wymaga `ADMIN_API_SECRET`.
- `GET /api/check?username=nick` — status suba (`active`, `inactive` lub `unknown`), wymaga Bearer secret. Brak rekordu albo niepoprawna data wygaśnięcia zwraca `unknown`, a nie `inactive`.
- `POST /api/link/start` — tworzy jednorazowy link OAuth dla ID Discorda, wymaga Bearer secret.
- `POST /api/admin/migrate-kv` — migracja KV → D1; wymaga osobnego `ADMIN_API_SECRET` (nie `BOT_API_SECRET`), domyślnie wykonuje wyłącznie dry-run. Import uruchamia `?dry_run=false&preflight_id=$PREFLIGHT_ID` i wymaga ukończonego, gotowego preflightu z tej samej sesji.
- `GET /api/link?discord_id=ID` i stronicowane `GET /api/links?limit=100&cursor=...` — zweryfikowane powiązania, wymagają Bearer secret. Synchronizator ról pobiera wszystkie strony.
- `POST /api/link/unlink` — self-unlink; Worker wymaga zgodności `actor_id` i `discord_id`, a odłączenie w D1 atomowo planuje revoke bot-owned grantów.
- `POST /api/role-config` — zapisuje konfigurację serwera i roli w D1; bot wywołuje go po `/config-rola`.
- `POST /api/role-grants/ensure` — tworzy `pending_grant` wyłącznie dla aktualnego linku i aktywnej, wiarygodnej subskrypcji D1.
- `POST /api/role-grants/prepare` i `POST /api/role-grants/claim` — planują odebranie wygasłych grantów i atomowo przejmują zadanie z lease.
- `POST /api/role-grants/{grant_id}/complete` — zatwierdza nadanie/odebranie, blokuje niejednoznaczny grant lub planuje retry; wszystkie endpointy wymagają Bearer secret i D1.

## Ważne ograniczenia
- Kick webhooki informują o nowych subskrypcjach, odnowieniach i prezentach. Przy prezentach korzystamy z `giftees` i wspólnego `expires_at` z payloadu; dokumentacja Kick odnotowywała zgłoszenia nieprawidłowych dat wygaśnięcia w niektórych webhookach, dlatego warto zweryfikować je na rzeczywistym koncie testowym. KV nie odtworzy automatycznie historii sprzed uruchomienia webhooków. Użytkownik może więc być aktywnym subskrybentem, ale nie być jeszcze znany lokalnej bazie. W takim przypadku API zwraca `unknown`, a bot nie zmienia jego roli.
- Bot odbiera rolę tylko wtedy, gdy istnieje zapis subskrypcji z poprawną datą wygaśnięcia, która już minęła. Błąd API, brak rekordu lub niepoprawna data nie powodują odebrania roli.
- W trybie KV webhook prezentów obsługuje maksymalnie 200 odbiorców na event (HTTP 413 powyżej limitu, bez częściowych zapisów); po przełączeniu na D1 limit wynosi 500.
- W trybie KV nie ma trwałego rejestru własności ról, więc synchronizacja ról jest wyłączona. W trybie D1 jawne odłączenie konta i przepięcie na inną tożsamość planują odebranie wyłącznie wcześniej potwierdzonych grantów bota; role bez wpisu `active` w ledgerze pozostają nietknięte. Rola subskrybenta powinna być dedykowana botowi i nie może być ręcznie współdzielona.
- Po wdrożeniu sprawdź testowym kontem, czy Kick wysyła webhooki do ustawionego adresu oraz czy odpowiedź rejestracji eventów jest sukcesem. Gdy mapa ID subskrypcji nie istnieje, Worker ma ograniczony 12-godzinny bootstrap dla poprawnie podpisanych eventów przypiętego kanału; po rejestracji obowiązuje 12-godzinna tolerancja dla starych ID, a następnie ścisła allowlista. Rejestrację `POST /register-events` wykonuje administrator świadomie, nie automatycznie. Nie da się potwierdzić rzeczywistego działania integracji bez Twoich sekretów, konfiguracji Kick Developer i uprawnień serwera.
- Nie commituj `.env`, tokenów OAuth ani sekretów. Jeśli wcześniejsze sekrety były publiczne, wygeneruj nowe.


## Backend v2: Cloudflare D1 bez ponownego OAuth

Backend v2 przechowuje powiązania, subskrypcje i webhooki w D1, a autorytatywne tokeny właściciela w SQLite Durable Object. Przy pierwszym użyciu Worker atomowo importuje istniejący zapis `ljay:tokens` z KV, więc **samo przełączenie magazynu tokenów nie wymaga ponownej autoryzacji Kick**. KV pozostaje kopią legacy tylko do jednorazowego importu; rotacja tokenów nie zapisuje już do eventual-consistent KV.

Szczegółowa, bezpieczna procedura znajduje się w [docs/backend-v2-migration.md](docs/backend-v2-migration.md). Najważniejsze:
- skonfiguruj binding D1 (`DB`) i zastosuj migracje `0001` → `0002` → `0003` → `0004` → `0005` → `0006` → `0007` → `0008` → `0009`; migracja `0008` dodaje jawne `legacy_unknown` dla rekordów bez wiarygodnego źródła, a `0009` tworzy rejestr własności ról Discord i trwałą kolejkę ich nadawania/odbierania. Migracja `0009` jest przygotowana na branchu `feature/role-grant-ledger`; nie stosuj jej produkcyjnie, dopóki obsługa ledger/reconciler nie zostanie ukończona i osobno zatwierdzona.
- instalacja obsługuje jeden kanał Kick i jeden serwer Discord;
- rozpocznij od osobnego wdrożenia przygotowawczego opisanego w runbooku: `D1_ENABLED = "false"`, `MIGRATION_WRITE_FREEZE = "false"`, komplet zweryfikowanych bindingów KV/D1/DO i migracja klasy Durable Object `v1`; to wdrożenie nie przełącza danych;
- po wdrożeniu przygotowawczym odczekaj co najmniej 10 minut od utworzenia ostatniego linku OAuth przez poprzednią wersję albo unieważnij te linki i wygeneruj ponownie; stare jednorazowe stany OAuth nie są automatycznie przenoszone do DO;
- dopiero potem, w uzgodnionym oknie serwisowym, włącz `MIGRATION_WRITE_FREEZE = "true"`, wyłącz gradual deployments i potwierdź, że stare wersje Workera nie obsługują już ruchu;
- odczekaj co najmniej 2 minuty po potwierdzeniu wycofania starych wersji; sam czas nie zastępuje weryfikacji;
- wykonaj pełny globalny dry-run dopiero podczas freeze, używając jednego `preflight_id` dla wszystkich stron; wymagaj `cutover_ready = true` i zera błędów, skipów oraz duplikatów;
- wykonaj import z `?dry_run=false`, utrzymując freeze; sprawdź markery, raport, źródła `gift`, `new`, `renewal` i dane po nicku oraz ID;
- dopiero po pełnej weryfikacji i osobnej zgodzie wykonaj kontrolowane przełączenie `D1_ENABLED = "true"` oraz `MIGRATION_WRITE_FREEZE = "false"`;
- szczegółowa procedura i warunki GO/NO-GO: [docs/cutover-runbook.md](docs/cutover-runbook.md).

Nie usuwaj KV po przełączeniu — nadal przechowuje stan PKCE, jednorazowe linki i cache klucza publicznego. Tokeny właściciela są zapisywane w SQLite Durable Object. Endpoint migracyjny wymaga osobnego `ADMIN_API_SECRET`. Nie udostępniaj go botowi Discord ani nie używaj ponownie `BOT_API_SECRET`.
