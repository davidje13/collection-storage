# Collection Storage PostgreSQL Connector

This is a database connector for
[collection-storage](https://www.npmjs.com/package/collection-storage). See the
main project's documentation for general usage.

## Install dependency

```sh
npm install --save collection-storage @collection-storage/postgresql
```

For synchronous access:

```js
import '@collection-storage/postgresql';
```

Or, for dynamic access (only loaded if / when used):

```js
import { CollectionStorage } from 'collection-storage';

CollectionStorage.dynamic([
  ['postgresql', () => import('@collection-storage/postgresql')],
]);
```

## Connection String

```
postgresql://[username:password@]host[:port]/database[?options]
```

Options can include `ssl=true`, `sslcert=<cert-file-path>`,
`sslkey=<key-file-path>`, `sslrootcert=<root-file-path>`. For other options, see
the config keys in the
[pg-connection-string documentation](https://www.npmjs.com/package/pg-connection-string#tcp-connections).

## Iterating indexed results

`collection.where(key, value).values()` uses a read-only cursor for secondary
indices. It fetches up to 100 rows at a time and holds one pool connection while
the cursor is open. A `for await...of` loop closes it on completion, `break` or
error. If you call `next()` manually, call `return()` in a `finally` block
before closing the database.

Some wrappers need a second query on the same pool while processing a record. To
leave room for that query, at most `max - 1` cursors can hold connections across
all collections in a pool. When that limit is reached, including for a
single-connection pool, the next indexed read loads all its matches in one query
and releases the connection before yielding. This can use more memory.
