/** Left-chamber source loading into the Virtual_FS (task 16.2). */
export { createSourcesStore } from './store';
export type { LoadDroppedResult, SourcesStore, SourcesStoreState } from './store';
export { SourcesProvider, builtinSampleSource, useSources, useSourcesStore } from './react';
export type { SourcesProviderProps, SourcesView } from './react';
export { analyzeDroppedVfs, buildDroppedVfs, pickPlaylistPath, validatePlaylistAt } from './analyze';
export { readDroppedInput } from './read-files';
export type { DroppedInput } from './read-files';
export { DROPPED_FOLDER_LABEL, describeSourceError, isSenderLocalOnly } from './types';
export type {
  BuiltinSampleSource,
  CustomerPlaylistInfo,
  DroppedFile,
  DroppedFolderSource,
  SourceError,
  SourceState,
  SourceStatus,
} from './types';
