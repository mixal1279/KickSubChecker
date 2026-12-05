# Trwały rejestr ról Discord

## Zakres

Migracja `0009_role_grants.sql` dodaje trwały rejestr operacji ról. Rekord jest izolowany przez `broadcaster_id`, `guild_id`, `discord_user_id`, stabilny `kick_user_id` i `role_id`. Nick Kick nie jest kluczem tożsamości. Rekordy nie są usuwane po odłączeniu konta ani po odebraniu roli. FK do `channels` używa `ON DELETE RESTRICT`, więc usunięcie kanału nie może skasować oczekującego revoke ani historii grantów.

## Stany

- `pending_grant`: trwałe żądanie nadania roli.
- `granted`: nadanie potwierdzone świeżym odczytem Discord REST.
- `pending_revoke`: trwałe żądanie odebrania roli.
- `revoked`: brak roli potwierdzony świeżym odczytem Discord REST.
- `retry`: operacja przejściowo nieudana lub wynik mutacji niejednoznaczny; czeka do `next_retry_at_ms`.
- `failed`: błąd trwały wymagający interwencji (np. brak uprawnień, usunięta rola).

`desired_state` jest intencją autorytatywną (`grant` albo `revoke`), a `operation_generation` rośnie przy każdej nowej decyzji. Stare zadanie musi ponownie odczytać generację i intencję przed mutacją oraz po mutacji. Lease z tokenem i terminem ważności pozwala odzyskać zadanie po restarcie; wygaśnięty lease nie oznacza zakończenia operacji.

## Idempotencja i kolejność

Unikalność obejmuje pełną tożsamość nadania w konkretnym serwerze. Relink A→B zachowuje rekord A z intencją revoke i tworzy/aktualizuje oddzielny rekord B. Dzięki temu starego zadania A nie da się pomylić z nowym grantem B. Żadna operacja nie może uznać timeoutu za sukces bez świeżego odczytu członka z Discord REST.

Gdy nowsza decyzja zmienia `desired_state`, reconciler zwiększa generację, ale zachowuje aktywny lease aż stary worker potwierdzi wynik i zwolni przestarzały lease. Dzięki temu kolejny worker nie rozpocznie drugiej mutacji tej samej pary guild/user równolegle. Samo fencing w D1 nie anuluje żądania, które już dotarło do Discorda. Dlatego synchronizator serializuje mutacje dla pary guild/user, po każdej mutacji wykonuje świeży odczyt Discord REST i targeted reconcile dla tej pary. Zapis wyniku wymaga nadal zgodnej generacji i lease. Konflikt 409 oznacza, że nowsza decyzja wygrała: kolejka jest odczytywana ponownie od początku, z limitem restartów w jednym przebiegu. Globalny reconcile jest wykonywany na początku przebiegu; po mutacji nie skanujemy wszystkich kont. Gdy 5xx/timeout pozostawia wynik mutacji niejednoznaczny, wynik retry zachowuje lease przez 120 sekund. Lease blokuje inne operacje tej samej pary guild/user; nowe generacje nie czyszczą aktywnego lease. Po potwierdzonej mutacji, gdy wynik jest już niejednoznaczny tylko z powodu nowszej generacji, endpoint release-stale zwalnia stary lease i zapisuje osobny wpis audytu. Bot planuje ponowny przebieg po oknie kwarantanny.

## Retry

Błędy 429 respektują `Retry-After`. Timeout i 5xx przechodzą do retry z exponential backoff i jitter. 403, brak `Manage Roles`, brak roli oraz brak dostępu do serwera są błędami trwałymi i wymagają naprawy konfiguracji. `Unknown Member` oznacza, że członek opuścił serwer; rekord pozostaje do późniejszego reconcile po ponownym dołączeniu.

## Prywatność

Tabela nie przechowuje tokenów OAuth, sekretów ani nicków jako identyfikatora. `last_error` powinien zawierać krótki, zredagowany opis błędu bez nagłówków autoryzacji i payloadów sekretów.

## Bezpieczne wdrożenie

1. Skonfigurować rolę per serwer przez `/config-rola`; komenda zapisuje `guild_configs` przez autoryzowany endpoint Worker/D1. Tryb legacy obsługuje tylko jeden serwer.
2. Wykonać backup D1 i sprawdzić środowisko docelowe.
3. Zastosować migracje 0001–0009 na bazie staging/test.
4. Uruchomić testy migracji, relinku, odłączania i współbieżności.
5. Nie uruchamiać `wrangler deploy` ani migracji produkcyjnej w ramach tej pracy.
6. Rollback: zatrzymać nowy synchronizator, upewnić się że nie ma aktywnych lease, zachować eksport tabeli `role_grants`, a następnie odtworzyć backup bazy. Nie usuwać tabeli z żywymi zadaniami revoke — mogłoby to odtworzyć osierocone role.


## Konfiguracja serwerów i odłączanie

- /config-rola wymaga Manage Roles, sprawdza pozycję roli względem najwyższej roli bota i zapisuje konfigurację dla bieżącego serwera przez POST /api/guild-config/role.
- Konfiguracja D1 jest kluczem (broadcaster_id, guild_id). Bot może obsługiwać wiele serwerów; tryb legacy KV nadal obsługuje jeden serwer.
- `/odlacz-konto` pokazuje prywatne potwierdzenie. Tylko użytkownik, który wywołał komendę, może kliknąć przycisk. Po potwierdzeniu bot wysyła `actor_id` i `discord_id`; Worker wymaga poprawnych identyfikatorów Discord i odrzuca żądanie, jeśli nie są identyczne. To endpoint samoobsługowy, nie administracyjne odłączanie cudzych kont.
- Worker wymaga BOT_API_SECRET, waliduje ID i wykonuje jedną transakcję D1: zapisuje pending_revoke, usuwa account_links i dodaje account.unlinked do audit_log. Sukces endpointu oznacza zapis trwałej intencji, a nie potwierdzenie, że Discord już odebrał rolę.
- Nie kasuj wiersza role_grants po unlinku. revoked_at_ms jest ustawiany dopiero po świeżym potwierdzeniu braku roli w Discord REST.

## Przebieg synchronizacji

1. Po starcie i cyklicznie bot pyta Worker o trwałą kolejkę; pobiera ją stronicami po 50 rekordów.
2. Worker atomowo przejmuje zadanie z tokenem lease i generacją.
3. Bot pobiera serwer, rolę, swoje uprawnienia oraz świeży obiekt członka.
4. Przed grantem sprawdza aktualny link Discord–Kick po stabilnym Kick User ID oraz wiarygodny status subskrypcji.
5. Wykonuje mutację tylko wtedy, gdy świeży stan Discord wymaga zmiany.
6. Po mutacji ponownie pobiera członka, sprawdza stan roli i wykonuje targeted reconcile.
7. Worker zapisuje wynik tylko wtedy, gdy generacja i lease nadal należą do tego zadania. W tym samym batchu D1 powstaje wpis audit_log: role_grant.granted, role_grant.revoked, role_grant.retry albo role_grant.failed. Warunek audytu jest fenced tym samym tokenem i generacją, więc spóźniona odpowiedź nie tworzy fałszywego wpisu. Stare zadanie dostaje 409 i nie może zatwierdzić nowszego stanu.
8. guildMemberAdd budzi granty dla ponownie dołączającego użytkownika; nie odtwarza revoke dla starych tożsamości Kick.

## Runbook awarii Discord API

| Objaw | Zachowanie systemu | Działanie operatora |
|---|---|---|
| 429 | Retry-After trafia do harmonogramu ponowień | Nie uruchamiaj ręcznie kolejnych synchronizacji; poczekaj |
| 5xx / timeout | Świeży odczyt REST; niejednoznaczny wynik trafia do retry z 120-sekundową kwarantanną lease | Sprawdź status Discord API i logi, pozostaw kolejkę |
| 403 / brak Manage Roles | failed, bez agresywnego retry | Przywróć uprawnienie i hierarchię ról, następnie ręcznie wznowij rekord |
| Rola usunięta | failed, bez automatycznego tworzenia innej roli | Utwórz nową rolę i ustaw ją przez /config-rola; stary revoke pozostaje widoczny |
| Unknown Member przy revoke | Nieobecność członka potwierdza brak roli; revoke może przejść do revoked | Po ponownym dołączeniu sprawdź grant dla aktualnego linku |
| Unknown Member przy grant | Grant pozostaje w retry | Poczekaj na guildMemberAdd lub kolejną synchronizację |
| Unknown Guild | Operacja zatrzymana jako błąd trwały | Sprawdź, czy bot nadal jest na serwerze; nie usuwaj rekordu |

## Retry i ręczna naprawa

- retry jest automatycznie pobierany po next_retry_at_ms; backoff rośnie wykładniczo z jitterem. 429 respektuje Retry-After.
- failed nie jest automatycznie ponawiany. Najpierw usuń przyczynę: uprawnienia, hierarchię, brakującą rolę lub dostęp do serwera.
- Przed ręcznym wznowieniem sprawdź broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id, desired_state, operation_generation i świeży stan subskrypcji.
- Ręczne wznowienie wykonuj jako atomowy batch D1: zmień failed na pending_grant albo pending_revoke zgodnie z desired_state, zwiększ operation_generation, wyzeruj attempt_count i next_retry_at_ms, wyczyść lease i last_error, a w tym samym batchu dodaj wpis role_grant.manual_retry do audit_log.
- Nie zmieniaj desired_state ręcznie na podstawie nicku Kick. Nie czyść aktywnego lease ręcznie. Nie wstawiaj granted ani revoked bez potwierdzenia świeżym Discord REST.
- Po wznowieniu uruchom /sprawdz-teraz i zweryfikuj wynik oraz nowy wpis audytu.

## Kontrola diagnostyczna

Odczyt oczekujących i problematycznych operacji wykonuj z ograniczeniem do konkretnego kanału i paginacją:

    SELECT id, guild_id, discord_user_id, kick_user_id, role_id,
           status, desired_state, operation_generation, attempt_count,
           next_retry_at_ms, last_error, updated_at_ms
    FROM role_grants
    WHERE broadcaster_id = ?
      AND status IN ('pending_grant', 'pending_revoke', 'retry', 'failed')
    ORDER BY id
    LIMIT 100;

Nie umieszczaj tokenów OAuth, BOT_API_SECRET, pełnych nagłówków autoryzacji ani surowych payloadów w last_error lub audit_log.

## Rollback

1. Zatrzymaj synchronizator bota, aby nie wykonywał nowych mutacji.
2. Poczekaj na zakończenie aktywnych lease lub ich wygaśnięcie; zweryfikuj zadania z niejednoznacznym wynikiem przez świeży odczyt Discord REST.
3. Zachowaj eksport role_grants i audit_log razem z kopią D1.
4. Przywróć poprzednią wersję aplikacji tylko z wyłączoną synchronizacją ról. Stary synchronizator nie może dostać szansy na nadanie roli według nieaktualnego modelu.
5. Nie usuwaj migracji 0009 ani tabeli role_grants, dopóki wszystkie wymagane revoke nie są potwierdzone. Odtworzenie backupu sprzed revoke może ponownie osierocić role.

## Granica zaufania autoryzacji Discord

- Discord Gateway jest źródłem uwierzytelnionych interakcji dla procesu bota. Bot sprawdza `interaction.memberPermissions` przed obsługą `/config-rola` i `/sprawdz-teraz`.
- `/config-rola` dodatkowo sprawdza, czy sam bot ma `ManageRoles`, czy wybrana rola jest poniżej najwyższej roli bota i użytkownika konfigurującego (wyjątek: właściciel serwera), oraz blokuje role `@everyone`, zarządzane i zawierające uprawnienia administracyjne/moderacyjne, zarządzanie ekspresjami serwera, tworzenie zaproszeń lub masowe wzmianki `@everyone`/`@here`. Synchronizator ponawia kontrolę uprawnienia i hierarchii przed każdą mutacją; grant jest blokowany, jeśli uprawnienia roli zmienią się po konfiguracji, ale revoke nadal jest dozwolony.
- Worker autoryzuje wywołania bota przez `BOT_API_SECRET`. `actor_id` w `/api/guild-config/role` jest zaufaną deklaracją procesu bota używaną do audytu i limitowania, a nie samodzielnym dowodem uprawnień Discord.
- `BOT_API_SECRET` musi pozostać wyłącznie w procesie bota i Workerze. Nie wolno umieszczać go w przeglądarce, frontendzie ani aplikacji użytkownika.
