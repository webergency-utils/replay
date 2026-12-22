import type { ReplayPlayerOptions } from '../types';
import
{
    ATTR_IGNORE,
    RP_PFX,
    SPEED_OPTIONS,
    SVG_NS,
    addEl,
    callCb,
    clamp,
    clampPlaybackSpeed,
    clrEl,
    getAttr,
    isFin,
    low,
    max,
    min,
    mkBtn,
    mkDataDiv,
    mkDiv,
    mkEl,
    mkTzFmt,
    onEv,
    round,
    setAttr,
    setDisp,
    setTxt,
    toggleCls
}
    from './sanitize';
import type { StageElements } from './stage-reconciler';

export type PlayerControlsSnapshot
=
{
    playing       : boolean
    currentTimeMs : number
    durationMs    : number
    speed         : number
    flawReel      : boolean
    flawPinCount  : number
    viewportW     : number
    viewportH     : number
};

export type PlayerControlActions
=
{
    getSnapshot      : () => PlayerControlsSnapshot
    play             : () => void
    pause            : () => void
    seek             : ( ts: number ) => void
    seekFromUser     : ( ts: number ) => void
    onScrubberChange : ( ts: number ) => void
    stepFlaw         : ( forward: boolean ) => void
    setFlawReel      : ( enabled: boolean ) => void
    setSpeed         : ( rate: number ) => void
};

export class PlayerControlsUI
{
    #container          : HTMLElement;
    #prevIgnoreAttr     : string | null;
    #didSetIgnore       : boolean;
    #hostEl             : HTMLDivElement;
    #shadowRoot         : ShadowRoot;
    #playerRootEl       : HTMLDivElement;
    #scopedStyleEl      : HTMLStyleElement;
    #stageFrameEl       : HTMLDivElement;
    #stageWrapEl        : HTMLDivElement;
    #viewportEl         : HTMLDivElement;
    #docCanvasEl        : HTMLDivElement;
    #fixedCanvasEl      : HTMLDivElement;
    #flawRingsLayerEl   : HTMLDivElement;
    #cursorEl           : HTMLDivElement;
    #errorBannerEl      : HTMLDivElement;
    #timelinePinsHostEl : HTMLElement | null = null;
    #playBtnEl          : HTMLButtonElement | null = null;
    #prevFlawBtnEl      : HTMLButtonElement | null = null;
    #flawReelBtnEl      : HTMLButtonElement | null = null;
    #nextFlawBtnEl      : HTMLButtonElement | null = null;
    #scaleBtnEl         : HTMLButtonElement | null = null;
    #speedSelectEl      : HTMLSelectElement | null = null;
    #fullscreenBtnEl    : HTMLButtonElement | null = null;
    #scrubberEl         : HTMLInputElement | null = null;
    #timeLabelEl        : HTMLElement | null = null;
    #resizeObserver     : ResizeObserver | null = null;
    #isFullscreen       = false;
    #scaleMode          : 'fit' | 'actual';
    #cachedFrameW       = 0;
    #cachedFrameH       = 0;
    #destroyed          = false;
    #onFullscreenChange : ReplayPlayerOptions[ 'onFullscreenChange' ];
    #actions            : PlayerControlActions | null = null;

    #onKeyDown = ( e: KeyboardEvent ): void =>
    {
        if( !this.#destroyed && e.key === 'Escape' && this.#isFullscreen ){ this.setFullscreen( false ) }
    };

    #onPlayerKeyDown = ( e: KeyboardEvent ): void =>
    {
        if( this.#destroyed || e.ctrlKey || e.metaKey || e.altKey ){ return }

        const actions = this.#actions;

        if( !actions ){ return }

        const target  = e.target as HTMLElement | null;
        const tag     = target ? low( target.tagName ) : '';
        const isSpace = e.key === ' ' || e.code === 'Space';
        const isRange = tag === 'input' && ( target as HTMLInputElement ).type === 'range';

        if(( tag === 'input' || tag === 'select' || tag === 'textarea' ) && !( isRange && isSpace )){ return }

        const k = e.key;
        const s = actions.getSnapshot();

        if( isSpace && tag !== 'button' ){ s.playing ? actions.pause() : actions.play() }
        else if( k === 'ArrowLeft' || k === 'ArrowRight' ){ actions.seek( s.currentTimeMs + ( e.shiftKey ? 5000 : 1000 ) * ( k === 'ArrowRight' ? 1 : -1 )) }
        else if( low( k ) === 'f' ){ this.setFullscreen( !this.#isFullscreen ) }
        else if( k === 'Escape' && this.#isFullscreen ){ this.setFullscreen( false ) }
        else { return }

        e.preventDefault();
    };

    constructor(
        container: HTMLElement,
        stageUid: string,
        chromeCss: string,
        options: ReplayPlayerOptions
    )
    {
        this.#container          = container;
        this.#scaleMode          = options.scaleMode || 'fit';
        this.#onFullscreenChange = options.onFullscreenChange;

        const showControls = options.controls !== false;
        const initialSpeed = options.speed ? clampPlaybackSpeed( options.speed ) : 1;
        const rawEpoch     = options.sessionStartedAt;
        const parsedEpoch  = rawEpoch instanceof Date ? rawEpoch.getTime() : typeof rawEpoch === 'number' ? rawEpoch : rawEpoch !== undefined ? Date.parse( rawEpoch ) : NaN;
        const baseEpochMs  = isFin( parsedEpoch ) ? parsedEpoch : null;
        const tzList: Array<readonly [ string, Intl.DateTimeFormat ]> = [];

        if( baseEpochMs !== null && showControls )
        {
            const u  = options.userTimeZone?.trim();
            const uf = u ? mkTzFmt( u ) : null;

            if( uf ){ tzList.push([ `User (${u}): `, uf ]) }

            const lf = mkTzFmt();

            if( lf ){ tzList.push([ `Local (${lf.resolvedOptions().timeZone || 'Local'}): `, lf ]) }
        }

        this.#prevIgnoreAttr   = getAttr( container, ATTR_IGNORE );
        this.#didSetIgnore     = this.#prevIgnoreAttr !== 'true';
        this.#hostEl           = mkEl( 'div', { [ `${RP_PFX}player-host` ] : '1', [ ATTR_IGNORE ] : 'true' });
        this.#shadowRoot       = this.#hostEl.attachShadow({ mode : 'open', delegatesFocus : true });
        this.#playerRootEl     = mkEl( 'div', { 'data-rp' : stageUid, class : 'pa', tabindex : '0' });
        this.#scopedStyleEl    = mkEl( 'style', { [ `${RP_PFX}scoped-styles` ] : '1' });
        this.#stageFrameEl     = mkDiv( 'c0' );
        this.#stageWrapEl      = mkDataDiv( 'stage-wrap' );
        this.#viewportEl       = mkDataDiv( 'stage', stageUid );
        this.#docCanvasEl      = mkDiv( 'c1' );
        this.#fixedCanvasEl    = mkDiv( 'c1' );
        this.#flawRingsLayerEl = mkDiv( 'c1 c2' );
        this.#cursorEl         = mkDiv( 'c3' );
        this.#errorBannerEl    = mkDataDiv( 'banner' );

        this.#hostEl.style.cssText = 'display:block;width:100%;height:100%';
        setTxt( this.#scopedStyleEl, chromeCss );
        setDisp( this.#errorBannerEl, false );

        if( this.#didSetIgnore ){ setAttr( container, ATTR_IGNORE, 'true' ) }

        const cursorSvg  = document.createElementNS( SVG_NS, 'svg' );
        const cursorPath = document.createElementNS( SVG_NS, 'path' );
        setAttr( cursorSvg, 'viewBox', '0 0 24 24' );
        setAttr( cursorPath, 'd', 'M4 2l16 9-7 2 3 8-3 1-3-8-6 5z' );
        setAttr( cursorPath, 'fill', '#ef4444' );
        setAttr( cursorPath, 'stroke', '#fff' );
        setAttr( cursorPath, 'stroke-width', '2' );
        addEl( cursorSvg, cursorPath );
        addEl( this.#cursorEl, cursorSvg );

        this.#viewportEl.append( this.#docCanvasEl, this.#fixedCanvasEl, this.#flawRingsLayerEl, this.#cursorEl );
        addEl( this.#stageWrapEl, this.#viewportEl );
        this.#stageFrameEl.append( this.#stageWrapEl, this.#errorBannerEl );
        this.#playerRootEl.append( this.#scopedStyleEl, this.#stageFrameEl );

        if( showControls )
        {
            const bar          = mkEl( 'footer' );
            const timelineWrap = mkDiv( 'c5' );
            this.#scrubberEl   = mkEl( 'input', { type : 'range', min : '0', max : '1', value : '0', 'aria-label' : 'Seek timeline' });
            onEv( this.#scrubberEl, 'input', () => this.#actions?.seekFromUser( Number( this.#scrubberEl!.value )));
            onEv( this.#scrubberEl, 'change', () => this.#actions?.onScrubberChange( Number( this.#scrubberEl!.value )));

            this.#timelinePinsHostEl = mkDiv( 'c1' );
            const tooltipEl          = mkDataDiv( 'tooltip' );
            const tipTimeEl          = mkEl( 'b' );
            const tipTzEl            = tzList.length > 0 ? mkEl( 'span' ) : null;
            setDisp( tooltipEl, false );
            tooltipEl.append( tipTimeEl, ...( tipTzEl ? [ tipTzEl ] : [] ));

            const updateTimelineTooltip = ( e: Event ): void =>
            {
                if( this.#destroyed || !this.#scrubberEl ){ return }

                const rect       = this.#scrubberEl.getBoundingClientRect();
                const rw         = rect.width;
                const ratio      = rw > 0 ? clamp((( e as MouseEvent ).clientX - rect.left ) / rw, 0, 1 ) : 0;
                const durationMs = this.#actions?.getSnapshot().durationMs ?? 0;
                const hoverMs    = ratio * durationMs;
                const t          = round( hoverMs / 100 );
                const s          = t / 10 | 0;
                const m          = s / 60 | 0;
                const h          = m / 60 | 0;
                const p          = ( n: number ): string => `${n < 10 ? '0' : ''}${n}`;

                setTxt( tipTimeEl, `${h ? `${p( h )}:` : ''}${p( m % 60 )}:${p( s % 60 )}.${t % 10}` );

                if( tipTzEl && baseEpochMs !== null )
                {
                    const d = new Date( baseEpochMs + hoverMs );
                    setTxt( tipTzEl, tzList.map(([ lbl, fmt ]) => lbl + fmt.format( d )).join( '\n' ));
                }

                setDisp( tooltipEl, true );

                if( rw > 0 )
                {
                    const hw             = tooltipEl.offsetWidth / 2;
                    tooltipEl.style.left = `${hw > 0 ? clamp( ratio * rw, min( hw, rw / 2 ), max( hw, rw - hw )) : ratio * rw}px`;
                }
            };

            const hideTimelineTooltip = (): void => setDisp( tooltipEl, false );

            for( const p of [ 'pointer', 'mouse' ])
            {
                onEv( timelineWrap, `${p}move`, updateTimelineTooltip );
                onEv( timelineWrap, `${p}leave`, hideTimelineTooltip );
            }

            timelineWrap.append( this.#scrubberEl, this.#timelinePinsHostEl, tooltipEl );

            const bottomRow = mkDiv( 'c6 c7' );
            const leftGroup = mkDiv( 'c6' );
            const mkFlawBtn = ( label: string, fwd: boolean ): HTMLButtonElement => mkBtn( label, () =>
            {
                this.#actions?.pause();
                this.#actions?.stepFlaw( fwd );
            });
            this.#playBtnEl     = mkBtn( '', () => ( this.#actions?.getSnapshot().playing ? this.#actions.pause() : this.#actions?.play()), 'b1' );
            this.#timeLabelEl   = mkEl( 'span', { class : 'c8' });
            this.#prevFlawBtnEl = mkFlawBtn( '⏮ Prev', false );
            this.#flawReelBtnEl = mkBtn( '', () => this.#actions?.setFlawReel( !( this.#actions?.getSnapshot().flawReel ?? false )), 'b2' );
            this.#nextFlawBtnEl = mkFlawBtn( 'Next ⏭', true );
            leftGroup.append( this.#playBtnEl, this.#timeLabelEl, this.#prevFlawBtnEl, this.#flawReelBtnEl, this.#nextFlawBtnEl );

            const rightGroup    = mkDiv( 'c6' );
            this.#scaleBtnEl    = mkBtn( '', () => this.setScaleMode( this.#scaleMode === 'fit' ? 'actual' : 'fit' ));
            this.#speedSelectEl = mkEl( 'select', { 'aria-label' : 'Playback speed' });

            for( const rate of SPEED_OPTIONS )
            {
                const opt = mkEl( 'option', { value : String( rate ) });
                setTxt( opt, `${rate}x` );

                if( rate === initialSpeed ){ opt.selected = true }

                addEl( this.#speedSelectEl, opt );
            }

            onEv( this.#speedSelectEl, 'change', () => this.#actions?.setSpeed( Number( this.#speedSelectEl!.value )));
            this.#fullscreenBtnEl = mkBtn( '', () => this.setFullscreen( !this.#isFullscreen ), 'b3' );

            rightGroup.append( this.#scaleBtnEl, this.#speedSelectEl, this.#fullscreenBtnEl );
            bottomRow.append( leftGroup, rightGroup );
            bar.append( timelineWrap, bottomRow );
            addEl( this.#playerRootEl, bar );
        }

        addEl( this.#shadowRoot, this.#playerRootEl );
        addEl( container, this.#hostEl );

        if( typeof ResizeObserver !== 'undefined' )
        {
            this.#resizeObserver = new ResizeObserver(( entries ) =>
            {
                if( this.#destroyed ){ return }

                const cr           = entries[ 0 ]?.contentRect;
                this.#cachedFrameW = cr && cr.width > 0 && cr.height > 0 ? cr.width : 0;
                this.#cachedFrameH = this.#cachedFrameW ? cr!.height : 0;

                const snap = this.#actions?.getSnapshot();
                this.updateScale( snap?.viewportW ?? 1024, snap?.viewportH ?? 768 );
            });
            this.#resizeObserver.observe( this.#stageFrameEl );
        }

        onEv( this.#playerRootEl, 'keydown', this.#onPlayerKeyDown as EventListener );
        onEv( window, 'keydown', this.#onKeyDown as EventListener );
    }

    get shadowRoot(): ShadowRoot { return this.#shadowRoot }

    get scopedStyleEl(): HTMLStyleElement { return this.#scopedStyleEl }

    get isFullscreen(): boolean { return this.#isFullscreen }

    get scaleMode(): 'fit' | 'actual' { return this.#scaleMode }

    getStageElements(): StageElements
    {
        return {
            viewportEl       : this.#viewportEl,
            docCanvasEl      : this.#docCanvasEl,
            fixedCanvasEl    : this.#fixedCanvasEl,
            flawRingsLayerEl : this.#flawRingsLayerEl,
            cursorEl         : this.#cursorEl,
            errorBannerEl    : this.#errorBannerEl
        };
    }

    bindActions( actions: PlayerControlActions ): void
    {
        this.#actions = actions;
    }

    syncPauseAttr( playing: boolean ): void
    {
        toggleCls( this.#playerRootEl, 'pa', !playing );
    }

    updateScale( viewportW: number, viewportH: number ): void
    {
        const actual = this.#scaleMode === 'actual';

        this.#stageWrapEl.style.overflow = actual ? 'auto' : 'hidden';
        toggleCls( this.#viewportEl, 'ac', actual );
        this.#viewportEl.style.width  = `${viewportW}px`;
        this.#viewportEl.style.height = `${viewportH}px`;

        if( actual )
        {
            this.#viewportEl.style.transform = 'none';

            return;
        }

        let fw = this.#cachedFrameW;
        let fh = this.#cachedFrameH;

        if( fw <= 0 || fh <= 0 )
        {
            const r = this.#stageFrameEl.getBoundingClientRect();
            fw      = r.width;
            fh      = r.height;

            if( this.#resizeObserver && fw > 0 && fh > 0 )
            {
                this.#cachedFrameW = fw;
                this.#cachedFrameH = fh;
            }
        }

        this.#viewportEl.style.transform = `translate(-50%, -50%) scale(${fw > 0 && fh > 0
            ? min( 1, max( 80, fw - 20 ) / max( 1, viewportW ), max( 80, fh - 20 ) / max( 1, viewportH )).toFixed( 4 )
            : 1})`;
    }

    updateControlsUI(): void
    {
        if( !this.#scrubberEl || !this.#actions ){ return }

        const snap = this.#actions.getSnapshot();

        setTxt( this.#playBtnEl!, snap.playing ? '⏸ Pause' : '▶ Play' );

        const pinCount = snap.flawPinCount;
        const noPins   = pinCount === 0;

        this.#flawReelBtnEl!.disabled = noPins;
        setTxt( this.#flawReelBtnEl!, noPins ? 'Flaw-Reel (0 flaws)' : `⚡ Flaw-Reel (${pinCount})` );
        toggleCls( this.#flawReelBtnEl, 'on', !noPins && snap.flawReel );

        this.#prevFlawBtnEl!.disabled = noPins;
        this.#nextFlawBtnEl!.disabled = noPins;

        setTxt( this.#scaleBtnEl!, this.#scaleMode === 'fit' ? 'Fit' : '1:1 Actual' );
        toggleCls( this.#scaleBtnEl, 'on', this.#scaleMode === 'actual' );

        const speedStr = String( snap.speed );
        const sel      = this.#speedSelectEl!;

        if( sel.value !== speedStr )
        {
            if( !Array.from( sel.options ).some(( o ) => o.value === speedStr ))
            {
                const opt       = document.createElement( 'option' );
                opt.value       = speedStr;
                opt.textContent = `${speedStr}x`;
                sel.appendChild( opt );
            }

            sel.value = speedStr;
        }

        setTxt( this.#fullscreenBtnEl!, this.#isFullscreen ? '✕ Exit Fullscreen' : '⛶ Fullscreen' );

        this.#scrubberEl.max   = String( max( 1, snap.durationMs ));
        this.#scrubberEl.value = String( round( snap.currentTimeMs ));
        setTxt( this.#timeLabelEl!, `${( snap.currentTimeMs / 1000 ).toFixed( 1 )}s / ${( snap.durationMs / 1000 ).toFixed( 1 )}s` );
    }

    rebuildPins( pins: Array<[ string, number, number, string ]>, durationMs: number ): void
    {
        if( !this.#timelinePinsHostEl ){ return }

        clrEl( this.#timelinePinsHostEl );
        const denom = max( 1, durationMs );

        for( const [ kind, tier, timestamp, title ] of pins )
        {
            const marker = mkBtn( '', ( e ) =>
            {
                e.stopPropagation();
                this.#actions?.seekFromUser( timestamp );
            }, `p0 p${tier}` );
            marker.title        = title;
            setAttr( marker, 'aria-label', title );
            marker.style.left   = `${clamp(( timestamp / denom ) * 100, 0, 100 )}%`;
            marker.style.zIndex = String( tier );
            setAttr( marker, 'data-pin-kind', kind );
            addEl( this.#timelinePinsHostEl, marker );
        }
    }

    setScaleMode( mode: 'fit' | 'actual' ): void
    {
        if( this.#destroyed ){ return }

        this.#scaleMode = mode;
        const snap      = this.#actions?.getSnapshot();
        this.updateScale( snap?.viewportW ?? 1024, snap?.viewportH ?? 768 );
        this.updateControlsUI();
    }

    setFullscreen( enabled: boolean ): void
    {
        if( this.#destroyed ){ return }

        this.#isFullscreen = enabled;
        this.#cachedFrameW = 0;
        this.#cachedFrameH = 0;
        toggleCls( this.#playerRootEl, 'fs', enabled );
        const snap = this.#actions?.getSnapshot();
        this.updateScale( snap?.viewportW ?? 1024, snap?.viewportH ?? 768 );
        this.updateControlsUI();
        callCb( this.#onFullscreenChange, enabled );
    }

    destroy(): void
    {
        if( this.#destroyed ){ return }

        const wasFs        = this.#isFullscreen;
        this.#destroyed    = true;
        this.#isFullscreen = false;

        if( wasFs ){ callCb( this.#onFullscreenChange, false ) }

        window.removeEventListener( 'keydown', this.#onKeyDown );
        this.#playerRootEl.removeEventListener( 'keydown', this.#onPlayerKeyDown );
        this.#resizeObserver?.disconnect();
        this.#resizeObserver = null;

        clrEl( this.#shadowRoot );
        this.#hostEl.remove();

        if( this.#didSetIgnore )
        {
            if( this.#prevIgnoreAttr === null ){ this.#container.removeAttribute( ATTR_IGNORE ) }
            else { setAttr( this.#container, ATTR_IGNORE, this.#prevIgnoreAttr ) }
        }
    }
}
