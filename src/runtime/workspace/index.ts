/** 工作区路径租约、写集预留与冲突结果。 */
export {
  writerLeaseRegistry,
  DEFAULT_LEASE_TIMEOUT_MS,
  containsWritePath,
  overlapWritePaths,
  type WriteLockRequest,
  type WriteScopeReservation,
  type AcquireResult
} from './WriterLease'
export {
  WORKSPACE_CONFLICT_PREFIX,
  isWorkspaceConflictResult,
  workspaceConflictResult,
  acquirePathWriteLease,
  acquireWriterLeaseOrConflict,
  acquireWorkspaceWriteLock
} from './conflict'
export { resolveWriteScope } from './writeScope'
export {
  BUILD_SKIP_DIRS,
  isPathSkipped,
  loadIgnoreMatcher,
  type IgnoreMatcher
} from './pathExclusions'
export {
  isWorkspaceTrusted,
  isWorkspaceMcpConfigApproved,
  approveWorkspaceMcpConfig,
  getWorkspaceTrustStatus,
  trustWorkspace,
  revokeWorkspaceTrust,
  detectWorkspaceExecutableConfigs,
  type WorkspaceTrustStorageOptions
} from './WorkspaceTrustStore'
