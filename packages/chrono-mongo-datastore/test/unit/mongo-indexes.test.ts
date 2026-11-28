import { TaskStatus } from '@neofinancial/chrono';
import { type Collection, type Db, type Document, MongoClient } from 'mongodb';
import { ensureIndexes, IndexNames } from '../../src/mongo-indexes';
import { DB_NAME } from '../database-setup';

const MONGO_URI = 'mongodb://127.0.0.1:27017';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function collectPlanStages(node: unknown): Array<{ stage: string; indexName?: string }> {
  if (!isRecord(node)) {
    return [];
  }

  const stages: Array<{ stage: string; indexName?: string }> = [];

  if (typeof node.stage === 'string') {
    const indexName = typeof node.indexName === 'string' ? node.indexName : undefined;
    stages.push(indexName ? { stage: node.stage, indexName } : { stage: node.stage });
  }

  for (const key of ['winningPlan', 'queryPlan', 'inputStage'] as const) {
    if (key in node) {
      stages.push(...collectPlanStages(node[key]));
    }
  }

  if (Array.isArray(node.inputStages)) {
    for (const child of node.inputStages) {
      stages.push(...collectPlanStages(child));
    }
  }

  return stages;
}

function getExecutionStats(explanation: Document): {
  totalDocsExamined: number;
  totalKeysExamined: number;
  nReturned: number;
} {
  const stats = explanation.executionStats;
  if (
    !isRecord(stats) ||
    typeof stats.totalDocsExamined !== 'number' ||
    typeof stats.totalKeysExamined !== 'number' ||
    typeof stats.nReturned !== 'number'
  ) {
    throw new Error('Unexpected explain executionStats shape');
  }

  return {
    totalDocsExamined: stats.totalDocsExamined,
    totalKeysExamined: stats.totalKeysExamined,
    nReturned: stats.nReturned,
  };
}

describe('ensureIndexes', () => {
  let client: MongoClient;
  let db: Db;
  let collection: Collection;
  let collectionCounter = 0;

  beforeAll(async () => {
    client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db(DB_NAME);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    collectionCounter += 1;
    collection = db.collection(`mongo-indexes-test-${collectionCounter}`);
    await collection.drop().catch(() => undefined);
  });

  it('creates all expected indexes including the partial ESR claim index', async () => {
    await ensureIndexes(collection, {});

    const indexes = await collection.listIndexes().toArray();
    const indexNames = indexes.map((index) => index.name);

    expect(indexNames).toContain(IndexNames.COMPLETED_DOCUMENT_TTL_INDEX);
    expect(indexNames).toContain(IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(indexNames).toContain(IndexNames.IDEMPOTENCY_KEY_INDEX);
    expect(indexNames).not.toContain('chrono-claim-document-index');

    const claimIndex = indexes.find((index) => index.name === IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(claimIndex).toBeDefined();
    expect(claimIndex?.key).toEqual({
      kind: 1,
      status: 1,
      priority: -1,
      scheduledAt: 1,
      claimedAt: 1,
    });
    expect(claimIndex?.partialFilterExpression).toEqual({
      status: { $in: [TaskStatus.PENDING, TaskStatus.CLAIMED] },
    });
  });

  it('drops unexpected chrono-* indexes and warns on unexpected non-chrono indexes while preserving _id_', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await collection.createIndex(
      { kind: 1, status: 1, scheduledAt: 1, priority: -1, claimedAt: 1 },
      { name: 'chrono-claim-document-index' },
    );
    await collection.createIndex({ retryCount: 1 }, { name: 'chrono-retired-custom-index' });
    await collection.createIndex({ 'data.accountId': 1 }, { name: 'custom_account_lookup_index' });

    await ensureIndexes(collection, {});

    const indexes = await collection.listIndexes().toArray();
    const indexNames = indexes.map((index) => index.name);

    expect(indexNames).toContain('_id_');
    expect(indexNames).toContain('custom_account_lookup_index');
    expect(indexNames).toContain(IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(indexNames).toContain(IndexNames.COMPLETED_DOCUMENT_TTL_INDEX);
    expect(indexNames).toContain(IndexNames.IDEMPOTENCY_KEY_INDEX);
    expect(indexNames).not.toContain('chrono-claim-document-index');
    expect(indexNames).not.toContain('chrono-retired-custom-index');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('custom_account_lookup_index'));
    warnSpy.mockRestore();
  });

  it('preserves unexpected chrono-* indexes and warns without dropping when disableAutoIndexDrop is true', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dropIndexSpy = vi.spyOn(collection, 'dropIndex');

    await collection.createIndex(
      { kind: 1, status: 1, scheduledAt: 1, priority: -1, claimedAt: 1 },
      { name: 'chrono-claim-document-index' },
    );
    await collection.createIndex({ retryCount: 1 }, { name: 'chrono-retired-custom-index' });
    await collection.createIndex({ 'data.accountId': 1 }, { name: 'custom_account_lookup_index' });

    await ensureIndexes(collection, { disableAutoIndexDrop: true });

    const indexes = await collection.listIndexes().toArray();
    const indexNames = indexes.map((index) => index.name);

    expect(indexNames).toContain('_id_');
    expect(indexNames).toContain('custom_account_lookup_index');
    expect(indexNames).toContain(IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(indexNames).toContain(IndexNames.COMPLETED_DOCUMENT_TTL_INDEX);
    expect(indexNames).toContain(IndexNames.IDEMPOTENCY_KEY_INDEX);
    expect(indexNames).toContain('chrono-claim-document-index');
    expect(indexNames).toContain('chrono-retired-custom-index');
    expect(dropIndexSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('chrono-claim-document-index'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('chrono-retired-custom-index'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('custom_account_lookup_index'));
    dropIndexSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('drops unexpected chrono-* indexes when disableAutoIndexDrop is explicitly false', async () => {
    await collection.createIndex(
      { kind: 1, status: 1, scheduledAt: 1, priority: -1, claimedAt: 1 },
      { name: 'chrono-claim-document-index' },
    );

    await ensureIndexes(collection, { disableAutoIndexDrop: false });

    const indexes = await collection.listIndexes().toArray();
    const indexNames = indexes.map((index) => index.name);

    expect(indexNames).toContain(IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(indexNames).not.toContain('chrono-claim-document-index');
  });

  it('is idempotent and safe under concurrent startup migration', async () => {
    await collection.createIndex(
      { kind: 1, status: 1, scheduledAt: 1, priority: -1, claimedAt: 1 },
      { name: 'chrono-claim-document-index' },
    );

    await Promise.all([ensureIndexes(collection, {}), ensureIndexes(collection, {}), ensureIndexes(collection, {})]);
    await ensureIndexes(collection, {});

    const indexes = await collection.listIndexes().toArray();
    const indexNames = indexes.map((index) => index.name);

    expect(indexNames).toContain(IndexNames.CLAIM_DOCUMENT_INDEX);
    expect(indexNames).not.toContain('chrono-claim-document-index');
  });

  it('rethrows unexpected dropIndex errors', async () => {
    await ensureIndexes(collection, {});

    await collection.createIndex(
      { kind: 1, status: 1, scheduledAt: 1, priority: -1, claimedAt: 1 },
      { name: 'chrono-claim-document-index' },
    );

    vi.spyOn(collection, 'dropIndex').mockRejectedValueOnce(new Error('Permission denied'));

    await expect(ensureIndexes(collection, {})).rejects.toThrow('Permission denied');
  });

  describe('claim query execution plan (explain)', () => {
    const outboxKinds = ['sqs', 'sns', 'sns-kafka', 'kafka'] as const;
    const staleTimeoutMs = 10_000;
    let now: Date;

    beforeEach(async () => {
      now = new Date();
      const past = (offsetMs: number) => new Date(now.getTime() - 60_000 + offsetMs);
      const future = (offsetMs: number) => new Date(now.getTime() + 60_000 + offsetMs);
      const freshClaimedAt = new Date(now.getTime() - 1_000);
      const staleClaimedAt = new Date(now.getTime() - 30_000);

      const docs: Document[] = [];

      // Completed TTL backlog (excluded by partial index)
      for (let i = 0; i < 500; i++) {
        docs.push({
          kind: outboxKinds[i % outboxKinds.length],
          status: TaskStatus.COMPLETED,
          priority: i % 5,
          scheduledAt: past(i),
          originalScheduleDate: past(i),
          completedAt: past(i),
          retryCount: 0,
          data: { i },
        });
      }

      // Ready PENDING tasks across all 4 outbox kinds
      for (let i = 0; i < 200; i++) {
        docs.push({
          kind: outboxKinds[i % outboxKinds.length],
          status: TaskStatus.PENDING,
          priority: i % 5,
          scheduledAt: past(i),
          originalScheduleDate: past(i),
          retryCount: 0,
          data: { i },
        });
      }

      // High-priority unrelated kind (skew protection)
      for (let i = 0; i < 300; i++) {
        docs.push({
          kind: 'unrelated-kind',
          status: TaskStatus.PENDING,
          priority: 10,
          scheduledAt: past(i),
          originalScheduleDate: past(i),
          retryCount: 0,
          data: { i },
        });
      }

      // Future PENDING + fresh CLAIMED + stale CLAIMED for stale-only kind
      for (let i = 0; i < 50; i++) {
        docs.push({
          kind: 'stale-only',
          status: TaskStatus.PENDING,
          priority: i % 5,
          scheduledAt: future(i * 1_000),
          originalScheduleDate: future(i * 1_000),
          retryCount: 0,
          data: { i },
        });
        docs.push({
          kind: 'stale-only',
          status: TaskStatus.CLAIMED,
          priority: i % 5,
          scheduledAt: past(i),
          originalScheduleDate: past(i),
          claimedAt: freshClaimedAt,
          retryCount: 0,
          data: { i },
        });
      }
      for (let i = 0; i < 5; i++) {
        docs.push({
          kind: 'stale-only',
          status: TaskStatus.CLAIMED,
          priority: i % 5,
          scheduledAt: past(i),
          originalScheduleDate: past(i),
          claimedAt: staleClaimedAt,
          retryCount: 0,
          data: { i },
        });
      }

      await collection.insertMany(docs);
      await ensureIndexes(collection, {});
    });

    function buildClaimFilter(kind: string | { $in: readonly string[] }): Document {
      return {
        kind,
        status: { $in: [TaskStatus.PENDING, TaskStatus.CLAIMED] },
        scheduledAt: { $lte: now },
        $or: [
          { status: TaskStatus.PENDING },
          {
            status: TaskStatus.CLAIMED,
            claimedAt: { $lte: new Date(now.getTime() - staleTimeoutMs) },
          },
        ],
      };
    }

    it('uses claim v2 index with zero COLLSCAN, zero blocking SORT, and 1:1 docs examined for single-kind claim', async () => {
      const explanation = await collection
        .find(buildClaimFilter('sqs'))
        .sort({ priority: -1, scheduledAt: 1 })
        .limit(1)
        .explain('executionStats');

      const stages = collectPlanStages(explanation.queryPlanner);
      const stats = getExecutionStats(explanation);

      expect(stages.some((entry) => entry.stage === 'COLLSCAN')).toBe(false);
      expect(stages.some((entry) => entry.stage === 'SORT')).toBe(false);
      expect(stages.some((entry) => entry.indexName === IndexNames.CLAIM_DOCUMENT_INDEX)).toBe(true);
      expect(stats.nReturned).toBe(1);
      expect(stats.totalDocsExamined).toBe(stats.nReturned);
    });

    it('uses claim v2 index with zero COLLSCAN, zero blocking SORT, and 1:1 docs examined for multi-kind $in claim', async () => {
      const explanation = await collection
        .find(buildClaimFilter({ $in: outboxKinds }))
        .sort({ priority: -1, scheduledAt: 1 })
        .limit(25)
        .explain('executionStats');

      const stages = collectPlanStages(explanation.queryPlanner);
      const stats = getExecutionStats(explanation);

      expect(stages.some((entry) => entry.stage === 'COLLSCAN')).toBe(false);
      expect(stages.some((entry) => entry.stage === 'SORT')).toBe(false);
      expect(stages.some((entry) => entry.indexName === IndexNames.CLAIM_DOCUMENT_INDEX)).toBe(true);
      expect(stats.nReturned).toBe(25);
      expect(stats.totalDocsExamined).toBe(stats.nReturned);
    });

    it('uses claim v2 index with 1:1 docs examined when recovering stale claimed tasks', async () => {
      const explanation = await collection
        .find(buildClaimFilter('stale-only'))
        .sort({ priority: -1, scheduledAt: 1 })
        .limit(10)
        .explain('executionStats');

      const stages = collectPlanStages(explanation.queryPlanner);
      const stats = getExecutionStats(explanation);

      expect(stages.some((entry) => entry.stage === 'COLLSCAN')).toBe(false);
      expect(stages.some((entry) => entry.stage === 'SORT')).toBe(false);
      expect(stages.some((entry) => entry.indexName === IndexNames.CLAIM_DOCUMENT_INDEX)).toBe(true);
      expect(stats.nReturned).toBe(5);
      expect(stats.totalDocsExamined).toBe(stats.nReturned);
    });

    it('examines zero documents with no blocking SORT when polling empty kinds', async () => {
      const explanation = await collection
        .find(buildClaimFilter({ $in: ['empty-1', 'empty-2', 'empty-3', 'empty-4'] }))
        .sort({ priority: -1, scheduledAt: 1 })
        .limit(1)
        .explain('executionStats');

      const stages = collectPlanStages(explanation.queryPlanner);
      const stats = getExecutionStats(explanation);

      expect(stages.some((entry) => entry.stage === 'COLLSCAN')).toBe(false);
      expect(stages.some((entry) => entry.stage === 'SORT')).toBe(false);
      expect(stages.some((entry) => entry.indexName === IndexNames.CLAIM_DOCUMENT_INDEX)).toBe(true);
      expect(stats.nReturned).toBe(0);
      expect(stats.totalDocsExamined).toBe(0);
    });
  });
});
