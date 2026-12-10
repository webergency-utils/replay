import
{
    DEFAULT_VIEWPORT_MARGIN_PX,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    resolveEffectiveViewportMarginPx
}
    from './constants';
import { ReplayRecorder } from './recorder';
import type
{
    DecodedReplayFrame,
    FlawThresholdConfig,
    KeyframeBudgetConfig,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayEndpointResolver,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFlushEncoding,
    ReplayFlushMeta,
    ReplayHeadersResolver,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPointerEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
}
    from './types';

export function createRecorder( options?: ReplayRecorderOptions ): ReplayRecorder
{
    return new ReplayRecorder( options );
}

export type {
    DecodedReplayFrame,
    FlawThresholdConfig,
    KeyframeBudgetConfig,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayEndpointResolver,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFlushEncoding,
    ReplayFlushMeta,
    ReplayHeadersResolver,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPointerEvent,
    ReplayRecorderOptions,
    ReplayRecording,
    ReplayResizeEvent,
    ReplayScrollEvent,
    ReplaySnapshotEvent,
    ReplayStats,
    VisualBox,
    VisualGeometryUpdate,
    VisualStyleRecord
};

export
{
    DEFAULT_VIEWPORT_MARGIN_PX,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    ReplayRecorder,
    resolveEffectiveViewportMarginPx
};
