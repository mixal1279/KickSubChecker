# ARCHIWUM — staging Cloudflare (nieużywany)

**Status na 2026-11-27: staging nie jest częścią planu wdrożenia i nie wolno wykonywać poleceń z historycznych instrukcji poniżej.** Użytkownik nie ma dostępnego osobnego środowiska staging i nie będzie go tworzył. Testy lokalne oraz `workerd` nie są testami stagingowymi.

Ten plik zachowano wyłącznie jako historyczny zapis wcześniejszych prac konfiguracyjnych. Wzmianki o nazwach Workerów, D1, KV, URL-ach i identyfikatorach zasobów nie potwierdzają, że środowisko jest obecnie wdrożone, dostępne lub gotowe do testów. Nie należy:
- uruchamiać `wrangler deploy --config wrangler.staging.toml`;
- wykonywać migracji D1 ani testów OAuth/webhooków na tych zasobach;
- kopiować danych, tokenów ani sekretów produkcyjnych;
- przedstawiać lokalnego runtime jako testu stagingowego.

## Aktualny sposób weryfikacji

- CI Node 18.17 i Node 24.
- Syntetyczne fixture'y webhooków.
- Dedykowana testowa D1 używana wyłącznie przez zabezpieczone testy integracyjne.
- Lokalny runtime `workerd` dla Durable Objects i SQLite.

Wyniki tych testów są raportowane osobno. Żaden z nich nie jest stagingiem ani nie zastępuje testu wdrożonego namespace Cloudflare.

**Produkcja pozostaje niezmieniona:** nie wykonano deployu, migracji produkcyjnej, zmiany `D1_ENABLED` ani operacji na produkcyjnym KV/D1 w ramach audytu migratora.
