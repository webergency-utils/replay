export type VisualStyleRecord
    =
        {
            ext               ? : number | number[]
            bg                ? : string
            bgImage           ? : string
            border            ? : string
            borderColor       ? : string
            borderTop         ? : string
            borderRight       ? : string
            borderBottom      ? : string
            borderLeft        ? : string
            radius            ? : string
            shadow            ? : string
            outline           ? : string
            color             ? : string
            font              ? : string
            fontSize          ? : string
            fontWeight        ? : string
            fontFamily        ? : string
            lineHeight        ? : string
            textAlign         ? : string
            letterSpacing     ? : string
            textDecoration    ? : string
            textTransform     ? : string
            padding           ? : string
            opacity           ? : string
            overflow          ? : string
            zIndex            ? : string
            display           ? : string
            alignItems        ? : string
            justifyContent    ? : string
            gap               ? : string
            objectFit         ? : string
            whiteSpace        ? : string
            transform         ? : string
            cursor            ? : string
            fontStyle         ? : string
            textShadow        ? : string
            textOverflow      ? : string
            filter            ? : string
            backdropFilter    ? : string
            clipPath          ? : string
            mixBlendMode      ? : string
            backgroundSize    ? : string
            backgroundPosition? : string
            backgroundRepeat  ? : string
            transformOrigin   ? : string
            bgClip            ? : string
            textFillColor     ? : string
            maskImage         ? : string
            maskSize          ? : string
            maskPosition      ? : string
            maskRepeat        ? : string
            maskComposite     ? : string
            flexDirection     ? : string
            flexWrap          ? : string
            justifyItems      ? : string
            alignContent      ? : string
            alignSelf         ? : string
            overflowX         ? : string
            overflowY         ? : string
            objectPosition    ? : string
            wordBreak         ? : string
            overflowWrap      ? : string
            textIndent        ? : string
            direction         ? : string
            writingMode       ? : string
            verticalAlign     ? : string
            accentColor       ? : string
            colorScheme       ? : string
            placeholderColor  ? : string
        };

export type VisualBox
    =
        {
            id                : number
            tag               : string
            x                 : number
            y                 : number
            w                 : number
            h                 : number
            styleId           : number
            order             : number
            parentId        ? : number
            interactive     ? : boolean
            clip            ? : boolean
            clipX           ? : boolean
            clipY           ? : boolean
            scrollable      ? : boolean
            hidden          ? : boolean
            placeholderLabel? : string
            hoverStyleId    ? : number
            scrollLeft      ? : number
            scrollTop       ? : number
            fixed           ? : boolean
            inline          ? : boolean
            text            ? : string
            value           ? : string
            placeholder     ? : string
            inputType       ? : string
            checked         ? : boolean
            disabled        ? : boolean
            multiple        ? : boolean
            src             ? : string
            svg             ? : string
            rangeBounds     ? : string
        };

export type VisualGeometryUpdate
    =
        {
            id        : number
            x       ? : number
            y       ? : number
            w       ? : number
            h       ? : number
            order   ? : number
            parentId? : number
            fixed   ? : boolean
        };

export type ReplaySnapshotEvent
    =
        {
            type             : 'snapshot'
            timestamp        : number
            viewportW        : number
            viewportH        : number
            scrollX          : number
            scrollY          : number
            background       : string
            boxes            : VisualBox[]
            totalDomNodes    : number
            skippedNodes     : number
            preserveDormant? : boolean
            removals       ? : number[]
            fonts          ? : string
        };

export type ReplayPatchEvent
    =
        {
            type       : 'patch'
            timestamp  : number
            upserts    : VisualBox[]
            moves      : VisualGeometryUpdate[]
            removals   : number[]
            hiddenIds? : number[]
            shownIds ? : number[]
        };

export type ReplayPointerEvent
    =
        {
            type      : 'pointer'
            timestamp : number
            x         : number
            y         : number
        };

export type ReplayClickEvent
    =
        {
            type      : 'click'
            timestamp : number
            x         : number
            y         : number
            targetId? : number
            selector? : string
        };

export type ReplayScrollEvent
    =
        {
            type      : 'scroll'
            timestamp : number
            scrollX   : number
            scrollY   : number
            targetId? : number
        };

export type ReplayResizeEvent
    =
        {
            type        : 'resize'
            timestamp   : number
            viewportW   : number
            viewportH   : number
            /** Inherited html/body style that took effect at this timestamp (root-style carrier). */
            rootStyle ? : VisualStyleRecord
        };

export type ReplayInputEvent
    =
        {
            type      : 'input'
            timestamp : number
            targetId  : number
            value     : string
            checked ? : boolean
            selector? : string
        };

export type ReplayErrorSource
    = 'onerror' | 'unhandledrejection' | 'console.error' | 'manual';

export type ReplayErrorEvent
    =
        {
            type      : 'error'
            timestamp : number
            source    : ReplayErrorSource
            message   : string
            stack   ? : string
            filename? : string
            lineno  ? : number
            colno   ? : number
            meta    ? : Record<string, unknown>
        };

export type ReplayAnimationKeyframe
    =
        {
            offset     : number
            opacity  ? : string
            transform? : string
            x        ? : number
            y        ? : number
            w        ? : number
            h        ? : number
            bg       ? : string
            color    ? : string
            filter   ? : string
            shadow   ? : string
        };

export type ReplayAnimationEvent
    =
        {
            type           : 'animation'
            targetId       : number
            timestamp      : number
            duration       : number
            easing         : string
            keyframes      : ReplayAnimationKeyframe[]
            truncated    ? : boolean
            periodMs     ? : number
            phaseOffsetMs? : number
            alternate    ? : boolean
        };

export type ReplayFlawPriority
    = 'high' | 'low';

export type ReplayFlawKind
    = 'repeated-non-clickable' | 'dead-control';

export type ReplayFlawEvent
    =
        {
            type       : 'flaw'
            priority   : ReplayFlawPriority
            kind       : ReplayFlawKind
            timestamp  : number
            x          : number
            y          : number
            clickCount : number
            targetId ? : number
            selector ? : string
        };

export type ReplayHoverEvent
    =
        {
            type       : 'hover'
            timestamp  : number
            targetId   : number | null
            hoveredIds : number[]
        };

export type ReplayEvent
    =
    | ReplaySnapshotEvent
    | ReplayPatchEvent
    | ReplayPointerEvent
    | ReplayClickEvent
    | ReplayScrollEvent
    | ReplayResizeEvent
    | ReplayInputEvent
    | ReplayErrorEvent
    | ReplayAnimationEvent
    | ReplayFlawEvent
    | ReplayHoverEvent;

export type ReplayCaptureMode
    = 'continuous' | 'ring-buffer';

export type ReplayStats
    =
        {
            totalDomNodes  : number
            capturedBoxes  : number
            skippedNodes   : number
            uniqueStyles   : number
            eventCount     : number
            errorCount     : number
            estimatedBytes : number
        };

export type DecodedReplayFrame
    =
        {
            version          : 3
            createdAt        : number
            duration         : number
            styles           : Record<number, VisualStyleRecord>
            events           : ReplayEvent[]
            stats            : ReplayStats
            rootStyle      ? : VisualStyleRecord
            mode           ? : ReplayCaptureMode
            sessionId      ? : string
            frameNumber    ? : number
            sessionOffsetMs? : number
            truncatedUnload? : boolean
            dictReset      ? : boolean
        };

export type CompactStatsTuple
    = [ number, number, number, number, number, number, number ];

export type CompactStyleTuple
    = [ number, number | number[], ...number[] ];

export type CompactRootStyleTuple
    = number[];

export type CompactBoxTuple
    = unknown[];

export type CompactMoveTuple
    = number[];

export type CompactKeyframeTuple
    = number[];

export type CompactEventTuple
    = unknown[];

export type ReplayRecording
    =
        {
            v    : 3
            ts   : number
            d    : number
            st   : CompactStatsTuple
            e    : CompactEventTuple[]
            sid? : string
            fn ? : number
            m  ? : 0 | 1
            so ? : number
            tu ? : 1
            sb ? : number
            s  ? : string[]
            sy ? : CompactStyleTuple[]
            rs ? : CompactRootStyleTuple
        };

export type ReplayFlushEncoding
    = 'gzip' | 'identity';

export type ReplayFlushMeta
    =
        {
            sessionId         : string | undefined
            frameNumber       : number | undefined
            encoding          : ReplayFlushEncoding
            uncompressedBytes : number
            wireBytes         : number
            wireData          : Uint8Array | string
            isUnload          : boolean
        };

export type ReplayBinaryInput
    = Uint8Array | ArrayBuffer | Blob;

export type ReplayFrameInput
    = ReplayRecording | string | ReplayBinaryInput;

export type ReplayEndpointResolver
    = ( meta: ReplayFlushMeta ) => string;

export type ReplayHeadersResolver
    = ( meta: ReplayFlushMeta ) => Record<string, string>;

export type SessionDictionaryState
    =
        {
            stringToId          : Map<string, number>
            nextStringId        : number
            emittedStyleIds     : Set<number>
            emittedRootStyleKey : string | null
        };

export type ReplayDecodeContext
    =
        {
            sessionId               : string | undefined
            strings                 : string[]
            styles                  : Record<number, VisualStyleRecord>
            rootStyle               : VisualStyleRecord | undefined
            ingestedFrameNumbers    : Set<number>
            nextExpectedFrameNumber : number
            pendingFrames           : Map<number, ReplayRecording>
        };

export type KeyframeBudgetConfig
    =
        {
            maxBoxDeltas             : number
            maxViewportTurnoverRatio : number
            maxActiveMs              : number
            minCooldownMs            : number
            idleGapMs                : number
        };

export type FlawThresholdConfig
    =
        {
            repeatedClickCount    : number
            repeatedClickWindowMs : number
            repeatedClickRadiusPx : number
            deadControlSettleMs   : number
            settlementWindowMs    : number
            maxCoalesceWindowMs   : number
        };

export type CompactorPropertySample
    =
        {
            kind          : 'sample'
            targetId      : number
            timestamp     : number
            easing      ? : string
            isTransition? : boolean
            opacity     ? : string
            transform   ? : string
            x           ? : number
            y           ? : number
            w           ? : number
            h           ? : number
            bg          ? : string
            color       ? : string
        };

export type CompactorNodeRemovedItem
    =
        {
            kind      : 'remove'
            targetId  : number
            timestamp : number
        };

export type CompactorDiscretePatchItem
    =
        {
            kind  : 'patch'
            patch : ReplayPatchEvent
        };

export type CompactorTransitionEndItem
    =
        {
            kind      : 'transition-end'
            targetId  : number
            timestamp : number
        };

export type CompactorBatchItem
    =
    | CompactorPropertySample
    | CompactorNodeRemovedItem
    | CompactorDiscretePatchItem
    | CompactorTransitionEndItem;

export type FoldedViewportState
    =
        {
            viewportW        : number
            viewportH        : number
            scrollX          : number
            scrollY          : number
            background       : string
            fonts          ? : string
            boxes            : Map<number, VisualBox>
            hoveredIds       : number[]
            pointerX         : number | null
            pointerY         : number | null
            activeAnimations : ReplayAnimationEvent[]
            activeErrors     : ReplayErrorEvent[]
            activeFlaws      : ReplayFlawEvent[]
        };

export type ReplayRecorderOptions
    =
        {
            root                ? : HTMLElement
            ignoreSelector      ? : string
            noAnimSelector      ? : string
            nonBlockingBoot     ? : boolean
            maskAllInputs       ? : boolean
            maskSelector        ? : string
            captureConsoleError ? : boolean
            /** Redact error / console.error messages and stack headers (default: true when maskAllInputs or maskSelector is set). */
            maskErrorMessages   ? : boolean
            maxDurationMs       ? : number
            mode                ? : ReplayCaptureMode
            ringBufferMs        ? : number
            chunkIntervalMs     ? : number
            lookaheadWindowMs   ? : number
            idleSliceBudgetMs   ? : number
            endpoint            ? : string | ReplayEndpointResolver
            headers             ? : Record<string, string> | ReplayHeadersResolver
            /** HTTP fetch timeout in milliseconds (default: 10000, 0 disables). */
            timeoutMs           ? : number
            onFlush             ? : ( payload: ReplayRecording, meta: ReplayFlushMeta ) => void | Promise<void>
            onTransportError    ? : ( error: unknown ) => void
            flushCooldownMs     ? : number
            keyframeBudget      ? : Partial<KeyframeBudgetConfig>
            inlineSmallAssets   ? : boolean
            captureCanvas       ? : boolean
            maxInlineAssetBytes ? : number
            canvasThrottleMs    ? : number
            flawThresholds      ? : Partial<FlawThresholdConfig>
            pointerThrottleMs   ? : number
            scrollThrottleMs    ? : number
            mutationThrottleMs  ? : number
            /** Lead band around the viewport (px). Omitted → max(100, viewportH) vertically and 100 horizontally; explicit values apply to both axes (clamped ≥ 0). */
            viewportMarginPx    ? : number
            maxDormantBoxes     ? : number
            onEvent             ? : ( event: ReplayEvent, stats: ReplayStats ) => void
            onError             ? : ( errorEvent: ReplayErrorEvent, recording: ReplayRecording ) => void
        };

export interface FlawReelWindow
{
    startMs : number
    endMs   : number
    pins    : Array<ReplayErrorEvent | ReplayFlawEvent>
}

export type ReplayPlayerOptions
    =
        {
            speed             ? : number
            autoPlay          ? : boolean
            loop              ? : boolean
            controls          ? : boolean
            scaleMode         ? : 'fit' | 'actual'
            showSkipped       ? : boolean
            flawReel          ? : boolean
            /** Stage pre-mount lead (px) around the viewport and scroll containers; default 0 (exact culling). Painting is still clipped. */
            viewportMarginPx  ? : number
            /** Base URL used to resolve relative asset URLs in untrusted recordings; when omitted, relative URLs are blocked. */
            assetBaseUrl      ? : string
            /** Optional hook to rewrite validated http(s) asset URLs (e.g. to cached server URLs) during playback. Return values are re-validated. */
            assetUrlResolver  ? : ( url: string ) => string
            /** UTC timestamp of session start used to compute wall-clock times in timeline tooltips. */
            sessionStartedAt  ? : number | string | Date
            /** IANA timezone of the recorded user (e.g. 'America/New_York') shown in timeline tooltips. */
            userTimeZone      ? : string
            onTick            ? : ( currentTimeMs: number, durationMs: number ) => void
            onError           ? : ( errorEvent: ReplayErrorEvent ) => void
            onFlaw            ? : ( flaw: ReplayFlawEvent ) => void
            onStateChange     ? : ( playing: boolean ) => void
            onFullscreenChange? : ( isFullscreen: boolean ) => void
        };
