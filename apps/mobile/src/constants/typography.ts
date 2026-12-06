export const fonts = {
  regular: 'OpenSans_400Regular',
  semibold: 'OpenSans_600SemiBold',
  bold: 'OpenSans_700Bold',
  extrabold: 'OpenSans_800ExtraBold',
} as const;

export const fontSizes = {
  s10: 10,
  s11: 11,
  s12: 12,
  s13: 13,
  s14: 14,
  s15: 15,
  s16: 16,
  s17: 17,
  s18: 18,
  s19: 19,
  s20: 20,
  s22: 22,
  s24: 24,
  s26: 26,
  s30: 30,
  s32: 32,
  s36: 36,
  s44: 44,
} as const;

export const typography = {
  title: { fontFamily: fonts.extrabold, fontSize: fontSizes.s24 },
  heading: { fontFamily: fonts.bold, fontSize: fontSizes.s20 },
  body: { fontFamily: fonts.regular, fontSize: fontSizes.s15 },
  caption: { fontFamily: fonts.regular, fontSize: fontSizes.s12 },
} as const;

export const textStyles = typography;

/** Shared options so navigation headers and tab labels use Open Sans. */
export const headerTitleStyle = { fontFamily: fonts.semibold, fontSize: fontSizes.s17 } as const;
export const headerBackTitleStyle = { fontFamily: fonts.regular, fontSize: fontSizes.s16 } as const;
export const tabBarLabelStyle = { fontFamily: fonts.semibold, fontSize: fontSizes.s11 } as const;
