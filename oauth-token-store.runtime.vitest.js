import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function utworzStub(nazwa) {
  return env.OAUTH_TOKENS.getByName(`test-${nazwa}-${crypto.randomUUID()}`);
}

describe("OAuthTokenStore — runtime workerd i SQLite", () => {
  it("inicjalizuje wszystkie tabele SQLite w nowej instancji", async () => {
    const stub = utworzStub("schema");

    const tabele = await runInDurableObject(stub, (_instancja, stan) =>
      stan.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      ).toArray().map((wpis) => wpis.name));

    expect(tabele).toEqual([
      "cutover_registry",
      "cutover_state",
      "kv_webhook_events",
      "migration_preflight_ids",
      "migration_preflight_sessions",
      "oauth_committed_generation",
      "oauth_credentials",
      "oauth_generation",
      "oauth_locks",
      "oauth_tokens",
      "request_rate_limits",
    ]);
    await expect(stub.pobierzTokeny()).resolves.toBeNull();
    await expect(stub.pobierzGlobalnyStanCutoveru()).resolves.toBeNull();
  });

  it("wykrywa duplikaty Discord/Kick ID między stronami i zachowuje globalny raport", async () => {
    const stub = utworzStub("migration-preflight");
    const broadcasterId = "123456789";
    const session = await stub.utworzPreflightMigracji({ broadcasterId });
    const pierwsza = await stub.zapiszStronePreflightMigracji({
      broadcasterId, sessionId: session.session_id, kind: "links",
      inputCursor: null, nextCursor: "page-2", complete: false,
      summary: { seen: 1, valid: 1, skipped: 0, errors: [] },
      identifiers: [{
        source_key: "link:discord:12345678901234567",
        discord_user_id: "12345678901234567", kick_user_id: "987654321",
      }],
    });
    expect(pierwsza.status).toBe("ok");

    const druga = await stub.zapiszStronePreflightMigracji({
      broadcasterId, sessionId: session.session_id, kind: "links",
      inputCursor: "page-2", nextCursor: null, complete: true,
      summary: { seen: 1, valid: 1, skipped: 0, errors: [] },
      identifiers: [{
        source_key: "link:discord:12345678901234568",
        discord_user_id: "12345678901234568", kick_user_id: "987654321",
      }],
    });
    expect(druga.status).toBe("ok");
    expect(druga.duplicates).toBe(1);
    expect(druga.state.counts).toMatchObject({
      links_seen: 2, links_valid: 1, links_skipped: 1, links_duplicates: 1,
    });
    expect(druga.state.counts.errors).toEqual([{
      type: "link", key: "link:discord:12345678901234568", reason: "duplicate_kick_id",
    }]);

    await stub.zapiszStronePreflightMigracji({
      broadcasterId, sessionId: session.session_id, kind: "subscriptions",
      inputCursor: null, nextCursor: null, complete: true,
      summary: { seen: 0, valid: 0, skipped: 0, errors: [] },
      identifiers: [],
    });
    const finalState = await stub.pobierzPreflightMigracji({
      broadcasterId, sessionId: session.session_id,
    });
    expect(finalState.complete).toBe(true);
    expect(finalState.counts.links_duplicates).toBe(1);
  });

  it("odrzuca równoległą stronę preflightu ze starym kursorem", async () => {
    const stub = utworzStub("migration-preflight-race");
    const broadcasterId = "123456789";
    const session = await stub.utworzPreflightMigracji({ broadcasterId });
    const page = (kickId) => stub.zapiszStronePreflightMigracji({
      broadcasterId, sessionId: session.session_id, kind: "links",
      inputCursor: null, nextCursor: "next", complete: false,
      summary: { seen: 1, valid: 1, skipped: 0, errors: [] },
      identifiers: [{
        source_key: `link:discord:${kickId.padStart(17, "1")}`,
        discord_user_id: kickId.padStart(17, "1"), kick_user_id: kickId,
      }],
    });
    const results = await Promise.all([page("987654321"), page("987654322")]);
    expect(results.filter((result) => result.status === "ok")).toHaveLength(1);
    expect(results.filter((result) => result.status === "cursor_conflict")).toHaveLength(1);
  });

  it("wycofuje wszystkie zapisy transakcji po wyjątku", async () => {
    const stub = utworzStub("rollback");

    const blad = await runInDurableObject(stub, (_instancja, stan) => {
      try {
        stan.storage.transactionSync(() => {
          stan.storage.sql.exec(
            "INSERT INTO cutover_registry (id, broadcaster_id, backend) VALUES (1, ?, 'd1')",
            "123456",
          );
          throw new Error("symulowany błąd transakcji");
        });
        return null;
      } catch (error) {
        return error.message;
      }
    });

    expect(blad).toBe("symulowany błąd transakcji");
    await expect(stub.pobierzGlobalnyStanCutoveru()).resolves.toBeNull();
  });

  it("przy równoległych próbach przyznaje tylko jedną blokadę", async () => {
    const stub = utworzStub("concurrency");

    const wyniki = await Promise.all(
      Array.from({ length: 24 }, () => stub.zarezerwujBlokade("odswiezanie", 30_000)),
    );

    expect(wyniki.filter(Boolean)).toHaveLength(1);
    expect(wyniki.filter((wynik) => wynik === null)).toHaveLength(23);
  });

  it("utrzymuje wyłączność jednorazowego tokena przy równoległych rezerwacjach", async () => {
    const stub = utworzStub("token-race");
    const token = `tok_${crypto.randomUUID().replaceAll("-", "")}`;
    const dane = { broadcaster_id: "123456", state: "wartosc-testowa" };

    await stub.zapisz(token, "oauth-state", dane, Date.now() + 60_000);
    const rezerwacje = await Promise.all(
      Array.from({ length: 20 }, () => stub.zarezerwuj(token, "oauth-state", 30_000)),
    );

    const udane = rezerwacje.filter(Boolean);
    expect(udane).toHaveLength(1);
    expect(udane[0].dane).toEqual(dane);
    expect(await stub.zarezerwuj(token, "oauth-state", 30_000)).toBeNull();
  });

  it("inicjalizuje tokeny właściciela bez nadpisywania istniejących poświadczeń", async () => {
    const stub = utworzStub("owner-init");
    const pierwsze = {
      access_token: "access-pierwszy",
      refresh_token: "refresh-pierwszy",
      expires_at: Date.now() + 60_000,
    };
    const drugie = {
      access_token: "access-drugi",
      refresh_token: "refresh-drugi",
      expires_at: Date.now() + 120_000,
    };

    await expect(stub.zainicjujTokeny(pierwsze)).resolves.toEqual(pierwsze);
    await expect(stub.zainicjujTokeny(drugie)).resolves.toEqual(pierwsze);
    await expect(stub.pobierzTokeny()).resolves.toEqual(pierwsze);
  });

  it("rotuje token właściciela tylko z aktywną blokadą i zgodnym refresh tokenem", async () => {
    const stub = utworzStub("owner-refresh");
    const obecne = {
      access_token: "access-stary",
      refresh_token: "refresh-stary",
      expires_at: Date.now() + 60_000,
    };
    const nowe = {
      access_token: "access-nowy",
      refresh_token: "refresh-nowy",
      expires_at: Date.now() + 120_000,
    };

    await stub.zainicjujTokeny(obecne);
    await expect(
      stub.zapiszOdswiezoneTokeny(nowe, "nieistniejaca-blokada", obecne.refresh_token),
    ).resolves.toBe(false);

    const blokada = await stub.zarezerwujBlokade("broadcaster", 30_000);
    expect(blokada).toEqual(expect.any(String));
    await expect(
      stub.zapiszOdswiezoneTokeny(nowe, blokada, "nieaktualny-refresh"),
    ).resolves.toBe(false);
    await expect(stub.pobierzTokeny()).resolves.toEqual(obecne);

    await expect(
      stub.zapiszOdswiezoneTokeny(nowe, blokada, obecne.refresh_token),
    ).resolves.toBe(true);
    await expect(stub.pobierzTokeny()).resolves.toEqual(nowe);
  });

  it("niezmiennie wiąże rejestr instalacji z jednym kanałem", async () => {
    const stub = utworzStub("registry");

    await expect(stub.oznaczGlobalnyCutoverD1("123456")).resolves.toBe(true);
    await expect(stub.oznaczGlobalnyCutoverD1("123456")).resolves.toBe(true);
    await expect(stub.pobierzGlobalnyStanCutoveru()).resolves.toEqual({
      broadcaster_id: "123456",
      backend: "d1",
    });
    const blad = await runInDurableObject(stub, async (instancja) => {
      try {
        await instancja.oznaczGlobalnyCutoverD1("654321");
        return null;
      } catch (error) {
        return error.message;
      }
    });
    expect(blad).toBe("Rejestr cutoveru jest trwale przypisany do innego kanału Kick.");
  });

  it("po przerwaniu między rejestrem i latchem pozwala bezpiecznie dokończyć zapis", async () => {
    const stub = utworzStub("cutover-retry");

    await stub.oznaczGlobalnyCutoverD1("123456");
    expect(await stub.pobierzGlobalnyStanCutoveru()).toEqual({
      broadcaster_id: "123456",
      backend: "d1",
    });
    await expect(stub.pobierzStanCutoveru("123456")).resolves.toBeNull();

    await expect(stub.oznaczCutoverD1("123456")).resolves.toBe(true);
    await expect(stub.oznaczCutoverD1("123456")).resolves.toBe(true);
    await expect(stub.pobierzStanCutoveru("123456")).resolves.toBe("d1");
  });

  it("zachowuje dane SQLite po evikcji i ponownym uruchomieniu obiektu", async () => {
    const stub = utworzStub("eviction");

    await stub.oznaczGlobalnyCutoverD1("123456");
    await stub.oznaczCutoverD1("123456");
    await evictDurableObject(stub);

    await expect(stub.pobierzGlobalnyStanCutoveru()).resolves.toEqual({
      broadcaster_id: "123456",
      backend: "d1",
    });
    await expect(stub.pobierzStanCutoveru("123456")).resolves.toBe("d1");
  });

  it("izoluje latch kanału pomiędzy różnymi nazwami Durable Object", async () => {
    const pierwszy = env.OAUTH_TOKENS.getByName(`cutover-test-a-${crypto.randomUUID()}`);
    const drugi = env.OAUTH_TOKENS.getByName(`cutover-test-b-${crypto.randomUUID()}`);

    await pierwszy.oznaczCutoverD1("111111");

    await expect(pierwszy.pobierzStanCutoveru("111111")).resolves.toBe("d1");
    await expect(drugi.pobierzStanCutoveru("222222")).resolves.toBeNull();
  });


  it("atomowo przejmuje tylko jedną równoległą dostawę webhooka KV", async () => {
    const stub = utworzStub("kv-webhook-race");
    const eventId = "01TESTEVENT0000000000000001";
    const wyniki = await Promise.all(
      Array.from({ length: 24 }, () => stub.przejmijWebhookKV({
        eventId,
        eventType: "channel.subscription.new",
      })),
    );

    expect(wyniki.filter((wynik) => wynik.status === "acquired")).toHaveLength(1);
    expect(wyniki.filter((wynik) => wynik.status === "processing")).toHaveLength(23);
    const lease = wyniki.find((wynik) => wynik.status === "acquired").leaseToken;
    await expect(stub.zakonczWebhookKV({ eventId, leaseToken: "nie-ten-lease" })).resolves.toBe(false);
    await expect(stub.zakonczWebhookKV({ eventId, leaseToken: lease })).resolves.toBe(true);
    await expect(stub.przejmijWebhookKV({
      eventId,
      eventType: "channel.subscription.new",
    })).resolves.toEqual({ status: "processed" });
  });

  it("serializuje różne webhooki KV jednego kanału", async () => {
    const stub = utworzStub("kv-webhook-channel-lock");
    const first = await stub.przejmijWebhookKV({
      eventId: "01TESTEVENT0000000000000101",
      eventType: "channel.subscription.renewal",
    });
    expect(first.status).toBe("acquired");

    await expect(stub.przejmijWebhookKV({
      eventId: "01TESTEVENT0000000000000102",
      eventType: "channel.subscription.new",
    })).resolves.toEqual({ status: "processing" });

    await expect(stub.zakonczWebhookKV({
      eventId: "01TESTEVENT0000000000000101",
      leaseToken: first.leaseToken,
    })).resolves.toBe(true);

    const retry = await stub.przejmijWebhookKV({
      eventId: "01TESTEVENT0000000000000102",
      eventType: "channel.subscription.new",
    });
    expect(retry.status).toBe("acquired");
    await expect(stub.zakonczWebhookKV({
      eventId: "01TESTEVENT0000000000000102",
      leaseToken: retry.leaseToken,
    })).resolves.toBe(true);
  });

  it("po awarii pozwala ponowić webhook, ale stary lease nie może go sfinalizować", async () => {
    const stub = utworzStub("kv-webhook-retry");
    const eventId = "01TESTEVENT0000000000000002";
    const pierwsze = await stub.przejmijWebhookKV({
      eventId,
      eventType: "channel.subscription.renewal",
    });
    expect(pierwsze.status).toBe("acquired");
    await expect(stub.oznaczWebhookKVNieudany({
      eventId,
      leaseToken: pierwsze.leaseToken,
    })).resolves.toBe(true);

    const drugie = await stub.przejmijWebhookKV({
      eventId,
      eventType: "channel.subscription.renewal",
    });
    expect(drugie.status).toBe("acquired");
    expect(drugie.leaseToken).not.toBe(pierwsze.leaseToken);
    await expect(stub.zakonczWebhookKV({
      eventId,
      leaseToken: pierwsze.leaseToken,
    })).resolves.toBe(false);
    await expect(stub.zakonczWebhookKV({
      eventId,
      leaseToken: drugie.leaseToken,
    })).resolves.toBe(true);
  });

  it("odrzuca ponowne użycie ID webhooka dla innego typu eventu", async () => {
    const stub = utworzStub("kv-webhook-type");
    const eventId = "01TESTEVENT0000000000000003";
    const claim = await stub.przejmijWebhookKV({
      eventId,
      eventType: "channel.subscription.new",
    });
    expect(claim.status).toBe("acquired");
    await expect(stub.przejmijWebhookKV({
      eventId,
      eventType: "channel.subscription.gifts",
    })).resolves.toEqual({ status: "conflict" });
  });

  it("przydziela unikalne generacje OAuth przy równoległych żądaniach", async () => {
    const stub = utworzStub("oauth-generation-race");
    const generacje = await Promise.all(
      Array.from({ length: 20 }, () => stub.nowaGeneracjaOAuth()),
    );

    expect(new Set(generacje).size).toBe(20);
    expect([...generacje].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it("odrzuca spóźniony callback OAuth po rozpoczęciu nowszej autoryzacji", async () => {
    const stub = utworzStub("oauth-callback-order");
    const starszaGeneracja = await stub.nowaGeneracjaOAuth();
    const nowszaGeneracja = await stub.nowaGeneracjaOAuth();
    const nowsze = {
      access_token: "access-nowszy",
      refresh_token: "refresh-nowszy",
      expires_at: Date.now() + 180_000,
    };
    const starsze = {
      access_token: "access-starszy",
      refresh_token: "refresh-starszy",
      expires_at: Date.now() + 120_000,
    };

    await expect(stub.zapiszTokeny(nowsze, nowszaGeneracja)).resolves.toBe(true);
    await expect(stub.zapiszTokeny(starsze, starszaGeneracja)).resolves.toBe(false);
    await expect(stub.pobierzTokeny()).resolves.toEqual(nowsze);
  });

  it("rotacja po imporcie istniejących tokenów nie koliduje z generacją callbacku", async () => {
    const stub = utworzStub("oauth-generation-baseline");
    const obecne = {
      access_token: "access-import",
      refresh_token: "refresh-import",
      expires_at: Date.now() + 120_000,
    };
    await stub.zainicjujTokeny(obecne);
    const generacjaCallbacku = await stub.nowaGeneracjaOAuth();
    const lease = await stub.zarezerwujBlokade("broadcaster", 30_000);
    expect(lease).toEqual(expect.any(String));

    const odswiezone = {
      access_token: "access-rotated",
      refresh_token: "refresh-rotated",
      expires_at: Date.now() + 180_000,
    };
    await expect(
      stub.zapiszOdswiezoneTokeny(odswiezone, lease, obecne.refresh_token),
    ).resolves.toBe(true);
    await expect(stub.zapiszTokeny(obecne, generacjaCallbacku)).resolves.toBe(false);
    await expect(stub.pobierzTokeny()).resolves.toEqual(odswiezone);
  });

  it("rotacja refresh tokena unieważnia callback OAuth z poprzednią generacją", async () => {
    const stub = utworzStub("oauth-callback-after-refresh");
    const generacja = await stub.nowaGeneracjaOAuth();
    const obecne = {
      access_token: "access-przed",
      refresh_token: "refresh-przed",
      expires_at: Date.now() + 120_000,
    };
    const odswiezone = {
      access_token: "access-po",
      refresh_token: "refresh-po",
      expires_at: Date.now() + 180_000,
    };

    await stub.zainicjujTokeny(obecne);
    const lease = await stub.zarezerwujBlokade("broadcaster", 30_000);
    expect(lease).toEqual(expect.any(String));
    await expect(
      stub.zapiszOdswiezoneTokeny(odswiezone, lease, obecne.refresh_token),
    ).resolves.toBe(true);
    await expect(
      stub.zapiszTokeny({
        access_token: "access-z-opoznionego-callbacku",
        refresh_token: "refresh-z-opoznionego-callbacku",
        expires_at: Date.now() + 120_000,
      }, generacja),
    ).resolves.toBe(false);
    await expect(stub.pobierzTokeny()).resolves.toEqual(odswiezone);
    await stub.zwolnijBlokade("broadcaster", lease);
  });

  it("po utracie lease odrzuca zapis starego właściciela", async () => {
    const stub = utworzStub("expired-lease");
    const obecne = {
      access_token: "access-przed",
      refresh_token: "refresh-przed",
      expires_at: Date.now() + 120_000,
    };
    const nowe = {
      access_token: "access-po",
      refresh_token: "refresh-po",
      expires_at: Date.now() + 180_000,
    };

    await stub.zainicjujTokeny(obecne);
    const staraBlokada = await stub.zarezerwujBlokade("broadcaster", 1_000);
    expect(staraBlokada).toEqual(expect.any(String));

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const nowaBlokada = await stub.zarezerwujBlokade("broadcaster", 30_000);
    expect(nowaBlokada).toEqual(expect.any(String));
    expect(nowaBlokada).not.toBe(staraBlokada);

    await expect(
      stub.zapiszOdswiezoneTokeny(nowe, staraBlokada, obecne.refresh_token),
    ).resolves.toBe(false);
    await expect(stub.pobierzTokeny()).resolves.toEqual(obecne);

    await expect(
      stub.zapiszOdswiezoneTokeny(nowe, nowaBlokada, obecne.refresh_token),
    ).resolves.toBe(true);
    await expect(stub.pobierzTokeny()).resolves.toEqual(nowe);
  });

  it("atomowo przyznaje tylko jedną równoległą rotację dla tego samego refresh tokena", async () => {
    const stub = utworzStub("refresh-cas-race");
    const obecne = {
      access_token: "access-start",
      refresh_token: "refresh-start",
      expires_at: Date.now() + 120_000,
    };
    await stub.zainicjujTokeny(obecne);
    const blokada = await stub.zarezerwujBlokade("broadcaster", 30_000);
    expect(blokada).toEqual(expect.any(String));

    const kandydaci = Array.from({ length: 20 }, (_, i) => ({
      access_token: `access-${i}`,
      refresh_token: `refresh-${i}`,
      expires_at: Date.now() + 180_000,
    }));
    const wyniki = await Promise.all(kandydaci.map((dane) =>
      stub.zapiszOdswiezoneTokeny(dane, blokada, obecne.refresh_token)));

    expect(wyniki.filter(Boolean)).toHaveLength(1);
    const zapisane = await stub.pobierzTokeny();
    expect(kandydaci).toContainEqual(zapisane);
  });
});


describe("OAuthTokenStore — rate limiting", () => {
  it("atomowo ogranicza żądania i resetuje licznik po oknie", async () => {
    const stub = utworzStub("rate-limit");
    const key = "abcdefghijklmnopqrstuvwx:ljay-live";

    await expect(stub.consumujLimitZadania(key, 2, 60_000))
      .resolves.toEqual({ allowed: true, retryAfterMs: 0 });
    await expect(stub.consumujLimitZadania(key, 2, 60_000))
      .resolves.toEqual({ allowed: true, retryAfterMs: 0 });
    const blocked = await stub.consumujLimitZadania(key, 2, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(60_000);
  });
});
