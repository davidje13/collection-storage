import type { AWS } from './AWS.mts';

export interface Results<I> {
  pages(): AsyncGenerator<I[]>;

  batched(consumer: (items: Readonly<I[]>) => Promise<void> | void): Promise<void> | void;

  all(): Promise<Readonly<I[]>> | Readonly<I[]>;

  first(): Promise<I | undefined>;
}

export class Paged<K, I> implements Results<I> {
  /** @internal */ declare private readonly _aws: AWS;
  /** @internal */ declare private readonly _fn: (start: K | undefined) => Promise<[I[], K]>;
  /** @internal */ private readonly _pageLimit = Number.POSITIVE_INFINITY;

  constructor(
    aws: AWS,
    fn: (start: K | undefined) => Promise<[I[], K]>,
    pageLimit = Number.POSITIVE_INFINITY,
  ) {
    this._aws = aws;
    this._fn = fn;
    this._pageLimit = pageLimit;
  }

  async *pages(): AsyncGenerator<I[]> {
    let lastKey: K | undefined;
    for (let page = 0; page < this._pageLimit; ++page) {
      // Track work on the current page without holding close() open while the reader is idle.
      const [pageItems, nextKey]: [I[], K] = await this._aws.do(() => this._fn(lastKey));
      yield pageItems;
      lastKey = nextKey;
      if (!lastKey) {
        return;
      }
    }
    throw new Error('Too many items');
  }

  batched(consumer: (items: I[]) => Promise<void> | void): Promise<void> {
    return this._aws.do(async () => {
      for await (const items of this.pages()) {
        await consumer(items);
      }
    });
  }

  async all(): Promise<I[]> {
    const items: I[] = [];
    await this.batched((i) => {
      items.push(...i);
    });
    return items;
  }

  first(): Promise<I | undefined> {
    return this._aws.do(async () => {
      const [pageItems] = await this._fn(undefined);
      return pageItems[0];
    });
  }
}
