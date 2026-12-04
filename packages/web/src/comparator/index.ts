/**
 * Comparator barrel (task 15.6; Requirements 22.5, 22.6, 21.5).
 *
 * This is the only web module that takes both a Sender_Expectation and telemetry. `@ghost-stream/core`
 * must never import it (checked by `comparator.test.ts`), and `telemetry/` does not either.
 */
export {
  encodeSenderExpectation,
  holesText,
  indicesText,
  itemToJson,
  itemsOfLayer,
  parseHolesText,
  parseIndicesText,
  parseRatsText,
  parseSenderExpectation,
  ratsText,
  type EncodeOptions,
  type EvidenceLayer,
  type ExpectedHole,
  type ExpectedItem,
  type ExpectedItemOf,
  type ExpectedRuntime,
  type ParseSenderExpectationResult,
  type ParsedSenderExpectation,
} from './expectation';
export { makeRat, parseRatText, ratText, ratToSeconds, ratsEqual, type Rat } from './rational';
export {
  STRUCTURAL_ANALYSES,
  measureAllStructural,
  measureAvDeltas,
  measureBounds,
  measureHoles,
  measureSegmentTags,
  toRat,
  type StructuralMeasurement,
} from './structural';
export {
  buildF1Expectation,
  buildF2Expectation,
  buildF3Expectation,
  buildF4Expectation,
  buildF5Expectation,
  buildSenderExpectation,
  type BuildOptions,
  type BuildSenderExpectationInput,
} from './build';
export {
  compare,
  type CompareOptions,
  type ComparedItem,
  type ComparisonOutcome,
  type ComparisonResult,
  type Divergence,
  type ItemOutcome,
  type LayerReport,
  type LayerStatus,
  type ReproducedReport,
  type TimeBasis,
} from './compare';
