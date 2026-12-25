import { useLayoutEffect, useRef } from 'react'
import gsap from 'gsap'

/** Hiện dần phần tử gắn ref mỗi khi `key` đổi. Bỏ qua khi máy bật "giảm chuyển động". */
export function useEnter(key, from = { y: 8 }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    if (!ref.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    // clearProps: transform còn sót lại sẽ làm lệch phần tử position: fixed bên trong
    const tween = gsap.from(ref.current, { opacity: 0, duration: 0.13, ease: 'power2.out', clearProps: 'all', ...from })
    return () => tween.revert()
  }, [key])
  return ref
}
