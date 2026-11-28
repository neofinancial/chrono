import { afterEach, beforeEach, describe, expect, test, vitest } from 'vitest';
import { mock } from 'vitest-mock-extended';

import { Chrono } from '../../src/chrono';
import type { Datastore } from '../../src/datastore';
import type { ChronoPlugin } from '../../src/plugins';
import { ProcessorEvents } from '../../src/processors';
import { defineTaskFactory } from '../factories/task.factory';

type TaskData = { someField: number };
type TaskMapping = {
  'test-task': TaskData;
  'plugin-task': TaskData;
};
type DatastoreOptions = Record<string, unknown>;

describe('Plugins (integration)', () => {
  let mockDatastore: Datastore<TaskMapping, DatastoreOptions>;
  let chrono: Chrono<TaskMapping, DatastoreOptions>;

  beforeEach(() => {
    mockDatastore = mock<Datastore<TaskMapping, DatastoreOptions>>();
    chrono = new Chrono<TaskMapping, DatastoreOptions>(mockDatastore);
  });

  afterEach(() => {
    vitest.resetAllMocks();
  });

  describe('plugin-to-Chrono interaction', () => {
    test('plugin can register a task handler via context.chrono.registerTaskHandler()', () => {
      const handler = vitest.fn();
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'handler-plugin',
        register(context) {
          context.chrono.registerTaskHandler({
            kind: 'plugin-task',
            handler,
          });
        },
      };

      chrono.use(plugin);

      // Verify by registering the same kind again -- should throw because it's already registered
      expect(() => chrono.registerTaskHandler({ kind: 'plugin-task', handler: vitest.fn() })).toThrow(
        'Handler for task kind already exists',
      );
    });

    test('plugin can register another plugin via context.chrono.use()', () => {
      const innerRegister = vitest.fn();
      const innerPlugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'inner-plugin',
        register: innerRegister,
      };

      const outerPlugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'outer-plugin',
        register(context) {
          context.chrono.use(innerPlugin);
        },
      };

      chrono.use(outerPlugin);

      expect(innerRegister).toHaveBeenCalledOnce();
    });
  });

  describe('lifecycle hooks', () => {
    test('onStart handler fires during chrono.start()', async () => {
      const onStartHandler = vitest.fn();
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'start-hook-plugin',
        register(context) {
          context.hooks.onStart(onStartHandler);
        },
      };

      chrono.use(plugin);

      expect(onStartHandler).not.toHaveBeenCalled();

      await chrono.start();

      expect(onStartHandler).toHaveBeenCalledOnce();
    });

    test('onStop handler fires during chrono.stop()', async () => {
      const onStopHandler = vitest.fn();
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'stop-hook-plugin',
        register(context) {
          context.hooks.onStop(onStopHandler);
        },
      };

      chrono.use(plugin);
      await chrono.start();

      expect(onStopHandler).not.toHaveBeenCalled();

      await chrono.stop();

      expect(onStopHandler).toHaveBeenCalledOnce();
    });

    test('onStart handlers across multiple plugins fire in registration order (FIFO)', async () => {
      const callOrder: string[] = [];

      const pluginA: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-a',
        register(context) {
          context.hooks.onStart(() => {
            callOrder.push('a');
          });
        },
      };

      const pluginB: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-b',
        register(context) {
          context.hooks.onStart(() => {
            callOrder.push('b');
          });
        },
      };

      const pluginC: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-c',
        register(context) {
          context.hooks.onStart(() => {
            callOrder.push('c');
          });
        },
      };

      chrono.use(pluginA);
      chrono.use(pluginB);
      chrono.use(pluginC);

      await chrono.start();

      expect(callOrder).toEqual(['a', 'b', 'c']);
    });

    test('onStop handlers across multiple plugins fire in reverse registration order (LIFO)', async () => {
      const callOrder: string[] = [];

      const pluginA: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-a',
        register(context) {
          context.hooks.onStop(() => {
            callOrder.push('a');
          });
        },
      };

      const pluginB: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-b',
        register(context) {
          context.hooks.onStop(() => {
            callOrder.push('b');
          });
        },
      };

      const pluginC: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'plugin-c',
        register(context) {
          context.hooks.onStop(() => {
            callOrder.push('c');
          });
        },
      };

      chrono.use(pluginA);
      chrono.use(pluginB);
      chrono.use(pluginC);

      await chrono.start();
      await chrono.stop();

      expect(callOrder).toEqual(['c', 'b', 'a']);
    });

    test('onStart lifecycle context reflects all registered task kinds including those added by plugins', async () => {
      let taskKinds: (keyof TaskMapping)[] = [];

      // Register a handler directly on Chrono
      chrono.registerTaskHandler({
        kind: 'test-task',
        handler: vitest.fn(),
      });

      // Plugin registers another handler and inspects task kinds on start
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'inspect-plugin',
        register(context) {
          context.chrono.registerTaskHandler({
            kind: 'plugin-task',
            handler: vitest.fn(),
          });

          context.hooks.onStart((ctx) => {
            taskKinds = ctx.getRegisteredTaskKinds();
          });
        },
      };

      chrono.use(plugin);
      await chrono.start();

      expect(taskKinds).toContain('test-task');
      expect(taskKinds).toContain('plugin-task');
      expect(taskKinds).toHaveLength(2);
    });
  });

  describe('edge cases', () => {
    test('plugin with no hooks does not prevent start/stop from succeeding', async () => {
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'no-hooks-plugin',
        register: vitest.fn(),
      };

      chrono.use(plugin);

      await expect(chrono.start()).resolves.toBeUndefined();
      await expect(chrono.stop()).resolves.toBeUndefined();
    });

    test('plugin that registers a handler for an already-registered kind throws', () => {
      chrono.registerTaskHandler({
        kind: 'test-task',
        handler: vitest.fn(),
      });

      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'duplicate-handler-plugin',
        register(context) {
          context.chrono.registerTaskHandler({
            kind: 'test-task',
            handler: vitest.fn(),
          });
        },
      };

      expect(() => chrono.use(plugin)).toThrow('Handler for task kind already exists');
    });

    test('getProcessorEvents returns kind-filtered emitters for multi-kind processors to avoid duplicate firing', async () => {
      const testTaskFactory = defineTaskFactory<TaskMapping, 'test-task'>('test-task', { someField: 1 });
      const pluginTaskFactory = defineTaskFactory<TaskMapping, 'plugin-task'>('plugin-task', { someField: 2 });

      const sharedProcessor = chrono.registerTaskHandler({
        handlers: {
          'test-task': vitest.fn(),
          'plugin-task': vitest.fn(),
        },
        processorConfiguration: {
          claimIntervalMs: 10,
          idleIntervalMs: 25,
        },
      });

      const testTaskEvents: string[] = [];
      const pluginTaskEvents: string[] = [];
      const unknownErrors: string[] = [];

      let testEmitterRef1: unknown;
      let testEmitterRef2: unknown;

      const metricsPlugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'metrics-plugin',
        register(context) {
          context.hooks.onStart((ctx) => {
            expect(ctx.getRegisteredTaskKinds()).toEqual(['test-task', 'plugin-task']);

            const testEmitter = ctx.getProcessorEvents('test-task');
            const pluginEmitter = ctx.getProcessorEvents('plugin-task');
            testEmitterRef1 = testEmitter;
            testEmitterRef2 = ctx.getProcessorEvents('test-task');

            expect(testEmitter).toBeDefined();
            expect(pluginEmitter).toBeDefined();
            expect(testEmitter).not.toBe(pluginEmitter);
            expect(testEmitter).not.toBe(sharedProcessor);

            testEmitter?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              testTaskEvents.push(task.kind);
            });
            pluginEmitter?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              pluginTaskEvents.push(task.kind);
            });
            testEmitter?.on(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, () => {
              unknownErrors.push('test-task');
            });
            pluginEmitter?.on(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, () => {
              unknownErrors.push('plugin-task');
            });
          });
        },
      };

      chrono.use(metricsPlugin);
      await chrono.start();

      expect(testEmitterRef1).toBe(testEmitterRef2);

      const now = new Date();
      sharedProcessor.emit(ProcessorEvents.TASK_COMPLETED, {
        task: testTaskFactory.build(),
        completedAt: now,
        startedAt: now,
      });
      sharedProcessor.emit(ProcessorEvents.TASK_COMPLETED, {
        task: pluginTaskFactory.build(),
        completedAt: now,
        startedAt: now,
      });
      sharedProcessor.emit(ProcessorEvents.UNKNOWN_PROCESSING_ERROR, {
        error: new Error('db blip'),
        timestamp: now,
      });

      expect(testTaskEvents).toEqual(['test-task']);
      expect(pluginTaskEvents).toEqual(['plugin-task']);
      expect(unknownErrors).toEqual(['test-task', 'plugin-task']);

      await chrono.stop();
    });

    test('multiple plugins share a single router per multi-kind processor without multiplying listeners', async () => {
      const testTaskFactory = defineTaskFactory<TaskMapping, 'test-task'>('test-task', { someField: 1 });

      const sharedProcessor = chrono.registerTaskHandler({
        handlers: {
          'test-task': vitest.fn(),
          'plugin-task': vitest.fn(),
        },
        processorConfiguration: {
          claimIntervalMs: 10,
          idleIntervalMs: 25,
        },
      });

      const pluginOneReceived: string[] = [];
      const pluginTwoReceived: string[] = [];
      let emitterFromPluginOne: unknown;
      let emitterFromPluginTwo: unknown;

      chrono.use({
        name: 'plugin-one',
        register(context) {
          context.hooks.onStart((ctx) => {
            emitterFromPluginOne = ctx.getProcessorEvents('test-task');
            ctx.getProcessorEvents('test-task')?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              pluginOneReceived.push(task.kind);
            });
            ctx.getProcessorEvents('plugin-task')?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              pluginOneReceived.push(task.kind);
            });
          });
        },
      });

      chrono.use({
        name: 'plugin-two',
        register(context) {
          context.hooks.onStart((ctx) => {
            emitterFromPluginTwo = ctx.getProcessorEvents('test-task');
            ctx.getProcessorEvents('test-task')?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              pluginTwoReceived.push(task.kind);
            });
            ctx.getProcessorEvents('plugin-task')?.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
              pluginTwoReceived.push(task.kind);
            });
          });
        },
      });

      await chrono.start();

      // Both plugins share the exact same filtered emitter per kind
      expect(emitterFromPluginOne).toBe(emitterFromPluginTwo);
      // Underlying shared processor only has 1 router listener per event regardless of plugin/kind count
      expect(sharedProcessor.listenerCount(ProcessorEvents.TASK_COMPLETED)).toBe(1);
      expect(sharedProcessor.listenerCount(ProcessorEvents.TASK_CLAIMED)).toBe(1);
      expect(sharedProcessor.listenerCount(ProcessorEvents.UNKNOWN_PROCESSING_ERROR)).toBe(1);

      const now = new Date();
      sharedProcessor.emit(ProcessorEvents.TASK_COMPLETED, {
        task: testTaskFactory.build(),
        completedAt: now,
        startedAt: now,
      });

      expect(pluginOneReceived).toEqual(['test-task']);
      expect(pluginTwoReceived).toEqual(['test-task']);

      await chrono.stop();
    });
  });
});
