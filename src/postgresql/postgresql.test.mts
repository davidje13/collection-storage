import { randomBytes } from 'node:crypto';
import { Client, types } from 'pg';
import { PostgresDB } from './PostgresDB.mts';
import { contract, migrationContract } from '../test-helpers/db.contract-test.mts';
import { makeWrappedDB } from '../test-helpers/makeWrappedDB.mts';
import { cache, compress, encryptByKey, encryptByRecord, type IDable } from '../core/index.mts';

const url =
  process.env['PSQL_URL'] ||
  'postgresql://postgres:password@localhost:5432/collection-storage-tests';

function urlForDb(base: string, db: string): string {
  const dbUrl = new URL(base);
  dbUrl.pathname = db;
  return String(dbUrl);
}

function getDbName(dbUrl: string): string {
  return new URL(dbUrl).pathname.substr(1);
}

const ESCAPE_REG = /"/g;
function quoteIdentifier(msg: string): string {
  return `"${msg.replace(ESCAPE_REG, '""')}"`;
}

beforeAll(async () => {
  const dbName = getDbName(url);
  const quotedDbName = quoteIdentifier(dbName);

  const root = new Client({
    connectionString: urlForDb(url, 'postgres'),
  });
  await root.connect();
  try {
    await root.query(`DROP DATABASE IF EXISTS ${quotedDbName}`);
    await root.query(`CREATE DATABASE ${quotedDbName}`);
  } finally {
    await root.end();
  }
});

describe('PostgresDB contract', () => {
  contract({ factory: () => PostgresDB.connect(url) });
});

describe('PostgresDB indexed iteration', () => {
  it('reads a bounded batch and releases the connection on break', async () => {
    const db = await PostgresDB.connect(url);
    try {
      const col = db.getCollection<{ id: string; group: number }>('cursor_test', { group: {} });
      const records = Array.from({ length: 201 }, (_, i) => ({ id: String(i), group: 1 }));
      await col.add(...records, { id: 'other', group: 2 });

      // Count the id columns decoded by pg, not just values yielded by the generator.
      const pool = db.getConnectionPool();
      let decoded = 0;
      pool.on('acquire', (client) => {
        client.setTypeParser(types.builtins.TEXT, (value) => {
          ++decoded;
          return value;
        });
      });
      const matches = col.where('group', 1);
      for await (const item of matches.values()) {
        expect(item.group).toEqual(1);
        break;
      }
      expect(decoded).toBeGreaterThan(0);
      expect(decoded).toBeLessThan(records.length);
      expect(pool.idleCount).toEqual(pool.totalCount);

      const batchSize = decoded;
      decoded = 0;
      const ids: string[] = [];
      for await (const item of matches.attrs(['id']).values()) {
        ids.push(item.id);
        if (ids.length === batchSize) {
          expect(decoded).toEqual(batchSize);
        }
      }
      expect(decoded).toEqual(records.length);
      expect(ids).toHaveLength(records.length);
      expect(new Set(ids)).toEqual(new Set(records.map(({ id }) => id)));
      expect(pool.idleCount).toEqual(pool.totalCount);
    } finally {
      await db.close();
    }
  });

  it('keeps concurrent cursors independent and releases them on return and throw', async () => {
    const db = await PostgresDB.connect(url);
    try {
      const col = db.getCollection<{ id: string; group: number }>('cursor_pair', { group: {} });
      await col.add(...Array.from({ length: 200 }, (_, i) => ({ id: String(i), group: i % 2 })));
      const pool = db.getConnectionPool();
      pool.options.max = 3;
      const left = col.where('group', 0).values();
      const right = col.where('group', 1).values();
      const extra = col.where('group', 1).values();
      try {
        const [a, b, c] = await Promise.all([left.next(), right.next(), extra.next()]);
        expect([a.value?.group, b.value?.group, c.value?.group]).toEqual([0, 1, 1]);
        expect(pool.totalCount - pool.idleCount).toEqual(2);
        await left.return();
        expect(pool.totalCount - pool.idleCount).toEqual(1);
        expect((await right.next()).value?.group).toEqual(1);
        await expect(() => right.throw(new Error('stop'))).throws('stop');
        expect(pool.idleCount).toEqual(pool.totalCount);
      } finally {
        await Promise.all([left.return(), right.return(), extra.return()]);
      }
    } finally {
      await db.close();
    }
  });

  it(
    'allows same-pool key lookups and deletes with one connection',
    { timeout: 5000 },
    async () => {
      const db = await PostgresDB.connect(url);
      try {
        const pool = db.getConnectionPool();
        pool.options.max = 1;
        pool.options.connectionTimeoutMillis = 1000;
        type Item = { id: string; group: number; value: string };
        const keys = db.getCollection<{ id: string; key: Buffer }>('cursor_keys');
        const raw = db.getCollection<{ id: string; group: number; value: Buffer }>('cursor_data', {
          group: {},
        });
        const wrapped = encryptByRecord(keys)<Item>()(['value'], raw);
        for (let i = 0; i < 100; ++i) {
          await wrapped.add({ id: String(i), group: 1, value: `record ${i}` });
        }
        const matches = wrapped.where('group', 1);
        let count = 0;
        for await (const item of matches.values()) {
          expect(item.value).toEqual(`record ${item.id}`);
          ++count;
        }
        expect(count).toEqual(100);
        expect(await matches.remove()).toEqual(100);
        expect(await keys.all().count()).toEqual(0);
        expect(await raw.all().count()).toEqual(0);
      } finally {
        await db.close();
      }
    },
  );
});

describe('PostgresDB migration contract', () => {
  migrationContract({ factory: () => () => PostgresDB.connect(url) });
});

describe('PostgresDB cached', () => {
  contract({
    factory: async () =>
      makeWrappedDB(await PostgresDB.connect(url), (base) =>
        cache(base, { capacity: 10, maxAge: 5000 }),
      ),
  });
});

describe('PostgresDB compressed', () => {
  contract({
    factory: async () =>
      makeWrappedDB(await PostgresDB.connect(url), (base) => compress(['value'], base)),
  });
});

describe('PostgresDB encrypted', () => {
  const enc = encryptByKey(randomBytes(32));

  contract({
    factory: async () =>
      makeWrappedDB(await PostgresDB.connect(url), (base) =>
        enc<IDable & Record<string, unknown>>()(['value'], base),
      ),
  });
});
