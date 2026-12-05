// Minimalny adapter D1 -> node:sqlite do testów integracyjnych na PRAWDZIWYM SQL
// repozytorium i migracji. Dostępny tylko tam, gdzie runtime ma node:sqlite
// (Node >= 22.5); na starszych wersjach testy korzystające z adaptera są pomijane.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function zaladujSqlite() {
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } catch {
    return null;
  }
}

function przygotujArgumenty(args) {
  return args.map((value) => {
    if (value === undefined) throw new TypeError('Parametr SQL nie może być undefined.');
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  });
}

export function utworzSqliteD1(DatabaseSync) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }

  function wykonaj(sql, args) {
    const statement = sqlite.prepare(sql);
    if (statement.columns().length > 0) {
      const results = statement.all(...przygotujArgumenty(args)).map((row) => ({ ...row }));
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = statement.run(...przygotujArgumenty(args));
    return {
      success: true, results: [],
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }

  const db = {
    sqlite,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql, args,
            async run() { return wykonaj(sql, args); },
            async all() { return wykonaj(sql, args); },
            async first() { return wykonaj(sql, args).results[0] ?? null; },
          };
        },
      };
    },
    // D1 batch jest transakcją: błąd w dowolnym poleceniu cofa całość.
    async batch(polecenia) {
      sqlite.exec('BEGIN');
      try {
        const wyniki = polecenia.map((polecenie) => wykonaj(polecenie.sql, polecenie.args));
        sqlite.exec('COMMIT');
        return wyniki;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    wiersze(sql, ...args) { return wykonaj(sql, args).results; },
    wykonaj(sql, ...args) { return wykonaj(sql, args); },
  };
  return db;
}
