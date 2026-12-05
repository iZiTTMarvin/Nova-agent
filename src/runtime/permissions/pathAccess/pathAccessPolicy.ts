import { isAbsolute, resolve } from 'path'
import type { PathAccessKind, SessionPathGrant } from '../../../shared/permissions/types'
import {
  type CanonicalPathCache,
  canonicalizeTargetPath,
  isPathWithinRoot
} from './canonicalPath'
import { classifyCredentialPath, classifyProtectedConfigPath } from './protectedPaths'
import { matchExactGrant, matchExactWriteGrant, matchPathGrant, listPathGrantsForAccess } from './sessionPathGrants'

export type PathAccessResolution =
  | {
      ok: true
      canonical: string
      scope: 'workspace' | 'granted' | 'external' | 'protected'
      grant?: SessionPathGrant
      protectedReason?: string
      credentialProbe?: boolean
    }
  | { ok: false; reason: string }

export function resolvePathAccess(input: {
  workingDir: string
  inputPath: string
  access: PathAccessKind
  grants?: readonly SessionPathGrant[]
  cache?: CanonicalPathCache
  novaHomeDir?: string
}): PathAccessResolution {
  const workspaceCanon = canonicalizeTargetPath(input.workingDir, input.cache)
  if (!workspaceCanon.ok) {
    return { ok: false, reason: workspaceCanon.reason }
  }

  const resolvedInput = isAbsolute(input.inputPath)
    ? input.inputPath
    : resolve(input.workingDir, input.inputPath)
  const targetCanon = canonicalizeTargetPath(resolvedInput, input.cache)
  if (!targetCanon.ok) {
    return { ok: false, reason: targetCanon.reason }
  }

  if (input.access === 'write') {
    const protectedCheck = classifyProtectedConfigPath(workspaceCanon.path, targetCanon.path, {
      novaHomeDir: input.novaHomeDir,
      cache: input.cache
    })
    if (protectedCheck.protected) {
      const exactGrant = matchExactWriteGrant(input.grants ?? [], targetCanon.path)
      if (exactGrant) {
        return { ok: true, canonical: targetCanon.path, scope: 'granted', grant: exactGrant }
      }
      return {
        ok: true,
        canonical: targetCanon.path,
        scope: 'protected',
        protectedReason: protectedCheck.reason
      }
    }
  }

  if (input.access === 'read') {
    const credentialCheck = classifyCredentialPath(targetCanon.path, {
      novaHomeDir: input.novaHomeDir,
      cache: input.cache
    })
    if (credentialCheck.credential) {
      const exactGrant = matchExactGrant(input.grants ?? [], targetCanon.path, 'read')
      if (exactGrant) {
        return { ok: true, canonical: targetCanon.path, scope: 'granted', grant: exactGrant }
      }
      return {
        ok: true,
        canonical: targetCanon.path,
        scope: 'protected',
        protectedReason: credentialCheck.reason,
        credentialProbe: true
      }
    }
  }

  if (isPathWithinRoot(workspaceCanon.path, targetCanon.path)) {
    return { ok: true, canonical: targetCanon.path, scope: 'workspace' }
  }

  const grant = matchPathGrant(input.grants ?? [], targetCanon.path, input.access)
  if (grant) {
    return { ok: true, canonical: targetCanon.path, scope: 'granted', grant }
  }

  return { ok: true, canonical: targetCanon.path, scope: 'external' }
}

export function isPathAccessible(input: {
  workingDir: string
  inputPath: string
  access: PathAccessKind
  sessionId?: string
  toolCallId?: string
  cache?: CanonicalPathCache
}): boolean {
  const grants = input.sessionId
    ? listPathGrantsForAccess(input.sessionId, input.toolCallId)
    : []
  const resolved = resolvePathAccess({
    workingDir: input.workingDir,
    inputPath: input.inputPath,
    access: input.access,
    grants,
    cache: input.cache
  })
  return resolved.ok && resolved.scope !== 'external' && resolved.scope !== 'protected'
}
