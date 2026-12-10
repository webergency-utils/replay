import { ConsoleRecorder, resolveConsoleLevels } from './console-recorder';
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
import { NetworkRecorder, sanitizeNetworkUrl } from './network-recorder';
import { Record } from './record';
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
    ConsoleRecorder,
    DEFAULT_VIEWPORT_MARGIN_PX,
    NetworkRecorder,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    Record,
    ReplayRecorder,
    resolveConsoleLevels,
    resolveEffectiveViewportMarginPx,
    sanitizeNetworkUrl
};
