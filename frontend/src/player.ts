import { PlayerControlsUI } from './player/controls-ui';
import { CHROME_CSS, RP_PFX, max } from './player/sanitize';
import { StageReconciler } from './player/stage-reconciler';
import { StageStylesheetManager } from './player/stylesheet-manager';
import { TimelineController } from './player/timeline-controller';
import type
{
    FlawReelWindow,
    ReplayBinaryInput,
    ReplayErrorEvent,
    ReplayFlawEvent,
    ReplayFrameInput,
    ReplayPlayerOptions,
    ReplayRecording
}
    from './types';

export type { FlawReelWindow };

let nextStageInstanceCounter = 0;

export class ReplayPlayer
{
    #controls    : PlayerControlsUI;
    #stylesheets : StageStylesheetManager;
    #reconciler  : StageReconciler;
    #timeline    : TimelineController;

    constructor(
        container: HTMLElement,
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        options: ReplayPlayerOptions = {}
    )
    {
        const stageUid         = `rs-${++nextStageInstanceCounter}`;
        const stageSel         = `[${RP_PFX}stage="${stageUid}"]`;
        const chromeCss        = CHROME_CSS.replace( /@/g, `[data-rp="${stageUid}"]` ).replace( /\?/g, stageSel ).replace( /~/g, RP_PFX ).replace( /`/g, 'background:' ).replace( /\^/g, 'border-' );
        const assetBaseUrl     = options.assetBaseUrl?.trim() || undefined;
        const assetUrlResolver = typeof options.assetUrlResolver === 'function' ? options.assetUrlResolver : undefined;

        this.#controls    = new PlayerControlsUI( container, stageUid, chromeCss, options );
        this.#stylesheets = new StageStylesheetManager(
            stageUid,
            stageSel,
            chromeCss,
            this.#controls.scopedStyleEl,
            assetBaseUrl,
            assetUrlResolver
        );
        this.#reconciler = new StageReconciler(
            stageUid,
            this.#controls.getStageElements(),
            this.#stylesheets,
            {
                isDestroyed           : () => this.#timeline.isDestroyed,
                getIngestEpoch        : () => this.#timeline.ingestEpoch,
                onImageErrorReconcile : () => this.#timeline.reconcileCurrent()
            },
            {
                stageLeadPx      : max( 0, options.viewportMarginPx ?? 0 ),
                showSkipped      : !!options.showSkipped,
                assetBaseUrl     : assetBaseUrl,
                assetUrlResolver : assetUrlResolver
            }
        );
        this.#timeline = new TimelineController(
            options,
            this.#stylesheets,
            this.#reconciler,
            {
                syncControls      : () => this.#controls.updateControlsUI(),
                syncScale         : () => this.#controls.updateScale( this.#reconciler.viewportWidth, this.#reconciler.viewportHeight ),
                syncPauseAttr     : ( playing ) => this.#controls.syncPauseAttr( playing ),
                rebuildPins       : ( pins, durationMs ) => this.#controls.rebuildPins( pins, durationMs ),
                isFullscreen      : () => this.#controls.isFullscreen,
                restoreFullscreen : () => this.#controls.setFullscreen( true ),
                destroyUI         : () => this.#controls.destroy()
            }
        );

        this.#controls.bindActions({
            getSnapshot : () =>
            {
                return {
                    playing       : this.#timeline.isPlaying,
                    currentTimeMs : this.#timeline.currentTime,
                    durationMs    : this.#timeline.duration,
                    speed         : this.#timeline.speed,
                    flawReel      : this.#timeline.flawReel,
                    flawPinCount  : this.#timeline.flawPinCount,
                    viewportW     : this.#reconciler.viewportWidth,
                    viewportH     : this.#reconciler.viewportHeight
                };
            },
            play             : () => this.#timeline.play(),
            pause            : () => this.#timeline.pause(),
            seek             : ( ts ) => this.#timeline.seek( ts ),
            seekFromUser     : ( ts ) => this.#timeline.seekFromUserControl( ts ),
            onScrubberChange : ( ts ) => this.#timeline.onScrubberChange( ts ),
            stepFlaw         : ( fwd ) => this.#timeline.stepFlaw( fwd ),
            setFlawReel      : ( enabled ) => this.#timeline.setFlawReel( enabled ),
            setSpeed         : ( rate ) => this.#timeline.setSpeed( rate )
        });

        this.#timeline.loadInitial( recording, !!options.autoPlay );
    }

    get shadowRoot(): ShadowRoot { return this.#controls.shadowRoot }

    get ready(): Promise<void> { return this.#timeline.ready }

    get isPlaying(): boolean { return this.#timeline.isPlaying }

    get isFullscreen(): boolean { return this.#controls.isFullscreen }

    get scaleMode(): 'fit' | 'actual' { return this.#controls.scaleMode }

    get currentTime(): number { return this.#timeline.currentTime }

    get duration(): number { return this.#timeline.duration }

    get speed(): number { return this.#timeline.speed }

    get flawReel(): boolean { return this.#timeline.flawReel }

    loadRecording(
        recording: ReplayRecording | string | ReadonlyArray<ReplayRecording | string>,
        autoPlay?: boolean
    ): void;
    loadRecording(
        recording: ReplayBinaryInput | ReadonlyArray<ReplayBinaryInput>,
        autoPlay?: boolean
    ): Promise<void>;
    loadRecording(
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay?: boolean
    ): void | Promise<void>;
    loadRecording(
        recording: ReplayFrameInput | ReadonlyArray<ReplayFrameInput>,
        autoPlay = false
    ): void | Promise<void>
    {
        return this.#timeline.loadRecording( recording, autoPlay );
    }

    appendChunk( chunk: ReplayRecording | string | ReadonlyArray<ReplayRecording | string> ): void;
    appendChunk( chunk: ReplayBinaryInput | ReadonlyArray<ReplayBinaryInput> ): Promise<void>;
    appendChunk( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ): void | Promise<void>;
    appendChunk( chunk: ReplayFrameInput | ReadonlyArray<ReplayFrameInput> ): void | Promise<void>
    {
        return this.#timeline.appendChunk( chunk );
    }

    play(): void { this.#timeline.play() }

    pause(): void { this.#timeline.pause() }

    toggle(): void
    {
        if( this.isPlaying ){ this.pause() }
        else { this.play() }
    }

    setSpeed( rate: number ): void { this.#timeline.setSpeed( rate ) }

    setFlawReel( enabled: boolean ): void { this.#timeline.setFlawReel( enabled ) }

    getFlawWindows(): FlawReelWindow[] { return this.#timeline.getFlawWindows() }

    nextFlaw(): ReplayErrorEvent | ReplayFlawEvent | null { return this.#timeline.stepFlaw( true ) }

    prevFlaw(): ReplayErrorEvent | ReplayFlawEvent | null { return this.#timeline.stepFlaw( false ) }

    setScaleMode( mode: 'fit' | 'actual' ): void { this.#controls.setScaleMode( mode ) }

    toggleScaleMode(): void { this.setScaleMode( this.scaleMode === 'fit' ? 'actual' : 'fit' ) }

    setFullscreen( enabled: boolean ): void { this.#controls.setFullscreen( enabled ) }

    toggleFullscreen(): void { this.setFullscreen( !this.isFullscreen ) }

    seek( targetTimeMs: number ): void { this.#timeline.seek( targetTimeMs ) }

    destroy(): void { this.#timeline.destroy() }
}
