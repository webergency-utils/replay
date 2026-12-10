import
{
    DEFAULT_FLAW_MAX_COALESCE_MS,
    DEFAULT_FLAW_SETTLEMENT_MS,
    DEFAULT_R11_MIN_CLICKS,
    DEFAULT_R11_RADIUS_PX,
    DEFAULT_R11_WINDOW_MS,
    DEFAULT_R12_SETTLE_MS,
    INTERACTIVE_SELECTOR,
    REPLAY_EVENT_TYPE,
    REPLAY_FLAW_KIND,
    REPLAY_FLAW_PRIORITY,
    escapeCssString
}
    from './constants';
import
{
    safeClosest,
    safeMatches
}
    from './styles';
import type
{
    FlawThresholdConfig,
    ReplayErrorEvent,
    ReplayFlawEvent,
    ReplayPatchEvent,
    VisualBox,
    VisualStyleRecord
}
    from './types';

export type OnErrorPayload
    =
        {
            message ? : string
            error   ? : unknown
            filename? : string
            lineno  ? : number
            colno   ? : number
        };

export type UnhandledRejectionPayload
    =
        {
            reason? : unknown
        };

export type NormalizeReplayErrorInput
    =
    | {
        source    : 'onerror'
        timestamp : number
        event     : ErrorEvent | OnErrorPayload
        meta    ? : Record<string, unknown>
    }
    | {
        source    : 'unhandledrejection'
        timestamp : number
        event     : PromiseRejectionEvent | UnhandledRejectionPayload | unknown
        meta    ? : Record<string, unknown>
    }
    | {
        source    : 'console.error'
        timestamp : number
        args      : readonly unknown[]
        meta    ? : Record<string, unknown>
    }
    | {
        source    : 'manual'
        timestamp : number
        error     : unknown
        meta    ? : Record<string, unknown>
    };

export type FlawEmitMeta
    =
        {
            isContinuation : boolean
        };

export type FlawDetectorOptions
    =
        {
            thresholds  ? : Partial<FlawThresholdConfig>
            onFlaw      ? : ( event: ReplayFlawEvent, meta: FlawEmitMeta ) => void
            resolveStyle? : ( styleId: number ) => VisualStyleRecord | undefined
            now         ? : () => number
            isRelatedBox? : ( boxId: number, el: Element ) => boolean
        };

export type RecordClickInput
    =
        {
            target               : Element | null
            x                    : number
            y                    : number
            timestamp            : number
            targetId           ? : number
            interactiveTargetId? : number
            selector           ? : string
            styleLookup        ? : ( styleId: number ) => VisualStyleRecord | undefined
        };

export type NotifyPatchContext
    =
        {
            previousBoxes? : ReadonlyMap<number, VisualBox>
            resolveStyle ? : ( styleId: number ) => VisualStyleRecord | undefined
        };

type R11ClusterClick
    =
        {
            x         : number
            y         : number
            timestamp : number
            consumed  : boolean
            targetId? : number
            target  ? : Element | null
        };

type ActiveR11Burst
    =
        {
            event            : ReplayFlawEvent
            anchorX          : number
            anchorY          : number
            lastClickTs      : number
            totalBurstClicks : number
            initialHref      : string
        };

type PendingR12Check
    =
        {
            id             : number
            clickedEl      : Element
            targetId     ? : number
            selector     ? : string
            x              : number
            y              : number
            clickTimestamp : number
            scheduledWall  : number
            initialHref    : string
            styleLookup  ? : ( styleId: number ) => VisualStyleRecord | undefined
            timer          : ReturnType<typeof setTimeout>
        };

const FLAW_RESPONSE_WINDOW_MS   = 300;
const ACTIONABLE_INPUT_TYPES    = /* @__PURE__ */ new Set( 'button,submit,reset,image,checkbox,radio'.split( ',' ));
const TEXT_ENTRY_ROLES          = /* @__PURE__ */ new Set( 'textbox,searchbox,spinbutton'.split( ',' ));
const EXCLUDED_LINK_PROTOCOLS   = /* @__PURE__ */ new Set( 'mailto:,tel:,sms:,blob:,data:'.split( ',' ));
const NON_STYLE_BOX_KEYS        = /* @__PURE__ */ (
    'tag,x,y,w,h,order,parentId,interactive,clip,scrollable,hidden,placeholderLabel,scrollLeft,scrollTop,fixed,text,value,placeholder,inputType,checked,disabled,src,svg'
).split( ',' ) as ReadonlyArray<keyof VisualBox>;

function formatErrorInstance( err: Error ): string
{
    const name = err.name || 'Error';

    return err.message ? `${ name }: ${ err.message }` : name;
}

function formatUnknownValue( value: unknown ): string
{
    if( value instanceof Error ){ return formatErrorInstance( value ) }

    if( typeof value === 'string' ){ return value }

    if( value === undefined || value === null || typeof value !== 'object' ){ return String( value ) }

    try
    {
        return JSON.stringify( value ) ?? String( value );
    }
    catch
    {
        return String( value );
    }
}

function extractStackIfPresent( candidate: unknown ): string | undefined
{
    const raw = ( candidate as { stack? : unknown } | null | undefined )?.stack;

    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function getCurrentHref(): string
{
    return ( typeof window !== 'undefined' && window.location?.href ) || '';
}

function getActiveSelectionText(): string
{
    return typeof window !== 'undefined' ? ( window.getSelection?.()?.toString().trim() ?? '' ) : '';
}

function isDisabledControl( el: Element ): boolean
{
    return ( el as HTMLButtonElement ).disabled === true
        || el.hasAttribute( 'disabled' )
        || el.getAttribute( 'aria-disabled' )?.trim().toLowerCase() === 'true'
        || safeClosest( el, '[aria-disabled="true"], fieldset[disabled], fieldset:disabled' ) !== null
        || safeMatches( el, ':disabled' );
}

function isExcludedLinkControl( el: Element ): boolean
{
    if( el.tagName.toLowerCase() !== 'a' ){ return false }

    if( el.hasAttribute( 'download' ) || ( el.getAttribute( 'target' ) ?? '' ).trim().toLowerCase() === '_blank' )
    {
        return true;
    }

    const rawHref = ( el.getAttribute( 'href' ) ?? '' ).trim();

    if( !rawHref ){ return false }

    const lowerHref = rawHref.toLowerCase();

    for( const proto of EXCLUDED_LINK_PROTOCOLS )
    {
        if( lowerHref.startsWith( proto )){ return true }
    }

    if( rawHref.startsWith( '#' ))
    {
        if( rawHref.length > 1 && typeof document !== 'undefined' )
        {
            const rawFrag = rawHref.slice( 1 );
            let frag      = rawFrag;

            try
            {
                frag = decodeURIComponent( rawFrag );
            }
            catch
            {
                // Keep raw fragment
            }

            if( document.getElementById( frag )){ return true }

            try
            {
                return document.querySelector( `[name="${ escapeCssString( frag ) }"]` ) !== null;
            }
            catch
            {
                return false;
            }
        }

        return false;
    }

    if( !lowerHref.startsWith( 'javascript:' ) && typeof window !== 'undefined' && window.location )
    {
        try
        {
            const resolved = new URL( rawHref, window.location.href );
            const orig     = window.location.origin;

            return EXCLUDED_LINK_PROTOCOLS.has( resolved.protocol.toLowerCase())
                || Boolean( orig && orig !== 'null' && resolved.origin !== orig );
        }
        catch
        {
            return false;
        }
    }

    return false;
}

function isEditableInteractiveControl( el: Element ): boolean
{
    if(( el as HTMLElement ).isContentEditable === true || safeMatches( el, '[contenteditable]:not([contenteditable="false"])' ))
    {
        return true;
    }

    const role = ( el.getAttribute( 'role' ) ?? '' ).trim().toLowerCase();

    return Boolean( role && TEXT_ENTRY_ROLES.has( role ));
}

function resolveLabelControl( labelEl: Element ): Element | null
{
    const direct = ( labelEl as HTMLLabelElement ).control;

    if( direct ){ return direct }

    const htmlFor = ( labelEl.getAttribute( 'for' ) ?? '' ).trim();

    if( htmlFor && typeof document !== 'undefined' ){ return document.getElementById( htmlFor ) }

    return labelEl.querySelector( 'button, input, select, textarea' );
}

function shouldSkipR12ForInteractiveControl( el: Element, depth = 0 ): boolean
{
    const tag = el.tagName.toLowerCase();

    if(
        isDisabledControl( el )
        || isExcludedLinkControl( el )
        || isEditableInteractiveControl( el )
        || tag === 'select'
        || tag === 'textarea'
    )
    {
        return true;
    }

    if( tag === 'input' )
    {
        const inputType = (( el as HTMLInputElement ).type || el.getAttribute( 'type' ) || 'text' ).trim().toLowerCase();

        return !ACTIONABLE_INPUT_TYPES.has( inputType );
    }

    if( tag === 'label' && depth < 2 )
    {
        const ctrl = resolveLabelControl( el );

        return !ctrl || shouldSkipR12ForInteractiveControl( ctrl, depth + 1 );
    }

    return false;
}

function hasNonStyleBoxChanges( prevBox: VisualBox, nextBox: VisualBox ): boolean
{
    return NON_STYLE_BOX_KEYS.some(( key ) => prevBox[ key ] !== nextBox[ key ]);
}

export function isFocusRingOnlyStyleDiff(
    prevStyle: VisualStyleRecord,
    nextStyle: VisualStyleRecord
): boolean
{
    for( const key of new Set([ ...Object.keys( prevStyle ), ...Object.keys( nextStyle ) ]))
    {
        if( key !== 'ext' && key !== 'outline' && key !== 'shadow' )
        {
            const k = key as keyof VisualStyleRecord;

            if(( prevStyle[ k ] ?? '' ) !== ( nextStyle[ k ] ?? '' )){ return false }
        }
    }

    return true;
}

export function normalizeReplayError( input: NormalizeReplayErrorInput ): ReplayErrorEvent
{
    let message = 'Unknown error';
    let stack: string | undefined;
    let filename: string | undefined;
    let lineno: number | undefined;
    let colno: number | undefined;

    if( input.source === 'onerror' )
    {
        const evt    = input.event;
        const rawMsg = typeof evt.message === 'string' ? evt.message.trim() : '';
        filename     = evt.filename || undefined;
        lineno       = typeof evt.lineno === 'number' && Number.isFinite( evt.lineno ) ? evt.lineno : undefined;
        colno        = typeof evt.colno === 'number' && Number.isFinite( evt.colno ) ? evt.colno : undefined;
        stack        = extractStackIfPresent( evt.error );

        if( evt.error instanceof Error )
        {
            message = evt.error.message
                ? formatErrorInstance( evt.error )
                : ( rawMsg ? `${ evt.error.name || 'Error' }: ${ rawMsg }` : formatErrorInstance( evt.error ));
        }
        else if( rawMsg )
        {
            message = rawMsg;
        }
        else if( evt.error != null )
        {
            message = formatUnknownValue( evt.error );
        }
    }
    else if( input.source === 'unhandledrejection' )
    {
        const evt    = input.event;
        const reason = typeof evt === 'object' && evt !== null && 'reason' in evt && !( evt instanceof Error )
            ? ( evt as UnhandledRejectionPayload ).reason
            : evt;
        stack   = extractStackIfPresent( reason );
        message = reason === undefined || reason === ''
            ? 'Unhandled promise rejection'
            : formatUnknownValue( reason );
    }
    else if( input.source === 'console.error' )
    {
        for( const arg of input.args ){ stack ??= extractStackIfPresent( arg ) }

        message = input.args.map( formatUnknownValue ).join( ' ' ).trim() || 'console.error';
    }
    else if( input.error != null )
    {
        stack   = extractStackIfPresent( input.error );
        message = input.error === '' ? message : formatUnknownValue( input.error );
    }

    return {
        type      : REPLAY_EVENT_TYPE.ERROR,
        timestamp : input.timestamp,
        source    : input.source,
        message   : message,
        ...( stack !== undefined ? { stack : stack } : {}),
        ...( filename !== undefined ? { filename : filename } : {}),
        ...( lineno !== undefined ? { lineno : lineno } : {}),
        ...( colno !== undefined ? { colno : colno } : {}),
        ...( input.meta !== undefined ? { meta : { ...input.meta } } : {})
    };
}

export class FlawDetector
{
    #thresholds   : FlawThresholdConfig;
    #onFlaw       : (( event: ReplayFlawEvent, meta: FlawEmitMeta ) => void ) | undefined;
    #resolveStyle : (( styleId: number ) => VisualStyleRecord | undefined ) | undefined;
    #now          : (() => number ) | undefined;
    #isRelatedBox : (( boxId: number, el: Element ) => boolean ) | undefined;

    #r11Clicks      : R11ClusterClick[] = [];
    #activeR11Burst : ActiveR11Burst | null = null;
    #r11ClusterHref   = '';
    #pendingR12Checks = new Map<number, PendingR12Check>();
    #nextR12Id        = 1;

    static normalizeError = normalizeReplayError;

    constructor( options: FlawDetectorOptions = {})
    {
        const th         = options.thresholds;
        this.#thresholds =
        {
            repeatedClickCount    : th?.repeatedClickCount ?? DEFAULT_R11_MIN_CLICKS,
            repeatedClickWindowMs : th?.repeatedClickWindowMs ?? DEFAULT_R11_WINDOW_MS,
            repeatedClickRadiusPx : th?.repeatedClickRadiusPx ?? DEFAULT_R11_RADIUS_PX,
            deadControlSettleMs   : th?.deadControlSettleMs ?? DEFAULT_R12_SETTLE_MS,
            settlementWindowMs    : th?.settlementWindowMs ?? DEFAULT_FLAW_SETTLEMENT_MS,
            maxCoalesceWindowMs   : th?.maxCoalesceWindowMs ?? DEFAULT_FLAW_MAX_COALESCE_MS
        };
        this.#onFlaw       = options.onFlaw;
        this.#resolveStyle = options.resolveStyle;
        this.#now          = options.now;
        this.#isRelatedBox = options.isRelatedBox;
    }

    get thresholds(): Readonly<FlawThresholdConfig>
    {
        return this.#thresholds;
    }

    get hasPendingChecks(): boolean
    {
        return this.#pendingR12Checks.size > 0;
    }

    normalizeError = normalizeReplayError;

    recordClick( input: RecordClickInput ): ReplayFlawEvent | null
    {
        const { target, x, y, timestamp } = input;
        const interactiveEl = target ? safeClosest( target, INTERACTIVE_SELECTOR ) : null;

        if( !interactiveEl )
        {
            return this.#evaluateR11NonInteractiveClick( input, x, y, timestamp );
        }

        this.#clearR11Cluster();
        this.#evaluateR12InteractiveClick( interactiveEl, input );

        return null;
    }

    notifyPatch( patch: ReplayPatchEvent, context?: NotifyPatchContext ): void
    {
        const prevBoxes = context?.previousBoxes;

        // Structural changes (or any move when the patch cannot be scoped) are always treated as a UI response
        if( patch.removals.length || patch.hiddenIds?.length || patch.shownIds?.length || ( !prevBoxes && patch.moves.length ))
        {
            this.clearTimers();

            return;
        }

        const effectiveUpserts = prevBoxes
            ? patch.upserts.filter(( box ) =>
            {
                const prev = prevBoxes.get( box.id );

                return !prev || prev.styleId !== box.styleId || hasNonStyleBoxChanges( prev, box );
            })
            : patch.upserts;

        if( !effectiveUpserts.length && !patch.moves.length ){ return }

        // Newly mounted boxes (modal, toast, route content) are a plausible response; restyles / moves of existing boxes only count when related
        const mounted = !prevBoxes || effectiveUpserts.some(( box ) => !prevBoxes.has( box.id ));
        const touched = [ ...effectiveUpserts.map(( box ) => box.id ), ...patch.moves.map(( move ) => move.id ) ];

        if( mounted || this.#r11Clicks.some(( click ) => this.#isTouched( touched, click.targetId, click.target ))){ this.#clearR11Cluster() }

        for( const [ checkId, pending ] of this.#pendingR12Checks )
        {
            const affected = mounted || this.#isInResponseWindow( pending ) || this.#isTouched( touched, pending.targetId, pending.clickedEl );

            if( affected && ( patch.moves.length || !this.#isSelfFocusRingOnlyPatch( pending, effectiveUpserts, context )))
            {
                this.#dropPending( checkId, pending );
            }
        }
    }

    notifyFocus( focusedTarget: EventTarget | null ): void
    {
        if( !focusedTarget ){ return }

        if( focusedTarget instanceof Element && safeClosest( focusedTarget, INTERACTIVE_SELECTOR ))
        {
            this.#clearR11Cluster();
        }

        for( const [ checkId, pending ] of this.#pendingR12Checks )
        {
            if(
                focusedTarget !== pending.clickedEl
                && !( focusedTarget instanceof Node && pending.clickedEl.contains( focusedTarget ))
            )
            {
                clearTimeout( pending.timer );
                this.#pendingR12Checks.delete( checkId );
            }
        }
    }

    // Scrolling right after a click may be its response (anchor / scroll-to); later scrolling is user noise and must not hide a dead control
    notifyScroll(): void
    {
        this.#clearR11Cluster();

        for( const [ checkId, pending ] of this.#pendingR12Checks )
        {
            if( this.#isInResponseWindow( pending )){ this.#dropPending( checkId, pending ) }
        }
    }

    notifyUrlChange(): void { this.clearTimers() }

    notifyInput(): void { this.clearTimers() }

    // With a target id only checks related to that element (or still inside the response window) are cancelled; background animations are ignored
    notifyAnimation( targetId?: number ): void
    {
        if( targetId === undefined )
        {
            this.clearTimers();

            return;
        }

        if( this.#r11Clicks.some(( click ) => this.#isTouched([ targetId ], click.targetId, click.target ))){ this.#clearR11Cluster() }

        for( const [ checkId, pending ] of this.#pendingR12Checks )
        {
            if( this.#isInResponseWindow( pending ) || this.#isTouched([ targetId ], pending.targetId, pending.clickedEl ))
            {
                this.#dropPending( checkId, pending );
            }
        }
    }

    notifyUiResponse(): void { this.clearTimers() }

    clearTimers(): void
    {
        this.#clearR11Cluster();
        this.#cancelAllPendingR12();
    }

    dispose(): void { this.clearTimers() }

    reset(): void { this.clearTimers() }

    #clearR11Cluster(): void
    {
        this.#r11Clicks      = [];
        this.#r11ClusterHref = '';
        this.#activeR11Burst = null;
    }

    #wallNow(): number
    {
        return this.#now ? this.#now() : Date.now();
    }

    #isInResponseWindow( pending: PendingR12Check ): boolean
    {
        return this.#wallNow() - pending.scheduledWall <= FLAW_RESPONSE_WINDOW_MS;
    }

    #dropPending( checkId: number, pending: PendingR12Check ): void
    {
        clearTimeout( pending.timer );
        this.#pendingR12Checks.delete( checkId );
    }

    #isTouched( touchedIds: readonly number[], targetId: number | undefined, el: Element | null | undefined ): boolean
    {
        if( targetId === undefined && !el ){ return true }

        return touchedIds.some(( id ) => id === targetId || Boolean( el && this.#isRelatedBox?.( id, el )));
    }

    #cancelAllPendingR12(): void
    {
        for( const pending of this.#pendingR12Checks.values()){ clearTimeout( pending.timer ) }

        this.#pendingR12Checks.clear();
    }

    #evaluateR11NonInteractiveClick(
        input: RecordClickInput,
        x: number,
        y: number,
        timestamp: number
    ): ReplayFlawEvent | null
    {
        if( getActiveSelectionText())
        {
            this.#clearR11Cluster();

            return null;
        }

        const currentHref = getCurrentHref();

        if( this.#r11Clicks.length && this.#r11ClusterHref !== currentHref )
        {
            this.#clearR11Cluster();
        }

        const { repeatedClickWindowMs : windowMs, repeatedClickRadiusPx : radiusPx, repeatedClickCount : minClicks } = this.#thresholds;
        const active = this.#activeR11Burst;

        if( active )
        {
            if(
                timestamp >= active.lastClickTs
                && ( timestamp - active.lastClickTs ) <= windowMs
                && Math.hypot( x - active.anchorX, y - active.anchorY ) <= radiusPx
                && active.initialHref === currentHref
            )
            {
                active.lastClickTs      = timestamp;
                active.event.clickCount = ++active.totalBurstClicks;
                this.#r11Clicks.push({ x : x, y : y, timestamp : timestamp, consumed : true, targetId : input.targetId, target : input.target });
                this.#onFlaw?.( active.event, { isContinuation : true });

                return active.event;
            }

            this.#activeR11Burst = null;
        }

        this.#r11Clicks = this.#r11Clicks.filter(( item ) => item.timestamp >= timestamp - windowMs && item.timestamp <= timestamp );

        if( !this.#r11Clicks.length ){ this.#r11ClusterHref = currentHref }

        this.#r11Clicks.push({ x : x, y : y, timestamp : timestamp, consumed : false, targetId : input.targetId, target : input.target });

        const anchor = this.#r11Clicks.find(( c ) => !c.consumed && Math.hypot( x - c.x, y - c.y ) <= radiusPx );

        if( !anchor ){ return null }

        const cluster = this.#r11Clicks.filter(
            ( item ) => !item.consumed && item.timestamp >= anchor.timestamp && Math.hypot( item.x - anchor.x, item.y - anchor.y ) <= radiusPx
        );

        if( cluster.length < minClicks ){ return null }

        for( const item of cluster ){ item.consumed = true }

        const flawEvent: ReplayFlawEvent =
        {
            type       : REPLAY_EVENT_TYPE.FLAW,
            priority   : REPLAY_FLAW_PRIORITY.HIGH,
            kind       : REPLAY_FLAW_KIND.REPEATED_NON_CLICKABLE,
            timestamp  : timestamp,
            x          : x,
            y          : y,
            clickCount : cluster.length,
            ...( input.targetId !== undefined ? { targetId : input.targetId } : {}),
            ...( input.selector !== undefined ? { selector : input.selector } : {})
        };

        this.#activeR11Burst =
        {
            event            : flawEvent,
            anchorX          : anchor.x,
            anchorY          : anchor.y,
            lastClickTs      : timestamp,
            totalBurstClicks : cluster.length,
            initialHref      : currentHref
        };
        this.#onFlaw?.( flawEvent, { isContinuation : false });

        return flawEvent;
    }

    #evaluateR12InteractiveClick( interactiveEl: Element, input: RecordClickInput ): void
    {
        if( shouldSkipR12ForInteractiveControl( interactiveEl )){ return }

        for( const [ existingId, existing ] of this.#pendingR12Checks )
        {
            if( existing.clickedEl === interactiveEl )
            {
                clearTimeout( existing.timer );
                this.#pendingR12Checks.delete( existingId );
            }
        }

        const checkId       = this.#nextR12Id++;
        const settleMs      = this.#thresholds.deadControlSettleMs;
        const targetId      = input.interactiveTargetId ?? input.targetId;
        const initialHref   = getCurrentHref();
        const scheduledWall = this.#wallNow();

        const timer = setTimeout(() =>
        {
            const pending = this.#pendingR12Checks.get( checkId );

            if( !pending ){ return }

            this.#pendingR12Checks.delete( checkId );

            if( getCurrentHref() !== pending.initialHref || getActiveSelectionText()){ return }

            const flawEvent: ReplayFlawEvent =
            {
                type      : REPLAY_EVENT_TYPE.FLAW,
                priority  : REPLAY_FLAW_PRIORITY.LOW,
                kind      : REPLAY_FLAW_KIND.DEAD_CONTROL,
                timestamp : this.#now
                    ? this.#now()
                    : pending.clickTimestamp + Math.max( settleMs, Date.now() - pending.scheduledWall ),
                x          : pending.x,
                y          : pending.y,
                clickCount : 1,
                ...( pending.targetId !== undefined ? { targetId : pending.targetId } : {}),
                ...( pending.selector !== undefined ? { selector : pending.selector } : {})
            };

            this.#onFlaw?.( flawEvent, { isContinuation : false });
        }, settleMs );

        this.#pendingR12Checks.set( checkId, {
            id             : checkId,
            clickedEl      : interactiveEl,
            x              : input.x,
            y              : input.y,
            clickTimestamp : input.timestamp,
            scheduledWall  : scheduledWall,
            initialHref    : initialHref,
            timer          : timer,
            ...( targetId !== undefined ? { targetId : targetId } : {}),
            ...( input.selector !== undefined ? { selector : input.selector } : {}),
            ...( input.styleLookup !== undefined ? { styleLookup : input.styleLookup } : {})
        });
    }

    #isSelfFocusRingOnlyPatch(
        pending: PendingR12Check,
        upserts: readonly VisualBox[],
        context?: NotifyPatchContext
    ): boolean
    {
        const upsertedBox = upserts[ 0 ];

        if( pending.targetId === undefined || upserts.length !== 1 || upsertedBox?.id !== pending.targetId )
        {
            return false;
        }

        const prevBox = context?.previousBoxes?.get( pending.targetId );

        if( !prevBox || hasNonStyleBoxChanges( prevBox, upsertedBox )){ return false }

        if( prevBox.styleId === upsertedBox.styleId || prevBox.hoverStyleId === upsertedBox.styleId ){ return true }

        const lookup = context?.resolveStyle ?? pending.styleLookup ?? this.#resolveStyle;

        if( !lookup ){ return false }

        const resolve   = ( id: number ): VisualStyleRecord | undefined => ( id === 0 ? ( lookup( 0 ) ?? {}) : lookup( id ));
        const nextStyle = resolve( upsertedBox.styleId );

        if( !nextStyle ){ return false }

        return [ prevBox.styleId, prevBox.hoverStyleId ].some(( id ) =>
        {
            const st = id !== undefined ? resolve( id ) : undefined;

            return Boolean( st && isFocusRingOnlyStyleDiff( st, nextStyle ));
        });
    }
}

export function isFocusRingTransitionProperty( propertyName: string | undefined ): boolean
{
    return Boolean( propertyName && /^(?:outline(?:-.*)?|box-shadow)$/i.test( propertyName.trim()));
}
