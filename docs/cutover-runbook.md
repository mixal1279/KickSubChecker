# KickSubChecker — runbook przygotowania cutoveru KV → D1

**Status:** dokument przygotowawczy. Żaden krok produkcyjny opisany niżej nie został wykonany.  
**Zakres:** jedna instalacja, jeden kanał Kick, jeden serwer Discord.  
**Ograniczenia obowiązujące podczas przygotowania:** bez deployu, bez zmiany produkcyjnego `D1_ENABLED`, bez migracji produkcyjnych danych, bez zapisów do produkcyjnego KV/D1, bez prawdziwych operacji webhooków Kick i bez merge PR.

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

## 3. Dry-run migratora

Dry-run jest tylko odczytowy względem KV i D1. Wykonuje jednak autoryzowane zapytanie odczytowe do Kick w celu potwierdzenia tożsamości właściciela. Wymaga ważnego access tokena — jeśli token jest nieważny, zatrzymać się i nie przechodzić do importu.

Endpoint: `POST /api/admin/migrate-kv`. Domyślna wartość to `dry_run=true`; używać wyłącznie `ADMIN_API_SECRET`.

Dry-run jest stronicowany:
- jedna strona sprawdza maksymalnie 12 powiązań i 12 subskrypcji;
- kontynuować, przekazując zwrócone `links_cursor` i `subscriptions_cursor`;
- gdy dana część jest ukończona, przekazać odpowiednio `links_done=true` lub `subscriptions_done=true`;
- kontynuować aż `links_complete=true` i `subscriptions_complete=true` (oraz brak kolejnej strony);
- zapisać każdy raport i zsumować liczniki z kolejnych stron.

Przykładowe wywołanie pierwszej strony (nie uruchomiono go):

```bash
curl --fail-with-body -X POST "$WORKER_URL/api/admin/migrate-kv?dry_run=true" \
  -H "Authorization: Bearer $ADMIN_API_SECRET"
```

Przy kolejnych stronach dodać wyłącznie cursory i flagi zwrócone przez poprzednią odpowiedź. Nie wymyślać ani nie modyfikować cursorów ręcznie.

Ważne ograniczenia raportu: kontrola duplikatów dry-run ma zakres bieżącej strony (`duplicate_check_scope=current_page`), a tablica `errors` obejmuje tylko bieżące żądanie. Nie jest to globalny dowód braku konfliktów ani kompletny raport błędów z całego skanu. Ograniczenia UNIQUE mogą wykryć konflikt dopiero podczas importu. **Wykonaj pełny dry-run ponownie po włączeniu freeze i odczekaniu na zakończenie wcześniejszych żądań.** Tylko ten drugi przebieg opisuje zamrożony zbiór danych, który będzie importowany.

**Warunki akceptacji dry-run:**
- [ ] broadcaster ID jest zgodny;
- [ ] wszystkie strony obu zbiorów zostały sprawdzone;
- [ ] brak błędów walidacji;
- [ ] wszystkie rekordy niepoprawne, pominięte i konfliktowe mają wyjaśnioną przyczynę;
- [ ] liczby rekordów są wiarygodne i zapisane w protokole;
- [ ] brak prób automatycznego przypisania ID na podstawie niejednoznacznego nicku;
- [ ] token właściciela ma wystarczający zapas ważności na planowane okno operacyjne.

Jeśli dry-run wykryje konflikt, nie próbować „naprawiać” go przez ręczne zmiany produkcyjnego KV/D1. Zatrzymać się i przygotować osobną, zatwierdzoną korektę.

## 4. Freeze i import — procedura przyszła, wymaga osobnej zgody

Poniższe kroki są instrukcją na przyszłość. **Nie zostały wykonane.** Samo „przejdźmy” do przygotowania dokumentacji nie jest zgodą na produkcyjny cutover.

1. Zaplanować okno serwisowe i poinformować użytkowników o krótkiej niedostępności operacji zapisu.
2. Włączyć `MIGRATION_WRITE_FREEZE=true` i wdrożyć konfigurację freeze. Freeze blokuje webhooki, callbacki OAuth, tworzenie nowych linków i rejestrację eventów kodem 503; odczyty mogą pozostać dostępne.
3. Odczekać co najmniej 2 minuty od wdrożenia freeze, aby zakończyły się żądania rozpoczęte na poprzedniej wersji. Nie skracać tego czasu.
4. Utrzymać freeze przez cały import. Import wymaga `MIGRATION_WRITE_FREEZE=true`; endpoint odrzuca import bez aktywnego freeze.
5. Po freeze i odczekaniu ponownie wykonać **pełny dry-run wszystkich stron**. Zsumować liczniki z odpowiedzi i zachować raport każdej strony. Nie zdejmować freeze między stronami.
6. **P1 jest naprawiony i ma zielone CI. Produkcyjny cutover nadal ma status NO-GO do czasu jawnego zaakceptowania pozostałych ograniczeń dry-run i osobnej zgody użytkownika.** Migrator nie może zapisać `phase=completed`, zakończyć `migration_runs` ani ustawić latcha, jeśli `links_skipped`, `links_conflicts`, `subscriptions_skipped` lub utrwalone błędy są niezerowe.
7. Gdy pełny skan wykryje problem, endpoint zwraca HTTP 409 z `blocked=true` i `needs_rescan=true`, zapisuje raport błędów w `counts_json` (maksymalnie 50 szczegółów; `errors_truncated=true` także blokuje cutover), wraca do początku fazy `links` i zachowuje istniejące markery idempotencji. Po poprawie źródeł w KV ponawianie endpointu rozpoczyna pełny rescan. Nie kasować markerów ani nie naprawiać ręcznie D1.
8. Dry-run nadal wykrywa duplikaty tylko w bieżącej stronie, a szczegóły błędów i liczniki są stronicowane. Nie traktować ostatniej odpowiedzi jako globalnego dowodu braku duplikatów ani błędów. Zachować i agregować raporty wszystkich stron. UNIQUE w D1 wykrywa konflikty podczas importu, a migrator blokuje wtedy cutover.
9. Dopiero po zielonym CI dla dokładnego SHA, zamknięciu lub zaakceptowaniu pozostałych ograniczeń audytu i osobnej zgodzie użytkownika można uruchamiać `POST /api/admin/migrate-kv?dry_run=false` z `ADMIN_API_SECRET`. Jedno żądanie przetwarza ograniczoną porcję (maksymalnie 16 kluczy KV). Powtarzać wywołanie bez cursorów dry-run, aż odpowiedź zwróci `complete=true` i wszystkie liczniki pominięć/konfliktów będą równe zero.
10. Zachować pełne odpowiedzi, checkpointy, liczniki, konflikty i błędy. Nie resetować `migration_runs` ani `migration_items` ręcznie.
11. Po ukończeniu importu migrator powinien weryfikować liczbę trwałych markerów i dane docelowe, a następnie zapisać nieodwracalny latch D1 w SQLite Durable Object oraz globalny rejestr instalacji. Dopiero potem zapisuje pomocniczy marker KV.
12. Jeśli import nie dojdzie do końca lub wykryje jakiekolwiek niezaakceptowane pominięcie/konflikt, utrzymać freeze. Nie wznawiać zapisów KV i nie ustawiać `D1_ENABLED=false` jako „rollbacku”. Najpierw ustalić dokładny stan checkpointów, lease, markerów i latchy.
13. Po potwierdzeniu kompletności wykonać jedno kontrolowane przełączenie: `D1_ENABLED=true` oraz `MIGRATION_WRITE_FREEZE=false`. Nie zdejmować freeze wcześniej i nie rozdzielać tych zmian na niekontrolowane etapy.
14. Po przełączeniu Worker wymaga zgodnego latcha/rejestru DO. Brak bindingu, niezgodny kanał lub niekompletny stan blokuje ruch fail-closed — nie wolno obchodzić tej ochrony.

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

Nie wykonywać prawdziwych operacji webhooków Kick, ponownej rejestracji eventów ani testowych subskrypcji w ramach tego runbooka bez osobnej zgody. W repozytorium istnieje kontrola identyfikatora subskrypcji webhooka; dokumentacja wskazuje, że po wdrożeniu odpowiedniej zmiany może być wymagana ponowna rejestracja eventów. To osobny punkt decyzyjny, którego nie wolno wykonać po cichu.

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

- PR #1: otwarty, niescalony.
- HEAD: aktualny tip gałęzi PR #1; sprawdzać dokładny SHA bezpośrednio w PR przed dalszym działaniem.
- Ostatni pełny CI dla kodowego SHA `ae37cf93e112afa648b401e92cdccc73ec396a95`: [run 46077111467](https://github.com/mixal1279/KickSubChecker/actions/runs/46077111467) — PASS na Node 24 i Node 18.17, syntetyczne webhooki PASS, workerd PASS, `npm audit` 0 podatności. Późniejsze commity w tej serii zmieniają wyłącznie dokumentację.
- P1: poprawka kodu i regresje zweryfikowane zielonym CI; nie ma zgody na produkcyjny cutover.
- Staging: niedostępny i nieuruchamiany.
- Produkcyjny deploy / migracja / zmiana `D1_ENABLED`: niewykonane.
- Prawdziwe operacje webhooków Kick: niewykonane.
- KV i D1: niezmieniane przez tę pracę.

Ten dokument nie stanowi zgody na cutover. Produkcyjna operacja wymaga osobnej, jawnej decyzji.
