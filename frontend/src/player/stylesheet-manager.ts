import { STYLE_PROP_KEYS, cloneVisualStyleRecord, forEachExt } from '../codec';
import { resolveEffectiveStyleRecord } from '../scanner/style-registry';
import { sanitizeFontFaceCss } from '../styles';
import type { ResolveAssetUrlOptions } from '../styles';
import type { VisualStyleRecord } from '../types';
import type { AssetUrlResolver } from './sanitize';
import
{
    ATTR_HOVER,
    ATTR_IGNORE,
    RP_PFX,
    addEl,
    isArr,
    isFin,
    max,
    mkEl,
    sanitizeStyleValue,
    scopeFontFaceRule,
    setTxt,
    styleRecordToDeclarations,
    toArr
}
    from './sanitize';

function styleRecordEquals( a: VisualStyleRecord | undefined, b: VisualStyleRecord ): boolean
{
    if( !a ){ return false }

    if( isArr( a.ext ) || isArr( b.ext ))
    {
        if( !isArr( a.ext ) || !isArr( b.ext ) || a.ext.length !== b.ext.length ){ return false }

        for( let i = 0; i < a.ext.length; i++ )
        {
            if( a.ext[ i ] !== b.ext[ i ]){ return false }
        }
    }
    else if( a.ext !== b.ext ){ return false }

    for( let i = 0; i < STYLE_PROP_KEYS.length; i++ )
    {
        const k = STYLE_PROP_KEYS[ i ]!;

        if( a[ k ] !== b[ k ]){ return false }
    }

    return true;
}

export class StageStylesheetManager
{
    #mergedStyles        : Record<number, VisualStyleRecord> = {};
    #effectiveStyles     = new Map<number, VisualStyleRecord>();
    #styleSharedClasses  = new Map<number, string>();
    #rootStyleTimeline   : Array<[ number, VisualStyleRecord, string ]> = [];
    #mergedFontRules     = new Set<string>();
    #scopedFontFamilies  = new Map<string, string>();
    #activeStyleIdOffset = 0;
    #maxMergedStyleId    = 0;

    #stageUid            : string;
    #stageSel            : string;
    #chromeCss           : string;
    #fontPrefix          : string;
    #assetBaseUrl        : string | undefined;
    #assetUrlResolver    : AssetUrlResolver | undefined;
    #allowRelUrl         : boolean;
    #cssUrlOpts          : ResolveAssetUrlOptions;
    #scopedStyleEl       : HTMLStyleElement;
    #headFontStyleEl     : HTMLStyleElement | null = null;
    #renderedHeadFontCss = '';
    #renderedRootDecls   : string | null = null;
    #scopedSheetHead     = '';
    #scopedSheetTail     = '';
    #stylesDirty         = true;
    #destroyed           = false;

    constructor(
        stageUid: string,
        stageSel: string,
        chromeCss: string,
        scopedStyleEl: HTMLStyleElement,
        assetBaseUrl?: string,
        assetUrlResolver?: AssetUrlResolver
    )
    {
        this.#stageUid         = stageUid;
        this.#stageSel         = stageSel;
        this.#chromeCss        = chromeCss;
        this.#fontPrefix       = `__rp_${stageUid}_`;
        this.#scopedStyleEl    = scopedStyleEl;
        this.#assetBaseUrl     = assetBaseUrl;
        this.#assetUrlResolver = assetUrlResolver;
        this.#allowRelUrl      = !!assetBaseUrl;
        this.#cssUrlOpts       = { allowRelative : this.#allowRelUrl, allowBlobAndFile : false };
    }

    get isDirty(): boolean { return this.#stylesDirty }

    getSharedClass( styleId: number ): string
    {
        return this.#styleSharedClasses.get( styleId ) ?? '';
    }

    getEffectiveStyle( styleId: number ): VisualStyleRecord
    {
        if( styleId <= 0 ){ return {} }

        let resolved = this.#effectiveStyles.get( styleId );

        if( resolved === undefined )
        {
            resolved = resolveEffectiveStyleRecord( styleId, this.#mergedStyles );
            this.#effectiveStyles.set( styleId, resolved );
        }

        return resolved;
    }

    resolveStyleIdOffset( dictReset?: boolean ): number
    {
        return dictReset && this.#maxMergedStyleId > 0
            ? ( this.#activeStyleIdOffset = this.#maxMergedStyleId )
            : this.#activeStyleIdOffset;
    }

    rebaseTimeline( shiftMs: number ): void
    {
        for( const entry of this.#rootStyleTimeline ){ entry[ 0 ] += shiftMs }
    }

    mergeStyles( styles: Record<number, VisualStyleRecord>, styleIdOffset: number ): void
    {
        for( const [ idStr, record ] of Object.entries( styles ))
        {
            const numId = Number( idStr );

            if( isFin( numId ) && numId > 0 )
            {
                const remappedId = numId + styleIdOffset;
                const cloned     = cloneVisualStyleRecord( record );

                if( styleIdOffset > 0 && cloned.ext !== undefined )
                {
                    cloned.ext = isArr( cloned.ext )
                        ? cloned.ext.map(( baseId ) => baseId > 0 ? baseId + styleIdOffset : baseId )
                        : cloned.ext + styleIdOffset;
                }

                const existing = this.#mergedStyles[ remappedId ];

                if( !styleRecordEquals( existing, cloned ))
                {
                    this.#mergedStyles[ remappedId ] = cloned;
                    this.#maxMergedStyleId           = max( this.#maxMergedStyleId, remappedId );

                    if( existing ){ this.#invalidateEffectiveStyleDependents( remappedId ) }

                    this.#stylesDirty = true;
                }
            }
        }
    }

    setRootStyleAt( timeMs: number, record: VisualStyleRecord ): void
    {
        // Headers and RESIZE carriers hold the full effective root style (a dropped key means html/body no longer sets it);
        // each entry applies until the next, and a later-merged entry at the same time replaces the earlier one
        const rootStyle: VisualStyleRecord = {};

        for( const key of STYLE_PROP_KEYS )
        {
            const val = Object.hasOwn( record, key ) ? record[ key ] : undefined;

            if( typeof val === 'string' && val.length > 0 ){ rootStyle[ key ] = val }
        }

        const rootDecls = styleRecordToDeclarations( rootStyle, this.#assetBaseUrl, this.#cssUrlOpts, this.#scopedFontFamilies, this.#assetUrlResolver );
        let at          = this.#rootStyleTimeline.length;

        while( at > 0 && this.#rootStyleTimeline[ at - 1 ]![ 0 ] > timeMs ){ at-- }

        if( this.#rootStyleTimeline[ at - 1 ]?.[ 0 ] === timeMs )
        {
            this.#rootStyleTimeline[ at - 1 ]![ 1 ] = rootStyle;
            this.#rootStyleTimeline[ at - 1 ]![ 2 ] = rootDecls;
        }
        else
        {
            this.#rootStyleTimeline.splice( at, 0, [ timeMs, rootStyle, rootDecls ]);
        }
    }

    addFonts( fontsCss: string ): void
    {
        // Recordings are untrusted input: re-sanitize and keep only well-formed @font-face rules (page fonts are session-global)
        const beforeFonts = this.#mergedFontRules.size;
        const cleanFonts  = sanitizeFontFaceCss( fontsCss, { baseHref : this.#assetBaseUrl, allowRelative : this.#allowRelUrl });

        for( const rule of cleanFonts.split( /(?=@font-face\{)/ ))
        {
            const scoped = rule ? scopeFontFaceRule( rule, this.#fontPrefix, this.#scopedFontFamilies, this.#assetUrlResolver ) : '';

            if( scoped ){ this.#mergedFontRules.add( scoped ) }
        }

        if( this.#mergedFontRules.size !== beforeFonts ){ this.#stylesDirty = true }
    }

    syncHeadFonts(): void
    {
        const css = !this.#destroyed && this.#mergedFontRules.size ? [ ...this.#mergedFontRules ].join( '\n' ) : '';

        if( !css )
        {
            this.#headFontStyleEl?.remove();
            this.#headFontStyleEl     = null;
            this.#renderedHeadFontCss = '';
        }
        else if( css !== this.#renderedHeadFontCss || !this.#headFontStyleEl?.isConnected )
        {
            this.#headFontStyleEl ??= mkEl( 'style', { [ `${RP_PFX}fonts` ] : this.#stageUid, [ ATTR_IGNORE ] : 'true' });
            setTxt( this.#headFontStyleEl, this.#renderedHeadFontCss = css );

            if( !this.#headFontStyleEl.isConnected && document.head ){ addEl( document.head, this.#headFontStyleEl ) }
        }
    }

    syncRootStyleRule( timeMs: number ): void
    {
        const rootDecls = this.#rootDeclsAt( timeMs );

        if( rootDecls === this.#renderedRootDecls ){ return }

        this.#renderedRootDecls = rootDecls;
        const lines             = [ this.#scopedSheetHead ];

        if( rootDecls )
        {
            lines.push(
                `:where(${this.#stageSel}){${rootDecls}}`,
                `:where(${'button,input,textarea,select'.replace( /[a-z]+/g, `${this.#stageSel} $&` )}){${'color font line-height letter-spacing text-transform text-align'.replace( /\S+/g, '$&:inherit;' )}}`
            );
        }

        if( this.#scopedSheetTail ){ lines.push( this.#scopedSheetTail ) }

        setTxt( this.#scopedStyleEl, lines.join( '\n' ));
    }

    rebuildScopedStyleSheet( currentTimeMs: number ): void
    {
        const lines: string[] = [];
        const hovAttr         = `[${ATTR_HOVER}="true"]`;
        const restRule        = ( sel: string ): string =>
            `:where(${this.#stageSel} ${sel}:not([data-hover-style-id]${hovAttr}))`;
        const pushRule        = ( sel: string, rec: VisualStyleRecord | undefined ): void =>
        {
            const decls = rec ? styleRecordToDeclarations( rec, this.#assetBaseUrl, this.#cssUrlOpts, this.#scopedFontFamilies, this.#assetUrlResolver ) : '';

            if( decls ){ lines.push( `${sel}{${decls}}` ) }

            const phColor = rec?.placeholderColor ? sanitizeStyleValue( rec.placeholderColor, false ) : '';

            if( phColor )
            {
                lines.push( `${sel.split( ',' ).map(( s ) => `${s}::placeholder` ).join( ',' )}{color:${phColor}}` );
            }
        };

        this.#styleSharedClasses.clear();
        const sharedBaseIds = new Set<number>();
        const entries: Array<readonly [ number, VisualStyleRecord ]> = [];

        for( const [ idStr, record ] of Object.entries( this.#mergedStyles ))
        {
            const numId = Number( idStr );

            if( !isFin( numId ) || numId <= 0 ){ continue }

            entries.push([ numId, record ]);
            const baseIds: number[] = [];
            const visited           = new Set<number>([ numId ]);
            const walk              = ( id: number ): void =>
            {
                forEachExt( this.#mergedStyles[ id ]?.ext, ( baseId ) =>
                {
                    if( isFin( baseId ) && baseId > 0 && !visited.has( baseId ))
                    {
                        visited.add( baseId );
                        walk( baseId );
                        baseIds.push( baseId );
                        sharedBaseIds.add( baseId );
                    }
                });
            };
            walk( numId );

            if( baseIds.length > 0 )
            {
                this.#styleSharedClasses.set( numId, baseIds.map(( id ) => `r-s${id}` ).join( ' ' ));
            }
        }

        for( const baseId of sharedBaseIds )
        {
            pushRule( `${restRule( `.r-s${baseId}` )},${restRule( `[data-style-id="${baseId}"]` )}`, this.#mergedStyles[ baseId ]);
        }

        for( const [ numId, record ] of entries )
        {
            if( !sharedBaseIds.has( numId )){ pushRule( restRule( `[data-style-id="${numId}"]` ), record ) }

            pushRule( `${this.#stageSel} [data-hover-style-id="${numId}"]${hovAttr}`, this.getEffectiveStyle( numId ));
        }

        for( const entry of this.#rootStyleTimeline )
        {
            entry[ 2 ] = styleRecordToDeclarations( entry[ 1 ], this.#assetBaseUrl, this.#cssUrlOpts, this.#scopedFontFamilies, this.#assetUrlResolver );
        }

        this.#scopedSheetHead   = [ this.#chromeCss, ...this.#mergedFontRules ].join( '\n' );
        this.#scopedSheetTail   = lines.join( '\n' );
        this.#renderedRootDecls = null;
        this.#stylesDirty       = false;
        this.syncHeadFonts();
        this.syncRootStyleRule( currentTimeMs );
    }

    reset(): void
    {
        this.#mergedStyles        = {};
        this.#activeStyleIdOffset = 0;
        this.#maxMergedStyleId    = 0;
        this.#rootStyleTimeline   = [];
        this.#stylesDirty         = true;
        this.#mergedFontRules.clear();
        this.#scopedFontFamilies.clear();
        this.syncHeadFonts();
        this.#styleSharedClasses.clear();
        this.#effectiveStyles.clear();
    }

    destroy(): void
    {
        this.#destroyed = true;
        this.#mergedFontRules.clear();
        this.#scopedFontFamilies.clear();
        this.syncHeadFonts();
    }

    #rootDeclsAt( timeMs: number ): string
    {
        let lo = 1;
        let hi = this.#rootStyleTimeline.length;

        while( lo < hi )
        {
            const mid = ( lo + hi ) >>> 1;

            if( this.#rootStyleTimeline[ mid ]![ 0 ] <= timeMs ){ lo = mid + 1 }
            else { hi = mid }
        }

        return this.#rootStyleTimeline[ lo - 1 ]?.[ 2 ] ?? '';
    }

    #invalidateEffectiveStyleDependents( targetId: number ): void
    {
        this.#effectiveStyles.delete( targetId );

        for( const cachedId of toArr( this.#effectiveStyles.keys()))
        {
            if( cachedId === targetId ){ continue }

            const visited = new Set<number>([ cachedId ]);
            const stack   = [ cachedId ];

            while( stack.length > 0 )
            {
                const cur = stack.pop()!;
                let hit   = false;

                forEachExt( this.#mergedStyles[ cur ]?.ext, ( baseId ) =>
                {
                    if( baseId === targetId ){ hit = true }
                    else if( !visited.has( baseId ))
                    {
                        visited.add( baseId );
                        stack.push( baseId );
                    }
                });

                if( hit )
                {
                    this.#effectiveStyles.delete( cachedId );

                    break;
                }
            }
        }
    }
}
