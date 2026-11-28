import type { TaskHandlerMap, TaskMappingBase } from '..';
import { type BackoffStrategyOptions, backoffStrategyFactory } from '../backoff-strategy';
import type { Datastore } from '../datastore';
import type { Processor } from './processor';
import { SimpleProcessor, type SimpleProcessorConfiguration } from './simple-processor';

/**
 * Configuration for the processor. Default to simple processor.
 * @default { type: 'simple' } if no configuration is provided.
 */
export type ProcessorConfiguration = Partial<SimpleProcessorConfiguration> & { type?: 'simple' };

export type CreateProcessorInput<
  TaskKind extends Extract<keyof TaskMapping, string>,
  TaskMapping extends TaskMappingBase,
  DatastoreOptions,
> = {
  datastore: Datastore<TaskMapping, DatastoreOptions>;
  handlers: Partial<TaskHandlerMap<TaskKind, TaskMapping>>;
  configuration?: ProcessorConfiguration;
  backoffStrategyOptions?: BackoffStrategyOptions;
};

export function createProcessor<
  TaskKind extends Extract<keyof TaskMapping, string>,
  TaskMapping extends TaskMappingBase,
  DatastoreOptions,
>(input: CreateProcessorInput<TaskKind, TaskMapping, DatastoreOptions>): Processor<TaskKind, TaskMapping> {
  const backoffStrategy = backoffStrategyFactory(input.backoffStrategyOptions);

  const processorType = input.configuration?.type ?? 'simple';

  if (processorType === 'simple') {
    return new SimpleProcessor<TaskKind, TaskMapping, DatastoreOptions>(
      input.datastore,
      input.handlers,
      backoffStrategy,
      input.configuration,
    );
  }

  const _unreachable: never = processorType;

  throw new Error(`Unknown processor type: ${processorType}`);
}
