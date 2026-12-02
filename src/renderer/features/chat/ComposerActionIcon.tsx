import { motion } from 'framer-motion'
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion'
import type { ComposerPrimaryAction } from './deriveComposerPrimaryAction'

const ACTION_PATHS = {
  send: 'M8 1 L15 8 L12.5 10 L9.5 7 L9.5 15 L6.5 15 L6.5 7 L3.5 10 L1 8 Z',
  stop: 'M8 2 L13 2 L14 3 L14 13 L13 14 L3 14 L2 13 L2 3 L3 2 Z'
}

export function ComposerActionIcon({ kind }: { kind: ComposerPrimaryAction['kind'] }) {
  const reducedMotion = usePrefersReducedMotion()
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      {kind === 'resume' ? (
        <path d="M4 2.7a1 1 0 0 1 1.5-.86l8.1 5.3a1 1 0 0 1 0 1.72l-8.1 5.3A1 1 0 0 1 4 13.3Z" />
      ) : (
        <motion.path initial={false} animate={{ d: ACTION_PATHS[kind] }}
          transition={{ duration: reducedMotion ? 0 : 0.16 }} />
      )}
    </svg>
  )
}
