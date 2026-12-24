import colors from 'tailwindcss/colors'
import plugin from 'tailwindcss/plugin'

// Mọi lớp màu đang có (bg-slate-900, text-indigo-300...) giữ nguyên tên; chế độ sáng chỉ đổi giá trị biến CSS.
const SLATE = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]
const SLATE_LIGHT = {
  50: colors.slate[950],
  100: colors.slate[900],
  200: colors.slate[800],
  300: colors.slate[700],
  400: colors.slate[600],
  500: colors.slate[500],
  600: colors.slate[400],
  700: colors.slate[300],
  800: colors.slate[200],
  900: '#ffffff',
  950: colors.slate[50],
}
const ACCENTS = ['indigo', 'violet', 'sky', 'emerald', 'amber', 'rose', 'pink']
const TEXT_LIGHT = { 100: 900, 200: 800, 300: 800, 400: 700 }
const SURFACE_LIGHT = { 900: 200, 950: 100 }

const rgb = (hex) => hex.match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16)).join(' ')
const cssVar = (name) => `rgb(var(--${name}) / <alpha-value>)`

const dark = { '--line': '255 255 255', '--app': '6 9 19', '--bar': '9 13 26' }
const light = { '--line': '15 23 42', '--app': '234 239 246', '--bar': '255 255 255' }
const palette = { slate: {}, line: cssVar('line'), app: cssVar('app'), bar: cssVar('bar') }
const textColor = {}

for (const s of SLATE) {
  dark[`--slate-${s}`] = rgb(colors.slate[s])
  light[`--slate-${s}`] = rgb(SLATE_LIGHT[s])
  palette.slate[s] = cssVar(`slate-${s}`)
}
for (const c of ACCENTS) {
  textColor[c] = {}
  palette[c] = {}
  for (const [s, l] of Object.entries(TEXT_LIGHT)) {
    dark[`--${c}-t${s}`] = rgb(colors[c][s])
    light[`--${c}-t${s}`] = rgb(colors[c][l])
    textColor[c][s] = cssVar(`${c}-t${s}`)
  }
  for (const [s, l] of Object.entries(SURFACE_LIGHT)) {
    dark[`--${c}-${s}`] = rgb(colors[c][s])
    light[`--${c}-${s}`] = rgb(colors[c][l])
    palette[c][s] = cssVar(`${c}-${s}`)
  }
}

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Be Vietnam Pro"', 'Inter', 'system-ui', 'sans-serif'],
      },
      colors: palette,
      textColor,
      // text-white vẫn là trắng (chữ trên nút màu); chỉ viền và nền mờ đổi theo chế độ
      borderColor: { white: cssVar('line') },
      backgroundColor: { white: cssVar('line') },
    },
  },
  plugins: [
    plugin(({ addBase }) =>
      addBase({
        // .on-video: khung phát luôn tối ở cả hai chế độ
        ':root, .on-video': { ...dark, colorScheme: 'dark' },
        ':root.light': { ...light, colorScheme: 'light' },
      })
    ),
  ],
}
