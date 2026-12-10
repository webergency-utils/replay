import
{
    DEFAULT_MAX_DECOMPRESSED_BYTES,
    STYLE_PROP_KEYS,
    cloneSessionDictionaryState,
    commitSessionDictionaryState,
    compressReplayFrame,
    createReplayDecodeContext,
    createSessionDictionaryState,
    decodeReplayFrame,
    decompressReplayFrame,
    encodeReplayFrame,
    estimateCompactBoxBytes,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds,
    ingestContiguousReplayFrame,
    isGzipBytes,
    parseReplayRecordingInput,
    readBinaryInputBytes,
    resetReplayDecodeContext
}
    from './codec';
import { createCompactorKernel } from './compactor';
import { ConsoleRecorder, resolveConsoleLevels } from './console-recorder';
import
{
    DEFAULT_VIEWPORT_MARGIN_PX,
    IGNORED_TAGS,
    INTERACTIVE_SELECTOR,
    INTERACTIVE_TAGS,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    SAFE_STAGE_TAGS,
    TRANSPARENT_VALUES,
    VISUAL_TAGS,
    resolveEffectiveViewportMarginPx
}
    from './constants';
import { NetworkRecorder, sanitizeNetworkUrl } from './network-recorder';
import { ReplayPlayer } from './player';
import { Record } from './record';
import { ReplayRecorder } from './recorder';
import
{
    INHERITABLE_STYLE_KEYS,
    StyleRegistry,
    buildVisualBox,
    extractInheritedStyleFromComputed,
    extractRootInheritedStyle,
    extractVisualStyle,
    getDirectText,
    hasVisualSurface,
    isVisuallyActive,
    maskText,
    resolveEffectiveStyleRecord,
    shouldMaskElement
}
    from './scanner';
import type
{
    CompactBoxTuple,
    CompactEventTuple,
    CompactKeyframeTuple,
    CompactMoveTuple,
    CompactRootStyleTuple,
    CompactStatsTuple,
    CompactStyleTuple,
    CompactorBatchItem,
    CompactorDiscretePatchItem,
    CompactorNodeRemovedItem,
    CompactorPropertySample,
    CompactorTransitionEndItem,
    DecodedReplayFrame,
    FlawReelWindow,
    FlawThresholdConfig,
    FoldedViewportState,
    KeyframeBudgetConfig,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayBinaryInput,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayDecodeContext,
    ReplayEndpointResolver,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFlushEncoding,
    ReplayFlushMeta,
    ReplayFrameInput,
    ReplayHeadersResolver,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPlayerOptions,
    ReplayPointerEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    SessionDictionaryState,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
}
    from './types';

export function createRecorder( options?: ReplayRecorderOptions ): ReplayRecorder
{
    return new ReplayRecorder( options );
}

export function createPlayer(
    container: HTMLElement,
    recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
    options?: ReplayPlayerOptions
): ReplayPlayer
{
    return new ReplayPlayer( container, recording, options );
}

export type { DecompressReplayFrameOptions } from './codec';
export type {
    CompactorCssLoopSpecItem,
    CompactorInputItem,
    CompactorKernel,
    CompactorKernelResult,
    CompactorKeyframeProps,
    CompactorTransitionSpecItem,
    CompactorVisibilityGapItem
} from './compactor';
export type {
    ConsoleLogLevel,
    ConsoleRecorderOptions,
    RecordConsoleConfig,
    RecordedConsoleEntry
} from './console-recorder';
export type { NetworkRecorderOptions, RecordedNetworkRequest } from './network-recorder';
export type {
    RecordBrowserInfo,
    RecordDeviceInfo,
    RecordInitConfig,
    RecordInputMode,
    RecordPageTrigger,
    RecordScreenInfo,
    RecordViewportInfo
} from './record';
export type { InheritableStyleKey, MaskCheckOptions } from './scanner';
export type {
    CompactBoxTuple,
    CompactEventTuple,
    CompactKeyframeTuple,
    CompactMoveTuple,
    CompactRootStyleTuple,
    CompactStatsTuple,
    CompactStyleTuple,
    CompactorBatchItem,
    CompactorDiscretePatchItem,
    CompactorNodeRemovedItem,
    CompactorPropertySample,
    CompactorTransitionEndItem,
    DecodedReplayFrame,
    FlawReelWindow,
    FlawThresholdConfig,
    FoldedViewportState,
    KeyframeBudgetConfig,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayBinaryInput,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayDecodeContext,
    ReplayEndpointResolver,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFlushEncoding,
    ReplayFlushMeta,
    ReplayFrameInput,
    ReplayHeadersResolver,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPlayerOptions,
    ReplayPointerEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    SessionDictionaryState,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
};

export
{
    ConsoleRecorder,
    DEFAULT_MAX_DECOMPRESSED_BYTES,
    DEFAULT_VIEWPORT_MARGIN_PX,
    IGNORED_TAGS,
    INHERITABLE_STYLE_KEYS,
    INTERACTIVE_SELECTOR,
    INTERACTIVE_TAGS,
    NetworkRecorder,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    Record,
    ReplayPlayer,
    ReplayRecorder,
    SAFE_STAGE_TAGS,
    STYLE_PROP_KEYS,
    StyleRegistry,
    TRANSPARENT_VALUES,
    VISUAL_TAGS,
    buildVisualBox,
    cloneSessionDictionaryState,
    commitSessionDictionaryState,
    compressReplayFrame,
    createCompactorKernel,
    createReplayDecodeContext,
    createSessionDictionaryState,
    decodeReplayFrame,
    decompressReplayFrame,
    encodeReplayFrame,
    estimateCompactBoxBytes,
    estimateCompactEventBytes,
    estimateCompactStyleBytes,
    expandTransitiveStyleIds,
    extractInheritedStyleFromComputed,
    extractRootInheritedStyle,
    extractVisualStyle,
    getDirectText,
    hasVisualSurface,
    ingestContiguousReplayFrame,
    isGzipBytes,
    isVisuallyActive,
    maskText,
    parseReplayRecordingInput,
    readBinaryInputBytes,
    resetReplayDecodeContext,
    resolveConsoleLevels,
    resolveEffectiveStyleRecord,
    resolveEffectiveViewportMarginPx,
    sanitizeNetworkUrl,
    shouldMaskElement
};
