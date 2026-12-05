# Checklista wdrożenia produkcyjnego — rejestr ról Discord (PR #4)

Dokument nie wykonuje żadnej operacji. Deploy, migracja produkcyjna, zmiana sekretów i DNS wymagają osobnego, wyraźnego polecenia.

## 0. Bramka wejściowa
- [ ] GitHub Actions na aktualnym HEAD brancha: zielone (Node 24: check, test, test:webhooks, audit, test:do; Node 18.17: check, test, test:webhooks).
- [ ] PR nadal Draft; scalenie dopiero po przeglądzie człowieka.

## 1. Cloudflare Worker
- [ ] `wrangler.toml`: `D1_ENABLED`, binding `DB` wskazuje bazę produkcyjną (nie testową/stagingową).
- [ ] Binding Durable Object `OAUTH_TOKENS` i KV `SUBS_KV` obecne; `KICK_BROADCASTER_ID` zgodny z autoryzowanym kanałem.
- [ ] Wyłączone `MIGRATION_WRITE_FREEZE` dopiero po zakończonej migracji danych.

## 2. Sekrety (tylko sprawdzenie obecności, bez odczytu wartości)
- [ ] `BOT_API_SECRET` i `ADMIN_API_SECRET` ustawione i **różne** (Worker odrzuca admin, gdy są równe).
- [ ] Kick OAuth: client id/secret; Discord bot token tylko u bota (nie w Workerze).
- [ ] Brak sekretów w logach: błędy zadań ról są redagowane (Bearer/tokeny) przed zapisem.

## 3. D1 i migracje
- [ ] Backup/eksport bazy przed migracją (`wrangler d1 export`).
- [ ] Kolejność migracji do `0009_role_grants.sql` włącznie; `wrangler d1 migrations list` bez zaległości.
- [ ] Po migracji: `SELECT count(*) FROM role_grants` = 0 lub zgodne z oczekiwaniem; indeksy `idx_role_grants_*` istnieją.

## 4. Kick
- [ ] Redirect URI w aplikacji Kick = dokładnie `<origin Workera>/callback`.
- [ ] Subskrypcje webhooków zarejestrowane na `<origin>/webhook`; podpis weryfikowany kluczem publicznym Kick.

## 5. Discord
- [ ] Rola bota **powyżej** roli subskrybenta; bot ma `Manage Roles`.
- [ ] Rola subskrybenta bez uprawnień administracyjnych/moderacyjnych i nie jest zarządzana.
- [ ] Komendy zarejestrowane (`/config-rola`, `/odlacz-konto`); `/config-rola` tylko dla `ManageRoles`.

## 6. Monitoring i logi
- [ ] Alerty: rosnąca liczba wierszy `status IN ('retry','failed')`, wiersze `pending_revoke` starsze niż 10 min, błędy 5xx Workera.
- [ ] Zapytanie kontrolne: `SELECT status, count(*) FROM role_grants GROUP BY status`.
- [ ] Przegląd `audit_log` akcji `role_grant.*` i `account.unlinked` po teście.

## 7. Rollback
- [ ] Zatrzymać proces bota (zatrzymanie synchronizatora nie odbiera ról).
- [ ] Cofnąć wersję Workera (`wrangler rollback`); migracje są addytywne — nie cofać schematu.
- [ ] W razie potrzeby przywrócić D1 z backupu z kroku 3.

## 8. Test produkcyjny bez ryzyka masowych zmian
1. Wyłączyć automatyczny start bota; uruchomić jedną instancję ręcznie.
2. Testowa gildia lub testowa rola z jednym kontem testowym (nie rola produkcyjna).
3. Połącz konto → oczekuj 1 wiersza `pending_grant` → `granted` i rola na koncie testowym.
4. `/odlacz-konto` → `pending_revoke` → `revoked`, rola zdjęta.
5. Dopiero potem `/config-rola` na produkcyjną rolę. **Uwaga:** zmiana roli tworzy zadania dla wszystkich powiązanych kont; zrób to poza godzinami szczytu i obserwuj kolejkę.
6. Nie uruchamiać zbiorczego `reconcile` na produkcji bez wcześniejszego odczytu liczby wierszy, których dotknie.

## Znane ryzyka resztkowe
- Późny zapis zamrożonego workera po tym, jak inny worker zakończył revoke, jest zawężony (potwierdzenie lease tuż przed REST), ale nie wykluczony; brak okresowej weryfikacji dryfu ról.
- Lease role_grants używa zegara Workera (`Date.now()`), a webhooki/migracje zegara D1.
- Brak ścieżki usuwania `guild_configs` (scenariusz 6 nie istnieje w kodzie); przy dodaniu takiej ścieżki wymagane są revoke i unieważnienie generacji.

## Audyt OAuth/API (Etap 3) — wyniki
Potwierdzone w kodzie:
- Endpointy `/api/*` wymagają `BOT_API_SECRET` (porównanie w stałym czasie); `/api/admin/migrate-kv` i `/api/owner/start` wymagają osobnego `ADMIN_API_SECRET`.
- Metody HTTP są ograniczone per trasa; trasy POST wymagają `Content-Type: application/json`, limitu rozmiaru body i listy dozwolonych pól (nieznane pola → 400).
- `broadcaster_id` pochodzi z konfiguracji Workera, nigdy z żądania; claim, heartbeat, release-stale i zapis wyniku są ograniczone do kanału.
- OAuth Kick: PKCE (S256), jednorazowy `state` z rezerwacją i TTL 10 min, tożsamość Kick brana z tokenu po stronie serwera, nie od frontendu.
- Webhooki: podpis RSA, okno czasu ±5 min, deduplikacja po ID zdarzenia (lease), starszy webhook nie skraca ważności subskrypcji.
- Limity: `link-start` 5/10 min, `unlink` 3/10 min, `config-rola` 5/10 min na użytkownika Discord; brak dostępności limitera zwraca 503 (fail-closed).

Ryzyka resztkowe (bez zmian w kodzie):
- Brak limitu prób dla odrzuconych (401) żądań z błędnym sekretem; akceptowalne przy sekrecie o wysokiej entropii, ale warto dodać regułę WAF/Rate Limiting Cloudflare na `/api/*`.
- Link `/authorize?link_token=…` jest nośnikiem: osoba, która go otworzy i zaloguje się na Kick, zostanie powiązana z kontem Discord właściciela linku. Link jest zwracany tylko wywołującemu (efemerycznie) i działa raz przez 10 min; nie udostępniać go nikomu.
- Przejęcie `BOT_API_SECRET` daje pełną kontrolę nad kolejką ról; rotować po każdym podejrzeniu wycieku.
- Google OAuth nie występuje w tym kodzie (brak logowania strony na tym branchu), więc nie był audytowany.

## Testy integracyjne (Etap 4)
`test/role-lifecycle.integration.test.js` uruchamia prawdziwe migracje i `d1-repository.js` na SQLite (`node:sqlite`) z prawdziwym runnerem; Discord i weryfikacja subskrypcji są atrapami z wstrzykiwaniem awarii. Testy pomijają się na Node < 22.5 (job Node 18). Adapter D1 → SQLite to `test/sqlite-d1-shim.js`; różnice względem prawdziwego D1 (np. brak sieci, inna implementacja limitów) pozostają, dlatego test na prawdziwym D1 w CI nadal obowiązuje.
