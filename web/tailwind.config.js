/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,ts}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // GitHub-dark derived palette for a dense engineering console.
        ink: {
          950: '#0b0f16',
          900: '#0d1117',
          850: '#11161d',
          800: '#161b22',
          700: '#21262d',
          600: '#30363d',
          500: '#484f58',
          400: '#6e7681',
          300: '#8b949e',
          200: '#b1bac4',
          100: '#c9d1d9',
        },
        accent: {
          DEFAULT: '#2f81f7',
          soft: '#1f6feb',
          dim: '#1f6feb33',
        },
        ok: { DEFAULT: '#3fb950', dim: '#033a16' },
        warn: { DEFAULT: '#e3b341', dim: '#3f2d0a' },
        bad: { DEFAULT: '#f85149', dim: '#4c1113' },
        violet: { DEFAULT: '#bc8cff', dim: '#2b1e46' },
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Cascadia Mono', 'Consolas', 'monospace'],
      },
      fontSize: {
        '2xs': ['11px', '16px'],
      },
      boxShadow: {
        panel: '0 1px 0 0 rgba(255,255,255,0.03) inset, 0 8px 24px -12px rgba(0,0,0,0.8)',
      },
    },
  },
  plugins: [],
};