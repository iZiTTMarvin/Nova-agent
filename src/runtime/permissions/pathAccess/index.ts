export {
  CanonicalPathCache,
  canonicalWorkspaceKey,
  canonicalizeExistingPath,
  canonicalizeExistingPathAsync,
  canonicalizeTargetPath,
  createCanonicalPathCache,
  deriveWorkspaceKeyHash,
  isPathWithinRoot,
  lexicalNormalize,
  normalizeDrive,
  toWorkspaceRelativePath,
  type CanonicalResult
} from './canonicalPath'
export {
  classifyCredentialPath,
  classifyProtectedConfigPath,
  type CredentialPathCheck,
  type ProtectedConfigPathCheck
} from './protectedPaths'
export { resolvePathAccess, isPathAccessible, type PathAccessResolution } from './pathAccessPolicy'
export {
  addSessionPathGrant,
  clearExecutionPathGrants,
  clearSessionPathGrants,
  getExecutionPathGrants,
  getSessionPathGrants,
  listPathGrantsForAccess,
  matchExactGrant,
  matchExactWriteGrant,
  matchPathGrant,
  replaceSkillPathGrants,
  setExecutionPathGrants
} from './sessionPathGrants'
