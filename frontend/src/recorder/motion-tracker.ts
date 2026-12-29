import { CompactorWorkerClient } from '../compactor';
import type { CompactorCssLoopSpecItem, CompactorInputItem, CompactorKeyframeProps } from '../compactor';
import { KF_NUM_KEYS, KF_STR_KEYS } from '../codec';
import { INTERACTIVE_SELECTOR } from '../constants';
import { isFocusRingTransitionProperty } from '../flaws';
import
{
    eachRunningTransitionKeyframes,
    hasActiveAnimation,
    readCombinedTransform,
    readComputed
}
    from '../scanner';
import { safeMatches } from '../styles';
import type
{
    ReplayAnimationKeyframe,
    ReplayEvent,
    VisualBox,
    VisualStyleRecord
}
    from '../types';
import
{
    MOTION_SETTLE_MS,
    TRANSIENT_STATE_MAX_MS,
    T_ANIM,
    T_PATCH,
    WAAPI_META_KEYS,
    WAAPI_PROP_MAP,
    WAAPI_PX_PROP_MAP,
    abs,
    buildMove,
    ceil,
    clearCols,
    collectDirtyKeys,
    deleteFromCols,
    ensureIdentityBaseline,
    fromIter,
    hasGeomChange,
    hasVisualChange,
    isDocHidden,
    isFin,
    makeFullMotionProps,
    makePatch,
    max,
    normTf,
    objAssign,
    objKeys,
    pickDirtyProps,
    takeAll
}
    from './error-redactor';
import type
{
    ActiveAnimTuple,
    ActiveTransTuple,
    BoxRect,
    LastMotionTuple,
    MotionMutTuple,
    PendingTransTuple,
    StyleMutCountTuple
}
    from './error-redactor';

const CSS_TIME_RE = /(?:^|\s)(-?\d*\.?\d+)(ms|s)(?=\s|$)/gi;

export function readTransitionDelayMs( delayList: string, shorthand = '' ): number
{
    const toMs = ( val: string, unit: string ): number => parseFloat( val ) * ( unit.length > 1 ? 1 : 1000 );
    let delayMs = 0;

    for( const part of delayList.split( ',' ))
    {
        const m = new RegExp( CSS_TIME_RE.source, 'i' ).exec( part.trim());

        if( m ){ delayMs = max( delayMs, toMs( m[ 1 ]!, m[ 2 ]! )) }
    }

    if( delayMs > 0 || delayList.trim()){ return delayMs }

    // Shorthand fallback: second <time> in a clause is the delay
    for( const clause of shorthand.replace( /\([^)]*\)/g, '' ).split( ',' ))
    {
        const times = fromIter( clause.trim().matchAll( CSS_TIME_RE ));

        if( times.length > 1 ){ delayMs = max( delayMs, toMs( times[ 1 ]![ 1 ]!, times[ 1 ]![ 2 ]! )) }
    }

    return delayMs;
}

export function tryExtractWaapiLoopSpec( el: Element, targetId: number, timestamp: number ): CompactorCssLoopSpecItem | null
{
    try
    {
        for( const anim of ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.() ?? [])
        {
            const effect = anim?.effect as ( KeyframeEffect & { getKeyframes? : () => Array<Record<string, unknown>> }) | null | undefined;
            const timing = effect?.getComputedTiming?.() ?? effect?.getTiming?.();
            const dur    = +( timing?.duration ?? 0 );
            const iters  = timing?.iterations ?? 1;

            if( !( dur > 0 && dur < Infinity && iters > 1 )){ continue }

            const dir                    = String( timing?.direction ?? 'normal' );
            const rev                    = dir.endsWith( 'reverse' );
            const alt                    = dir.includes( 'alternate' );
            let kfs: ReplayAnimationKeyframe[];
            let easing                   = 'linear';

            if( typeof effect?.getKeyframes === 'function' )
            {
                const rawKfs = effect.getKeyframes();

                if( !Array.isArray( rawKfs ) || rawKfs.length < 2 ){ continue }

                let unsupported = false;
                let kfEasing    = '';
                const extracted: ReplayAnimationKeyframe[] = [];
                const sigs      = new Set<string>();

                for( let i = 0; i < rawKfs.length; i++ )
                {
                    const raw = rawKfs[ i ];

                    if( !raw || typeof raw !== 'object' )
                    {
                        unsupported = true;

                        break;
                    }

                    const rawOff  = raw.computedOffset ?? raw.offset;
                    const baseOff = typeof rawOff === 'number' && isFin( rawOff )
                        ? max( 0, Math.min( 1, rawOff ))
                        : i / ( rawKfs.length - 1 );
                    const kf: ReplayAnimationKeyframe = { offset : rev ? 1 - baseOff : baseOff };
                    const tfParts: Record<string, string> = {};
                    let hasTfPart = false;
                    let propCount = 0;

                    for( const k of objKeys( raw ))
                    {
                        if( WAAPI_META_KEYS.has( k )){ continue }

                        const rawVal = raw[ k ];

                        if( rawVal == null || rawVal === '' ){ continue }

                        const mapped = WAAPI_PROP_MAP[ k ] ?? WAAPI_PX_PROP_MAP[ k ];

                        if( !mapped || typeof rawVal !== 'string' )
                        {
                            unsupported = true;

                            break;
                        }

                        const strVal = rawVal.trim();

                        if( !strVal ){ continue }

                        if( k in WAAPI_PX_PROP_MAP )
                        {
                            const px = /^(-?\d*\.?\d+)(?:px)?$/.exec( strVal );

                            if( !px )
                            {
                                unsupported = true;

                                break;
                            }

                            ( kf as unknown as Record<string, unknown> )[ mapped ] = +px[ 1 ]!;
                        }
                        else if( mapped === 'transform' )
                        {
                            tfParts[ k ] = strVal;
                            hasTfPart    = true;
                        }
                        else
                        {
                            ( kf as unknown as Record<string, unknown> )[ mapped ] = strVal;
                        }

                        propCount += 1;
                    }

                    if( unsupported ){ break }

                    if( hasTfPart )
                    {
                        kf.transform = readCombinedTransform( tfParts as unknown as CSSStyleDeclaration );
                    }

                    if( !kfEasing && typeof raw.easing === 'string' )
                    {
                        const trEas = raw.easing.trim();

                        if( trEas && trEas !== 'linear' ){ kfEasing = trEas }
                    }

                    if( propCount > 0 )
                    {
                        sigs.add( `${kf.transform ?? ''}|${kf.opacity ?? ''}|${kf.bg ?? ''}|${kf.color ?? ''}|${kf.filter ?? ''}|${kf.shadow ?? ''}|${kf.w ?? ''}|${kf.h ?? ''}` );
                        extracted.push( kf );
                    }
                }

                if( unsupported || extracted.length < 2 || sigs.size < 2 ){ continue }

                kfs = extracted.sort(( a, b ) => a.offset - b.offset );
                const tmEas = typeof timing?.easing === 'string' ? timing.easing.trim() : '';
                easing      = ( tmEas && tmEas !== 'linear' ) ? tmEas : ( kfEasing || 'linear' );
            }
            else
            {
                const hint = `${( anim as { animationName? : unknown }).animationName ?? ''} ${el.getAttribute( 'class' ) ?? ''} ${readComputed( el )?.animationName ?? ''}`;

                if( !/(?:spin|rotat)/i.test( hint )){ continue }

                kfs = [ rev ? 360 : 0, rev ? 0 : 360 ].map(( d, offset ) => ({ offset : offset, transform : `rotate(${d}deg)` }));
            }

            return {
                kind      : 'css-loop',
                targetId  : targetId,
                timestamp : timestamp,
                periodMs  : dur,
                easing    : easing,
                keyframes : kfs,
                ...( alt ? { alternate : true } : {}),
                ...( isFin( iters ) ? { duration : dur * iters } : {})
            };
        }
    }
    catch
    {
        // Ignore throwing host getAnimations implementations
    }

    return null;
}

export type MotionTrackerHooks
=
{
    isRecording                     : () => boolean
    isSuppressReads                 : () => boolean
    isEmittingKf                    : () => boolean
    setEmittingKf                   : ( v: boolean ) => void
    now                             : () => number
    getLastHoverTs                  : () => number
    isConnectedInRoot               : ( el: Element | null | undefined ) => el is Element
    inRoot                          : ( el: Element | null | undefined ) => el is Element
    isNoAnim                        : ( el: Element | null | undefined ) => boolean
    peekNodeId                      : ( el: Element ) => number | undefined
    getNodeId                       : ( el: Element ) => number
    getKnownBox                     : ( id: number ) => VisualBox | undefined
    getKnownElement                 : ( id: number ) => Element | undefined
    getScanBox                      : ( id: number ) => VisualBox | undefined
    getLastBoxSyncTs                : ( id: number ) => number | undefined
    getRootStyleColor               : () => string | undefined
    resolveStyle                    : ( styleId: number ) => VisualStyleRecord | undefined
    sampleHoverStyle                : ( el: Element ) => number
    measureUntransformedBoxGeometry : ( el: Element, comp: CSSStyleDeclaration, refBox: VisualBox, fallback: BoxRect ) => BoxRect
    isElOrAncHidden                 : ( el: Element, comp: CSSStyleDeclaration ) => boolean
    leftOldParent                   : ( prev: VisualBox, next: VisualBox, el: Element | null | undefined ) => boolean
    saveKnownBox                    : ( box: VisualBox, syncTs?: number, syncScan?: boolean ) => void
    markBoxVisible                  : ( boxId: number ) => void
    isBoxHidden                     : ( boxId: number ) => boolean
    markBoxHiddenFromMotion         : ( boxId: number ) => boolean
    markElementHydrated             : ( el: Element ) => void
    markElementStyleDirty           : ( el: Element, fromMutation?: boolean ) => void
    clearDirtyForResting            : ( el: Element ) => void
    deleteDirtyEl                   : ( el: Element ) => void
    addDirtyEl                      : ( el: Element ) => void
    addDirtySubtree                 : ( el: Element ) => void
    addPendingExpandElement         : ( el: Element ) => void
    scheduleIdleWork                : () => void
    notifyAnimationFlaw             : ( targetId: number | undefined ) => void
    pushEvent                       : ( ev: ReplayEvent ) => void
    getSuppressHover                : () => boolean
    isElementStyleDirty             : ( el: Element ) => boolean
    getStyleWriteAgo                : ( el: Element, startedAtTs: number ) => number
    setScrollTainted                : ( id: number, untilWall: number ) => void
    clearScrollTainted              : ( id: number ) => void
    isParentHovered                 : ( box?: VisualBox ) => boolean
    isElHovered                     : ( el: Element, box?: VisualBox ) => boolean
    addHoveredId                    : ( id: number ) => void
    enqueuePendingHoverIfNeeded     : ( el: Element, clearClean: boolean ) => void
    resolveRestingHoverState        : ( el: Element, targetId: number, prevBox: VisualBox, sampled: number ) => { keepRest : boolean, hoverId : number | undefined }
};

export class MotionTracker
{
    #hooks                 : MotionTrackerHooks;
    #noAnimSelector        : string;
    #compactor             : CompactorWorkerClient | null = null;
    #inFlightMotion        = new Set<number>();
    #activeTransitions     = new Map<number, ActiveTransTuple>();
    #motionMutations       = new Map<number, MotionMutTuple>();
    #styleMutations        = new Map<Element, StyleMutCountTuple>();
    #pendingTransitions    = new Map<Element, PendingTransTuple>();
    #pendingTransitionEnds = new Map<Element, number>();
    #pendingAnimStarts     = new Map<Element, number>();
    #pendingAnimEnds       = new Map<Element, number>();
    #activeAnims           = new Map<Element, ActiveAnimTuple>();
    #hiddenMotionEls       = new Set<Element>();
    #lastMotionEnd         = new Map<number, LastMotionTuple>();
    #animSampleTimer       : ReturnType<typeof setTimeout> | null = null;
    #motionSettleTimer     : ReturnType<typeof setTimeout> | null = null;

    constructor( noAnimSelector: string, hooks: MotionTrackerHooks )
    {
        this.#noAnimSelector = noAnimSelector;
        this.#hooks          = hooks;
    }

    get hasActiveAnims(): boolean { return this.#activeAnims.size > 0 }

    get hasCompactor(): boolean { return Boolean( this.#compactor ) }

    hasInFlightMotion( id: number ): boolean { return this.#inFlightMotion.has( id ) }

    hasActiveTransition( id: number ): boolean { return this.#activeTransitions.has( id ) }

    hasLastMotionEnd( id: number ): boolean { return this.#lastMotionEnd.has( id ) }

    hasRunningTransition( el: Element ): boolean
    {
        let hit = false;
        eachRunningTransitionKeyframes( el, () => { hit = true }, this.#noAnimSelector );

        return hit;
    }

    hasPendingWork(): boolean
    {
        return Boolean(
            this.#pendingTransitions.size
            || this.#pendingTransitionEnds.size
            || this.#pendingAnimStarts.size
            || this.#pendingAnimEnds.size
            || this.#styleMutations.size
        );
    }

    reset(): void
    {
        clearCols([
            this.#inFlightMotion,
            this.#activeTransitions,
            this.#motionMutations,
            this.#styleMutations,
            this.#pendingTransitions,
            this.#pendingTransitionEnds,
            this.#pendingAnimStarts,
            this.#pendingAnimEnds,
            this.#activeAnims,
            this.#hiddenMotionEls,
            this.#lastMotionEnd
        ]);
    }

    clearInFlightCols(): void
    {
        clearCols([
            this.#inFlightMotion,
            this.#activeTransitions,
            this.#motionMutations,
            this.#styleMutations,
            this.#pendingTransitions,
            this.#pendingTransitionEnds,
            this.#pendingAnimStarts,
            this.#pendingAnimEnds
        ]);
    }

    clearTimers(): void
    {
        this.syncAnimTimer( true );
        clearTimeout( this.#motionSettleTimer ?? undefined );
        this.#motionSettleTimer = null;
    }

    clearLastMotionEnd(): void
    {
        this.#lastMotionEnd.clear();
    }

    onElementEvicted( el: Element ): void
    {
        deleteFromCols([
            this.#activeAnims,
            this.#styleMutations,
            this.#pendingTransitions,
            this.#pendingTransitionEnds,
            this.#pendingAnimStarts,
            this.#pendingAnimEnds,
            this.#hiddenMotionEls
        ], el );
    }

    onBoxIdEvicted( boxId: number ): void
    {
        this.#lastMotionEnd.delete( boxId );
    }

    pruneExpiredMutation( boxId: number, nowTs: number ): void
    {
        const motion = this.#motionMutations.get( boxId );

        if( motion && nowTs - motion[ 4 ] > MOTION_SETTLE_MS )
        {
            this.#motionMutations.delete( boxId );
        }
    }

    setCompactor( active: boolean ): void
    {
        if( this.#compactor )
        {
            try
            {
                this.#compactor.destroy();
            }
            catch
            {
                // Isolate worker teardown errors
            }

            this.#compactor = null;
        }

        if( active )
        {
            this.#compactor = new CompactorWorkerClient({ onEvents : ( evs ) => this.ingestCompactedEvents( evs ) });
        }
    }

    settleCompactor( upToTs: number, final = false ): void
    {
        if( this.#compactor ){ this.ingestCompactedEvents( this.#compactor.settleNow( upToTs, final )) }
    }

    enqueueCompactor( items: CompactorInputItem[], ts = this.#hooks.now()): void
    {
        if( this.#compactor && items.length > 0 ){ this.#compactor.enqueue( items, ts ) }
    }

    drainPendingTail( nowTs: number ): void
    {
        if( this.#compactor ){ this.ingestCompactedEvents( this.#compactor.drainPendingTail( nowTs )) }

        this.clearInFlightCols();
    }

    syncAnimTimer( forceStop = false ): void
    {
        if( forceStop || !this.#hooks.isRecording() || this.#activeAnims.size === 0 || isDocHidden())
        {
            clearTimeout( this.#animSampleTimer ?? undefined );
            this.#animSampleTimer = null;

            return;
        }

        if( this.#animSampleTimer === null )
        {
            this.#animSampleTimer = setTimeout(() =>
            {
                this.#animSampleTimer = null;

                if( this.#hooks.isRecording() && this.#activeAnims.size > 0 && !isDocHidden())
                {
                    this.#hooks.scheduleIdleWork();
                    this.syncAnimTimer();
                }
            }, 80 );
        }
    }

    armMotionSettleTimer(): void
    {
        if( !this.#hooks.isRecording()){ return }

        clearTimeout( this.#motionSettleTimer ?? undefined );

        this.#motionSettleTimer = setTimeout(() =>
        {
            this.#motionSettleTimer = null;

            if( !this.#hooks.isRecording() || !this.#compactor ){ return }

            const nowTs = this.#hooks.now();
            this.settleCompactor( nowTs, false );

            let pending = false;

            for( const [ id, state ] of fromIter( this.#motionMutations ))
            {
                if( nowTs - state[ 4 ] >= MOTION_SETTLE_MS )
                {
                    this.#motionMutations.delete( id );

                    if( this.#inFlightMotion.has( id ) && !this.#activeTransitions.has( id ))
                    {
                        this.syncRestingBoxState( id, nowTs, this.#lastMotionEnd.get( id )?.[ 0 ] ?? state[ 4 ]);
                    }
                }
                else
                {
                    pending = true;
                }
            }

            if( pending ){ this.armMotionSettleTimer() }
        }, MOTION_SETTLE_MS + 25 );
    }

    enrollActiveAnimatedElement( el: Element, startedAtTs: number ): void
    {
        if( !el.isConnected || !this.#hooks.inRoot( el ) || this.#hooks.isNoAnim( el )){ return }

        const id = this.#hooks.getNodeId( el );

        if( !this.#activeAnims.has( el ))
        {
            this.#activeAnims.set( el, [ id, startedAtTs, -Infinity, 0 ]);
        }

        this.syncAnimTimer();
        this.#hooks.scheduleIdleWork();
    }

    onTransitionRunOrStart( el: Element, prop: string | undefined ): void
    {
        const isFocus = Boolean( prop && isFocusRingTransitionProperty( prop ));
        const cur     = this.#pendingTransitions.get( el );

        if( cur )
        {
            if( prop )
            {
                cur[ 2 ] = true;

                if( !isFocus ){ cur[ 1 ] = true }
            }
            else if( !cur[ 2 ])
            {
                cur[ 1 ] = true;
            }
        }
        else
        {
            const nowTs       = this.#hooks.now();
            const lastHoverTs = this.#hooks.getLastHoverTs();
            this.#pendingTransitions.set(
                el,
                [ nowTs - lastHoverTs <= 40 ? lastHoverTs : nowTs, prop ? !isFocus : true, Boolean( prop ) ]
            );
        }

        this.#hooks.scheduleIdleWork();
    }

    onTransitionEndOrCancel( el: Element, nowTs: number ): void
    {
        this.#pendingTransitionEnds.set( el, nowTs );
        this.#hooks.scheduleIdleWork();
    }

    onAnimationStart( el: Element, nowTs: number ): void
    {
        if( !this.#pendingAnimStarts.has( el )){ this.#pendingAnimStarts.set( el, nowTs ) }

        this.#pendingAnimEnds.delete( el );
        this.#hooks.notifyAnimationFlaw( this.#hooks.peekNodeId( el ));
        this.#hooks.scheduleIdleWork();
    }

    onAnimationEndOrCancel( el: Element, nowTs: number ): void
    {
        this.#pendingAnimEnds.set( el, nowTs );
        this.#hooks.scheduleIdleWork();
    }

    onStyleOrClassMutation( el: Element, nowTs: number ): void
    {
        const cnt = this.#styleMutations.get( el ) ?? [ 0, nowTs, nowTs ];
        cnt[ 0 ] += 1;
        cnt[ 2 ]  = nowTs;
        this.#styleMutations.set( el, cnt );
    }

    onVisibilityHidden( nowTs: number ): void
    {
        this.syncAnimTimer( true );

        for( const id of [ ...this.#inFlightMotion, ...this.#activeTransitions.keys(), ...this.#motionMutations.keys() ])
        {
            const el = this.#hooks.getKnownElement( id );

            if( el ){ this.#hiddenMotionEls.add( el ) }
        }

        for( const el of [ ...this.#pendingTransitions.keys(), ...this.#styleMutations.keys() ])
        {
            this.#hiddenMotionEls.add( el );
        }

        if( this.#compactor && ( this.#activeAnims.size > 0 || this.#inFlightMotion.size > 0 || this.#motionMutations.size > 0 ))
        {
            this.#compactor.notifyVisibilityHidden( nowTs );
        }
    }

    onVisibilityVisible(): boolean
    {
        let motionDirty = false;

        for( const el of takeAll( this.#hiddenMotionEls ))
        {
            if( this.#hooks.isConnectedInRoot( el ))
            {
                this.#hooks.markElementStyleDirty( el, false );
                motionDirty = true;
            }
        }

        for( const entry of this.#activeAnims.values())
        {
            if( entry[ 3 ] === 1 ){ entry[ 3 ] = 0 }
        }

        this.syncAnimTimer();

        return motionDirty || this.#activeAnims.size > 0;
    }

    syncInFlightOnStop( stopTs: number ): void
    {
        for( const id of fromIter( this.#inFlightMotion ))
        {
            this.syncRestingBoxState( id, stopTs, this.#lastMotionEnd.get( id )?.[ 0 ] ?? this.#motionMutations.get( id )?.[ 4 ] ?? stopTs );
        }
    }

    collectSnapshotMotionIds(): Set<number>
    {
        return new Set([ ...this.#inFlightMotion, ...this.#activeTransitions.keys(), ...this.#motionMutations.keys() ]);
    }

    finalizeDisconnectedSnapshotMotion(
        motionIds: ReadonlySet<number>,
        scannedElements: ReadonlyMap<number, Element>,
        prevEls: ReadonlyMap<number, Element>,
        nowTs: number
    ): void
    {
        const prevKf = this.#hooks.isEmittingKf();
        this.#hooks.setEmittingKf( true );

        try
        {
            for( const id of motionIds )
            {
                const el = scannedElements.get( id ) ?? prevEls.get( id );

                if( !el?.isConnected )
                {
                    this.finalizeMotionBeforeRemoval( id, nowTs, el );
                    deleteFromCols([ this.#activeTransitions, this.#motionMutations ], id );
                }
            }
        }
        finally
        {
            this.#hooks.setEmittingKf( prevKf );
        }
    }

    extractElementFullMotionProps( el: Element, refBox: VisualBox ): CompactorKeyframeProps
    {
        const comp   = readComputed( el );
        const st     = ( el as HTMLElement ).style;
        const fb     = { x : refBox.x, y : refBox.y, w : refBox.w, h : refBox.h };
        const compTf = readCombinedTransform( comp );

        return makeFullMotionProps(
            comp?.opacity || st?.opacity || '1',
            normTf( compTf !== 'none' ? compTf : readCombinedTransform( st )),
            comp && el.isConnected ? this.#hooks.measureUntransformedBoxGeometry( el, comp, refBox, fb ) : fb,
            comp?.backgroundColor || st?.backgroundColor,
            comp?.color || st?.color
        );
    }

    diffKnownMotion(
        el: Element,
        box: VisualBox,
        allowHoverBaseline = false
    ): [ CompactorKeyframeProps, CompactorKeyframeProps, Set<keyof CompactorKeyframeProps> ]
    {
        const useHover = allowHoverBaseline && box.hoverStyleId !== undefined && !this.#hooks.isElHovered( el, box );
        const st       = this.#hooks.resolveStyle( useHover ? box.hoverStyleId! : box.styleId );
        let color      = st?.color;

        for( let pid = box.parentId, seen = new Set([ box.id ]); !color && pid !== undefined && !seen.has( pid ); )
        {
            seen.add( pid );
            const pBox = this.#hooks.getKnownBox( pid );
            color      = pBox ? this.#hooks.resolveStyle( pBox.styleId )?.color : undefined;
            pid        = pBox?.parentId;
        }

        const cur  = this.extractElementFullMotionProps( el, box );
        const base = makeFullMotionProps(
            st?.opacity ?? '1',
            normTf( st?.transform ),
            box,
            st?.bg,
            ( !box.text && !st?.color ? cur.color : color ) ?? this.#hooks.getRootStyleColor()
        );
        eachRunningTransitionKeyframes( el, ( first, last ) =>
        {
            for( const [ rawK, mapped ] of [
                ...Object.entries( WAAPI_PROP_MAP ),
                [ 'width', 'w' ],
                [ 'height', 'h' ],
                [ 'left', 'x' ],
                [ 'top', 'y' ]
            ] as const )
            {
                if( first[ rawK ] === last[ rawK ]){ continue }

                if( rawK in WAAPI_PROP_MAP )
                {
                    for( const [ dst, raw ] of [ [ base, first[ rawK ] ], [ cur, last[ rawK ] ] ] as const )
                    {
                        if( typeof raw !== 'string' || !raw ){ continue }

                        ( dst as Record<string, unknown> )[ mapped ] = mapped === 'transform'
                            ? normTf( rawK === 'transform' ? raw : readCombinedTransform({ [ rawK ] : raw } as unknown as CSSStyleDeclaration ))
                            : raw;
                    }
                }
                else
                {
                    const isH  = rawK === 'width' || rawK === 'left';
                    const pEl  = el.parentElement;
                    const pBox = box.parentId !== undefined ? this.#hooks.getKnownBox( box.parentId ) : undefined;
                    const toPx = ( raw: unknown ): number | undefined =>
                    {
                        if( typeof raw !== 'string' || !raw ){ return undefined }

                        const n   = parseFloat( raw );
                        const ref = raw.endsWith( '%' )
                            ? (( isH ? pEl?.clientWidth : pEl?.clientHeight ) || ( isH ? pBox?.w : pBox?.h ) || 0 ) / 100
                            : ( raw.endsWith( 'px' ) || n === 0 ? 1 : 0 );

                        return isFin( n ) && ref > 0 ? n * ref : undefined;
                    };
                    const firstPx = toPx( first[ rawK ]);
                    const lastPx  = toPx( last[ rawK ]);

                    if( rawK === 'left' || rawK === 'top' )
                    {
                        if( firstPx !== undefined && lastPx !== undefined )
                        {
                            const anchor                                = rawK === 'left' ? box.x : box.y;
                            ( base as Record<string, unknown> )[ mapped ] = anchor;
                            ( cur as Record<string, unknown> )[ mapped ]  = ceil( anchor + ( lastPx - firstPx ) - 1e-4 ) || 0;
                        }
                    }
                    else
                    {
                        if( firstPx !== undefined ){ ( base as Record<string, unknown> )[ mapped ] = ceil( firstPx - 1e-4 ) || 0 }

                        if( lastPx !== undefined ){ ( cur as Record<string, unknown> )[ mapped ] = ceil( lastPx - 1e-4 ) || 0 }
                    }
                }
            }
        }, this.#noAnimSelector );

        return [ base, cur, collectDirtyKeys( base, cur ) ];
    }

    recordStyleMutationSample(
        nodeId: number,
        el: Element,
        firstTs: number,
        lastTs: number,
        count: number,
        nowTs: number
    ): void
    {
        const knownBox = this.#hooks.getKnownBox( nodeId );

        if( !knownBox || !this.#compactor || this.#hooks.isNoAnim( el )){ return }

        let existing = this.#motionMutations.get( nodeId );

        if( existing && firstTs - existing[ 4 ] > MOTION_SETTLE_MS )
        {
            this.#motionMutations.delete( nodeId );
            existing = undefined;
        }

        let baseFull: CompactorKeyframeProps;
        let curFull: CompactorKeyframeProps;
        let baseTs: number;
        let dirty: Set<keyof CompactorKeyframeProps>;

        if( !existing )
        {
            [ baseFull, curFull, dirty ] = this.diffKnownMotion( el, knownBox );
            baseTs                       = max( this.#hooks.getLastBoxSyncTs( nodeId ) ?? 0, firstTs - 16 );

            if( dirty.size === 0 ){ return }

            if( count < 2 )
            {
                this.#motionMutations.set( nodeId, [ baseFull, baseTs, curFull, lastTs, lastTs, dirty, false ]);

                return;
            }

            ensureIdentityBaseline( dirty, baseFull, curFull.transform );
            this.#motionMutations.set( nodeId, [ baseFull, baseTs, curFull, firstTs, max( lastTs, nowTs ), dirty, true ]);
        }
        else
        {
            curFull                           = this.extractElementFullMotionProps( el, knownBox );
            [ baseFull, baseTs, , , , dirty ] = existing;
            const firstFull                   = existing[ 2 ];
            collectDirtyKeys( baseFull, curFull, dirty );
            collectDirtyKeys( firstFull, curFull, dirty );
            existing[ 4 ] = max( lastTs, nowTs );

            if( dirty.size === 0 ){ return }

            ensureIdentityBaseline( dirty, baseFull, normTf( firstFull.transform ) !== 'none' ? firstFull.transform : curFull.transform );

            if( baseFull.transform !== 'none' && normTf( firstFull.transform ) === 'none' )
            {
                firstFull.transform = baseFull.transform;
            }
        }

        const samp = ( ts: number, full = curFull ): CompactorInputItem => ({
            kind      : 'sample',
            targetId  : nodeId,
            timestamp : ts,
            ...pickDirtyProps( full, dirty )
        });
        let batch: CompactorInputItem[];

        if( !existing )
        {
            const curTs = max( baseTs + 1, lastTs );
            batch       = [ samp( baseTs, baseFull ), samp( curTs ) ];

            if( nowTs > curTs ){ batch.push( samp( nowTs )) }
            else if( count >= 3 && firstTs > baseTs && firstTs < curTs ){ batch.splice( 1, 0, samp( firstTs )) }
        }
        else if( !existing[ 6 ])
        {
            existing[ 6 ] = true;
            const syncTs  = this.#hooks.getLastBoxSyncTs( nodeId ) ?? 0;

            if( syncTs > baseTs && ( dirty.has( 'transform' ) || dirty.has( 'opacity' )))
            {
                const tStart = max( syncTs, existing[ 3 ]);
                batch        = [ samp( tStart, existing[ 2 ]), samp( max( tStart + 1, lastTs )) ];
            }
            else
            {
                const t1 = max( baseTs + 1, existing[ 3 ]);
                batch    = [ samp( baseTs, baseFull ), samp( t1, existing[ 2 ]), samp( max( t1 + 1, lastTs )) ];
            }
        }
        else
        {
            batch = [ samp( lastTs ) ];
        }

        this.#inFlightMotion.add( nodeId );
        this.#hooks.deleteDirtyEl( el );
        this.enqueueCompactor( batch );
        this.armMotionSettleTimer();
    }

    finalizeMotionBeforeRemoval( targetId: number, nowTs: number, el?: Element ): void
    {
        const resolvedEl = el ?? this.#hooks.getKnownElement( targetId );

        if( resolvedEl )
        {
            const pending = this.#styleMutations.get( resolvedEl );

            if( pending )
            {
                this.#styleMutations.delete( resolvedEl );

                if( this.#hooks.getKnownBox( targetId ) && !this.#activeTransitions.has( targetId ))
                {
                    this.recordStyleMutationSample( targetId, resolvedEl, pending[ 1 ], pending[ 2 ], pending[ 0 ], nowTs );
                }
            }
        }

        if( !this.#inFlightMotion.has( targetId )){ return }

        this.enqueueCompactor([ { kind : 'remove', targetId : targetId, timestamp : nowTs } ], nowTs );
        this.settleCompactor( nowTs, false );
        deleteFromCols([ this.#inFlightMotion, this.#activeTransitions, this.#motionMutations ], targetId );

        if( resolvedEl ){ this.#activeAnims.delete( resolvedEl ) }
    }

    syncRestingBoxState( targetId: number, nowTs: number, restingTs?: number ): boolean
    {
        deleteFromCols([ this.#inFlightMotion, this.#activeTransitions, this.#motionMutations ], targetId );

        const el      = this.#hooks.getKnownElement( targetId );
        const prevBox = this.#hooks.getKnownBox( targetId );
        const motion  = this.#lastMotionEnd.get( targetId );
        const patchTs = restingTs ?? motion?.[ 0 ] ?? nowTs;

        if( el )
        {
            this.#styleMutations.delete( el );
            this.#hooks.clearDirtyForResting( el );
        }

        if( !prevBox || !this.#hooks.isConnectedInRoot( el )){ return false }

        if( this.#hooks.isSuppressReads())
        {
            if( this.#hooks.isRecording())
            {
                this.#hooks.markElementStyleDirty( el, false );
                this.#hooks.scheduleIdleWork();
            }

            return false;
        }

        const comp = readComputed( el );

        if( !comp ){ return false }

        // Inline style show/hide bursts settle here instead of the incremental scan: visibility must still be explicit
        const wasHid = this.#hooks.isBoxHidden( targetId );

        if( this.#hooks.isElOrAncHidden( el, comp ))
        {
            if( this.#hooks.markBoxHiddenFromMotion( targetId ))
            {
                this.#hooks.pushEvent({ ...makePatch( patchTs ), hiddenIds : [ targetId ] });
            }

            return true;
        }

        if( wasHid ){ this.#hooks.markBoxVisible( targetId ) }

        const geom = this.#hooks.measureUntransformedBoxGeometry( el, comp, prevBox, {
            x : motion?.[ 3 ] ?? prevBox.x,
            y : motion?.[ 4 ] ?? prevBox.y,
            w : motion?.[ 5 ] ?? prevBox.w,
            h : motion?.[ 6 ] ?? prevBox.h
        });
        const base                       = this.#hooks.getScanBox( targetId ) ?? prevBox;
        const sampled                    = this.#hooks.sampleHoverStyle( el );
        const { keepRest, hoverId }      = this.#hooks.resolveRestingHoverState( el, targetId, prevBox, sampled );
        const next                       = objAssign({ ...base }, geom, {
            order   : prevBox.order,
            styleId : keepRest ? prevBox.styleId : sampled
        });

        if( hoverId !== undefined ){ next.hoverStyleId = hoverId }
        else { delete next.hoverStyleId }

        if( comp.cursor === 'pointer' || safeMatches( el, INTERACTIVE_SELECTOR )){ next.interactive = true }
        else { delete next.interactive }

        const lastKf  = motion && !motion[ 1 ] ? motion[ 2 ] : undefined;
        const needUp  = hasVisualChange( prevBox, next ) || this.#hooks.leftOldParent( prevBox, next, el ) || Boolean( lastKf && KF_STR_KEYS.some(( k ) => lastKf[ k ] !== undefined ));
        const needMov = !needUp && ( hasGeomChange( prevBox, next, false ) || Boolean( lastKf && KF_NUM_KEYS.some(( k ) => lastKf[ k ] !== undefined )));

        this.#hooks.saveKnownBox( next, nowTs );
        this.#hooks.markElementHydrated( el );

        if( needUp || needMov || wasHid )
        {
            const patch = makePatch( patchTs, needUp ? [ next ] : [], needMov ? [ buildMove( next ) ] : []);
            this.#hooks.pushEvent( wasHid ? { ...patch, shownIds : [ targetId ] } : patch );
        }

        return true;
    }

    ingestCompactedEvents( compacted: ReplayEvent[]): void
    {
        if( compacted.length === 0 ){ return }

        const nowTs            = this.#hooks.now();
        const canSettleResting = ( id: number, cutoffTs: number ): boolean =>
        {
            const sample = this.#motionMutations.get( id );

            return !this.#activeTransitions.has( id ) && ( !sample || sample[ 4 ] <= cutoffTs );
        };

        for( const ev of compacted )
        {
            if( ev.type === T_ANIM )
            {
                const endTs  = ev.timestamp + max( 0, ev.duration );
                const lastKf = ev.keyframes.at( -1 );
                const prev   = this.#lastMotionEnd.get( ev.targetId );
                this.#lastMotionEnd.set( ev.targetId, [
                    endTs,
                    Boolean( ev.truncated ),
                    lastKf,
                    lastKf?.x ?? prev?.[ 3 ],
                    lastKf?.y ?? prev?.[ 4 ],
                    lastKf?.w ?? prev?.[ 5 ],
                    lastKf?.h ?? prev?.[ 6 ]
                ]);
                this.#hooks.notifyAnimationFlaw( ev.targetId );
                this.#hooks.pushEvent( ev );

                const el = this.#hooks.getKnownElement( ev.targetId );

                if( !ev.truncated && !this.#hooks.isEmittingKf() && !( el && this.#activeAnims.has( el )) && canSettleResting( ev.targetId, endTs ))
                {
                    this.syncRestingBoxState( ev.targetId, nowTs, endTs );
                }
            }
            else if( ev.type === T_PATCH )
            {
                const moveId = ev.moves.length === 1 ? ev.moves[ 0 ]?.id : undefined;

                if(
                    moveId !== undefined
                    && this.#inFlightMotion.has( moveId )
                    && !ev.upserts.length
                    && !ev.removals.length
                    && canSettleResting( moveId, ev.timestamp )
                    && this.syncRestingBoxState( moveId, nowTs, ev.timestamp )
                )
                {
                    continue;
                }

                if( ev.upserts.length || ev.moves.length || ev.removals.length ){ this.#hooks.pushEvent( ev ) }
            }
            else
            {
                this.#hooks.pushEvent( ev );
            }
        }
    }

    drainQueues( nowTs: number, sampleAnims: boolean, backpressured: boolean ): void
    {
        const transEntries = takeAll( this.#pendingTransitions );

        if( transEntries.length && this.#compactor )
        {
            for( const [ target, [ startedAtTs, nonFocusSeen ] ] of transEntries )
            {
                if( !this.#hooks.isConnectedInRoot( target ) || this.#hooks.isNoAnim( target )){ continue }

                const id       = this.#hooks.peekNodeId( target );
                const knownBox = id !== undefined ? this.#hooks.getKnownBox( id ) : undefined;

                if( id === undefined || !knownBox )
                {
                    this.#hooks.addDirtyEl( target );

                    continue;
                }

                const comp = readComputed( target );

                if( !comp ){ continue }

                if( this.#hooks.isElOrAncHidden( target, comp ))
                {
                    this.#hooks.addDirtyEl( target );

                    continue;
                }

                const st         = ( target as HTMLElement ).style;
                const css        = ( c: 'transitionDuration' | 'transitionDelay' | 'transitionTimingFunction' | 'transition', k: string ): string =>
                    comp[ c ] || comp.getPropertyValue( k ) || st?.[ c ] || '';
                const tr         = st?.transition || css( 'transition', 'transition' );
                let durationMs   = 0;

                for( const src of [ css( 'transitionDuration', 'transition-duration' ), tr ])
                {
                    if( durationMs > 0 ){ break }

                    for( const clause of src.replace( /\([^)]*\)/g, '' ).split( ',' ))
                    {
                        const m = /(?:^|\s)(\d*\.?\d+)(ms|s)(?=\s|$)/i.exec( clause.trim());

                        if( m ){ durationMs = max( durationMs, parseFloat( m[ 1 ]! ) * ( m[ 2 ]!.length > 1 ? 1 : 1000 )) }
                    }
                }

                if( durationMs <= 0 ){ continue }

                // transition-delay holds the start state; fold it into the duration so no future-dated keyframe (or flash of end state) is emitted
                durationMs += readTransitionDelayMs( css( 'transitionDelay', 'transition-delay' ), tr );

                const tfSrc  = css( 'transitionTimingFunction', 'transition-timing-function' );
                const easing = /(cubic-bezier\([^)]+\)|steps\([^)]+\)|\b(?:ease(?:-in)?(?:-out)?|linear|step-(?:start|end))\b)/i
                    .exec( `${tfSrc} ${tr}` )?.[ 1 ] || 'ease';

                const writeAgo = this.#hooks.getStyleWriteAgo( target, startedAtTs );

                // A pointer resting over scrolling content restyles only via :hover; a fresh class/style write (a click during
                // momentum scroll) starts a real transition even after the micro checkpoint already cleared the dirty flag
                if( this.#hooks.getSuppressHover() && !this.#hooks.isElementStyleDirty( target ) && !( writeAgo >= 0 && writeAgo <= TRANSIENT_STATE_MAX_MS ))
                {
                    this.#hooks.setScrollTainted( id, Date.now() + durationMs + 100 );
                    this.#hooks.deleteDirtyEl( target );
                    this.#styleMutations.delete( target );

                    continue;
                }

                if( this.#hooks.isParentHovered( knownBox ))
                {
                    this.#hooks.addHoveredId( id );

                    if( knownBox.hoverStyleId === undefined ){ this.#hooks.enqueuePendingHoverIfNeeded( target, false ) }
                }
                else if( !this.#hooks.getSuppressHover() && safeMatches( target, ':hover' ) && knownBox.hoverStyleId === undefined )
                {
                    this.#hooks.enqueuePendingHoverIfNeeded( target, true );
                }

                const [ baseFull, targFull, dirty ] = this.diffKnownMotion( target, knownBox, true );

                if( dirty.size === 0 ){ continue }

                ensureIdentityBaseline( dirty, baseFull, targFull.transform );
                ensureIdentityBaseline( dirty, targFull, baseFull.transform );

                const from  = pickDirtyProps( baseFull, dirty );
                const to    = pickDirtyProps( targFull, dirty );
                const toSig = JSON.stringify( to );
                const act   = this.#activeTransitions.get( id );

                if( act && act[ 0 ] === toSig && abs( startedAtTs - act[ 1 ]) <= 40 ){ continue }

                this.#activeTransitions.set( id, [ toSig, startedAtTs ]);
                this.#motionMutations.delete( id );
                this.#styleMutations.delete( target );
                this.#hooks.deleteDirtyEl( target );
                this.#inFlightMotion.add( id );

                if( nonFocusSeen ){ this.#hooks.notifyAnimationFlaw( id ) }

                this.enqueueCompactor([
                    {
                        kind      : 'transition',
                        targetId  : id,
                        timestamp : startedAtTs,
                        duration  : durationMs,
                        easing    : easing,
                        from      : from,
                        to        : to
                    }
                ], nowTs );
            }
        }

        const transEndItems: CompactorInputItem[]               = [];
        const transRestSync: Array<[ number, boolean, number ]> = [];
        let maxTransSettleTs                                    = nowTs;

        for( const [ target, endTs ] of takeAll( this.#pendingTransitionEnds ))
        {
            const id = this.#hooks.peekNodeId( target );

            if( id !== undefined ){ this.#hooks.clearScrollTainted( id ) }

            if( id !== undefined && this.#hooks.getKnownBox( id ))
            {
                const wasActive = this.#activeTransitions.delete( id );
                this.#hooks.deleteDirtyEl( target );
                this.#styleMutations.delete( target );

                if( wasActive )
                {
                    transEndItems.push({ kind : 'transition-end', targetId : id, timestamp : endTs });
                    maxTransSettleTs = max( maxTransSettleTs, endTs );
                }

                if( wasActive || this.#inFlightMotion.has( id ))
                {
                    transRestSync.push([ id, wasActive, endTs ]);
                }
            }
            else if( this.#hooks.isConnectedInRoot( target ))
            {
                this.#hooks.markElementStyleDirty( target );

                if( target.firstElementChild ){ this.#hooks.addDirtySubtree( target ) }
            }

            if( target.firstElementChild && this.#hooks.isConnectedInRoot( target ))
            {
                this.#hooks.addDirtyEl( target );
                this.#hooks.addPendingExpandElement( target );
            }
        }

        if( transEndItems.length > 0 )
        {
            this.enqueueCompactor( transEndItems, maxTransSettleTs );
            this.settleCompactor( maxTransSettleTs, false );
        }

        for( const [ id, wasActive, endTs ] of transRestSync )
        {
            if( !wasActive || this.#inFlightMotion.has( id ))
            {
                this.syncRestingBoxState( id, nowTs, ( wasActive ? this.#lastMotionEnd.get( id )?.[ 0 ] : undefined ) ?? endTs );
            }
        }

        for( const [ el, startTs ] of takeAll( this.#pendingAnimStarts ))
        {
            if( !this.#hooks.isNoAnim( el )){ this.enrollActiveAnimatedElement( el, startTs ) }
        }

        const ends = takeAll( this.#pendingAnimEnds );

        if( ends.length )
        {
            const animEndItems: CompactorInputItem[]      = [];
            const animRestSync: Array<[ number, number ]> = [];
            let maxAnimSettleTs                           = nowTs;

            for( const [ el, endTs ] of ends )
            {
                const active = this.#activeAnims.get( el );
                const id     = active?.[ 0 ] ?? this.#hooks.peekNodeId( el );
                this.#activeAnims.delete( el );

                if( id !== undefined && this.#compactor )
                {
                    if( active?.[ 3 ] === 0 && el.isConnected )
                    {
                        const spec = tryExtractWaapiLoopSpec( el, id, active[ 1 ]);

                        if( spec ){ animEndItems.push( spec ) }
                    }

                    animEndItems.push({ kind : 'transition-end', targetId : id, timestamp : endTs });
                    maxAnimSettleTs = max( maxAnimSettleTs, endTs );
                }

                if( id !== undefined && this.#hooks.getKnownBox( id )){ animRestSync.push([ id, endTs ]) }
                else if( this.#hooks.isConnectedInRoot( el )){ this.#hooks.markElementStyleDirty( el ) }
            }

            if( animEndItems.length > 0 )
            {
                this.enqueueCompactor( animEndItems, maxAnimSettleTs );
                this.settleCompactor( maxAnimSettleTs, false );
            }

            for( const [ id, endTs ] of animRestSync )
            {
                if( this.#hooks.getKnownBox( id )){ this.syncRestingBoxState( id, nowTs, endTs ) }
            }

            this.syncAnimTimer();
        }

        for( const [ el, entry ] of takeAll( this.#styleMutations ))
        {
            const id = this.#hooks.peekNodeId( el );

            if( id !== undefined && this.#hooks.getKnownBox( id ) && !this.#activeTransitions.has( id ) && !this.#activeAnims.has( el ) && !this.#hooks.isNoAnim( el ))
            {
                this.recordStyleMutationSample( id, el, entry[ 1 ], entry[ 2 ], entry[ 0 ], nowTs );
            }
        }

        if( sampleAnims && !backpressured && this.#activeAnims.size > 0 && this.#compactor && !isDocHidden())
        {
            const batch: CompactorInputItem[] = [];
            const pushSamp = ( targetId: number, timestamp: number, tf = 'none', opacity?: string ): void =>
            {
                batch.push({
                    kind      : 'sample',
                    targetId  : targetId,
                    timestamp : timestamp,
                    ...( tf !== 'none' ? { transform : tf } : {}),
                    ...( opacity ? { opacity : opacity } : {})
                });
            };

            for( const [ el, entry ] of fromIter( this.#activeAnims ))
            {
                const id = entry[ 0 ];

                if( !this.#hooks.isConnectedInRoot( el ))
                {
                    this.#activeAnims.delete( el );
                    batch.push({ kind : 'remove', targetId : id, timestamp : nowTs });
                    this.#inFlightMotion.delete( id );

                    continue;
                }

                if( entry[ 3 ] !== 0 && nowTs - entry[ 2 ] < 40 ){ continue }

                const knownBox = this.#hooks.getKnownBox( id );

                if( !knownBox )
                {
                    const misses = ( entry[ 7 ] ?? 0 ) + 1;
                    entry[ 7 ]   = misses;

                    if( misses >= 12 )
                    {
                        this.#activeAnims.delete( el );
                    }
                    else if( nowTs - entry[ 2 ] >= 240 )
                    {
                        entry[ 2 ] = nowTs;
                        this.#hooks.addDirtyEl( el );
                    }

                    continue;
                }

                if( entry[ 7 ]){ entry[ 7 ] = 0 }

                let emitWaapi = true;

                if( entry[ 3 ] === 0 )
                {
                    const spec = tryExtractWaapiLoopSpec( el, id, entry[ 1 ]);
                    entry[ 3 ] = spec ? 1 : 2;

                    if( spec )
                    {
                        emitWaapi = nowTs > entry[ 1 ];
                        batch.push( spec );
                    }
                }

                if( entry[ 3 ] === 1 )
                {
                    let live = false;

                    try
                    {
                        const anims = ( el as Element & { getAnimations? : () => Animation[] }).getAnimations?.();
                        live        = Boolean( anims?.some(( a ) => a?.playState !== 'idle' && a?.playState !== 'finished' ));
                    }
                    catch
                    {
                        // Ignore throwing host getAnimations implementations
                    }

                    if( !live )
                    {
                        this.#activeAnims.delete( el );
                        batch.push({ kind : 'transition-end', targetId : id, timestamp : nowTs });

                        if( nowTs - entry[ 1 ] < 80 )
                        {
                            this.#inFlightMotion.delete( id );
                            this.#hooks.addDirtyEl( el );
                        }

                        continue;
                    }

                    entry[ 2 ] = nowTs;
                    this.#inFlightMotion.add( id );
                    this.#hooks.deleteDirtyEl( el );

                    if( emitWaapi ){ pushSamp( id, nowTs ) }

                    continue;
                }

                const comp = readComputed( el );

                if( !comp ){ continue }

                if( !hasActiveAnimation( comp ))
                {
                    this.#activeAnims.delete( el );
                    batch.push({ kind : 'transition-end', targetId : id, timestamp : nowTs });

                    continue;
                }

                const rest   = this.#hooks.resolveStyle( knownBox.styleId );
                const curTf  = normTf( readCombinedTransform( comp ));
                const curOp  = comp.opacity || '1';
                const refTf  = entry[ 4 ] ?? normTf( rest?.transform );
                const refOp  = entry[ 5 ] ?? ( rest?.opacity ?? '1' );
                const idleTs = entry[ 6 ];

                entry[ 2 ] = nowTs;
                entry[ 4 ] = curTf;
                entry[ 5 ] = curOp;

                if( curTf === refTf && curOp === refOp && !this.#inFlightMotion.has( id ))
                {
                    entry[ 6 ] = nowTs;

                    continue;
                }

                if( !this.#inFlightMotion.has( id ) && idleTs !== undefined && idleTs < nowTs )
                {
                    pushSamp( id, idleTs, refTf, refOp );
                }

                entry[ 6 ] = undefined;
                this.#inFlightMotion.add( id );
                this.#hooks.deleteDirtyEl( el );
                pushSamp( id, nowTs, curTf, comp.opacity || undefined );
            }

            this.enqueueCompactor( batch, nowTs );
            this.syncAnimTimer();
        }
    }
}
