/**
 * dither-core: the shared engine behind every dithercn component.
 * Import from `@/lib/dither`.
 */

export {
  readDitherCell,
  resolveColor,
  subscribeToTheme,
  useDitherColors,
} from "./color";
export type {
  DiffuseOptions,
  DiffusionMethod,
  DiffusionOptions,
  DitherMethod,
  ImagePalette,
  OrderedMethod,
  OrderedOptions,
  PaletteColor,
  PixelBuffer,
} from "./diffuse";
export { DITHER_METHODS, ditherImage } from "./diffuse";
export type {
  BloomBoxProps,
  BloomGroupProps,
  FillPatternProps,
  FillRamp,
} from "./fill";
export { BloomBox, BloomGroup, FillPattern } from "./fill";
export type { DitherMatrix, ThresholdMap } from "./matrices";
export {
  BAYER_2,
  BAYER_4,
  BAYER_8,
  BLUE_NOISE_64,
  DITHER_MATRICES,
  getThresholdMap,
  isInked,
  thresholdAt,
} from "./matrices";
export type {
  FrameLoopCallback,
  FrameLoopOptions,
  FrameLoopState,
} from "./motion";
export {
  useDocumentVisible,
  useFrameLoop,
  useInView,
  usePrefersReducedMotion,
} from "./motion";
export type {
  DitherMaskOptions,
  DitherMaskStyleOptions,
  DitherPatternProps,
} from "./pattern";
export {
  DitherPattern,
  ditherMask,
  ditherMaskStyle,
  ditherPath,
} from "./pattern";
export type {
  DitherShaderProps,
  DitherShaderState,
  DitherUniforms,
  ShaderUniformValue,
} from "./shader";
export { DitherShader, MAX_LIVE_CONTEXTS } from "./shader";
export type {
  Bloom,
  FillEdge,
  FillStyleOptions,
  FillTile,
  FillVariant,
  RampOptions,
  RampTile,
} from "./style";
export {
  BLOOM_LEVELS,
  BLOOMS,
  bloomFilter,
  bloomLayerStyle,
  bloomStyle,
  ditherRamp,
  FILL_VARIANTS,
  fillStyle,
  fillTile,
  SERIES_COLORS,
  seriesColor,
} from "./style";
export type {
  DitherColor,
  DitherColorName,
  DitherPalette,
  Rgba,
} from "./tokens";
export {
  cssColor,
  DEFAULT_PALETTE,
  DITHER_COLOR_NAMES,
  DITHER_COLORS,
  MOTION,
} from "./tokens";
