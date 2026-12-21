import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'pathe';

import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { LifecycleScope } from '#/app/scopes';
import {
  IQueryStore,
  QueryStoreRebuiltError,
  type Checkpoint,
  type ColumnBounds,
  type ColumnPageQuery,
  type ComparisonOp,
  type IndexDef,
  type IQuery,
  type Page,
  type QueryFilter,
  type SortDir,
  type WriteOp,
} from '#/persistence/interface/queryStore';

const CHECKPOINT_COLLECTION = '__checkpoint__';
const STORE_SUBDIR = 'query-store';
const STORE_FILE = 'index.json';

interface StoredRow {
  value: unknown;
  columns?: Record<string, number>;
}

type PersistedState = Record<string, Record<string, StoredRow>>;

const pendingDisposals = new Set<Promise<void>>();

export async function drainQueryStoreDisposals(): Promise<void> {
  await Promise.all(pendingDisposals);
}

function getField(target: unknown, path: string): unknown {
  if (target === null || target === undefined) return undefined;
  const parts = path.split('.');
  let current: unknown = target;
  for (const part of parts) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function isComparisonOp(value: unknown): value is ComparisonOp {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.keys(value).some((key) => key.startsWith('$'));
}

function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (!isComparisonOp(expected)) {
    return actual === expected;
  }
  if ('$eq' in expected && actual !== expected.$eq) return false;
  if ('$ne' in expected && actual === expected.$ne) return false;
  if ('$exists' in expected && (actual !== undefined) !== expected.$exists) return false;
  if ('$in' in expected && !(expected.$in ?? []).includes(actual)) return false;
  if ('$nin' in expected && (expected.$nin ?? []).includes(actual)) return false;
  if ('$gt' in expected) {
    if (actual === undefined || actual === null || (actual as number | string) <= expected.$gt!) {
      return false;
    }
  }
  if ('$gte' in expected) {
    if (actual === undefined || actual === null || (actual as number | string) < expected.$gte!) {
      return false;
    }
  }
  if ('$lt' in expected) {
    if (actual === undefined || actual === null || (actual as number | string) >= expected.$lt!) {
      return false;
    }
  }
  if ('$lte' in expected) {
    if (actual === undefined || actual === null || (actual as number | string) > expected.$lte!) {
      return false;
    }
  }
  return true;
}

function matchesFilter(value: unknown, filter: QueryFilter | undefined): boolean {
  if (!filter) return true;
  for (const [field, expected] of Object.entries(filter)) {
    if (field === '$and' && Array.isArray(expected)) {
      if (!expected.every((sub) => matchesFilter(value, sub as QueryFilter))) return false;
      continue;
    }
    if (field === '$or' && Array.isArray(expected)) {
      if (!expected.some((sub) => matchesFilter(value, sub as QueryFilter))) return false;
      continue;
    }
    if (!matchesCondition(getField(value, field), expected)) return false;
  }
  return true;
}

function matchesBounds(val: number | undefined, bounds: ColumnBounds | undefined): boolean {
  if (!bounds) return true;
  if (val === undefined) return false;
  if (bounds.gt !== undefined && !(val > bounds.gt)) return false;
  if (bounds.gte !== undefined && !(val >= bounds.gte)) return false;
  if (bounds.lt !== undefined && !(val < bounds.lt)) return false;
  if (bounds.lte !== undefined && !(val <= bounds.lte)) return false;
  return true;
}

function compareValues(a: unknown, b: unknown, dir: SortDir): number {
  const mult = dir === 'desc' ? -1 : 1;
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return (a - b) * mult;
  return String(a).localeCompare(String(b)) * mult;
}

export class JsonQueryStore extends Disposable implements IQueryStore {
  declare readonly _serviceBrand: undefined;

  private readonly dir: string;
  private readonly filePath: string;
  private readonly collections = new Map<string, Map<string, StoredRow>>();
  private loadPromise: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private storeEpochCounter = 0;

  constructor(
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @ILogService private readonly log: ILogService,
  ) {
    super();
    this.dir = join(this.bootstrap.cacheDir, STORE_SUBDIR);
    this.filePath = join(this.dir, STORE_FILE);
    this._register(toDisposable(() => {
      const pending = this.close().catch(() => {});
      pendingDisposals.add(pending);
      void pending.finally(() => pendingDisposals.delete(pending));
    }));
  }

  private ensureLoaded(): Promise<void> {
    this.loadPromise ??= this.loadFromDisk();
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.log.warn('json query-store read failed; starting fresh', { error: String(error) });
      this.storeEpochCounter += 1;
      return;
    }
    try {
      const parsed = JSON.parse(raw) as PersistedState;
      for (const [collection, entries] of Object.entries(parsed)) {
        const map = new Map<string, StoredRow>();
        for (const [key, row] of Object.entries(entries)) {
          map.set(key, row);
        }
        this.collections.set(collection, map);
      }
    } catch (error) {
      this.log.warn('json query-store corrupt; rebuilding', { error: String(error) });
      this.collections.clear();
      this.storeEpochCounter += 1;
    }
  }

  private persist(): Promise<void> {
    const next = this.writeChain.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const snapshot: PersistedState = {};
      for (const [collection, map] of this.collections) {
        const entries: Record<string, StoredRow> = {};
        for (const [key, row] of map) entries[key] = row;
        snapshot[collection] = entries;
      }
      const tmp = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      try {
        await rename(tmp, this.filePath);
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
    });
    this.writeChain = next.catch(() => {});
    return next;
  }

  private getOrCreate(collection: string): Map<string, StoredRow> {
    let map = this.collections.get(collection);
    if (!map) {
      map = new Map();
      this.collections.set(collection, map);
    }
    return map;
  }

  async put<T>(
    collection: string,
    key: string,
    value: T,
    options?: { columns?: Record<string, number> },
  ): Promise<void> {
    await this.ensureLoaded();
    this.getOrCreate(collection).set(key, { value, columns: options?.columns });
    await this.persist();
  }

  async batch(ops: readonly WriteOp[]): Promise<void> {
    if (ops.length === 0) return;
    await this.ensureLoaded();
    for (const op of ops) {
      if (op.kind === 'put') {
        this.getOrCreate(op.collection).set(op.key, { value: op.value, columns: op.columns });
      } else {
        this.collections.get(op.collection)?.delete(op.key);
      }
    }
    await this.persist();
  }

  async delete(collection: string, key: string): Promise<void> {
    await this.ensureLoaded();
    if (this.collections.get(collection)?.delete(key)) {
      await this.persist();
    }
  }

  async get<T>(collection: string, key: string): Promise<T | undefined> {
    await this.ensureLoaded();
    return this.collections.get(collection)?.get(key)?.value as T | undefined;
  }

  async getMany<T>(collection: string, keys: readonly string[]): Promise<Map<string, T>> {
    await this.ensureLoaded();
    const out = new Map<string, T>();
    const map = this.collections.get(collection);
    if (!map) return out;
    for (const key of keys) {
      const row = map.get(key);
      if (row !== undefined) out.set(key, row.value as T);
    }
    return out;
  }

  private async runQuery<T>(
    collection: string,
    opts: {
      filter?: QueryFilter;
      column?: { name: string; bounds?: ColumnBounds };
      sortField?: string;
      sortColumn?: string;
      sortDir: SortDir;
      skip?: number;
      limit?: number;
    },
  ): Promise<Page<T>> {
    await this.ensureLoaded();
    const map = this.collections.get(collection);
    if (!map) return { items: [] };
    const matched: StoredRow[] = [];
    for (const row of map.values()) {
      if (!matchesFilter(row.value, opts.filter)) continue;
      if (opts.column && !matchesBounds(row.columns?.[opts.column.name], opts.column.bounds)) {
        continue;
      }
      matched.push(row);
    }
    if (opts.sortColumn !== undefined) {
      const col = opts.sortColumn;
      matched.sort((a, b) => compareValues(a.columns?.[col], b.columns?.[col], opts.sortDir));
    } else if (opts.sortField !== undefined) {
      const field = opts.sortField;
      matched.sort((a, b) =>
        compareValues(getField(a.value, field), getField(b.value, field), opts.sortDir),
      );
    }
    const skip = opts.skip ?? 0;
    const sliced =
      opts.limit !== undefined ? matched.slice(skip, skip + opts.limit + 1) : matched.slice(skip);
    let items = sliced.map((r) => r.value as T);
    let nextCursor: string | undefined;
    if (opts.limit !== undefined && items.length > opts.limit) {
      items = items.slice(0, opts.limit);
      nextCursor = String(skip + opts.limit);
    }
    return { items, nextCursor };
  }

  async pageByColumn<T>(collection: string, query: ColumnPageQuery): Promise<Page<T>> {
    const page = await this.runQuery<T>(collection, {
      filter: query.filter,
      column: { name: query.column, bounds: query.bounds },
      sortColumn: query.column,
      sortDir: query.dir ?? 'asc',
      limit: query.limit,
    });
    return { items: page.items };
  }

  async listKeys(collection: string): Promise<readonly string[]> {
    await this.ensureLoaded();
    const map = this.collections.get(collection);
    return map ? [...map.keys()] : [];
  }

  async dropCollection(collection: string): Promise<void> {
    await this.ensureLoaded();
    if (this.collections.delete(collection)) {
      await this.persist();
    }
  }

  query<T>(collection: string): IQuery<T> {
    return new JsonQuery<T>(this, collection);
  }

  async ensureIndex(collection: string, def: IndexDef): Promise<void> {
    if (def.kind === 'text') {
      throw new Error(
        `json query-store is a structural read model: text index "${def.name}" on collection "${collection}" is rejected`,
      );
    }
  }

  async getCheckpoint(source: string): Promise<Checkpoint | undefined> {
    return this.get<Checkpoint>(CHECKPOINT_COLLECTION, source);
  }

  async setCheckpoint(
    source: string,
    checkpoint: Checkpoint,
    expectedStoreEpoch?: number,
  ): Promise<void> {
    await this.ensureLoaded();
    if (expectedStoreEpoch !== undefined && expectedStoreEpoch !== this.storeEpochCounter) {
      throw new QueryStoreRebuiltError();
    }
    this.getOrCreate(CHECKPOINT_COLLECTION).set(source, { value: checkpoint });
    await this.persist();
  }

  storeEpoch(): number {
    return this.storeEpochCounter;
  }

  async close(): Promise<void> {
    await this.writeChain;
  }
}

class JsonQuery<T> implements IQuery<T> {
  private filter: QueryFilter = {};
  private column?: { name: string; bounds: ColumnBounds };
  private sortField?: string;
  private sortDir: SortDir = 'asc';
  private lim?: number;
  private skip = 0;

  constructor(
    private readonly store: JsonQueryStore,
    private readonly collection: string,
  ) {}

  where(filter: QueryFilter): IQuery<T> {
    this.filter = { ...this.filter, ...filter };
    return this;
  }

  whereColumn(column: string, bounds: ColumnBounds): IQuery<T> {
    this.column = { name: column, bounds };
    return this;
  }

  orderBy(field: string, dir: SortDir = 'asc'): IQuery<T> {
    this.sortField = field;
    this.sortDir = dir;
    return this;
  }

  limit(n: number): IQuery<T> {
    this.lim = n;
    return this;
  }

  cursor(cursor: string | undefined): IQuery<T> {
    this.skip = cursor !== undefined && cursor.length > 0 ? Number(cursor) : 0;
    return this;
  }

  execute(): Promise<Page<T>> {
    return (this.store as unknown as {
      runQuery: JsonQueryStore['runQuery'];
    }).runQuery<T>(this.collection, {
      filter: Object.keys(this.filter).length > 0 ? this.filter : undefined,
      column: this.column,
      sortField: this.sortField,
      sortDir: this.sortDir,
      skip: this.skip,
      limit: this.lim,
    });
  }
}

registerScopedService(
  LifecycleScope.App,
  IQueryStore,
  JsonQueryStore,
  ScopeActivation.OnScopeCreated,
  'storage',
);
