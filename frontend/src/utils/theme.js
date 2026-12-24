import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core'

export const isLightTheme = () => document.documentElement.classList.contains('light')

export function applyTheme(light) {
  document.documentElement.classList.toggle('light', light)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#ffffff' : '#090d1a')
  try {
    localStorage.setItem('theme', light ? 'light' : 'dark')
  } catch {
    // Trình duyệt chặn lưu trữ: vẫn đổi được trong phiên này
  }
  if (Capacitor.isNativePlatform()) {
    SystemBars.setStyle({ style: light ? SystemBarsStyle.Light : SystemBarsStyle.Dark }).catch(() => {})
  }
}
