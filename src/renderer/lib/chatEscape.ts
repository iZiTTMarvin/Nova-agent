type EscapeHandler = (event: KeyboardEvent) => boolean

const handlers: Record<'status' | 'stop', Set<EscapeHandler>> = {
  status: new Set(),
  stop: new Set()
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  const layers = document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="menu"], [role="listbox"]')
  if (Array.from(layers).some(layer => !layer.closest('[aria-hidden="true"], [inert]') &&
      layer.checkVisibility({ visibilityProperty: true, opacityProperty: true }))) return
  for (const handler of [...handlers.status, ...handlers.stop]) {
    if (handler(event)) {
      event.preventDefault()
      return
    }
  }
}

export function registerChatEscape(kind: keyof typeof handlers, handler: EscapeHandler): () => void {
  window.addEventListener('keydown', handleEscape)
  handlers[kind].add(handler)
  return () => {
    handlers[kind].delete(handler)
    if (handlers.status.size + handlers.stop.size === 0) window.removeEventListener('keydown', handleEscape)
  }
}
