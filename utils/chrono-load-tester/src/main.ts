import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  Chrono,
  type Datastore,
  ProcessorEvents,
  type RegisterTaskHandlerResponse,
  type Task,
  TaskStatus,
} from '@neofinancial/chrono';
import { ChronoMongoDatastore, type MongoDatastoreOptions } from '@neofinancial/chrono-mongo-datastore';
import {
  ChronoPostgresDatastore,
  MIGRATION_UP_SQL,
  type PostgresDatastoreOptions,
} from '@neofinancial/chrono-postgres-datastore';
import { MongoClient } from 'mongodb';
import { Pool } from 'pg';

import { LatencyMetrics } from './latency-metrics.js';
import { TimedDatastore } from './timed-datastore.js';

type LoadTaskData = {
  ordinal: number;
  delayMs: number;
  failuresBeforeSuccess: number;
};

type IdempotencyTaskData = {
  logicalId: number;
};

type PriorityTaskData = {
  priority: number;
};

type LifecycleTaskData = {
  operation: string;
};

type LoadTaskMapping = {
  load: LoadTaskData;
  idempotency: IdempotencyTaskData;
  priority: PriorityTaskData;
  lifecycle: LifecycleTaskData;
};

type Config = {
  taskCount: number;
  workerCount: number;
  concurrencyPerWorker: number;
  maxDelayMs: number;
  retryPercent: number;
  seed: number;
  timeoutMs: number;
};

type Metrics = {
  claims: number;
  retries: number;
  completed: number;
  failed: number;
  handlerCalls: number;
  activeHandlers: number;
  maxParallelHandlers: number;
  completionErrors: number;
  processingErrors: number;
};

const DATASTORE_NAMES = ['mongo', 'postgres'] as const;
type DatastoreName = (typeof DATASTORE_NAMES)[number];

const SCENARIO_NAMES = ['load', 'idempotency', 'priority', 'lifecycle'] as const;
type ScenarioName = (typeof SCENARIO_NAMES)[number];

const DEFAULTS: Config = {
  taskCount: 1_000,
  workerCount: 4,
  concurrencyPerWorker: 8,
  maxDelayMs: 25,
  retryPercent: 10,
  seed: 42,
  timeoutMs: 120_000,
};

function integerFromEnvironment(name: string, defaultValue: number, minimum: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) {
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }

  return parsed;
}

function loadConfig(): Config {
  return {
    taskCount: integerFromEnvironment('TASK_COUNT', DEFAULTS.taskCount, 1, 100_000),
    workerCount: integerFromEnvironment('WORKER_COUNT', DEFAULTS.workerCount, 1, 32),
    concurrencyPerWorker: integerFromEnvironment('CONCURRENCY_PER_WORKER', DEFAULTS.concurrencyPerWorker, 1, 100),
    maxDelayMs: integerFromEnvironment('MAX_DELAY_MS', DEFAULTS.maxDelayMs, 0, 30_000),
    retryPercent: integerFromEnvironment('RETRY_PERCENT', DEFAULTS.retryPercent, 0, 100),
    seed: integerFromEnvironment('SEED', DEFAULTS.seed, 1, 2_147_483_646),
    timeoutMs: integerFromEnvironment('TIMEOUT_MS', DEFAULTS.timeoutMs, 1_000, 3_600_000),
  };
}

function selectedDatastore(): DatastoreName {
  const selected = process.env.DATASTORE ?? 'mongo';
  const datastore = DATASTORE_NAMES.find((name) => name === selected);
  if (!datastore) {
    throw new Error(`unknown datastore "${selected}"; expected ${DATASTORE_NAMES.join(' or ')}`);
  }
  return datastore;
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return (state - 1) / 2_147_483_646;
  };
}

function createTasks(config: Config): LoadTaskData[] {
  const random = seededRandom(config.seed);

  return Array.from({ length: config.taskCount }, (_, ordinal) => ({
    ordinal,
    delayMs: Math.floor(random() * (config.maxDelayMs + 1)),
    failuresBeforeSuccess: random() * 100 < config.retryPercent ? 1 : 0,
  }));
}

function attachMetrics(
  processor: RegisterTaskHandlerResponse<'load', LoadTaskMapping>,
  metrics: Metrics,
  errors: string[],
): void {
  processor.on(ProcessorEvents.TASK_CLAIMED, () => {
    metrics.claims += 1;
  });
  processor.on(ProcessorEvents.TASK_RETRY_SCHEDULED, () => {
    metrics.retries += 1;
  });
  processor.on(ProcessorEvents.TASK_COMPLETED, () => {
    metrics.completed += 1;
  });
  processor.on(ProcessorEvents.TASK_FAILED, ({ task, error }) => {
    metrics.failed += 1;
    errors.push(`task ${task.id} failed: ${String(error)}`);
  });
  processor.on(ProcessorEvents.TASK_COMPLETION_FAILURE, ({ task, error }) => {
    metrics.completionErrors += 1;
    errors.push(`could not complete task ${task.id}: ${String(error)}`);
  });
  processor.on(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, ({ error }) => {
    metrics.processingErrors += 1;
    errors.push(`processor error: ${String(error)}`);
  });
}

async function waitForCount(
  currentCount: () => number,
  expectedCount: number,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (currentCount() < expectedCount) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${description}: ${currentCount()} of ${expectedCount}`);
    }
    await sleep(25);
  }
}

async function waitForCompletion(metrics: Metrics, taskCount: number, timeoutMs: number): Promise<void> {
  await waitForCount(() => metrics.completed + metrics.failed, taskCount, timeoutMs, 'task completion');
}

function processorConfiguration(maxConcurrency: number) {
  return {
    maxConcurrency,
    claimIntervalMs: 1,
    idleIntervalMs: 20,
    claimStaleTimeoutMs: 30_000,
    taskHandlerTimeoutMs: 10_000,
    taskHandlerMaxRetries: 2,
    processLoopRetryIntervalMs: 50,
  };
}

async function scheduleTasks<DatastoreOptions>(
  chrono: Chrono<LoadTaskMapping, DatastoreOptions>,
  tasks: LoadTaskData[],
): Promise<string[]> {
  const taskIds: string[] = [];
  const batchSize = 100;

  for (let offset = 0; offset < tasks.length; offset += batchSize) {
    const batch = tasks.slice(offset, offset + batchSize);
    const scheduled = await Promise.all(
      batch.map((data) =>
        chrono.scheduleTask({
          kind: 'load',
          when: new Date(),
          data,
        }),
      ),
    );
    taskIds.push(...scheduled.map((task) => task.id));
  }

  return taskIds;
}

async function runIdempotencyScenario<DatastoreOptions>(
  datastore: Datastore<LoadTaskMapping, DatastoreOptions>,
  timeoutMs: number,
  latencyMetrics: LatencyMetrics,
) {
  const keyCount = 100;
  const schedulesPerKey = 5;
  const scheduler = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
  const requests = Array.from({ length: keyCount }, (_, logicalId) =>
    Array.from({ length: schedulesPerKey }, () => ({
      kind: 'idempotency' as const,
      when: new Date(),
      data: { logicalId },
      idempotencyKey: `chrono-load-idempotency-${logicalId}`,
    })),
  ).flat();
  const scheduled = await Promise.all(requests.map((request) => scheduler.scheduleTask(request)));
  const uniqueTaskIds = new Set(scheduled.map((task) => task.id));
  const effects = new Map<number, number>();
  let completed = 0;

  const worker = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
  const processor = worker.registerTaskHandler({
    kind: 'idempotency',
    handler: async (task) => {
      await latencyMetrics.measure('handler', async () => {
        effects.set(task.data.logicalId, (effects.get(task.data.logicalId) ?? 0) + 1);
      });
    },
    processorConfiguration: processorConfiguration(16),
  });
  processor.on(ProcessorEvents.TASK_COMPLETED, () => {
    completed += 1;
  });

  await worker.start();
  try {
    await waitForCount(() => completed, uniqueTaskIds.size, timeoutMs, 'idempotency scenario');
  } finally {
    await worker.stop();
  }

  const violations: string[] = [];
  if (uniqueTaskIds.size !== keyCount) {
    violations.push(`expected ${keyCount} task IDs for ${requests.length} schedules, found ${uniqueTaskIds.size}`);
  }
  if (effects.size !== keyCount || [...effects.values()].some((count) => count !== 1)) {
    violations.push(`expected one handler effect per idempotency key, observed ${completed} total effects`);
  }

  return {
    passed: violations.length === 0,
    scheduledCalls: requests.length,
    idempotencyKeys: keyCount,
    uniqueTaskIds: uniqueTaskIds.size,
    handlerEffects: completed,
    latenciesMs: latencyMetrics.summarize(),
    violations,
  };
}

async function runPriorityScenario<DatastoreOptions>(
  datastore: Datastore<LoadTaskMapping, DatastoreOptions>,
  timeoutMs: number,
  latencyMetrics: LatencyMetrics,
) {
  const expectedOrder = [5, 4, 3, 2, 1];
  const schedulingOrder = [1, 2, 3, 4, 5];
  const baseScheduleTime = Date.now() - 10_000;
  const scheduler = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
  const scheduled = await Promise.all(
    schedulingOrder.map((priority) =>
      scheduler.scheduleTask({
        kind: 'priority',
        when: new Date(baseScheduleTime + priority * 1_000),
        data: { priority },
        priority,
      }),
    ),
  );

  const observedOrder: number[] = [];
  let completed = 0;
  const worker = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
  const processor = worker.registerTaskHandler({
    kind: 'priority',
    handler: async (task) => {
      await latencyMetrics.measure('handler', async () => {
        observedOrder.push(task.data.priority);
      });
    },
    processorConfiguration: processorConfiguration(1),
  });
  processor.on(ProcessorEvents.TASK_COMPLETED, () => {
    completed += 1;
  });

  await worker.start();
  try {
    await waitForCount(() => completed, schedulingOrder.length, timeoutMs, 'priority scenario');
  } finally {
    await worker.stop();
  }

  const violations: string[] = [];
  if (observedOrder.join(',') !== expectedOrder.join(',')) {
    violations.push(`expected priority order ${expectedOrder.join(',')}, observed ${observedOrder.join(',')}`);
  }

  return {
    passed: violations.length === 0,
    expectedOrder,
    observedOrder,
    storedPriorities: scheduled.map((task) => task.priority ?? null),
    latenciesMs: latencyMetrics.summarize(),
    violations,
  };
}

async function runLifecycleScenario<DatastoreOptions>(
  datastore: Datastore<LoadTaskMapping, DatastoreOptions>,
  latencyMetrics: LatencyMetrics,
) {
  const violations: string[] = [];
  const schedule = (operation: string, when = new Date(Date.now() - 1_000)) =>
    datastore.schedule({
      kind: 'lifecycle',
      when,
      data: { operation },
      idempotencyKey: `chrono-load-lifecycle-${operation}`,
    });

  const future = await schedule('future', new Date(Date.now() + 60_000));
  const earlyClaim = await datastore.claim({ kind: 'lifecycle', claimStaleTimeoutMs: 60_000 });
  if (earlyClaim !== undefined) {
    violations.push(`future task ${future.id} was claimed before its scheduled time`);
  }
  await datastore.delete(future.id);

  const retryTask = await schedule('retry');
  const firstClaim = await datastore.claim({ kind: 'lifecycle', claimStaleTimeoutMs: 60_000 });
  if (firstClaim?.id !== retryTask.id || firstClaim.status !== TaskStatus.CLAIMED) {
    violations.push('ready task was not claimed');
  }
  const duplicateClaim = await datastore.claim({ kind: 'lifecycle', claimStaleTimeoutMs: 60_000 });
  if (duplicateClaim !== undefined) {
    violations.push('non-stale claimed task was claimed twice');
  }
  const retried = await datastore.retry(retryTask.id, new Date(Date.now() + 60_000));
  if (retried.status !== TaskStatus.PENDING || retried.retryCount !== 1) {
    violations.push('retry did not restore pending state and increment retryCount');
  }
  await datastore.delete(retryTask.id);

  const completedTask = await schedule('complete');
  await datastore.claim({ kind: 'lifecycle', claimStaleTimeoutMs: 60_000 });
  const completed = await datastore.complete(completedTask.id);
  if (completed.status !== TaskStatus.COMPLETED) {
    violations.push('complete did not persist completed status');
  }
  let nonForceDeleteRejected = false;
  try {
    await datastore.delete(completedTask.id);
  } catch {
    nonForceDeleteRejected = true;
  }
  if (!nonForceDeleteRejected) {
    violations.push('completed task was deleted without force');
  }
  const forceDeleted = await datastore.delete(completedTask.id, { force: true });
  if (forceDeleted?.id !== completedTask.id) {
    violations.push('force delete did not return completed task');
  }

  const failedTask = await schedule('fail');
  await datastore.claim({ kind: 'lifecycle', claimStaleTimeoutMs: 60_000 });
  const failed = await datastore.fail(failedTask.id);
  if (failed.status !== TaskStatus.FAILED) {
    violations.push('fail did not persist failed status');
  }
  await datastore.delete({ kind: 'lifecycle', idempotencyKey: 'chrono-load-lifecycle-fail' }, { force: true });

  return {
    passed: violations.length === 0,
    operationsChecked: [
      'future scheduling',
      'claim exclusivity',
      'retry',
      'complete',
      'fail',
      'delete',
      'force delete',
    ],
    latenciesMs: latencyMetrics.summarize(),
    violations,
  };
}

async function runLoadScenario<DatastoreOptions>(
  datastore: Datastore<LoadTaskMapping, DatastoreOptions>,
  config: Config,
  latencyMetrics: LatencyMetrics,
) {
  const tasks = createTasks(config);
  const expectedRetries = tasks.reduce((total, task) => total + task.failuresBeforeSuccess, 0);
  const attempts = new Map<number, number>();
  const successes = new Map<number, number>();
  const errors: string[] = [];
  const metrics: Metrics = {
    claims: 0,
    retries: 0,
    completed: 0,
    failed: 0,
    handlerCalls: 0,
    activeHandlers: 0,
    maxParallelHandlers: 0,
    completionErrors: 0,
    processingErrors: 0,
  };
  const workers: Array<Chrono<LoadTaskMapping, DatastoreOptions>> = [];
  const startedAt = Date.now();

  try {
    const handler = async (task: Task<'load', LoadTaskData>): Promise<void> => {
      await latencyMetrics.measure('handler', async () => {
        metrics.handlerCalls += 1;
        metrics.activeHandlers += 1;
        metrics.maxParallelHandlers = Math.max(metrics.maxParallelHandlers, metrics.activeHandlers);
        attempts.set(task.data.ordinal, (attempts.get(task.data.ordinal) ?? 0) + 1);

        try {
          await sleep(task.data.delayMs);
          if (task.retryCount < task.data.failuresBeforeSuccess) {
            throw new Error(`injected transient failure for task ${task.data.ordinal}`);
          }
          successes.set(task.data.ordinal, (successes.get(task.data.ordinal) ?? 0) + 1);
        } finally {
          metrics.activeHandlers -= 1;
        }
      });
    };

    for (let worker = 0; worker < config.workerCount; worker += 1) {
      const chrono = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
      const processor = chrono.registerTaskHandler({
        kind: 'load',
        handler,
        backoffStrategyOptions: { type: 'none' },
        processorConfiguration: {
          maxConcurrency: config.concurrencyPerWorker,
          claimIntervalMs: 1,
          idleIntervalMs: 20,
          claimStaleTimeoutMs: Math.max(config.maxDelayMs + 10_000, 30_000),
          taskHandlerTimeoutMs: Math.max(config.maxDelayMs + 5_000, 10_000),
          taskHandlerMaxRetries: 2,
          processLoopRetryIntervalMs: 50,
        },
      });
      attachMetrics(processor, metrics, errors);
      workers.push(chrono);
    }

    await Promise.all(workers.map((worker) => worker.start()));

    const scheduler = new Chrono<LoadTaskMapping, DatastoreOptions>(datastore);
    const taskIds = await scheduleTasks(scheduler, tasks);
    await waitForCompletion(metrics, config.taskCount, config.timeoutMs);
    await Promise.all(workers.map((worker) => worker.stop()));
    workers.length = 0;

    const violations: string[] = [];
    if (new Set(taskIds).size !== config.taskCount) {
      violations.push(`expected ${config.taskCount} unique task IDs, found ${new Set(taskIds).size}`);
    }
    if (metrics.retries !== expectedRetries) {
      violations.push(`expected ${expectedRetries} retries, observed ${metrics.retries}`);
    }
    if (metrics.claims !== config.taskCount + expectedRetries) {
      violations.push(`expected ${config.taskCount + expectedRetries} claims, observed ${metrics.claims}`);
    }
    if (metrics.handlerCalls !== config.taskCount + expectedRetries) {
      violations.push(`expected ${config.taskCount + expectedRetries} handler calls, observed ${metrics.handlerCalls}`);
    }
    if (metrics.completed !== config.taskCount || metrics.failed !== 0) {
      violations.push(
        `expected ${config.taskCount} completed and 0 failed, observed ${metrics.completed} and ${metrics.failed}`,
      );
    }
    if (successes.size !== config.taskCount || [...successes.values()].some((count) => count !== 1)) {
      violations.push('each logical task must produce exactly one successful fake-handler effect');
    }
    if (tasks.some((task) => attempts.get(task.ordinal) !== task.failuresBeforeSuccess + 1)) {
      violations.push('one or more tasks ran an unexpected number of attempts');
    }
    violations.push(...errors);

    const durationMs = Date.now() - startedAt;
    return {
      passed: violations.length === 0,
      expectedRetries,
      metrics: {
        ...metrics,
        durationMs,
        tasksPerSecond: Math.round((config.taskCount / durationMs) * 1_000),
      },
      latenciesMs: latencyMetrics.summarize(),
      violations,
    };
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()));
  }
}

function selectedScenarios(): ScenarioName[] | undefined {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: 'boolean', short: 'h' },
      scenario: { type: 'string', short: 's' },
    },
    allowPositionals: true,
    strict: true,
  });

  if (values.help) {
    console.log('Usage: chrono-load-tester [load|idempotency|priority|lifecycle|all]');
    console.log('       chrono-load-tester --scenario <name>');
    return undefined;
  }
  if (positionals.length > 1 || (positionals.length === 1 && values.scenario)) {
    throw new Error('provide one scenario using either a positional argument or --scenario');
  }

  const selected = positionals[0] ?? values.scenario ?? 'all';
  if (selected === 'all') {
    return [...SCENARIO_NAMES];
  }
  const scenario = SCENARIO_NAMES.find((name) => name === selected);
  if (!scenario) {
    throw new Error(`unknown scenario "${selected}"; expected ${[...SCENARIO_NAMES, 'all'].join(', ')}`);
  }
  return [scenario];
}

async function runScenarios<DatastoreOptions>(
  datastoreName: DatastoreName,
  rawDatastore: Datastore<LoadTaskMapping, DatastoreOptions>,
  scenariosToRun: ScenarioName[],
  config: Config,
  backendLatencies?: LatencyMetrics,
): Promise<void> {
  const scenarioResults: Record<string, { passed: boolean }> = {};
  for (const scenario of scenariosToRun) {
    const latencies = new LatencyMetrics();
    const datastore = new TimedDatastore<LoadTaskMapping, DatastoreOptions>(rawDatastore, latencies);
    if (scenario === 'load') {
      scenarioResults.load = await runLoadScenario(datastore, config, latencies);
    } else if (scenario === 'idempotency') {
      scenarioResults.idempotency = await runIdempotencyScenario(datastore, config.timeoutMs, latencies);
    } else if (scenario === 'priority') {
      scenarioResults.priority = await runPriorityScenario(datastore, config.timeoutMs, latencies);
    } else {
      scenarioResults.lifecycle = await runLifecycleScenario(datastore, latencies);
    }
  }

  const result = {
    event: 'load-test-result',
    datastore: datastoreName,
    passed: Object.values(scenarioResults).every((scenario) => scenario.passed),
    config,
    scenarios: scenarioResults,
    ...(backendLatencies ? { backendLatenciesMs: backendLatencies.summarize() } : {}),
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}

async function runMongo(scenariosToRun: ScenarioName[], config: Config): Promise<void> {
  const backendLatencies = new LatencyMetrics();
  const client = new MongoClient(process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017', {
    monitorCommands: true,
  });
  client.on('commandSucceeded', (event) => {
    backendLatencies.record(`command.${event.commandName}`, event.duration);
  });
  client.on('commandFailed', (event) => {
    backendLatencies.record(`command.${event.commandName}.failed`, event.duration);
  });

  try {
    await client.connect();
    const database = client.db('chronoLoadTest');
    const collectionName = `chrono-load-test-${randomUUID()}`;
    const collection = await database.createCollection(collectionName);
    try {
      const rawDatastore = new ChronoMongoDatastore<LoadTaskMapping>({
        collectionName,
        uninitializedDatastoreBehavior: 'throw',
      });
      await rawDatastore.initialize(database);
      await runScenarios<MongoDatastoreOptions>('mongo', rawDatastore, scenariosToRun, config, backendLatencies);
    } finally {
      await collection.drop();
    }
  } finally {
    await client.close();
  }
}

async function runPostgres(scenariosToRun: ScenarioName[], config: Config): Promise<void> {
  // Generated locally; only lowercase letters, digits and underscores can enter the SQL identifier.
  const schema = `chrono_bench_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(process.env.POSTGRES_URL ?? 'postgresql://postgres@127.0.0.1:5432/chrono_load_test');
  // Put the setting in the URL itself so a caller-supplied startup option can't override it.
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.toString() });

  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    try {
      await pool.query(MIGRATION_UP_SQL);
      const rawDatastore = new ChronoPostgresDatastore<LoadTaskMapping>();
      await rawDatastore.initialize(pool);
      await runScenarios<PostgresDatastoreOptions>('postgres', rawDatastore, scenariosToRun, config);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS ${schema}.chrono_tasks; DROP SCHEMA ${schema}`);
    }
  } finally {
    await pool.end();
  }
}

async function run(): Promise<void> {
  const scenariosToRun = selectedScenarios();
  if (!scenariosToRun) {
    return;
  }

  const config = loadConfig();
  const datastore = selectedDatastore();
  console.log(JSON.stringify({ event: 'load-test-start', datastore, scenarios: scenariosToRun, config }));

  if (datastore === 'mongo') {
    await runMongo(scenariosToRun, config);
  } else {
    await runPostgres(scenariosToRun, config);
  }
}

run().catch((error: unknown) => {
  console.log(
    JSON.stringify({
      event: 'load-test-fatal',
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
});
