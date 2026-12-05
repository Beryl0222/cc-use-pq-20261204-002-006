/**
 * 双语场次会话入口：请求协议、持久化日志、版本选择与场次要求。
 * 该模块为稳定的库入口，具体同屏分析见 ./review.js 与 ./pairs.js。
 */
export {
  emptyBiState,
  readBiRequest,
  readBiSelection,
  unresolvedBi,
  applyBiRequest,
} from './state.js';
export type { BiRequest, BiOperation, BiTransition } from './state.js';
export { BiJournal } from './journal.js';
export { readRequirements, BI_REQUIREMENT_DEFAULTS } from './requirements.js';
export {
  loadSelection,
  listReviewedVersions,
  sideVersionFromRevision,
} from './selection.js';
export { readBiSpec, inspectBilingual } from './inspect.js';
export { recheckBi } from './recheck.js';
export type { BiRecheckReport, SideRecheck, AffectedPair } from './recheck.js';
