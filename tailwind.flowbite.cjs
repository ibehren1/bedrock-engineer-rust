// Flowbite's look, adapted to Tailwind CSS 4. Two things:
//
// 1. Theme config: Flowbite 2's colour palette in place of Tailwind's (blue-600 is #1C64F2, not
//    Tailwind's #2563EB), plus shadow-sm-light and h-modal. Flowbite 5 no longer ships them, so
//    they are written out below. index.css loads this file with @plugin for that.
//
// 2. Base styles for form controls and tooltips, from the flowbite 5 plugin: the select chevron,
//    checkbox and radio drawing, tooltip arrows. Tailwind CSS 3 put these and the utilities in
//    one cascade, so a rule like `select:not([size])` (padding-right for the chevron) outranked
//    `.px-2` by specificity. Tailwind CSS 4 puts base styles in a layer below utilities, where
//    any utility wins. So @plugin doesn't emit them (`base` is off); the Vite config renders
//    them on their own (`base: true`) to a file that index.css imports into the utilities
//    layer, ahead of Tailwind's utilities: specificity decides again, as before.
//
// The plugin draws the chevron as an SVG data URI from theme('colors.…'). Tailwind CSS 4 answers
// theme() with a CSS variable, which never resolves inside an image, so colour lookups are
// answered from the palette below, as Tailwind CSS 3 did.
const plugin = require('tailwindcss/plugin')
const flowbite = require('flowbite/plugin')

const colors = {
  transparent: 'transparent',
  white: '#ffffff',
  black: '#000000',
  gray: {
    50: '#F9FAFB',
    100: '#F3F4F6',
    200: '#E5E7EB',
    300: '#D1D5DB',
    400: '#9CA3AF',
    500: '#6B7280',
    600: '#4B5563',
    700: '#374151',
    800: '#1F2937',
    900: '#111827'
  },
  red: {
    50: '#FDF2F2',
    100: '#FDE8E8',
    200: '#FBD5D5',
    300: '#F8B4B4',
    400: '#F98080',
    500: '#F05252',
    600: '#E02424',
    700: '#C81E1E',
    800: '#9B1C1C',
    900: '#771D1D'
  },
  orange: {
    50: '#FFF8F1',
    100: '#FEECDC',
    200: '#FCD9BD',
    300: '#FDBA8C',
    400: '#FF8A4C',
    500: '#FF5A1F',
    600: '#D03801',
    700: '#B43403',
    800: '#8A2C0D',
    900: '#771D1D'
  },
  yellow: {
    50: '#FDFDEA',
    100: '#FDF6B2',
    200: '#FCE96A',
    300: '#FACA15',
    400: '#E3A008',
    500: '#C27803',
    600: '#9F580A',
    700: '#8E4B10',
    800: '#723B13',
    900: '#633112'
  },
  green: {
    50: '#F3FAF7',
    100: '#DEF7EC',
    200: '#BCF0DA',
    300: '#84E1BC',
    400: '#31C48D',
    500: '#0E9F6E',
    600: '#057A55',
    700: '#046C4E',
    800: '#03543F',
    900: '#014737'
  },
  teal: {
    50: '#EDFAFA',
    100: '#D5F5F6',
    200: '#AFECEF',
    300: '#7EDCE2',
    400: '#16BDCA',
    500: '#0694A2',
    600: '#047481',
    700: '#036672',
    800: '#05505C',
    900: '#014451'
  },
  blue: {
    50: '#EBF5FF',
    100: '#E1EFFE',
    200: '#C3DDFD',
    300: '#A4CAFE',
    400: '#76A9FA',
    500: '#3F83F8',
    600: '#1C64F2',
    700: '#1A56DB',
    800: '#1E429F',
    900: '#233876'
  },
  indigo: {
    50: '#F0F5FF',
    100: '#E5EDFF',
    200: '#CDDBFE',
    300: '#B4C6FC',
    400: '#8DA2FB',
    500: '#6875F5',
    600: '#5850EC',
    700: '#5145CD',
    800: '#42389D',
    900: '#362F78'
  },
  purple: {
    50: '#F6F5FF',
    100: '#EDEBFE',
    200: '#DCD7FE',
    300: '#CABFFD',
    400: '#AC94FA',
    500: '#9061F9',
    600: '#7E3AF2',
    700: '#6C2BD9',
    800: '#5521B5',
    900: '#4A1D96'
  },
  pink: {
    50: '#FDF2F8',
    100: '#FCE8F3',
    200: '#FAD1E8',
    300: '#F8B4D9',
    400: '#F17EB8',
    500: '#E74694',
    600: '#D61F69',
    700: '#BF125D',
    800: '#99154B',
    900: '#751A3D'
  }
}

/** theme('colors.blue.600') → '#1C64F2', from the palette above. */
const paletteColor = (path) => {
  const match = /^colors\.([a-z]+)\.?(\d+)?$/.exec(path)
  if (!match) return undefined
  const entry = colors[match[1]]
  return typeof entry === 'string' ? entry : entry?.[match[2]]
}

// The app uses none of Flowbite's charts, data tables or text editor, which are on by default.
const { handler } = flowbite({ charts: false, datatables: false, wysiwyg: false })

/** The variables flowbite 5's styles read, which only its own theme files define. */
const variables = {
  '--color-brand': 'var(--accent)',
  '--color-body': colors.gray[500],
  '--color-default': colors.gray[500],
  '--color-dark': colors.gray[800],
  '--color-neutral-tertiary': colors.gray[200],
  '--color-neutral-quaternary': colors.gray[200],
  '--color-white': colors.white
}

/** Where flowbite 5 draws checkboxes and radios differently from how the app wants them. */
const overrides = {
  // Flowbite 5 dropped the gap between the control and its focus ring.
  "[type='checkbox']:focus, [type='radio']:focus": {
    '--tw-ring-offset-width': '2px',
    '--tw-ring-shadow':
      'var(--tw-ring-inset) 0 0 0 calc(2px + var(--tw-ring-offset-width)) var(--tw-ring-color)'
  },
  // It also fills a checked radio with the brand colour, ignoring text-accent and the like.
  "[type='radio']:checked:before, [type='radio']:disabled:checked:before": {
    'background-color': 'currentColor'
  }
}

module.exports = plugin.withOptions(
  ({ base = false } = {}) =>
    (api) => {
      if (!base) return
      api.addBase({ ':root': variables })
      handler({
        ...api,
        theme: (path, fallback) => paletteColor(path) ?? api.theme(path, fallback)
      })
      api.addBase(overrides)
    },
  () => ({
    theme: {
      extend: {
        height: { modal: 'calc(100% - 2rem)' },
        boxShadow: { 'sm-light': '0 2px 5px 0px rgba(255, 255, 255, 0.08)' },
        colors
      }
    }
  })
)
