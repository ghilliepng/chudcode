// Semantic tokens (border, card, muted-foreground, ...) are used by the Roadmap dashboard, which is
// ported from a T3 Code fork. They resolve to CSS variables in src/index.css that follow Chud Code's
// theme (--accent, --surface-bg, --text-primary), so the dashboard picks up the user's theme.
const token = (name) => `rgb(var(--rm-${name}) / <alpha-value>)`;

// Shades built from the active theme (src/utils/themeTokens.ts): `brand` follows the accent, `slate` keeps
// Tailwind's lightness and takes the text colour's tint. The mobile app doesn't set these, so slate falls back.
const brand = Object.fromEntries([100, 200, 300, 400, 500].map((n) => [n, `rgb(var(--brand-${n}) / <alpha-value>)`]));
const slate = Object.fromEntries(
  Object.entries({
    50: '248 250 252',
    100: '241 245 249',
    200: '226 232 240',
    300: '203 213 225',
    400: '148 163 184',
    500: '100 116 139',
    600: '71 85 105',
    700: '51 65 85',
    800: '30 41 59',
    900: '15 23 42',
    950: '2 6 23',
  }).map(([n, rgb]) => [n, `rgb(var(--slate-${n}, ${rgb}) / <alpha-value>)`])
);

module.exports = {
  content: ['./index.html', './src/**/*.{ts,tsx}', './mobile/index.html', './mobile/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['Cascadia Code', 'JetBrains Mono', 'Consolas', 'monospace'],
      },
      fontSize: {
        '2xs': ['11px', { lineHeight: '15px' }],
        '3xs': ['10.5px', { lineHeight: '14px' }],
        '4xs': ['9.5px', { lineHeight: '12px' }],
      },
      // Any whole-number opacity (bg-card/35, border-border/64, ...), as the ported dashboard uses.
      opacity: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), String(i / 100)])),
      colors: {
        brand,
        slate,
        strong: 'var(--text-strong)',
        sidebar: token('sidebar'),
        border: token('border'),
        input: token('input'),
        ring: token('ring'),
        background: token('background'),
        foreground: token('foreground'),
        card: { DEFAULT: token('card'), foreground: token('foreground') },
        popover: { DEFAULT: token('popover'), foreground: token('foreground') },
        muted: { DEFAULT: token('muted'), foreground: token('muted-foreground') },
        primary: { DEFAULT: token('primary'), foreground: token('primary-foreground') },
        secondary: { DEFAULT: token('muted'), foreground: token('foreground') },
        accent: { DEFAULT: token('muted'), foreground: token('foreground') },
        destructive: { DEFAULT: token('destructive'), foreground: token('foreground') },
        success: { DEFAULT: token('success'), foreground: token('foreground') },
        warning: { DEFAULT: token('warning'), foreground: token('foreground') },
        info: { DEFAULT: token('info'), foreground: token('foreground') },
      },
    },
  },
  plugins: [],
};
