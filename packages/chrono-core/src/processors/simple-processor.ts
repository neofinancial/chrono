import { EventEmitter } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import type { BackoffStrategy } from '../backoff-strategy';
import type { TaskHandlerMap, TaskMappingBase } from '../chrono';
import type { Datastore, TaskForMapping } from '../datastore';
import { typeSafeObjectKeys } from '../utils/object-utils';
import { promiseWithTimeout } from '../utils/promise-utils';
import { ProcessorEvents, type ProcessorEventsMap } from './events';
import type { Processor } from './processor';

const DEFAULT_CONFIG: SimpleProcessorConfiguration = {
  maxConcurrency: 1,
  claimIntervalMs: 50,
  idleIntervalMs: 5_000,
  claimStaleTimeoutMs: 10_000,
  taskHandlerTimeoutMs: 5_000,
  taskHandlerMaxRetries: 5,
  processLoopRetryIntervalMs: 20_000,
};

export type SimpleProcessorConfiguration = {
  /** The maximum number of concurrent tasks that the processor will use when processing. @default 1 */
  maxConcurrency: number;
  /** The interval at which the processor will wait before next poll when the previous poll returned a task @default 50ms */
  claimIntervalMs: number;
  /** The maximum time a task can be claimed for processing before it will be considered stale and claimed again @default 10000ms */
  claimStaleTimeoutMs: number;
  /** The interval at which the processor will wait before next poll when no tasks are available for processing @default 5000ms */
  idleIntervalMs: number;
  /** The maximum time a task handler can take to complete before it will be considered timed out @default 5000ms */
  taskHandlerTimeoutMs: number;
  /** The maximum number of retries for a task handler, before task is marked as failed. @default 5 */
  taskHandlerMaxRetries: number;
  /** The interval at which the processor will wait before next poll when an unexpected error occurs @default 20000ms */
  processLoopRetryIntervalMs: number;
};

const InternalProcessorEvents = { PROCESSOR_LOOP_EXIT: 'processorLoopExit' } as const;

type InternalProcessorEventsMap = {
  [InternalProcessorEvents.PROCESSOR_LOOP_EXIT]: [];
};

export class SimpleProcessor<
    TaskKind extends Extract<keyof TaskMapping, string>,
    TaskMapping extends TaskMappingBase,
    DatastoreOptions,
  >
  extends EventEmitter<ProcessorEventsMap<TaskKind, TaskMapping>>
  implements Processor<TaskKind, TaskMapping>
{
  private config: SimpleProcessorConfiguration;

  private readonly taskKinds: readonly TaskKind[];
  private readonly handlers: Partial<TaskHandlerMap<TaskKind, TaskMapping>>;

  private exitChannels: EventEmitter<InternalProcessorEventsMap>[] = [];
  private stopRequested = false;

  constructor(
    private datastore: Datastore<TaskMapping, DatastoreOptions>,
    handlers: Partial<TaskHandlerMap<TaskKind, TaskMapping>>,
    private backOffStrategy: BackoffStrategy,
    config?: Partial<SimpleProcessorConfiguration>,
  ) {
    super();

    const taskKinds = typeSafeObjectKeys(handlers);
    if (taskKinds.length === 0) {
      throw new Error('At least one task kind must be provided');
    }

    for (const kind of taskKinds) {
      if (!handlers[kind]) {
        throw new Error(`Missing handler for task kind "${kind}"`);
      }
    }

    this.taskKinds = taskKinds;
    this.handlers = { ...handlers };

    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
    };

    this.validateConfiguration();
  }

  /**
   * Validates that the task handler timeout is less than the claim stale timeout.
   * Throws an error if the validation fails.
   * This ensures that the task handler has enough time to complete before the task is considered stale.
   * This is important to prevent tasks from being claimed again while they are still being processed.
   *
   * @throws {Error} If the task handler timeout is greater than or equal to the claim stale timeout.
   */
  private validateConfiguration() {
    if (this.config.taskHandlerTimeoutMs >= this.config.claimStaleTimeoutMs) {
      throw new Error(
        `Task handler timeout (${this.config.taskHandlerTimeoutMs}ms) must be less than the claim stale timeout (${this.config.claimStaleTimeoutMs}ms)`,
      );
    }

    if (this.config.claimIntervalMs >= this.config.idleIntervalMs) {
      throw new Error(
        `Claim interval (${this.config.claimIntervalMs}ms) must be less than the idle interval (${this.config.idleIntervalMs}ms)`,
      );
    }
  }

  /**
   * Starts multiple concurrent process loops that claim and process tasks.
   * Max concurrent processes is defined by the `maxConcurrency` property set in the constructor.
   */
  async start(): Promise<void> {
    if (this.stopRequested || this.exitChannels.length > 0) {
      return;
    }

    for (let i = 0; i < this.config.maxConcurrency; i++) {
      const exitChannel = new EventEmitter<InternalProcessorEventsMap>();

      this.exitChannels.push(exitChannel);
      this.runProcessLoop(exitChannel);
    }
  }

  /**
   * Stops the processor by signaling all process loops to exit,
   * then waits for all process loops to finish before resolving.
   */
  async stop(): Promise<void> {
    const exitPromises = this.exitChannels.map(
      (channel) =>
        new Promise((resolve) => channel.once(InternalProcessorEvents.PROCESSOR_LOOP_EXIT, () => resolve(null))),
    );

    this.stopRequested = true;

    await Promise.all(exitPromises);
  }

  /**
   * The main loop that processes tasks.
   *
   * @param exitChannel The channel to signal when the loop exits.
   */
  private async runProcessLoop(exitChannel: EventEmitter<InternalProcessorEventsMap>): Promise<void> {
    while (!this.stopRequested) {
      try {
        const task = await this.datastore.claim<TaskKind>({
          kinds: this.taskKinds,
          claimStaleTimeoutMs: this.config.claimStaleTimeoutMs,
        });

        // If no tasks are available, wait before trying again
        if (!task) {
          await setTimeout(this.config.idleIntervalMs);

          continue;
        }

        this.emit(ProcessorEvents.TASK_CLAIMED, { task, claimedAt: task.claimedAt || new Date() });

        // Process the task using the handler
        await this.handleTask(task);

        // Wait a bit before claiming the next task
        await setTimeout(this.config.claimIntervalMs);
      } catch (error) {
        this.emit(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, { error, timestamp: new Date() });

        await setTimeout(this.config.processLoopRetryIntervalMs);
      }
    }

    exitChannel.emit(InternalProcessorEvents.PROCESSOR_LOOP_EXIT);
  }

  /**
   * Handles a task by calling the handler and marking it as complete or failed.
   *
   * Emits:
   * - `task.completed` when the task is successfully completed.
   * - `task.failed` when the task fails.
   * - `task.complete.failed` when the task fails to mark as completed.
   *
   * @param task The task to handle.
   */
  private async handleTask(task: TaskForMapping<TaskMapping, TaskKind>) {
    const startedAt = new Date();
    try {
      const handler = this.handlers[task.kind];
      if (!handler) {
        throw new Error(`No handler registered for task kind "${task.kind}"`);
      }
      await promiseWithTimeout(handler(task), this.config.taskHandlerTimeoutMs);
    } catch (error) {
      await this.handleTaskError(task, error);

      return;
    }

    try {
      const completedTask = await this.datastore.complete<TaskKind>(task.id);

      this.emit(ProcessorEvents.TASK_COMPLETED, {
        task: completedTask,
        completedAt: completedTask.completedAt || new Date(),
        startedAt,
      });
    } catch (error) {
      this.emit(ProcessorEvents.TASK_COMPLETION_FAILURE, {
        error: error,
        failedAt: new Date(),
        task,
      });
    }
  }

  private async handleTaskError(task: TaskForMapping<TaskMapping, TaskKind>, error: unknown): Promise<void> {
    const failedAt = new Date();
    if (task.retryCount >= this.config.taskHandlerMaxRetries) {
      // Mark the task as failed
      await this.datastore.fail(task.id);
      this.emit(ProcessorEvents.TASK_FAILED, {
        task,
        error,
        failedAt,
      });

      return;
    }

    const delay = this.backOffStrategy({ retryAttempt: task.retryCount });
    const retryAt = new Date(Date.now() + delay);

    await this.datastore.retry(task.id, retryAt);
    this.emit(ProcessorEvents.TASK_RETRY_SCHEDULED, {
      task,
      error,
      errorAt: failedAt,
      retryScheduledAt: retryAt,
    });
  }
}
