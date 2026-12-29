import { serialiseValueBin } from '../core/index.mts';
import { AWS } from './api/AWS.mts';
import { DDB, type DDBItem } from './api/DDB.mts';
import { DynamoCollection } from './DynamoCollection.mts';
import 'lean-test';

const key = (id: number) => ({ id: { B: serialiseValueBin(id).toString('base64') } });

interface Request {
  ExclusiveStartKey?: DDBItem;
  ExpressionAttributeNames?: Record<string, string>;
  Limit?: number;
  RequestItems?: { items: { Keys: DDBItem[] } };
}

function collection(respond: (action: string, body: Request) => unknown) {
  const aws = new AWS('test', 'test');
  aws.request = async ({ headers, body }) => ({
    status: 200,
    json: respond(headers!['X-Amz-Target']!.split('.')[1]!, body as Request),
  });
  const ddb = new DDB(aws, 'http://localhost');
  ddb.upsertTable = async () => true;
  ddb.deleteTable = async () => {};
  return new DynamoCollection<{ id: number; group: string; name?: string }>(
    { name: 'items', keys: { group: {} }, state: { closed: false } },
    ddb,
    'items',
  );
}

describe('DynamoDB lazy pagination', () => {
  it('does not scan the next page when the consumer stops', async () => {
    const calls: string[] = [];
    const col = collection((action, { ExclusiveStartKey }) => {
      calls.push(action);
      return ExclusiveStartKey
        ? { Items: [key(2)] }
        : { Items: [key(1)], LastEvaluatedKey: key(1) };
    });
    for await (const item of col.all().values()) {
      expect(item).toEqual({ id: 1 });
      break;
    }
    expect(calls).toEqual(['Scan']);
  });

  it('reads index pages on demand without fetching projected attributes again', async () => {
    const starts: (DDBItem | undefined)[] = [];
    const col = collection((action, { ExclusiveStartKey }) => {
      expect(action).toEqual('Query');
      starts.push(ExclusiveStartKey);
      return ExclusiveStartKey
        ? { Items: [key(3)] }
        : { Items: [key(1), key(2)], LastEvaluatedKey: key(2) };
    });
    const values = col.where('group', 'a').attrs(['id']).values();
    expect((await values.next()).value).toEqual({ id: 1 });
    expect((await values.next()).value).toEqual({ id: 2 });
    expect(starts).toEqual([undefined]);
    expect((await values.next()).value).toEqual({ id: 3 });
    expect(starts).toEqual([undefined, key(2)]);
    expect((await values.next()).done).toEqual(true);
  });

  it('fetches primary keys in lazy batches and preserves index order', async () => {
    const batches: number[] = [];
    const col = collection((action, { RequestItems }) => {
      if (action === 'Query') {
        return { Items: Array.from({ length: 102 }, (_, i) => key(i)) };
      }
      expect(action).toEqual('BatchGetItem');
      const keys = RequestItems!.items.Keys;
      batches.push(keys.length);
      return { Responses: { items: keys.slice().reverse() }, UnprocessedKeys: {} };
    });
    const values = col.where('group', 'a').values();
    for (let id = 0; id < 100; ++id) {
      expect((await values.next()).value).toEqual({ id });
    }
    expect(batches).toEqual([100]);
    expect((await values.next()).value).toEqual({ id: 100 });
    expect((await values.next()).value).toEqual({ id: 101 });
    expect((await values.next()).done).toEqual(true);
    expect(batches).toEqual([100, 2]);
  });

  it('does not lose a single trailing row with a missing projected field', async () => {
    const col = collection((action, { RequestItems, ExpressionAttributeNames }) => {
      if (action === 'Query') {
        return { Items: Array.from({ length: 101 }, (_, i) => key(i)) };
      }
      if (action === 'BatchGetItem') {
        return { Responses: { items: RequestItems!.items.Keys }, UnprocessedKeys: {} };
      }
      expect(action).toEqual('GetItem');
      return { Item: Object.values(ExpressionAttributeNames!).includes('id') ? key(100) : {} };
    });
    const ids: number[] = [];
    for await (const item of col.where('group', 'a').attrs(['id', 'name']).values()) {
      ids.push(item.id);
    }
    expect(ids).toEqual(Array.from({ length: 101 }, (_, i) => i));
  });

  it('keeps a single-result index query limited to one item', async () => {
    const calls: (number | undefined)[] = [];
    const col = collection((action, { Limit, ExclusiveStartKey }) => {
      expect(action).toEqual('Query');
      calls.push(Limit);
      return ExclusiveStartKey ? { Items: [] } : { Items: [key(1)], LastEvaluatedKey: key(1) };
    });
    expect(await col.where('group', 'a').attrs(['id']).get()).toEqual({ id: 1 });
    expect(calls).toEqual([1]);
  });
});
