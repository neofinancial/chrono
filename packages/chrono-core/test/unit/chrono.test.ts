import { afterEach, beforeEach, describe, expect, test, vitest } from 'vitest';
import { mock } from 'vitest-mock-extended';

import { Chrono, type ChronoHandlerRegistrar } from '../../src/chrono';
import type { Datastore } from '../../src/datastore';
import type { ChronoPlugin } from '../../src/plugins';
import { SimpleProcessor } from '../../src/processors/simple-processor';
import { defineTaskFactory } from '../factories/task.factory';

describe('Chrono', () => {
  type TaskData = { someField: number };
  type SecondaryTaskData = { label: string };
  type TaskMapping = {
    'send-test-task': TaskData;
    'send-secondary-task': SecondaryTaskData;
    'send-third-task': { flag: boolean };
  };
  type DatastoreOptions = Record<string, unknown>;

  const taskFactory = defineTaskFactory<TaskMapping, 'send-test-task'>('send-test-task', { someField: 1 });

  let mockDatastore: ReturnType<typeof mock<Datastore<TaskMapping, DatastoreOptions>>>;
  let chrono: Chrono<TaskMapping, DatastoreOptions>;

  beforeEach(() => {
    mockDatastore = mock<Datastore<TaskMapping, DatastoreOptions>>();
    chrono = new Chrono<TaskMapping, DatastoreOptions>(mockDatastore);
  });

  afterEach(() => {
    vitest.resetAllMocks();
  });

  describe('start', () => {
    test('emits ready event when chrono is instantiated successfully', async () => {
      const emitSpy = vitest.spyOn(chrono, 'emit');

      await chrono.start();

      expect(emitSpy).toHaveBeenCalledOnce();
      expect(emitSpy).toHaveBeenCalledWith('started', {
        startedAt: expect.any(Date),
      });
    });
  });

  describe('scheduleTask', () => {
    test('schedule a task successfully', async () => {
      const task = taskFactory.build();
      mockDatastore.schedule.mockResolvedValueOnce(task);

      const result = await chrono.scheduleTask({
        when: task.scheduledAt,
        kind: task.kind,
        data: task.data,
      });

      expect(result).toEqual(task);
    });

    test('calls datastore.schedule successfully', async () => {
      const task = taskFactory.build();
      const datastoreOptions = { transaction: 'test' };
      const priority = 10;
      const idempotencyKey = 'test-idempotency-key';
      mockDatastore.schedule.mockResolvedValueOnce(task);

      await chrono.scheduleTask({
        when: task.scheduledAt,
        kind: task.kind,
        data: task.data,
        priority,
        idempotencyKey,
        datastoreOptions,
      });

      expect(mockDatastore.schedule).toHaveBeenCalledOnce();
      expect(mockDatastore.schedule).toHaveBeenCalledWith({
        when: task.scheduledAt,
        kind: task.kind,
        data: task.data,
        priority,
        idempotencyKey,
        datastoreOptions,
      });
    });
  });

  describe('deleteTask', () => {
    test('calls the datastore to delete a task by id', async () => {
      const task = taskFactory.build();
      mockDatastore.delete.mockResolvedValueOnce(task);

      await chrono.deleteTask(task.id);

      expect(mockDatastore.delete).toHaveBeenCalledOnce();
      expect(mockDatastore.delete).toHaveBeenCalledWith(task.id);
    });

    test('returns the deleted task', async () => {
      const task = taskFactory.build();
      mockDatastore.delete.mockResolvedValueOnce(task);

      const result = await chrono.deleteTask(task.id);

      expect(result).toEqual(task);
    });
  });

  describe('registerTaskHandler', () => {
    test('throws an error if the handler for the task kind already exists', () => {
      const mockHandler = vitest.fn();

      chrono.registerTaskHandler({
        kind: 'send-test-task',
        handler: mockHandler,
      });

      expect(() =>
        chrono.registerTaskHandler({
          kind: 'send-test-task',
          handler: mockHandler,
        }),
      ).toThrow('Handler for task kind already exists');
    });

    test('throws an error if the task handler timeout is equal to task claim stale timeout', () => {
      const mockHandler = vitest.fn();
      const mockClaimStaleTimeoutMs = 5_000;
      const mockTaskHandlerTimeoutMs = mockClaimStaleTimeoutMs;

      expect(() =>
        chrono.registerTaskHandler({
          kind: 'send-test-task',
          handler: mockHandler,
          processorConfiguration: {
            taskHandlerTimeoutMs: mockTaskHandlerTimeoutMs,
            claimStaleTimeoutMs: mockClaimStaleTimeoutMs,
          },
        }),
      ).toThrow(
        `Task handler timeout (${mockTaskHandlerTimeoutMs}ms) must be less than the claim stale timeout (${mockClaimStaleTimeoutMs}ms)`,
      );
    });

    test('throws an error if the task handler timeout is greter than task claim stale timeout', () => {
      const mockHandler = vitest.fn();
      const mockClaimStaleTimeoutMs = 1000;
      const mockTaskHandlerTimeoutMs = mockClaimStaleTimeoutMs + 1;

      expect(() =>
        chrono.registerTaskHandler({
          kind: 'send-test-task',
          handler: mockHandler,
          processorConfiguration: {
            taskHandlerTimeoutMs: mockTaskHandlerTimeoutMs,
            claimStaleTimeoutMs: mockClaimStaleTimeoutMs,
          },
        }),
      ).toThrow(
        `Task handler timeout (${mockTaskHandlerTimeoutMs}ms) must be less than the claim stale timeout (${mockClaimStaleTimeoutMs}ms)`,
      );
    });

    test('registers a task handler successfully', () => {
      const mockHandler = vitest.fn();

      const result = chrono.registerTaskHandler({
        kind: 'send-test-task',
        handler: mockHandler,
      });

      expect(result).toBeInstanceOf(SimpleProcessor);
    });

    test('registers multiple task kinds on a single shared processor', () => {
      const result = chrono.registerTaskHandler({
        handlers: {
          'send-test-task': async (task) => {
            const _value: number = task.data.someField;
            void _value;
          },
          'send-secondary-task': async (task) => {
            const _label: string = task.data.label;
            void _label;
          },
        },
      });

      result.on('taskCompleted', ({ task }) => {
        if (task.kind === 'send-test-task') {
          const _value: number = task.data.someField;
          void _value;
        } else {
          const _label: string = task.data.label;
          void _label;
        }
      });

      expect(result).toBeInstanceOf(SimpleProcessor);
    });

    test('throws when handlers map is empty', () => {
      expect(() =>
        chrono.registerTaskHandler<never>({
          handlers: {},
        }),
      ).toThrow('At least one task kind must be provided');
    });

    test('throws when registering a multi-kind processor with an already-registered kind without partial registration', () => {
      chrono.registerTaskHandler({
        handlers: {
          'send-secondary-task': vitest.fn(),
        },
      });

      expect(() =>
        chrono.registerTaskHandler({
          handlers: {
            'send-test-task': vitest.fn(),
            'send-secondary-task': vitest.fn(),
          },
        }),
      ).toThrow('Handler for task kind already exists');

      // Ensure 'send-test-task' was not partially registered
      expect(() =>
        chrono.registerTaskHandler({
          handlers: {
            'send-test-task': vitest.fn(),
          },
        }),
      ).not.toThrow();
    });

    test('starts and stops a shared multi-kind processor only once', async () => {
      const startSpy = vitest.spyOn(SimpleProcessor.prototype, 'start').mockResolvedValue(undefined);
      const stopSpy = vitest.spyOn(SimpleProcessor.prototype, 'stop').mockResolvedValue(undefined);

      chrono.registerTaskHandler({
        handlers: {
          'send-test-task': vitest.fn(),
          'send-secondary-task': vitest.fn(),
        },
      });

      await chrono.start();
      await chrono.stop();

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    test('preserves ChronoHandlerRegistrar covariance for multi-kind registration', () => {
      type NarrowMapping = {
        'send-test-task': TaskData;
        'send-secondary-task': SecondaryTaskData;
      };

      const registerSubset = (registrar: ChronoHandlerRegistrar<NarrowMapping>) =>
        registrar.registerTaskHandler({
          handlers: {
            'send-test-task': async (task) => {
              const _value: number = task.data.someField;
              void _value;
            },
            'send-secondary-task': async (task) => {
              const _label: string = task.data.label;
              void _label;
            },
          },
        });

      const processor = registerSubset(chrono);
      expect(processor).toBeInstanceOf(SimpleProcessor);
    });
  });

  describe('use', () => {
    test('calls plugin.register()', () => {
      const registerFn = vitest.fn();
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'test-plugin',
        register: registerFn,
      };

      chrono.use(plugin);

      expect(registerFn).toHaveBeenCalledOnce();
    });

    test('returns the plugin API', () => {
      const pluginApi = { greet: () => 'hello' };
      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions, typeof pluginApi> = {
        name: 'api-plugin',
        register: () => pluginApi,
      };

      const result = chrono.use(plugin);

      expect(result).toBe(pluginApi);
    });

    test('throws when called after start()', async () => {
      await chrono.start();

      const plugin: ChronoPlugin<TaskMapping, DatastoreOptions> = {
        name: 'late-plugin',
        register: vitest.fn(),
      };

      expect(() => chrono.use(plugin)).toThrow('Cannot register plugin "late-plugin" after Chrono has started');
    });
  });
});
