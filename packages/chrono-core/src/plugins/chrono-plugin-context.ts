import { EventEmitter } from 'node:events';
import type { Chrono, TaskMappingBase } from '../chrono';
import type { Datastore } from '../datastore';
import { type Processor, ProcessorEvents, type ProcessorEventsMap } from '../processors';
import type { PluginLifecycleContext } from './lifecycle-context';
import type { PluginRegistrationContext } from './registration-context';

/**
 * Demultiplexes events from a single shared multi-kind processor into per-kind
 * emitters using a single listener per event on the underlying processor.
 * @internal
 */
export class ProcessorEventRouter<TaskMapping extends TaskMappingBase> {
  private readonly emitters: Map<keyof TaskMapping, EventEmitter<ProcessorEventsMap<keyof TaskMapping, TaskMapping>>> =
    new Map();

  constructor(processor: Processor<keyof TaskMapping, TaskMapping>) {
    processor.on(ProcessorEvents.TASK_CLAIMED, (event) => {
      this.emitters.get(event.task.kind)?.emit(ProcessorEvents.TASK_CLAIMED, event);
    });

    processor.on(ProcessorEvents.TASK_COMPLETED, (event) => {
      this.emitters.get(event.task.kind)?.emit(ProcessorEvents.TASK_COMPLETED, event);
    });

    processor.on(ProcessorEvents.TASK_RETRY_SCHEDULED, (event) => {
      this.emitters.get(event.task.kind)?.emit(ProcessorEvents.TASK_RETRY_SCHEDULED, event);
    });

    processor.on(ProcessorEvents.TASK_FAILED, (event) => {
      this.emitters.get(event.task.kind)?.emit(ProcessorEvents.TASK_FAILED, event);
    });

    processor.on(ProcessorEvents.TASK_COMPLETION_FAILURE, (event) => {
      this.emitters.get(event.task.kind)?.emit(ProcessorEvents.TASK_COMPLETION_FAILURE, event);
    });

    processor.on(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, (event) => {
      for (const emitter of this.emitters.values()) {
        emitter.emit(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, event);
      }
    });
  }

  getEmitter<TaskKind extends keyof TaskMapping>(
    kind: TaskKind,
  ): EventEmitter<ProcessorEventsMap<TaskKind, TaskMapping>> {
    const existing = this.emitters.get(kind);
    if (existing) {
      return existing;
    }

    const emitter = new EventEmitter<ProcessorEventsMap<keyof TaskMapping, TaskMapping>>();
    this.emitters.set(kind, emitter);
    return emitter;
  }
}

/**
 * Chrono's internal implementation of PluginRegistrationContext.
 * Provides plugins with access to Chrono methods and manages lifecycle hooks.
 * @internal
 */
export class ChronoPluginContext<TaskMapping extends TaskMappingBase, DatastoreOptions>
  implements PluginRegistrationContext<TaskMapping, DatastoreOptions>
{
  private readonly startHooks: Array<
    (context: PluginLifecycleContext<TaskMapping, DatastoreOptions>) => Promise<void> | void
  > = [];
  private readonly stopHooks: Array<
    (context: PluginLifecycleContext<TaskMapping, DatastoreOptions>) => Promise<void> | void
  > = [];

  readonly hooks = {
    onStart: (
      handler: (context: PluginLifecycleContext<TaskMapping, DatastoreOptions>) => Promise<void> | void,
    ): void => {
      this.startHooks.push(handler);
    },
    onStop: (
      handler: (context: PluginLifecycleContext<TaskMapping, DatastoreOptions>) => Promise<void> | void,
    ): void => {
      this.stopHooks.push(handler);
    },
  };

  public readonly chrono: Pick<
    Chrono<TaskMapping, DatastoreOptions>,
    'registerTaskHandler' | 'use' | 'scheduleTask' | 'deleteTask'
  >;

  constructor(
    chrono: Chrono<TaskMapping, DatastoreOptions>,
    private readonly processors: Map<keyof TaskMapping, Processor<keyof TaskMapping, TaskMapping>>,
    private readonly datastore: Datastore<TaskMapping, DatastoreOptions>,
    private readonly eventRouters: WeakMap<
      Processor<keyof TaskMapping, TaskMapping>,
      ProcessorEventRouter<TaskMapping>
    > = new WeakMap(),
  ) {
    this.chrono = {
      registerTaskHandler: chrono.registerTaskHandler.bind(chrono),
      use: chrono.use.bind(chrono),
      scheduleTask: chrono.scheduleTask.bind(chrono),
      deleteTask: chrono.deleteTask.bind(chrono),
    };
  }

  /**
   * Create a lifecycle context for passing to hook handlers.
   */
  private createLifecycleContext(): PluginLifecycleContext<TaskMapping, DatastoreOptions> {
    return {
      getRegisteredTaskKinds: () => Array.from(this.processors.keys()),
      getDatastore: () => this.datastore,
      getProcessorEvents: <TaskKind extends keyof TaskMapping>(
        kind: TaskKind,
      ): EventEmitter<ProcessorEventsMap<TaskKind, TaskMapping>> | undefined => {
        const processor = this.processors.get(kind);
        if (!processor) {
          return undefined;
        }

        if (!this.isSharedProcessor(processor)) {
          return processor;
        }

        return this.getOrCreateEventRouter(processor).getEmitter(kind);
      },
    };
  }

  private isSharedProcessor(processor: Processor<keyof TaskMapping, TaskMapping>): boolean {
    return Array.from(this.processors.values()).filter((registered) => registered === processor).length > 1;
  }

  private getOrCreateEventRouter(
    processor: Processor<keyof TaskMapping, TaskMapping>,
  ): ProcessorEventRouter<TaskMapping> {
    const existing = this.eventRouters.get(processor);
    if (existing) {
      return existing;
    }

    const router = new ProcessorEventRouter(processor);
    this.eventRouters.set(processor, router);
    return router;
  }

  /**
   * Execute all registered start hooks in order (FIFO).
   * Called by Chrono during start().
   * @internal
   */
  async executeStartHooks(): Promise<void> {
    const context = this.createLifecycleContext();

    for (const hook of this.startHooks) {
      await hook(context);
    }
  }

  /**
   * Execute all registered stop hooks in reverse order (LIFO).
   * Called by Chrono during stop().
   * @internal
   */
  async executeStopHooks(): Promise<void> {
    const context = this.createLifecycleContext();

    for (const hook of [...this.stopHooks].reverse()) {
      await hook(context);
    }
  }
}
