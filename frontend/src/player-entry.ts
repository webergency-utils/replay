import { DEFAULT_MAX_DECOMPRESSED_BYTES } from './codec';
import
{
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE
}
    from './constants';
import { ReplayPlayer } from './player';
import type
{
    DecodedReplayFrame,
    FlawReelWindow,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayBinaryInput,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFrameInput,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPlayerOptions,
    ReplayPointerEvent,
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

export function createPlayer(
    container: HTMLElement,
    recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
    options?: ReplayPlayerOptions
): ReplayPlayer
{
    return new ReplayPlayer( container, recording, options );
}

export type {
    DecodedReplayFrame,
    FlawReelWindow,
    ReplayAnimationEvent,
    ReplayAnimationKeyframe,
    ReplayBinaryInput,
    ReplayCaptureMode,
    ReplayClickEvent,
    ReplayErrorEvent,
    ReplayErrorSource,
    ReplayEvent,
    ReplayFlawEvent,
    ReplayFlawKind,
    ReplayFlawPriority,
    ReplayFrameInput,
    ReplayHoverEvent,
    ReplayInputEvent,
    ReplayPatchEvent,
    ReplayPlayerOptions,
    ReplayPointerEvent,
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
    DEFAULT_MAX_DECOMPRESSED_BYTES,
    REPLAY_CAPTURE_MODE,
    REPLAY_EVENT_OPCODE,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    REPLAY_PROTOCOL_VERSION,
    REPLAY_WIRE_MODE,
    ReplayPlayer
};
