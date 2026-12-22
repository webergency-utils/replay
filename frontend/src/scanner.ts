export
{
    INH_KEYS as INHERITABLE_STYLE_KEYS,
    StyleRegistry,
    extractInheritedStyleFromComputed,
    extractRootInheritedStyle,
    extractVisualStyle,
    hasVisualSurface,
    isTransparentColor,
    resolveEffectiveStyleRecord
}
    from './scanner/style-registry';
export type { InheritableStyleKey, ScanViewportOptions } from './scanner/style-registry';
export
{
    isIgnoredNode,
    isNoAnimNode,
    maskText,
    maskValue,
    resolveLazyEventSelector,
    serializeSanitizedSvg,
    shouldMaskElement
}
    from './scanner/privacy-mask';
export type
{
    FoldCheckOptions,
    LazyEventSelectorOptions,
    MaskCheckOptions
}
    from './scanner/privacy-mask';
export
{
    childElementsOf,
    createsFixedContainingBlock,
    frameElementOf,
    getElementRect,
    hasActiveAnimation,
    invertTransformRect,
    isInRootOrShadow,
    isInScrollableAncestorLead,
    isNonVisibleOverflow,
    isVisibleComputed,
    isZeroOpacity,
    parentElementOrHost,
    projectUntransformedBoxGeometry,
    readCombinedTransform,
    readComputed,
    readViewportSize,
    readWindowScroll,
    tryReadIframeBody
}
    from './scanner/geometry';
export type
{
    ProjectedBoxGeometry,
    ScrollerRectCache,
    UntransformedBoxRect
}
    from './scanner/geometry';
export
{
    getDirectText,
    getPseudoBoxIds,
    isVisuallyActive
}
    from './scanner/inline-and-pseudo';
export
{
    buildVisualBox,
    eachRunningTransitionKeyframes,
    sampleElementHoverStyle
}
    from './scanner/box-builder';
export
{
    createIncrementalScanContext,
    scanDirtySlice,
    scanMicroCheckpoint,
    scanViewport,
    scanViewportSliced,
    seedIncrementalScanContextFromViewport
}
    from './scanner/incremental-scan';
export type
{
    IncrementalScanContext,
    IncrementalScanResult,
    ScanViewportResult
}
    from './scanner/incremental-scan';
