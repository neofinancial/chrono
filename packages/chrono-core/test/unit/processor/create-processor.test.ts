import { mock } from 'vitest-mock-extended';
import type { Datastore } from '../../../src';
import { createProcessor } from '../../../src/processors';
import type { ProcessorConfiguration } from '../../../src/processors/create-processor';
import { SimpleProcessor } from '../../../src/processors/simple-processor';

type TaskMapping = {
  test: {
    foo: string;
  };
  other: {
    bar: number;
  };
};

describe('createProcessor', () => {
  const datastore = mock<Datastore<TaskMapping, never>>();
  test('should create a simple processor when no input is provided', () => {
    const processor = createProcessor({
      datastore,
      handlers: { test: async () => {} },
    });

    expect(processor).toBeInstanceOf(SimpleProcessor);
  });

  test('should create a simple processor when input is provided but no type', () => {
    const processor = createProcessor({
      datastore,
      handlers: { test: async () => {} },
      configuration: {},
    });

    expect(processor).toBeInstanceOf(SimpleProcessor);
  });

  test('should create a simple processor when input is provided and type is provided', () => {
    const processor = createProcessor({
      datastore,
      handlers: { test: async () => {} },
      configuration: { type: 'simple' },
    });

    expect(processor).toBeInstanceOf(SimpleProcessor);
  });

  test('should create a simple processor for multi-kind input', () => {
    const processor = createProcessor({
      datastore,
      handlers: {
        test: async () => {},
        other: async () => {},
      },
    });

    expect(processor).toBeInstanceOf(SimpleProcessor);
  });

  test('should throw an error when an unknown processor type is provided', () => {
    expect(() =>
      createProcessor({
        datastore,
        handlers: { test: async () => {} },
        configuration: { type: 'unknown' } as unknown as ProcessorConfiguration,
      }),
    ).toThrow('Unknown processor type: unknown');
  });
});
