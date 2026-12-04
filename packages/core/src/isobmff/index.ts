export type {
  ParseError,
  RawBox,
  BoxSizeMode,
  TrackInfo,
  SampleTiming,
  TrunBox,
  TfdtBox,
  TfhdBox,
  TrafChild,
  TrafBox,
  MoofChild,
  MoofBox,
  MdatRange,
  SegmentChild,
  ParsedInit,
  ParsedSegment,
} from './types.js';
export {
  MAX_BOX_DEPTH,
  isParseError,
  parseError,
  readBoxHeader,
  readChildBoxes,
  requireChild,
} from './box-reader.js';
export type { BoxHeader } from './box-reader.js';
export { parseInitSegment, parseMediaSegment } from './parse.js';
export { stripPrivateBoxes } from './strip.js';
export {
  serializeInitSegment,
  serializeMediaSegment,
  extractMdatPayloads,
  TRUN_DATA_OFFSET,
  TRUN_FIRST_SAMPLE_FLAGS,
  TRUN_SAMPLE_DURATION,
  TRUN_SAMPLE_SIZE,
  TRUN_SAMPLE_FLAGS,
  TRUN_SAMPLE_CTO,
} from './serialize.js';
export type { SerializeOptions } from './serialize.js';
