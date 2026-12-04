/** Web asset, donor and initial-state loading (task 15.2). */
export * from './donors';
export * from './initial-state';
export { loadRuntimeBundle as loadRuntimeFiles } from '../runtime/assets';
export type { RuntimeNotBundled } from '../runtime/assets';
