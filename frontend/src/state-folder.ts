export
{
    evaluateCssEasing,
    interpolateAnimationKeyframeAt,
    interpolateCssColor
}
    from './state-folder/easing-color';
export { AdaptiveKeyframer } from './state-folder/keyframer';
export
{
    StateFolder,
    applyBoxMutationEvent,
    buildKeyframeIndex,
    buildSnapshotFromFolded,
    cloneReplayEvent,
    cloneVisualBox,
    computeRecordingDuration,
    findNearestKeyframeIndex,
    foldEventsToState,
    insertReplayEventSorted,
    sliceAnimationAtCutoff
}
    from './state-folder/folder';
export type { FoldEventsOptions } from './state-folder/folder';
export
{
    RollingRingBuffer,
    pickReferencedStyles
}
    from './state-folder/ring-buffer';
export type { RingBufferExportContext } from './state-folder/ring-buffer';
