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

Samo fencing w D1 nie anuluje żądania, które już dotarło do Discorda. Dlatego synchronizator musi serializować mutacje dla pary guild/user, po każdej mutacji odczytać świeży stan członka i porównać go z aktualną generacją/intencją D1. Jeśli stan się rozjechał, uruchamia kolejny reconcile zamiast oznaczać starą operację jako zakończoną.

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
