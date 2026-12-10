/**
 * Trigger 菜单几何：把 `/`、`@` 菜单钉在 composer 盒上沿。
 *
 * 官方 useTriggerMenu 以光标为锚点，菜单压在输入框上且随光标左右移动。
 * 这里把 composer 盒的视口几何写成盒上的 CSS 变量——菜单层是盒的 DOM 后代，
 * top layer 提升后仍继承这些变量——由 composerShell.css 消费为固定几何。
 * 菜单打开期间用 rAF 持续校正，覆盖侧栏滑移等不改变盒尺寸的位移动画；
 * 盒元素被条件分支重建时在下一次 update 重新挂观测。
 */
import { useEffect, type RefObject } from 'react'

const MENU_GAP_PX = 6

export function useTriggerMenuGeometry(boxRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let observed: HTMLElement | null = null
    let lastKey = ''
    let activeTracking = false
    let raf = 0

    const update = () => {
      const box = boxRef.current
      if (!box) return
      if (activeTracking && box !== observed) {
        resizeObserver.disconnect()
        resizeObserver.observe(box)
      }
      const rect = box.getBoundingClientRect()
      const key = `${rect.left}|${rect.top}|${rect.width}|${window.innerHeight}`
      if (box === observed && key === lastKey) return
      lastKey = key
      observed = box
      box.style.setProperty('--trigger-menu-left', `${rect.left}px`)
      box.style.setProperty('--trigger-menu-width', `${rect.width}px`)
      box.style.setProperty(
        '--trigger-menu-bottom',
        `${window.innerHeight - rect.top + MENU_GAP_PX}px`
      )
    }

    const resizeObserver = new ResizeObserver(update)

    const tick = () => {
      update()
      if (activeTracking) raf = requestAnimationFrame(tick)
    }

    const startTracking = () => {
      const box = boxRef.current
      if (activeTracking) {
        update()
        return
      }
      activeTracking = true
      if (box) resizeObserver.observe(box)
      window.addEventListener('resize', update)
      window.addEventListener('scroll', update, { capture: true, passive: true })
      update()
      raf = requestAnimationFrame(tick)
    }

    const stopTracking = () => {
      if (!activeTracking) return
      activeTracking = false
      cancelAnimationFrame(raf)
      raf = 0
      resizeObserver.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }

    // 首次挂载计算一次初始几何，常规滚动/流式期间不挂全局捕获 scroll 监听，避免强制同步回流。
    update()

    const isOwnedTriggerPopover = (target: EventTarget | null): target is HTMLElement => {
      if (!(target instanceof HTMLElement) || !target.hasAttribute('popover')) return false
      if (!target.querySelector('.astryx-trigger-menu')) return false
      const box = boxRef.current
      return !box || box.contains(target)
    }

    // beforetoggle 在 popover 进入 top-layer 之前同步派发，消除首次打开首帧坐标闪跳
    const onBeforeToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent
      if (!isOwnedTriggerPopover(event.target)) return
      if (toggleEvent.newState === 'open') {
        startTracking()
      } else if (toggleEvent.newState === 'closed') {
        stopTracking()
      }
    }

    const onToggle = (event: Event) => {
      if (!isOwnedTriggerPopover(event.target)) return
      if (event.target.matches(':popover-open')) {
        startTracking()
      } else {
        stopTracking()
      }
    }
    document.addEventListener('beforetoggle', onBeforeToggle, true)
    document.addEventListener('toggle', onToggle, true)

    return () => {
      stopTracking()
      document.removeEventListener('beforetoggle', onBeforeToggle, true)
      document.removeEventListener('toggle', onToggle, true)
      observed?.style.removeProperty('--trigger-menu-left')
      observed?.style.removeProperty('--trigger-menu-width')
      observed?.style.removeProperty('--trigger-menu-bottom')
    }
  }, [boxRef])
}
