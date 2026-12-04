'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CommandCooldowns } = require('../command-cooldowns.cjs');

test('cooldown blokuje ponowne wywołanie tej samej komendy przez tego samego użytkownika', () => {
  let now = 1_000;
  const gate = new CommandCooldowns({ 'polacz-konto': 60_000 }, { now: () => now });
  assert.equal(gate.check('polacz-konto', 'discord-1'), 0);
  assert.equal(gate.check('polacz-konto', 'discord-1'), 60_000);
  now += 12_345;
  assert.equal(gate.check('polacz-konto', 'discord-1'), 47_655);
  now += 47_655;
  assert.equal(gate.check('polacz-konto', 'discord-1'), 0);
});

test('cooldowny są niezależne między użytkownikami i komendami', () => {
  let now = 1_000;
  const gate = new CommandCooldowns(
    { 'sprawdz-suba': 5_000, 'polacz-konto': 60_000 },
    { now: () => now },
  );
  assert.equal(gate.check('sprawdz-suba', 'discord-1'), 0);
  assert.equal(gate.check('sprawdz-suba', 'discord-2'), 0);
  assert.equal(gate.check('polacz-konto', 'discord-1'), 0);
  assert.equal(gate.check('sprawdz-suba', 'discord-1'), 5_000);
  now += 1_000;
  assert.equal(gate.check('sprawdz-suba', 'discord-1'), 4_000);
});

test('nieznane komendy i nieprawidłowi użytkownicy nie tworzą wpisów', () => {
  const gate = new CommandCooldowns({ 'sprawdz-suba': 5_000 });
  assert.equal(gate.check('nieznana', 'discord-1'), 0);
  assert.equal(gate.check('sprawdz-suba', ''), 0);
  assert.equal(gate.entries.size, 0);
});

test('magazyn cooldownów pozostaje ograniczony rozmiarem', () => {
  let now = 100;
  const gate = new CommandCooldowns({ test: 1_000 }, { now: () => now, maxEntries: 2 });
  gate.check('test', 'one');
  gate.check('test', 'two');
  now += 1_001;
  gate.check('test', 'three');
  assert.ok(gate.entries.size <= 2);
});
