import { mock } from 'vitest-mock-extended';

import type { Datastore } from '../../../src/datastore';
import { ProcessorEvents } from '../../../src/processors/events';
import { SimpleProcessor } from '../../../src/processors/simple-processor';
import { defineTaskFactory } from '../../factories/task.factory';

// Mock node:timers/promises to use the global setTimeout which works with fake timers
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

describe('SimpleProcessor', () => {
  type TaskMapping = {
    'send-test-task': { foo: string };
    'send-other-task': { count: number };
  };
  type DatastoreOptions = Record<string, unknown>;
  const backoffStrategy = () => 1;
  const handler = vi.fn(async () => Promise.resolve());

  const datastore = mock<Datastore<TaskMapping, DatastoreOptions>>();
  const taskFactory = defineTaskFactory<TaskMapping, 'send-test-task'>('send-test-task', { foo: 'bar' });
  const otherTaskFactory = defineTaskFactory<TaskMapping, 'send-other-task'>('send-other-task', { count: 42 });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  describe('constructor', () => {
    test('should throw an error when the task handler timeout is greater than or equal to the claim stale timeout', () => {
      expect(
        () =>
          new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {
            taskHandlerTimeoutMs: 10_000,
            claimStaleTimeoutMs: 10_000,
          }),
      ).toThrow('Task handler timeout (10000ms) must be less than the claim stale timeout (10000ms)');
    });
    test('should throw an error when the claim interval is greater than or equal to the idle interval', () => {
      expect(
        () =>
          new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {
            claimIntervalMs: 10_000,
            idleIntervalMs: 10_000,
          }),
      ).toThrow('Claim interval (10000ms) must be less than the idle interval (10000ms)');
    });

    test('should create a simple processor successfully', () => {
      const processor = new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {});

      expect(processor).toBeInstanceOf(SimpleProcessor);
    });
  });

  describe('start', () => {
    test('should start the processor successfully and call handler every claimIntervalMs if datastore returns a task', async () => {
      const task = taskFactory.build();
      datastore.claim.mockResolvedValue(task);
      const processor = new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {
        claimIntervalMs: 1000,
      });

      await processor.start();

      // First claim happens immediately
      await vi.advanceTimersByTimeAsync(10);
      expect(datastore.claim).toHaveBeenCalledTimes(1);

      // Second claim after claimIntervalMs (1000ms)
      await vi.advanceTimersByTimeAsync(1000);
      expect(datastore.claim).toHaveBeenCalledTimes(2);

      // Stop the processor - need to advance timers to let it exit
      const stopPromise = processor.stop();
      await vi.advanceTimersByTimeAsync(1000);
      await stopPromise;
    });

    test('should start the processor successfully and call handler every idleIntervalMs if datastore does not returns a task', async () => {
      datastore.claim.mockResolvedValue(undefined);
      const processor = new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {
        claimIntervalMs: 10,
        idleIntervalMs: 1000,
        taskHandlerTimeoutMs: 10,
      });

      await processor.start();

      // First claim happens immediately
      await vi.advanceTimersByTimeAsync(10);
      expect(datastore.claim).toHaveBeenCalledTimes(1);

      // Second claim after idleIntervalMs (1000ms)
      await vi.advanceTimersByTimeAsync(1000);
      expect(datastore.claim).toHaveBeenCalledTimes(2);
      expect(handler).not.toHaveBeenCalled();

      // Stop the processor - need to advance timers to let it exit
      const stopPromise = processor.stop();
      await vi.advanceTimersByTimeAsync(1000);
      await stopPromise;
    });
  });

  describe('multi-kind processing', () => {
    test('throws when constructed with empty handlers map', () => {
      expect(() => new SimpleProcessor(datastore, {}, backoffStrategy)).toThrow(
        'At least one task kind must be provided',
      );
    });

    test('throws when a handler value is undefined', () => {
      expect(() => new SimpleProcessor(datastore, { 'send-test-task': undefined }, backoffStrategy)).toThrow(
        'Missing handler for task kind "send-test-task"',
      );
    });

    test('claims across all configured kinds, dispatches to matching handlers, and emits on shared emitter', async () => {
      const testTask = taskFactory.build();
      const otherTask = otherTaskFactory.build();
      const testHandler = vi.fn(async (task: typeof testTask) => {
        expect(task.data.foo).toBe('bar');
      });
      const otherHandler = vi.fn(async (task: typeof otherTask) => {
        expect(task.data.count).toBe(42);
      });

      datastore.claim.mockResolvedValueOnce(testTask).mockResolvedValueOnce(otherTask).mockResolvedValue(undefined);
      datastore.complete.mockResolvedValueOnce(testTask).mockResolvedValueOnce(otherTask);

      const processor = new SimpleProcessor<'send-test-task' | 'send-other-task', TaskMapping, DatastoreOptions>(
        datastore,
        {
          'send-test-task': testHandler,
          'send-other-task': otherHandler,
        },
        backoffStrategy,
        {
          claimIntervalMs: 100,
          idleIntervalMs: 1_000,
        },
      );

      const completedSummaries: string[] = [];
      processor.on(ProcessorEvents.TASK_COMPLETED, ({ task }) => {
        if (task.kind === 'send-test-task') {
          completedSummaries.push(`${task.kind}:${task.data.foo}`);
        } else {
          completedSummaries.push(`${task.kind}:${task.data.count}`);
        }
      });

      await processor.start();

      // First claim -> testTask
      await vi.advanceTimersByTimeAsync(10);
      expect(datastore.claim).toHaveBeenNthCalledWith(1, {
        kinds: ['send-test-task', 'send-other-task'],
        claimStaleTimeoutMs: 10_000,
      });
      expect(testHandler).toHaveBeenCalledWith(testTask);
      expect(otherHandler).not.toHaveBeenCalled();

      // Second claim -> otherTask
      await vi.advanceTimersByTimeAsync(100);
      expect(otherHandler).toHaveBeenCalledWith(otherTask);
      expect(completedSummaries).toEqual(['send-test-task:bar', 'send-other-task:42']);

      const stopPromise = processor.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopPromise;
    });

    test('passes kinds array to datastore.claim when handlers map has one entry', async () => {
      datastore.claim.mockResolvedValue(undefined);

      const processor = new SimpleProcessor(datastore, { 'send-test-task': handler }, backoffStrategy, {
        claimIntervalMs: 100,
        idleIntervalMs: 1_000,
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(10);

      expect(datastore.claim).toHaveBeenCalledWith({
        kinds: ['send-test-task'],
        claimStaleTimeoutMs: 10_000,
      });

      const stopPromise = processor.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopPromise;
    });
  });
});
