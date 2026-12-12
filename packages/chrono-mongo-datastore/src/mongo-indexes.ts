import { TaskStatus } from '@neofinancial/chrono';
import type { Collection } from 'mongodb';

export const DEFAULT_EXPIRY_SECONDS: number = 60 * 60 * 24 * 30; // 30 days

const CHRONO_INDEX_PREFIX = 'chrono-' as const;

export const IndexNames = {
  COMPLETED_DOCUMENT_TTL_INDEX: 'chrono-completed-document-ttl-index',
  CLAIM_DOCUMENT_INDEX: 'chrono-claim-document-v2-index',
  IDEMPOTENCY_KEY_INDEX: 'chrono-idempotency-key-index',
} as const;

type ValidateIndexNames<T> = T extends Record<string, `${typeof CHRONO_INDEX_PREFIX}${string}`> ? true : never;

const _check: ValidateIndexNames<typeof IndexNames> = true;

const MONGO_INDEX_NOT_FOUND_CODE = 27;
const MONGO_NAMESPACE_NOT_FOUND_CODE = 26;

function isIgnorableDropIndexError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'number' &&
    (error.code === MONGO_INDEX_NOT_FOUND_CODE || error.code === MONGO_NAMESPACE_NOT_FOUND_CODE)
  );
}

export type IndexDefinitionOptions = {
  expireAfterSeconds?: number;
  disableAutoIndexDrop?: boolean;
};

export async function ensureIndexes(collection: Collection, options: IndexDefinitionOptions): Promise<void> {
  await collection.createIndex(
    { completedAt: -1 },
    {
      partialFilterExpression: {
        completedAt: { $exists: true },
        status: { $eq: TaskStatus.COMPLETED },
      },
      expireAfterSeconds: options.expireAfterSeconds || DEFAULT_EXPIRY_SECONDS,
      name: IndexNames.COMPLETED_DOCUMENT_TTL_INDEX,
    },
  );

  await collection.createIndex(
    { kind: 1, status: 1, priority: -1, scheduledAt: 1, claimedAt: 1 },
    {
      name: IndexNames.CLAIM_DOCUMENT_INDEX,
      partialFilterExpression: {
        status: { $in: [TaskStatus.PENDING, TaskStatus.CLAIMED] },
      },
    },
  );

  await collection.createIndex(
    { idempotencyKey: 1 },
    { name: IndexNames.IDEMPOTENCY_KEY_INDEX, unique: true, sparse: true },
  );

  const expectedIndexNames: ReadonlySet<string> = new Set(Object.values(IndexNames));
  const existingIndexes = await collection.listIndexes().toArray();

  for (const index of existingIndexes) {
    if (typeof index.name !== 'string' || index.name === '_id_' || expectedIndexNames.has(index.name)) {
      continue;
    }

    if (index.name.startsWith(CHRONO_INDEX_PREFIX)) {
      if (options.disableAutoIndexDrop) {
        console.warn(
          `Unexpected chrono index "${index.name}" found on collection "${collection.collectionName}". Skipping automatic removal because disableAutoIndexDrop is enabled.`,
        );
        continue;
      }

      try {
        await collection.dropIndex(index.name);
      } catch (error) {
        if (!isIgnorableDropIndexError(error)) {
          throw error;
        }
      }
    } else {
      console.warn(
        `Non-chrono index "${index.name}" found on collection "${collection.collectionName}". Chrono does not manage externally created indexes; skipping automatic removal.`,
      );
    }
  }
}
