export const REPLAY_PROTOCOL_VERSION = 3 as const;

export const REPLAY_WIRE_MODE =
{
    CONTINUOUS  : 0,
    RING_BUFFER : 1
} as const;

export const REPLAY_EVENT_OPCODE =
{
    SNAPSHOT  : 0,
    PATCH     : 1,
    POINTER   : 2,
    CLICK     : 3,
    SCROLL    : 4,
    RESIZE    : 5,
    INPUT     : 6,
    ERROR     : 7,
    ANIMATION : 8,
    FLAW      : 9,
    HOVER     : 10
} as const;

export const REPLAY_EVENT_TYPE =
{
    SNAPSHOT  : 'snapshot',
    PATCH     : 'patch',
    POINTER   : 'pointer',
    CLICK     : 'click',
    SCROLL    : 'scroll',
    RESIZE    : 'resize',
    INPUT     : 'input',
    ERROR     : 'error',
    ANIMATION : 'animation',
    FLAW      : 'flaw',
    HOVER     : 'hover'
} as const;

export const REPLAY_FLAW_PRIORITY =
{
    HIGH : 'high',
    LOW  : 'low'
} as const;

export const REPLAY_FLAW_KIND =
{
    REPEATED_NON_CLICKABLE : 'repeated-non-clickable',
    DEAD_CONTROL           : 'dead-control'
} as const;

export const REPLAY_CAPTURE_MODE =
{
    CONTINUOUS  : 'continuous',
    RING_BUFFER : 'ring-buffer'
} as const;

export const VISUAL_TAGS = /* @__PURE__ */ new Set<string>([
    'img',
    'svg',
    'canvas',
    'video',
    'iframe',
    'input',
    'textarea',
    'select',
    'button',
    'hr',
    'progress',
    'meter'
]);

export const IGNORED_TAGS = /* @__PURE__ */ new Set<string>([
    'script',
    'style',
    'link',
    'meta',
    'head',
    'title',
    'noscript',
    'template'
]);

export const INTERACTIVE_TAGS = /* @__PURE__ */ new Set<string>([
    'a',
    'button',
    'input',
    'select',
    'textarea',
    'label',
    'summary',
    'details',
    'option'
]);

export const INTERACTIVE_SELECTOR = /* @__PURE__ */ [
    'a[href]',
    'button',
    'input',
    'select',
    'textarea',
    'label',
    'summary',
    'details',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="radio"]',
    '[role="option"]',
    '[role="combobox"]',
    '[contenteditable]:not([contenteditable="false"])',
    '[tabindex]:not([tabindex="-1"])'
].join( ', ' );

export const SAFE_STAGE_TAGS = /* @__PURE__ */ new Set<string>([
    'div',
    'span',
    'p',
    'a',
    'button',
    'label',
    'ul',
    'ol',
    'li',
    'nav',
    'header',
    'footer',
    'main',
    'section',
    'article',
    'aside',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'strong',
    'em',
    'small',
    'code',
    'pre',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'input',
    'textarea',
    'select',
    'img',
    'progress',
    'meter',
    'hr'
]);

export const SENSITIVE_AUTOCOMPLETE_TOKENS = /* @__PURE__ */ new Set<string>([
    'current-password',
    'new-password',
    'one-time-code',
    'cc-name',
    'cc-given-name',
    'cc-additional-name',
    'cc-family-name',
    'cc-number',
    'cc-exp',
    'cc-exp-month',
    'cc-exp-year',
    'cc-csc',
    'cc-type'
]);

export const TRANSPARENT_VALUES = /* @__PURE__ */ new Set<string>([
    '',
    'transparent',
    'rgba(0, 0, 0, 0)',
    'rgba(0,0,0,0)'
]);

export function escapeCssString( value: string ): string
{
    let out = '';

    for( let i = 0; i < value.length; i++ )
    {
        const code = value.charCodeAt( i );
        const ch   = value[ i ]!;

        if( code === 0 ){ out += '\uFFFD' }
        else if( code <= 0x1F || code === 0x7F ){ out += `\\${ code.toString( 16 ) } ` }
        else if( ch === '"' || ch === '\\' ){ out += `\\${ ch }` }
        else { out += ch }
    }

    return out;
}

export const DEFAULT_KEYFRAME_MAX_BOX_DELTAS = 240;
export const DEFAULT_KEYFRAME_MAX_TURNOVER_RATIO = 0.70;
export const DEFAULT_KEYFRAME_MAX_ACTIVE_MS = 60000;
export const DEFAULT_KEYFRAME_MIN_COOLDOWN_MS = 5000;
export const DEFAULT_KEYFRAME_IDLE_GAP_MS = 1000;

export const DEFAULT_RING_BUFFER_MS = 60000;
export const DEFAULT_MAX_INLINE_ASSET_BYTES = 32768;
export const DEFAULT_MAX_FONT_FACE_BYTES = 128 * 1024;
export const DEFAULT_CANVAS_THROTTLE_MS = 1000;
export const DEFAULT_SCROLL_THROTTLE_MS = 120;
export const DEFAULT_VIEWPORT_MARGIN_PX = 100;

/**
 * Shared lead-band resolution for recorder IO/scanner and player options.
 * Explicit values win (clamped >= 0); omitted expands to one viewport height.
 */
export function resolveEffectiveViewportMarginPx(
    explicit: number | undefined,
    viewportH: number
): number
{
    if( explicit !== undefined )
    {
        return Math.max( 0, explicit );
    }

    return Math.max( DEFAULT_VIEWPORT_MARGIN_PX, Math.max( 0, viewportH || 0 ));
}

/** Horizontal lead stays thin by default so off-canvas drawers and carousel slides are not captured. */
export function resolveHorizontalViewportMarginPx( explicit: number | undefined ): number
{
    return explicit !== undefined ? Math.max( 0, explicit ) : DEFAULT_VIEWPORT_MARGIN_PX;
}

export const DEFAULT_MOTION_SETTLE_IDLE_MS = 140;

export const DEFAULT_WORKER_HANDSHAKE_MS = 150;
export const DEFAULT_WORKER_IDLE_FALLBACK_MS = 50;

export const DEFAULT_R11_MIN_CLICKS = 3;
export const DEFAULT_R11_WINDOW_MS = 1200;
export const DEFAULT_R11_RADIUS_PX = 30;
export const DEFAULT_R12_SETTLE_MS = 600;
export const DEFAULT_FLAW_SETTLEMENT_MS = 1000;
export const DEFAULT_FLAW_MAX_COALESCE_MS = 2000;
export const DEFAULT_FLUSH_COOLDOWN_MS = 10000;

export const DEFAULT_UNLOAD_BEACON_CAP_BYTES = 60000;
export const DEFAULT_UNLOAD_MIN_PREROLL_MS = 5000;
export const DEFAULT_BANNER_DURATION_MS = 4000;
export const DEFAULT_FLAW_REEL_PRE_ROLL_MS = 2000;
export const DEFAULT_FLAW_REEL_POST_ROLL_MS = 1500;
export const DEFAULT_MAX_DORMANT_BOXES = 2000;

export const DEFAULT_LOOKAHEAD_WINDOW_MS = 2000;
export const DEFAULT_IDLE_SLICE_BUDGET_MS = 4;
export const DEFAULT_MICRO_CHECKPOINT_MAX_NODES = 48;
export const DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS = 48;
export const DEFAULT_PENDING_FLAW_SLICE_CAP_MS = 120;
export const DEFAULT_IDLE_CALLBACK_TIMEOUT_MS = 50;
export const DEFAULT_INPUT_PIN_COALESCE_MS = 1500;
