import { STYLE_PROP_KEYS, forEachExt } from '../codec';
import { TRANSPARENT_VALUES } from '../constants';
import { rewriteCssUrls } from '../styles';
import type { VisualStyleRecord } from '../types';
import
{
    BORDER_SIDE_NAMES,
    FORM_VALUE_TAGS,
    TOP_LAYER_Z_BASE,
    isNonNone,
    isTopLayerElement,
    parentElementOrHost,
    readBorderPx,
    readCombinedTransform,
    readComputed,
    readPseudoComputed,
    readStyleProp,
    resolveBaseHref,
    tagOf
}
    from './geometry';

const { min } = Math;
const { entries : objEntries } = Object;

const SIMPLE_VISUAL_PROPS =
[
    [ 'bgImage', 'none', 'backgroundImage' ],
    [ 'radius', '0px', 'borderRadius' ],
    [ 'shadow', 'none', 'boxShadow' ],
    [ 'opacity', '1' ],
    [ 'overflow', 'visible' ],
    [ 'zIndex', 'auto' ],
    [ 'fontStyle', 'normal' ],
    [ 'textShadow', 'none' ],
    [ 'textOverflow', 'clip' ],
    [ 'filter', 'none' ],
    [ 'clipPath', 'none' ],
    [ 'mixBlendMode', 'normal' ]
] as const;

export type InheritableStyleKey
    =
    | 'color'
    | 'font'
    | 'fontSize'
    | 'fontWeight'
    | 'fontFamily'
    | 'lineHeight'
    | 'textAlign'
    | 'letterSpacing'
    | 'textTransform'
    | 'whiteSpace';

export const INH_KEYS = 'color,font,fontSize,fontWeight,fontFamily,lineHeight,textAlign,letterSpacing,textTransform,whiteSpace'
    .split( ',' ) as readonly InheritableStyleKey[];

const INHERITABLE_DEFAULTS: Partial<Record<InheritableStyleKey, readonly string[]>> =
{
    fontWeight    : [ '400' ],
    lineHeight    : [ 'normal' ],
    textAlign     : [ 'left', 'start' ],
    letterSpacing : [ 'normal', '0px' ],
    textTransform : [ 'none' ],
    whiteSpace    : [ 'normal' ]
};

type NonExtStyleKey
    = Exclude<keyof VisualStyleRecord, 'ext'>;

export type ScanViewportOptions
    =
        {
            styleRegistry              : StyleRegistry
            baselineRootStyle        ? : VisualStyleRecord | undefined
            viewportW                ? : number | undefined
            viewportH                ? : number | undefined
            scrollX                  ? : number | undefined
            scrollY                  ? : number | undefined
            viewportMarginPx         ? : number | undefined
            viewportMarginXPx        ? : number | undefined
            ignoreSelector           ? : string | undefined
            noAnimSelector           ? : string | undefined
            maskAllInputs            ? : boolean | undefined
            maskSelector             ? : string | undefined
            everPasswordNodeIds      ? : Set<number> | undefined
            baseHref                 ? : string | null | undefined
            inlineSmallAssets        ? : boolean | undefined
            captureCanvas            ? : boolean | undefined
            maxInlineAssetBytes      ? : number | undefined
            canvasThrottleMs         ? : number | undefined
            nowMs                    ? : number | undefined
            canvasLastCaptureByNodeId? : Map<number, number> | undefined
            canvasDataUrlByNodeId    ? : Map<number, string> | undefined
            inheritedCache           ? : Map<number, Partial<Record<InheritableStyleKey, string>>> | undefined
            preserveStyleForBoxId    ? : (( boxId: number, element: Element ) => number | undefined ) | undefined
            getNodeId                ? : (( node: Node ) => number ) | undefined
            allocPseudoId            ? : (( hostId: number, which: string ) => number ) | undefined
            onElementVisited         ? : (( element: Element ) => void ) | undefined
            onElementHydrated        ? : (( element: Element ) => void ) | undefined
            onStickyElement          ? : (( element: Element, sticky: boolean ) => void ) | undefined
        };

export function resolveEffectiveStyleRecord(
    styleId: number,
    styles: Record<number, VisualStyleRecord>
): VisualStyleRecord
{
    const visited                = new Set<number>([ 0 ]);
    const out: VisualStyleRecord = {};
    const apply                  = ( id: number ): void =>
    {
        if( visited.has( id )){ return }

        visited.add( id );
        const rec = styles[ id ];

        if( !rec ){ return }

        forEachExt( rec.ext, apply );

        for( const [ k, v ] of objEntries( rec ))
        {
            if( k !== 'ext' && typeof v === 'string' && v ){ out[ k as NonExtStyleKey ] = v }
        }
    };

    apply( styleId );

    return out;
}

export class StyleRegistry
{
    #hashToId = new Map<string, number>();
    #styles   = new Map<number, VisualStyleRecord>();
    #nextId   = 1;
    #version  = 0;

    register( style: VisualStyleRecord ): number
    {
        let key   = '';
        let count = 0;

        for( let i = 0; i < STYLE_PROP_KEYS.length; i++ )
        {
            const k = STYLE_PROP_KEYS[ i ]!;
            const v = style[ k ];

            if( typeof v === 'string' && v.length > 0 )
            {
                key += `${i}=${v.length}:${v};`;
                count++;
            }
        }

        if( count === 0 ){ return 0 }

        const existing = this.#hashToId.get( key );

        if( existing ){ return existing }

        const canonical: VisualStyleRecord = {};

        for( let i = 0; i < STYLE_PROP_KEYS.length; i++ )
        {
            const k = STYLE_PROP_KEYS[ i ]!;
            const v = style[ k ];

            if( typeof v === 'string' && v.length > 0 ){ canonical[ k ] = v }
        }

        const id = this.#nextId++;
        this.#hashToId.set( key, id );
        this.#styles.set( id, canonical );
        this.#version++;

        return id;
    }

    getStyle( id: number ): VisualStyleRecord | undefined
    {
        if( id === 0 ){ return {} }

        const found = this.#styles.get( id );

        return found ? { ...found } : undefined;
    }

    exportStyles(): Record<number, VisualStyleRecord>
    {
        const out: Record<number, VisualStyleRecord> = {};

        for( const [ id, rec ] of this.#styles ){ out[ id ] = { ...rec } }

        return out;
    }

    get size(): number
    {
        return this.#styles.size;
    }

    get cacheVersion(): number
    {
        return this.#version;
    }

    clear(): void
    {
        this.#hashToId.clear();
        this.#styles.clear();
        this.#nextId = 1;
        this.#version++;
    }
}

export function isTransparentColor( value: string | undefined | null ): boolean
{
    if( !value ){ return true }

    const s = value.trim().toLowerCase();

    if( TRANSPARENT_VALUES.has( s ) || /^#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)$/i.test( s )){ return true }

    const m = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^()]+)\)$/i.exec( s );

    if( !m ){ return false }

    const inner    = m[ 1 ]!.trim();
    const slashIdx = inner.indexOf( '/' );
    let alphaStr   = '';

    if( slashIdx >= 0 )
    {
        alphaStr = inner.slice( slashIdx + 1 ).trim();
    }
    else if( /^(?:rgba|hsla)\(/i.test( s ))
    {
        const parts = inner.split( ',' );

        if( parts.length >= 4 ){ alphaStr = parts[ 3 ]!.trim() }
    }

    return Boolean( alphaStr && /^(?:0+(?:\.0+)?|\.0+)%?$/.test( alphaStr ));
}

function formatStrokeTriplet( width?: string, style?: string, color?: string ): string
{
    return ( parseFloat( width || '' ) > 0 ) && Boolean( style ) && style !== 'none' && style !== 'hidden' && !isTransparentColor( color )
        ? `${width} ${style} ${color}`
        : '';
}

function readVisibleBorderSide( computed: CSSStyleDeclaration, side: string ): string
{
    const rec = computed as unknown as Record<string, string>;

    return formatStrokeTriplet( rec[ `border${side}Width` ], rec[ `border${side}Style` ], rec[ `border${side}Color` ]);
}

function extractVisibleOutline( computed: CSSStyleDeclaration ): string | undefined
{
    const triplet = formatStrokeTriplet( computed.outlineWidth, computed.outlineStyle, computed.outlineColor );

    if( triplet ){ return triplet }

    const trimmed = !computed.outlineStyle ? computed.outline?.trim() : '';

    return trimmed && !/\bnone\b|^0(?:px)?\b/i.test( trimmed ) ? trimmed : undefined;
}

export function hasVisualSurface( computed: CSSStyleDeclaration ): boolean
{
    return !isTransparentColor( computed.backgroundColor ) ||
        isNonNone( computed.backgroundImage ) ||
        isNonNone( readStyleProp( computed, 'maskImage', 'mask-image' )) ||
        isNonNone( readStyleProp( computed, 'webkitMaskImage', '-webkit-mask-image' )) ||
        isNonNone( computed.boxShadow ) ||
        isNonNone( computed.getPropertyValue( 'backdrop-filter' ) || computed.getPropertyValue( '-webkit-backdrop-filter' )) ||
        BORDER_SIDE_NAMES.some(( side ) => Boolean( readVisibleBorderSide( computed, side ))) ||
        extractVisibleOutline( computed ) !== undefined;
}

export function isDefaultInheritable( key: InheritableStyleKey, value = '' ): boolean
{
    return !value || ( INHERITABLE_DEFAULTS[ key ]?.includes( value ) ?? false );
}

export function readRawInheritedValues( computed: CSSStyleDeclaration ): Partial<Record<InheritableStyleKey, string>>
{
    const out: Partial<Record<InheritableStyleKey, string>> = {};

    for( const key of INH_KEYS )
    {
        if( key !== 'font' && computed[ key ]){ out[ key ] = computed[ key ] }
    }

    return out;
}

export function mergeInheritedKeys( base: VisualStyleRecord, override?: VisualStyleRecord ): VisualStyleRecord
{
    const next: VisualStyleRecord = { ...base };

    if( override )
    {
        for( const key of INH_KEYS )
        {
            if( override[ key ]){ next[ key ] = override[ key ] }
        }
    }

    return next;
}

export function extractInheritedStyleFromComputed( computed: CSSStyleDeclaration ): VisualStyleRecord
{
    const record: VisualStyleRecord = {};

    for( const key of INH_KEYS )
    {
        const val = key !== 'font' ? computed[ key ] : '';

        if( val && !isDefaultInheritable( key, val )){ record[ key ] = val }
    }

    return record;
}

export function extractRootInheritedStyle(
    root: Element | null | undefined,
    getStyle: ( el: Element ) => CSSStyleDeclaration | null = readComputed
): VisualStyleRecord
{
    if( !root ){ return {} }

    const doc                     = root.ownerDocument;
    const docEl                   = doc?.documentElement ?? null;
    const body                    = doc?.body && doc.body !== docEl ? doc.body : null;
    const tail: Element[]         = [];
    let record: VisualStyleRecord = {};

    for( let cur: Element | null = root.firstElementChild ? root : null; cur && cur !== body && cur !== docEl; cur = cur.parentElement )
    {
        tail.unshift( cur );
    }

    for( const el of [ docEl, body, ...tail ])
    {
        const computed = el ? getStyle( el ) : null;

        if( computed )
        {
            const merged = extractInheritedStyleFromComputed( computed );

        if( el !== docEl )
        {
            if( record.direction && computed.direction === 'ltr' ){ delete record.direction }

            if( record.colorScheme && ( computed.colorScheme || '' ).trim() === 'normal' ){ delete record.colorScheme }

            if( record.fontWeight && ( computed.fontWeight === '400' || computed.fontWeight === 'normal' )){ delete record.fontWeight }

            if( record.textTransform && computed.textTransform === 'none' ){ delete record.textTransform }
        }

        record = mergeInheritedKeys( record, merged );

            if( computed.direction && computed.direction !== 'ltr' ){ record.direction = computed.direction }

            const cs = readStyleProp( computed, 'colorScheme', 'color-scheme' );

            if( cs && cs !== 'normal' ){ record.colorScheme = cs }
        }
    }

    return record;
}

export function doesTagNeedTextStyles( tag: string, hasText: boolean ): boolean
{
    return hasText || FORM_VALUE_TAGS.has( tag ) || /^(?:button|a|label)$/.test( tag );
}

function areInheritableValuesEquivalent(
    key: InheritableStyleKey,
    childVal: string,
    inheritedVal: string | undefined
): boolean
{
    if( inheritedVal === undefined ){ return isDefaultInheritable( key, childVal ) }

    const defs = INHERITABLE_DEFAULTS[ key ];

    return childVal === inheritedVal || Boolean( defs && defs.includes( childVal ) && defs.includes( inheritedVal ));
}

export function isSingleLineLeafText(
    element: Element,
    computed: CSSStyleDeclaration,
    text: string | undefined,
    boxH: number
): boolean
{
    if( !text || element.firstElementChild || text.includes( '\n' )){ return false }

    const ch = boxH - ( parseFloat( computed.paddingTop ) || 0 ) - ( parseFloat( computed.paddingBottom ) || 0 ) - readBorderPx( computed, 'Top' ) - readBorderPx( computed, 'Bottom' );

    return ch > 0 && ch <= ( parseFloat( computed.lineHeight ) || ( parseFloat( computed.fontSize ) || 16 ) * 1.2 ) * 1.45;
}

export function extractVisualStyle(
    element: Element,
    computed: CSSStyleDeclaration,
    hasText: boolean,
    inheritedContext?: VisualStyleRecord,
    singleLineLeaf = false,
    hasRetainedChildren = false,
    topLayerDepth = -1
): VisualStyleRecord
{
    const record: VisualStyleRecord = {};
    const setProp = ( key: NonExtStyleKey, val: string | undefined, def1: string, def2?: string ): void =>
    {
        if( val && val !== def1 && val !== def2 ){ record[ key ] = val }
    };

    if( !isTransparentColor( computed.backgroundColor )){ record.bg = computed.backgroundColor }

    const borders = BORDER_SIDE_NAMES.map(( side ) => readVisibleBorderSide( computed, side ));

    if( borders[ 0 ] && borders.every(( b ) => b === borders[ 0 ]))
    {
        record.border = borders[ 0 ];
    }
    else
    {
        BORDER_SIDE_NAMES.forEach(( side, i ) => setProp( `border${side}` as NonExtStyleKey, borders[ i ], '' ));
    }

    setProp( 'outline', extractVisibleOutline( computed ), '' );

    for( const [ recKey, defVal, cssKey ] of SIMPLE_VISUAL_PROPS )
    {
        setProp( recKey, computed[ ( cssKey ?? recKey ) as keyof CSSStyleDeclaration ] as string, defVal );
    }

    const ovX = ( computed.overflowX || '' ).trim();
    const ovY = ( computed.overflowY || '' ).trim();

    if(( ovX || ovY ) && ( ovX || 'visible' ) !== ( ovY || 'visible' ))
    {
        record.overflowX = ovX || 'visible';
        record.overflowY = ovY || 'visible';
        delete record.overflow;
    }

    setProp( 'transform', readCombinedTransform( computed ), 'none' );

    if( computed.cursor === 'pointer' ){ record.cursor = 'pointer' }

    const tag      = tagOf( element );
    const needText = doesTagNeedTextStyles( tag, hasText );
    const isFlex   = /flex$/.test( computed.display );

    if( isFlex )
    {
        record.display = computed.display;
        setProp( 'flexDirection', computed.flexDirection, 'row' );
        setProp( 'flexWrap', computed.flexWrap, 'nowrap' );
    }

    if( needText )
    {
        const rawInherited = readRawInheritedValues( computed );

        if( singleLineLeaf && ( !rawInherited.whiteSpace || rawInherited.whiteSpace === 'normal' ))
        {
            rawInherited.whiteSpace = 'nowrap';
        }

        const isCtrl = tag === 'button' || FORM_VALUE_TAGS.has( tag );

        for( const key of INH_KEYS )
        {
            const inheritedVal = isCtrl && /font/i.test( key ) && key !== 'fontWeight' ? undefined : inheritedContext?.[ key ];
            const childVal     = rawInherited[ key ] ?? (
                inheritedVal !== undefined ? INHERITABLE_DEFAULTS[ key ]?.[ 0 ] : undefined
            );

            if( childVal && !areInheritableValuesEquivalent( key, childVal, inheritedVal ))
            {
                record[ key ] = childVal;
            }
        }

        const textDec = computed.textDecorationLine || computed.textDecoration || '';

        if( isNonNone( textDec ) && !textDec.startsWith( 'none ' )){ record.textDecoration = textDec }

        setProp( 'padding', computed.padding, '0px' );
        setProp( 'wordBreak', computed.wordBreak, 'normal' );
        setProp( 'overflowWrap', computed.overflowWrap || readStyleProp( computed, 'wordWrap', 'word-wrap' ), 'normal' );
        setProp( 'textIndent', computed.textIndent, '0px', '0' );
        setProp( 'direction', computed.direction, 'ltr' );
        setProp( 'writingMode', computed.writingMode, 'horizontal-tb' );

        if( isFlex )
        {
            setProp( 'alignItems', computed.alignItems, 'normal' );
            setProp( 'alignContent', computed.alignContent, 'normal' );
            setProp( 'justifyContent', computed.justifyContent, 'normal' );
            setProp( 'gap', computed.gap, 'normal', '0px' );
        }
        else if( /grid$/.test( computed.display ) && hasText && !hasRetainedChildren )
        {
            record.display = computed.display;
            setProp( 'alignItems', computed.alignItems, 'normal' );
            setProp( 'justifyItems', computed.justifyItems, 'normal', 'legacy' );
            setProp( 'alignContent', computed.alignContent, 'normal' );
            setProp( 'justifyContent', computed.justifyContent, 'normal' );
            setProp( 'gap', computed.gap, 'normal', '0px' );
        }
        else if(
            ( tag === 'td' || tag === 'th' )
            && computed.display === 'table-cell'
            && hasText
            && !hasRetainedChildren
            && ( computed.verticalAlign === 'middle' || computed.verticalAlign === 'bottom' )
        )
        {
            record.display    = 'flex';
            record.alignItems = computed.verticalAlign === 'middle' ? 'center' : 'flex-end';

            if( computed.textAlign === 'center' ){ record.justifyContent = 'center' }
            else if( computed.textAlign === 'right' || computed.textAlign === 'end' ){ record.justifyContent = 'flex-end' }
        }
        else
        {
            setProp( 'verticalAlign', computed.verticalAlign, 'baseline' );
        }
    }
    else if( hasRetainedChildren && computed.color && !areInheritableValuesEquivalent( 'color', computed.color, inheritedContext?.color ))
    {
        record.color = computed.color;
    }

    setProp( 'alignSelf', computed.alignSelf, 'auto', 'normal' );

    if( tag === 'svg' && computed.color ){ record.color = computed.color }

    if( tag === 'img' )
    {
        setProp( 'objectFit', computed.objectFit, 'fill' );
        setProp( 'objectPosition', computed.objectPosition, '50% 50%' );
    }

    setProp( 'accentColor', readStyleProp( computed, 'accentColor', 'accent-color' ), 'auto' );
    setProp( 'colorScheme', readStyleProp( computed, 'colorScheme', 'color-scheme' ), 'normal' );

    if(( tag === 'input' || tag === 'textarea' ) && ( element.getAttribute( 'placeholder' ) || ( element as HTMLInputElement ).placeholder ))
    {
        const ph = readPseudoComputed( element, '::placeholder' );

        if( ph?.color && !isTransparentColor( ph.color ) && ph.color !== computed.color )
        {
            record.placeholderColor = ph.color;
        }
    }

    const webkitBgClip = ( computed as unknown as Record<string, string> ).webkitBackgroundClip || computed.getPropertyValue?.( '-webkit-background-clip' );

    if( computed.backgroundClip === 'text' || webkitBgClip === 'text' )
    {
        record.bgClip = 'text';

        if( computed.color && isTransparentColor( computed.color )){ record.color = computed.color }
    }

    const textFillColor = (( computed as unknown as Record<string, string> ).webkitTextFillColor || computed.getPropertyValue?.( '-webkit-text-fill-color' ) || '' ).trim();

    if( textFillColor && ( textFillColor !== computed.color || ( record.bgClip === 'text' && isTransparentColor( textFillColor ))))
    {
        record.textFillColor = textFillColor;
    }

    setProp(
        'backdropFilter',
        computed.backdropFilter || computed.getPropertyValue?.( 'backdrop-filter' ) || computed.getPropertyValue?.( '-webkit-backdrop-filter' ),
        'none'
    );

    if( record.bgImage )
    {
        setProp( 'backgroundSize', computed.backgroundSize, 'auto', 'auto auto' );
        setProp( 'backgroundPosition', computed.backgroundPosition, '0% 0%', '0px 0px' );
        setProp( 'backgroundRepeat', computed.backgroundRepeat, 'repeat', 'repeat repeat' );
    }

    const readMaskProp = ( camel: string, kebab: string, wkCamel: string, wkKebab: string, defVal: string ): string =>
    {
        const std = readStyleProp( computed, camel, kebab );

        return std && std !== defVal ? std : readStyleProp( computed, wkCamel, wkKebab );
    };

    const maskImg = readMaskProp( 'maskImage', 'mask-image', 'webkitMaskImage', '-webkit-mask-image', 'none' );
    setProp( 'maskImage', maskImg, 'none' );

    if( record.maskImage )
    {
        setProp( 'maskSize', readMaskProp( 'maskSize', 'mask-size', 'webkitMaskSize', '-webkit-mask-size', 'auto' ), 'auto', 'auto auto' );
        setProp( 'maskPosition', readMaskProp( 'maskPosition', 'mask-position', 'webkitMaskPosition', '-webkit-mask-position', '0% 0%' ), '0% 0%', '0px 0px' );
        setProp( 'maskRepeat', readMaskProp( 'maskRepeat', 'mask-repeat', 'webkitMaskRepeat', '-webkit-mask-repeat', 'repeat' ), 'repeat', 'repeat repeat' );
    }

    const rawMaskComp   = readStyleProp( computed, 'maskComposite', 'mask-composite' );
    const rawWkMaskComp = readStyleProp( computed, 'webkitMaskComposite', '-webkit-mask-composite' );
    const effMaskComp   = rawMaskComp && rawMaskComp !== 'add'
        ? rawMaskComp
        : ( rawWkMaskComp && rawWkMaskComp !== 'source-over' ? ( rawWkMaskComp === 'xor' ? 'exclude' : rawWkMaskComp ) : '' );

    if( effMaskComp ){ record.maskComposite = effMaskComp }

    if( record.transform ){ setProp( 'transformOrigin', computed.transformOrigin, '' ) }

    if( topLayerDepth === -2 ){ record.zIndex = String( TOP_LAYER_Z_BASE ) }
    else if( topLayerDepth >= 0 ){ record.zIndex = String( TOP_LAYER_Z_BASE + 1 + min( 20, topLayerDepth )) }

    return record;
}

export function countTopLayerAncestors( el: Element ): number
{
    let count = 0;

    for( let anc = parentElementOrHost( el ); anc; anc = parentElementOrHost( anc ))
    {
        if( isTopLayerElement( anc )){ count++ }
    }

    return count;
}

export function registerStyledElement(
    element: Element,
    computed: CSSStyleDeclaration,
    hasText: boolean,
    masked: boolean,
    activeInherited: VisualStyleRecord,
    options: ScanViewportOptions,
    adoptedStyle?: VisualStyleRecord,
    singleLineLeaf = false,
    hasRetainedChildren = false,
    topLayerDepth = -1
): [ number, VisualStyleRecord ]
{
    const styleRecord = extractVisualStyle( element, computed, hasText, activeInherited, singleLineLeaf, hasRetainedChildren, topLayerDepth );

    if( adoptedStyle && !doesTagNeedTextStyles( tagOf( element ), hasText ))
    {
        for( const key of INH_KEYS )
        {
            const val = adoptedStyle[ key ];

            if( val && !areInheritableValuesEquivalent( key, val, activeInherited[ key ]))
            {
                styleRecord[ key ] = val;
            }
        }
    }

    if( styleRecord.bgImage )
    {
        if( masked ){ delete styleRecord.bgImage }
        else { styleRecord.bgImage = rewriteCssUrls( styleRecord.bgImage, resolveBaseHref( options.baseHref )) }
    }

    if( styleRecord.maskImage )
    {
        if( masked ){ delete styleRecord.maskImage }
        else { styleRecord.maskImage = rewriteCssUrls( styleRecord.maskImage, resolveBaseHref( options.baseHref )) }
    }

    return [ options.styleRegistry.register( styleRecord ), styleRecord ];
}
